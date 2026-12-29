import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAccessToken } from '../../src/auth/oauth/store.js';
import { oauthConnections } from '../../src/db/schema.js';
import { buildApp } from '../../src/http/app.js';
import { TEST_PUBLIC_URL, testConfig, useTestDb } from '../helpers.js';
import { authorizeQuery, newPkce, obtainCode, registerClient, signedInCookie } from '../oauth-flow.js';

// Registers clients over HTTP (10 an hour per address and app instance): such tests stay in this file.
const db = useTestDb();
let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ config: testConfig(), db });
});
afterAll(() => app.close());

const U = TEST_PUBLIC_URL;
const NOTES_QUERY = { resource: `${U}/notes-api`, scope: 'notes offline_access' };
const form = (payload: Record<string, string>) =>
  app.inject({
    method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(payload).toString(),
  });
const notes = (token: string) => app.inject({ method: 'GET', url: '/notes-api/v1/notes', headers: { authorization: `Bearer ${token}` } });

/** Consent and code exchange for /notes-api: the tokens and the flow they came from. */
async function connectNotes() {
  const flow = await obtainCode(app, db, { query: NOTES_QUERY, name: 'notes-laptop' });
  const res = await form({
    grant_type: 'authorization_code', code: flow.code, redirect_uri: flow.redirectUri, client_id: flow.clientId, code_verifier: flow.pkce.verifier,
    resource: `${U}/notes-api`,
  });
  expect(res.statusCode).toBe(200);
  return { ...flow, tokens: res.json() as { access_token: string; refresh_token: string; scope: string } };
}

describe('the OAuth resource notes', () => {
  it('is described at the path of /notes-api', async () => {
    const res = await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/notes-api' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ resource: `${U}/notes-api`, authorization_servers: [U], scopes_supported: ['notes'], bearer_methods_supported: ['header'] });
    expect((await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/notes' })).statusCode).toBe(404);
  });

  it('says on the consent page what the app gets, and offers no other scope', async () => {
    const clientId = await registerClient(app, { client_name: 'Notes' });
    const cookie = await signedInCookie(db);
    const consent = (query: Record<string, string>) =>
      app.inject({ method: 'GET', url: `/oauth/authorize?${authorizeQuery(clientId, newPkce(), query)}`, headers: { cookie } });
    const page = await consent(NOTES_QUERY);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Private notes: read, change and delete your notes, nothing else');
    for (const scope of ['mcp', 'api', 'app', 'inbox:read', 'notes mcp', 'notes inbox:read']) {
      const refused = await consent({ ...NOTES_QUERY, scope });
      expect(refused.statusCode, scope).toBe(400);
      expect(refused.body, scope).toContain('invalid_scope');
    }
    // Nor does any other resource hand out the scope notes.
    for (const [path, scope] of [['mcp', 'mcp notes'], ['api', 'api notes'], ['app-api', 'app notes']] as const) {
      expect((await consent({ resource: `${U}/${path}`, scope })).body, path).toContain('invalid_scope');
    }
  });

  it('issues tokens that work, refresh for /notes-api and open nothing else', async () => {
    const c = await connectNotes();
    expect(c.tokens.scope).toBe('notes offline_access');
    const [conn] = await db.select().from(oauthConnections);
    expect(conn).toMatchObject({ name: 'notes-laptop', resource: 'notes', scope: 'notes offline_access', revokedAt: null });
    expect((await notes(c.tokens.access_token)).statusCode).toBe(200);
    for (const kind of ['mcp', 'api', 'app'] as const) {
      expect(await authenticateAccessToken(db, c.tokens.access_token, kind, new Date()), kind).toEqual({ ok: false });
    }
    const refreshed = await form({ grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token, client_id: c.clientId, resource: `${U}/notes-api` });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().scope).toBe('notes offline_access');
    expect((await notes(refreshed.json().access_token)).statusCode).toBe(200);
    const elsewhere = await form({ grant_type: 'refresh_token', refresh_token: refreshed.json().refresh_token, client_id: c.clientId, resource: `${U}/mcp` });
    expect(elsewhere.statusCode).toBe(400);
    expect(elsewhere.json()).toEqual({ error: 'invalid_target', error_description: expect.stringContaining('/notes-api') });
  });

  it('is never swapped for another resource, nor another one for it', async () => {
    const clientId = await registerClient(app);
    const notesTarget = `${U}/notes-api`;
    const exchange = (flow: Awaited<ReturnType<typeof obtainCode>>, resource: string) =>
      form({
        grant_type: 'authorization_code', code: flow.code, redirect_uri: flow.redirectUri, client_id: clientId, code_verifier: flow.pkce.verifier, resource,
      });
    const refused = (res: Awaited<ReturnType<typeof form>>, what: string) => {
      expect(res.statusCode, what).toBe(400);
      expect(res.json(), what).toEqual({ error: 'invalid_target', error_description: expect.any(String) });
    };
    for (const [path, scope] of [['mcp', 'mcp'], ['api', 'api'], ['app-api', 'app']] as const) {
      const own = `${U}/${path}`;
      const flow = await obtainCode(app, db, { clientId, query: { resource: own, scope: `${scope} offline_access` } });
      refused(await exchange(flow, notesTarget), `${path} code`);
      // The refusal spent nothing: the same code still works for its own resource.
      const tokens = await exchange(flow, own);
      expect(tokens.statusCode, path).toBe(200);
      refused(
        await form({ grant_type: 'refresh_token', refresh_token: tokens.json().refresh_token, client_id: clientId, resource: notesTarget }),
        `${path} refresh token`,
      );
      refused(await exchange(await obtainCode(app, db, { clientId, query: NOTES_QUERY }), own), `notes code for ${path}`);
    }
  });

  it('lives with its connection: listed under Security and dead once revoked', async () => {
    const c = await connectNotes();
    const ui = { cookie: await signedInCookie(db), origin: U };
    const listed = (await app.inject({ method: 'GET', url: '/api/security', headers: ui })).json().connections as Array<{ id: string }>;
    expect(listed).toEqual([expect.objectContaining({ name: 'notes-laptop', resource: 'notes', scope: 'notes offline_access' })]);
    expect((await app.inject({ method: 'POST', url: `/api/connections/${listed[0]!.id}/revoke`, headers: ui })).statusCode).toBe(204);
    expect((await notes(c.tokens.access_token)).statusCode).toBe(401);
  });
});
