import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAccessToken, issueTokenPair } from '../../src/auth/oauth/store.js';
import { createSession } from '../../src/auth/sessions.js';
import { oauthAccessTokens, oauthCodes, oauthConnections, oauthPending, oauthRefreshTokens, uiSessions } from '../../src/db/schema.js';
import { buildApp } from '../../src/http/app.js';
import { TEST_PUBLIC_URL, testConfig, useTestDb } from '../helpers.js';
import { lastUsedText } from '../../src/auth/oauth/consent-page.js';
import { authorizeQuery, CALLBACK, decide, newPkce, obtainCode, offeredForm, pendingOf, registerClient, signedInCookie } from '../oauth-flow.js';

const db = useTestDb();
let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ config: testConfig({ publicUrl: TEST_PUBLIC_URL }), db });
});
afterAll(() => app.close());

const authorize = (query: string, cookie?: string) =>
  app.inject({ method: 'GET', url: `/oauth/authorize?${query}`, headers: cookie ? { cookie } : {} });

describe('GET /oauth/authorize', () => {
  it('answers an unknown client or a foreign redirect with a page, never a redirect', async () => {
    const id = await registerClient(app);
    for (const query of [
      authorizeQuery('00000000-0000-4000-8000-000000000000', newPkce()),
      authorizeQuery('not-a-uuid', newPkce()),
      authorizeQuery(id, newPkce(), { redirect_uri: 'https://evil.example/cb' }),
      authorizeQuery(id, newPkce(), { redirect_uri: undefined }),
    ]) {
      const res = await authorize(query, await signedInCookie(db));
      expect(res.statusCode).toBe(400);
      expect(res.headers.location).toBeUndefined();
      expect(res.body).toContain('Connection refused');
    }
  });

  it('refuses a bad request before anyone signs in, with the error code on the page', async () => {
    const id = await registerClient(app);
    const cases: Array<[Record<string, string | undefined>, string]> = [
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ code_challenge: 'short' }, 'invalid_request'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
      [{ scope: 'api' }, 'invalid_scope'],
      [{ resource: `${TEST_PUBLIC_URL}/api`, scope: 'mcp' }, 'invalid_scope'],
      [{ scope: 'admin' }, 'invalid_scope'],
      [{ scope: 'mcp inbox:read' }, 'invalid_scope'],
      [{ resource: `${TEST_PUBLIC_URL}/api`, scope: 'api inbox:read' }, 'invalid_scope'],
    ];
    for (const [overrides, error] of cases) {
      const res = await authorize(authorizeQuery(id, newPkce(), overrides));
      expect(res.statusCode, error).toBe(400);
      expect(res.body).toContain(`(${error})`);
    }
    const twice = await authorize(`${authorizeQuery(id, newPkce())}&state=again`);
    expect(twice.body).toContain('(invalid_request)');
  });

  it('accepts a loopback redirect on another port than registered', async () => {
    const id = await registerClient(app, { client_name: 'Claude Code', redirect_uris: ['http://127.0.0.1/callback'] });
    const res = await authorize(authorizeQuery(id, newPkce(), { redirect_uri: 'http://127.0.0.1:53111/callback' }), await signedInCookie(db));
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('an app on this computer');
    expect(res.body).toContain('Approve only if you are starting it yourself right now');
    expect(res.body).toContain('value="claude-code"');
  });

  it('sends a visitor without a fresh passkey check to sign in, and back', async () => {
    const query = authorizeQuery(await registerClient(app), newPkce());
    const anonymous = await authorize(query);
    expect(anonymous.statusCode).toBe(302);
    expect(anonymous.headers.location).toBe(`/signin?next=${encodeURIComponent(`/oauth/authorize?${query}`)}&reason=signin`);
    const stale = await authorize(query, await signedInCookie(db, { verifiedAgoMs: 10 * 60_000 }));
    expect(stale.headers.location).toMatch(/&reason=fresh$/);
  });

  it('sends the session cookie again when the consent page renewed the session, never for a dead one', async () => {
    const id = await registerClient(app);
    const { session, token } = await createSession(db, { userAgent: 'test', now: new Date() });
    await db.update(uiSessions).set({ lastUsedAt: new Date(Date.now() - 2 * 3600_000) }).where(eq(uiSessions.id, session.id));
    const renewed = await authorize(authorizeQuery(id, newPkce()), `tabula_session=${token}`);
    expect(renewed.statusCode).toBe(200);
    expect(renewed.headers['set-cookie']).toBe(`tabula_session=${token}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict`);
    await db.update(uiSessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(uiSessions.id, session.id));
    const dead = await authorize(authorizeQuery(id, newPkce()), `tabula_session=${token}`);
    expect(dead.statusCode).toBe(302);
    expect(dead.headers['set-cookie']).toBeUndefined();
  });

  it('shows the app as unverified text, where the access goes and which resource', async () => {
    const id = await registerClient(app, { client_name: '<script>alert(1)</script>' });
    const res = await authorize(authorizeQuery(id, newPkce()), await signedInCookie(db));
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    // no-referrer would make browsers send `Origin: null` with the decision, and sameOrigin() would refuse it.
    expect(res.headers['referrer-policy']).toBe('strict-origin');
    expect(res.body).toContain('<meta name="referrer" content="strict-origin">');
    expect(res.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(res.body).not.toContain('<script>alert');
    expect(res.body).toContain('it is not verified');
    expect(res.body).toContain('claude.ai');
    expect(res.body).toContain('MCP (all Tabula tools)');
    expect(res.body).toContain('value="claude-ai"');
    const api = await authorize(authorizeQuery(id, newPkce(), { resource: `${TEST_PUBLIC_URL}/api`, scope: 'api' }), await signedInCookie(db));
    expect(api.body).toContain('REST API (tabula CLI)');
  });
});

describe('POST /oauth/authorize', () => {
  const openPage = async (cookie: string, overrides: Record<string, string | undefined> = {}) => {
    const page = await authorize(authorizeQuery(await registerClient(app), newPkce(), overrides), cookie);
    return pendingOf(page.body);
  };

  it('Allow creates the named connection and redirects with the code, state and issuer, once', async () => {
    const cookie = await signedInCookie(db);
    const pending = await openPage(cookie);
    const res = await decide(app, cookie, pending, { name: 'claude-ai' });
    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(`${location.origin}${location.pathname}`).toBe(CALLBACK);
    expect(location.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get('state')).toBe('state-1');
    expect(location.searchParams.get('iss')).toBe(TEST_PUBLIC_URL);
    const [conn] = await db.select().from(oauthConnections);
    expect(conn).toMatchObject({ name: 'claude-ai', resource: 'mcp', scope: 'mcp offline_access', redirectUri: CALLBACK, revokedAt: null });
    expect((await decide(app, cookie, pending, { name: 'claude-ai' })).body).toContain('Request expired');
  });

  it('Deny redirects with access_denied and creates nothing', async () => {
    const cookie = await signedInCookie(db);
    const res = await decide(app, cookie, await openPage(cookie), { decision: 'deny' });
    const location = new URL(res.headers.location as string);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('iss')).toBe(TEST_PUBLIC_URL);
    expect(await db.select().from(oauthConnections)).toHaveLength(0);
  });

  it('refuses a decision from another site, without a session, with a bad decision or a malformed request id', async () => {
    const cookie = await signedInCookie(db);
    const pending = await openPage(cookie);
    const form = (headers: Record<string, string>, body: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/oauth/authorize', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, payload: new URLSearchParams(body).toString() });
    expect((await form({ cookie }, { pending, decision: 'allow', name: 'x' })).statusCode).toBe(403);
    expect((await form({ cookie, origin: 'https://evil.example' }, { pending, decision: 'allow', name: 'x' })).statusCode).toBe(403);
    expect((await form({ cookie, origin: 'null' }, { pending, decision: 'allow', name: 'x' })).statusCode).toBe(403);
    expect((await form({ origin: TEST_PUBLIC_URL }, { pending, decision: 'allow', name: 'x' })).statusCode).toBe(401);
    expect((await decide(app, cookie, pending, { decision: 'maybe' })).statusCode).toBe(400);
    expect((await decide(app, cookie, 'not-a-uuid', { name: 'x' })).statusCode).toBe(400);
    expect(await db.select().from(oauthPending)).toHaveLength(1);
  });

  it('asks for a fresh passkey check before Allow, and keeps the request for it', async () => {
    const cookie = await signedInCookie(db);
    const pending = await openPage(cookie);
    const stale = await signedInCookie(db, { verifiedAgoMs: 10 * 60_000 });
    const res = await decide(app, stale, pending, { name: 'late' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('Confirm with passkey');
    expect(res.body).toContain('href="/signin?next=%2Foauth%2Fauthorize%3F');
    expect((await decide(app, cookie, pending, { name: 'late' })).statusCode).toBe(302);
  });

  it('refuses an invalid name and keeps the request', async () => {
    const cookie = await signedInCookie(db);
    const pending = await openPage(cookie);
    for (const name of ['human', 'Bad Name', '']) {
      const res = await decide(app, cookie, pending, { name });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('role="alert"');
    }
    expect((await decide(app, cookie, pending, { name: 'good' })).statusCode).toBe(302);
  });

  /** Claude Code registers anew (a new client, another machine) and opens the consent page. */
  const claudeCodeAgain = async (cookie: string) => {
    const clientId = await registerClient(app, { client_name: 'Claude Code', redirect_uris: ['http://127.0.0.1/callback'] });
    const page = await authorize(authorizeQuery(clientId, newPkce(), { redirect_uri: 'http://127.0.0.1:50000/callback' }), cookie);
    expect(page.statusCode).toBe(200);
    return { clientId, page: page.body, pending: pendingOf(page.body) };
  };
  /** A connection named `name` in use: a token pair issued and the access token used once. */
  const liveConnection = async (name: string) => {
    await obtainCode(app, db, { name });
    const [conn] = await db.select().from(oauthConnections).where(and(eq(oauthConnections.name, name), isNull(oauthConnections.revokedAt)));
    const pair = await issueTokenPair(db, conn!, new Date());
    expect((await authenticateAccessToken(db, pair.accessToken, 'mcp', new Date())).ok).toBe(true);
    return { conn: conn!, pair };
  };
  const tokenWorks = async (accessToken: string) => (await authenticateAccessToken(db, accessToken, 'mcp', new Date())).ok;
  const liveNames = async () => (await db.select().from(oauthConnections).where(isNull(oauthConnections.revokedAt))).map((c) => c.name).sort();

  it('offers a second machine a free name, and replacing the first connection only as an unticked choice', async () => {
    const first = await liveConnection('claude-code');
    await db.update(oauthConnections).set({ lastUsedAt: new Date(Date.now() - 3 * 3600_000 - 60_000) }).where(eq(oauthConnections.id, first.conn.id));
    const cookie = await signedInCookie(db);
    const { clientId, page, pending } = await claudeCodeAgain(cookie);
    expect(page).toContain('id="name" name="name" type="text" maxlength="40" value="claude-code-2" required');
    expect(page).toContain('<input type="hidden" name="suggested" value="claude-code-2">');
    expect(page).toContain('name="replace" value="claude-code">');
    expect(page).not.toContain(' checked');
    expect(page).toContain('Replace the connection “claude-code” instead (last used 3 hours ago)');

    // The browser sends the form as offered: a connection of its own, the first one keeps working.
    const res = await decide(app, cookie, pending, { name: 'claude-code-2', suggested: 'claude-code-2' });
    expect(res.statusCode).toBe(302);
    expect(await liveNames()).toEqual(['claude-code', 'claude-code-2']);
    const [second] = await db.select().from(oauthConnections).where(eq(oauthConnections.name, 'claude-code-2'));
    expect(second).toMatchObject({ clientId, revokedAt: null });
    expect(await tokenWorks(first.pair.accessToken)).toBe(true);
  });

  it('the ticked choice gives the new connection the first one\'s name and ends the first one', async () => {
    const first = await liveConnection('claude-code');
    const cookie = await signedInCookie(db);
    const { clientId, page, pending } = await claudeCodeAgain(cookie);
    expect(page).toContain('(last used just now)');
    expect(page).toContain(`<input type="hidden" name="occupant" value="${first.conn.id}">`);
    const res = await decide(app, cookie, pending, { ...offeredForm(page), replace: 'claude-code' });
    expect(res.statusCode).toBe(302);
    expect(await liveNames()).toEqual(['claude-code']);
    const [live] = await db.select().from(oauthConnections).where(and(eq(oauthConnections.name, 'claude-code'), isNull(oauthConnections.revokedAt)));
    expect(live).toMatchObject({ clientId, redirectUri: 'http://127.0.0.1:50000/callback' });
    expect(await tokenWorks(first.pair.accessToken)).toBe(false);
  });

  it('a connection still being set up (its code not exchanged yet) is live too', async () => {
    await obtainCode(app, db, { name: 'claude-code' });
    const { page } = await claudeCodeAgain(await signedInCookie(db));
    expect(page).toContain('value="claude-code-2" required');
    expect(page).toContain('(last used never)');
  });

  it('a dead connection of that name is offered for replacing, ticked, under its own name', async () => {
    const first = await liveConnection('claude-code');
    const past = new Date(Date.now() - 1000);
    await db.update(oauthRefreshTokens).set({ expiresAt: past }).where(eq(oauthRefreshTokens.connectionId, first.conn.id));
    await db.update(oauthAccessTokens).set({ expiresAt: past }).where(eq(oauthAccessTokens.connectionId, first.conn.id));
    await db.update(oauthCodes).set({ expiresAt: past }).where(eq(oauthCodes.connectionId, first.conn.id));
    const cookie = await signedInCookie(db);
    const { clientId, page, pending } = await claudeCodeAgain(cookie);
    expect(page).toContain('value="claude-code" required');
    expect(page).toContain('name="replace" value="claude-code" checked');
    expect(page).not.toContain('name="suggested"');
    // The browser sends the form as offered.
    const res = await decide(app, cookie, pending, offeredForm(page));
    expect(res.statusCode).toBe(302);
    const live = await db.select().from(oauthConnections).where(isNull(oauthConnections.revokedAt));
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ name: 'claude-code', clientId });
  });

  it('replaces only the connection the page showed, never one created meanwhile under that name', async () => {
    const dead = await liveConnection('claude-code');
    const past = new Date(Date.now() - 1000);
    await db.update(oauthRefreshTokens).set({ expiresAt: past }).where(eq(oauthRefreshTokens.connectionId, dead.conn.id));
    await db.update(oauthAccessTokens).set({ expiresAt: past }).where(eq(oauthAccessTokens.connectionId, dead.conn.id));
    await db.update(oauthCodes).set({ expiresAt: past }).where(eq(oauthCodes.connectionId, dead.conn.id));
    // Two consent pages open at once (two machines), both offering the dead connection ticked.
    const cookie = await signedInCookie(db);
    const a = await claudeCodeAgain(cookie);
    const b = await claudeCodeAgain(cookie);
    expect(b.page).toContain('name="replace" value="claude-code" checked');
    expect((await decide(app, cookie, a.pending, offeredForm(a.page))).statusCode).toBe(302);
    const [byA] = await db.select().from(oauthConnections).where(and(eq(oauthConnections.name, 'claude-code'), isNull(oauthConnections.revokedAt)));
    expect(byA).toMatchObject({ clientId: a.clientId });

    const late = await decide(app, cookie, b.pending, offeredForm(b.page));
    expect(late.statusCode).toBe(400);
    expect(late.body).toContain('A connection named &quot;claude-code&quot; was created meanwhile');
    // The page shows the state now: A's connection is in use, so a free name and the unticked offer.
    expect(late.body).toContain('value="claude-code-2" required');
    expect(late.body).toContain(`name="occupant" value="${byA!.id}"`);
    expect(late.body).not.toContain(' checked');
    expect(await liveNames()).toEqual(['claude-code']);
    const [still] = await db.select().from(oauthConnections).where(eq(oauthConnections.id, byA!.id));
    expect(still!.revokedAt).toBeNull();
  });

  it('never replaces on an occupant id that is missing, malformed or another connection\'s', async () => {
    const first = await liveConnection('claude-code');
    const other = await liveConnection('other');
    const cookie = await signedInCookie(db);
    const { page, pending } = await claudeCodeAgain(cookie);
    const offered = offeredForm(page);
    for (const occupant of [undefined, 'not-a-uuid', other.conn.id, '00000000-0000-4000-8000-000000000000']) {
      const { occupant: _, ...rest } = offered;
      const fields = { ...rest, replace: 'claude-code', ...(occupant !== undefined && { occupant }) };
      expect((await decide(app, cookie, pending, fields)).statusCode, String(occupant)).toBe(400);
    }
    expect(await liveNames()).toEqual(['claude-code', 'other']);
    expect(await tokenWorks(first.pair.accessToken)).toBe(true);
  });

  it('keeps the proposed name within 40 characters', async () => {
    const long = `${'x'.repeat(37)}-yy`;
    await liveConnection(long);
    const clientId = await registerClient(app, { client_name: long, redirect_uris: ['http://127.0.0.1/callback'] });
    const page = await authorize(authorizeQuery(clientId, newPkce(), { redirect_uri: 'http://127.0.0.1:50000/callback' }), await signedInCookie(db));
    expect(page.body).toContain(`value="${'x'.repeat(37)}-2" required`);
    expect(page.body).toContain(`name="replace" value="${long}">`);
  });

  it('a refused taken name gets the free proposal again, and replaces only with the box for that name ticked', async () => {
    const first = await liveConnection('claude-code');
    const cookie = await signedInCookie(db);
    const { clientId, page, pending } = await claudeCodeAgain(cookie);

    // The owner types the taken name over the proposal, without ticking.
    const refused = await decide(app, cookie, pending, { ...offeredForm(page), name: 'claude-code' });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain('A connection named &quot;claude-code&quot; is in use. The field now proposes a free name');
    expect(refused.body).not.toContain('Tick Replace');
    expect(refused.body).toContain('value="claude-code-2" required');
    expect(refused.body).toContain('name="replace" value="claude-code">');
    expect(refused.body).not.toContain(' checked');
    expect(await tokenWorks(first.pair.accessToken)).toBe(true);

    // Typed name and the box for it, with the connection the page showed.
    const replaced = await decide(app, cookie, pending, { ...offeredForm(refused.body), name: 'claude-code', replace: 'claude-code' });
    expect(replaced.statusCode).toBe(302);
    expect(await tokenWorks(first.pair.accessToken)).toBe(false);
    const live = (await db.select().from(oauthConnections).where(eq(oauthConnections.name, 'claude-code'))).filter((c) => c.revokedAt === null);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ clientId, redirectUri: 'http://127.0.0.1:50000/callback' });
    const newToken = await issueTokenPair(db, live[0]!, new Date());
    expect(await authenticateAccessToken(db, newToken.accessToken, 'mcp', new Date())).toMatchObject({ ok: true, connectionId: live[0]!.id, name: 'claude-code' });
  });

  it('replaces only the connection the ticked box named', async () => {
    await liveConnection('claude-code');
    await liveConnection('claude-ai');
    const cookie = await signedInCookie(db);
    const { page, pending } = await claudeCodeAgain(cookie);
    expect(page).toContain('name="replace" value="claude-code">');

    // The owner ticks the offer and also types another name: which one was meant is asked, nothing is ignored.
    const both = await decide(app, cookie, pending, { ...offeredForm(page), name: 'claude-ai', replace: 'claude-code' });
    expect(both.statusCode).toBe(400);
    expect(both.body).toContain('You ticked Replace “claude-code” instead and changed the name too. Untick the box to use the name you typed, or put back “claude-code-2”');
    expect(both.body).toContain('value="claude-ai" required');
    expect(both.body).toContain('<input type="hidden" name="suggested" value="claude-code-2">');
    expect(both.body).toContain('name="replace" value="claude-code" checked');
    // Unticked, the typed name is taken: the free variant of it is proposed, nothing ticked.
    const { replace: _, ...unticked } = offeredForm(both.body);
    const typed = await decide(app, cookie, pending, unticked);
    expect(typed.statusCode).toBe(400);
    expect(typed.body).toContain('A connection named &quot;claude-ai&quot; is in use');
    expect(typed.body).toContain('value="claude-ai-2" required');
    expect(typed.body).toContain('name="replace" value="claude-ai">');
    expect(typed.body).not.toContain(' checked');
    // A suggestion that is no variant of the ticked name does not turn the box into a name either.
    const forged: Array<Record<string, string>> = [{ name: 'claude-ai', replace: 'claude-code' }, { name: 'claude-ai', suggested: 'claude-ai', replace: 'claude-code' }];
    for (const fields of forged) {
      expect((await decide(app, cookie, pending, fields)).statusCode, JSON.stringify(fields)).toBe(400);
    }
    // A box naming claude-ai next to a suggestion made for claude-code: claude-code-2 is created, claude-ai left alone.
    expect((await decide(app, cookie, pending, { name: 'claude-code-2', suggested: 'claude-code-2', replace: 'claude-ai' })).statusCode).toBe(302);
    expect(await liveNames()).toEqual(['claude-ai', 'claude-code', 'claude-code-2']);
  });

  it('asks again about a ticked box and a changed name without ticking a connection the page never showed', async () => {
    const first = await liveConnection('claude-code');
    const cookie = await signedInCookie(db);
    const { page, pending } = await claudeCodeAgain(cookie);
    expect(page).toContain(`name="occupant" value="${first.conn.id}"`);
    // Meanwhile the first connection ends and another one takes its name.
    await db.update(oauthConnections).set({ revokedAt: new Date() }).where(eq(oauthConnections.id, first.conn.id));
    const second = await liveConnection('claude-code');
    const both = await decide(app, cookie, pending, { ...offeredForm(page), name: 'claude-ai', replace: 'claude-code' });
    expect(both.statusCode).toBe(400);
    expect(both.body).toContain('You ticked Replace “claude-code” instead and changed the name too.');
    expect(both.body).toContain(`name="occupant" value="${second.conn.id}"`);
    expect(both.body).toContain('name="replace" value="claude-code">');
    expect(both.body).not.toContain(' checked');
    expect(await tokenWorks(second.pair.accessToken)).toBe(true);
  });

  it('says a taken name is held by a dead connection when Allow is sent with the box unticked', async () => {
    const first = await liveConnection('claude-code');
    const past = new Date(Date.now() - 1000);
    await db.update(oauthRefreshTokens).set({ expiresAt: past }).where(eq(oauthRefreshTokens.connectionId, first.conn.id));
    await db.update(oauthAccessTokens).set({ expiresAt: past }).where(eq(oauthAccessTokens.connectionId, first.conn.id));
    await db.update(oauthCodes).set({ expiresAt: past }).where(eq(oauthCodes.connectionId, first.conn.id));
    const cookie = await signedInCookie(db);
    const { page, pending } = await claudeCodeAgain(cookie);
    const { replace: _, ...unticked } = offeredForm(page);
    const res = await decide(app, cookie, pending, unticked);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('A connection named &quot;claude-code&quot; exists already, but nothing uses it any more: Allow with the box ticked replaces it, or choose another name.');
    expect(res.body).toContain('name="replace" value="claude-code" checked');
    expect(await liveNames()).toEqual(['claude-code']);
  });

  it('asks for another name when the taken name and all its variants are in use', async () => {
    const first = await liveConnection('claude-code');
    const { clientId, redirectUri, resource, scope } = first.conn;
    await db.insert(oauthConnections).values(Array.from({ length: 98 }, (_, i) => ({ clientId, redirectUri, resource, scope, name: `claude-code-${i + 2}` })));
    const cookie = await signedInCookie(db);
    const { page, pending } = await claudeCodeAgain(cookie);
    expect(page).toContain('value="claude-code" required');
    const res = await decide(app, cookie, pending, offeredForm(page));
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('A connection named &quot;claude-code&quot; exists already. Choose another name.');
    expect(res.body).not.toContain(' checked');
    expect(await tokenWorks(first.pair.accessToken)).toBe(true);
  });

  it('turns the box into the name only for a live connection', async () => {
    const cookie = await signedInCookie(db);
    const { pending } = await claudeCodeAgain(cookie);
    expect((await decide(app, cookie, pending, { name: 'claude-code-2', suggested: 'claude-code-2', replace: 'claude-code' })).statusCode).toBe(302);
    expect(await liveNames()).toEqual(['claude-code-2']);
  });
});

describe('lastUsedText', () => {
  it('says how long ago, from the time of the request', () => {
    const now = new Date('2026-06-15T12:00:00Z');
    const ago = (ms: number) => lastUsedText(new Date(now.getTime() - ms), now);
    expect(lastUsedText(null, now)).toBe('never');
    expect(ago(0)).toBe('just now');
    expect(ago(59_999)).toBe('just now');
    // A time ahead of the request (another clock) is just now too.
    expect(ago(-5 * 60_000)).toBe('just now');
    expect(ago(60_000)).toBe('1 minute ago');
    expect(ago(59 * 60_000)).toBe('59 minutes ago');
    expect(ago(3600_000)).toBe('1 hour ago');
    expect(ago(23 * 3600_000 + 59 * 60_000)).toBe('23 hours ago');
    expect(ago(24 * 3600_000)).toBe('1 day ago');
    expect(ago(40 * 24 * 3600_000)).toBe('40 days ago');
  });
});
