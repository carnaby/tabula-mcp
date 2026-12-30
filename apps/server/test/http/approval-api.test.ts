import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { passkeys, uiSessions, webauthnChallenges } from '../../src/db/schema.js';
import { createMessageToken } from '../../src/domain/message-tokens.js';
import { createMessage, type Message, updateMessage } from '../../src/domain/messages.js';
import { buildApp } from '../../src/http/app.js';
import {
  seedProject, TEST_APP_TOKEN, TEST_MCP_TOKEN, TEST_PUBLIC_URL, TEST_TOKEN, testConfig, useTestAppToken, useTestDb, useTestTokens,
} from '../helpers.js';
import { registerPasskey } from '../passkey-session.js';
import { SoftAuthenticator } from '../soft-authenticator.js';

type Headers = Record<string, string>;
type Options = PublicKeyCredentialRequestOptionsJSON;

const db = useTestDb();
useTestTokens(db);
useTestAppToken(db);
let app: FastifyInstance;
let message: Message;
let key: SoftAuthenticator;
let cookie: string;
/** The limits of one app outlive a test, so every test sends an address of its own. */
let addresses = 0;
let address: Headers;
const newAddress = (): Headers => ({ 'x-forwarded-for': `198.51.100.${++addresses}` });

beforeAll(async () => {
  app = await buildApp({ config: testConfig(), db });
});
afterAll(() => app.close());
beforeEach(async () => {
  address = newAddress();
  await seedProject(db, 'alpha');
  await seedProject(db, 'beta');
  message = await send();
  ({ key, cookie } = await registerPasskey(app, db, 'Phone'));
});

const send = (type: 'request' | 'report' = 'request') =>
  createMessage(db, { to: 'beta', from: 'alpha', type, title: 'Open a port', body: 'Text' }, { source: 'agent', label: 'test' });
const agentReplies = () =>
  updateMessage(db, message.id, { expectedVersion: 1, reply: 'One more thing' }, { source: 'agent', label: 'test', access: 'full' });
const post = (url: string, payload: object, headers: Headers = { cookie }) =>
  app.inject({ method: 'POST', url, payload, headers: { origin: TEST_PUBLIC_URL, ...address, ...headers } });
const options = (id: string, body: object, headers?: Headers) => post(`/api/messages/${id}/approval/options`, body, headers);
const approve = (id: string, body: object, headers?: Headers) => post(`/api/messages/${id}/approval`, body, headers);
const get = async (url: string) => (await app.inject({ method: 'GET', url, headers: { cookie } })).json();
const detail = (id = message.id) => get(`/api/messages/${id}`);

const body = { expected_version: 1, reply: 'Go' };
/** The options to sign for `payload`, by default for the message of the test at version 1 with the note Go. */
async function issued(payload: object = body, id = message.id): Promise<Options> {
  const res = await options(id, payload);
  expect(res.statusCode).toBe(200);
  return res.json().options;
}
async function expectNotApproved(): Promise<void> {
  const d = await detail();
  expect(d).toMatchObject({ status: 'new', approval: null });
  expect(d.events.filter((e: { to_status: string }) => e.to_status === 'approved')).toEqual([]);
}

describe('approving a request with a passkey', () => {
  it('approves the version and note the passkey signed, without refreshing the session', async () => {
    await db.update(uiSessions).set({ verifiedAt: new Date(Date.now() - 3600_000) });
    const [before] = await db.select().from(uiSessions);
    const o = await issued();
    expect(o).toMatchObject({ userVerification: 'required' });
    expect(o.allowCredentials ?? []).toEqual([]);
    expect(o).not.toHaveProperty('hints');
    const res = await approve(message.id, { ...body, response: key.login(o) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: message.id, status: 'approved', version: 2 });
    expect(res.json()).not.toHaveProperty('body');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect((await detail()).approval).toMatchObject({ version: 1, by: 'author', passkey: 'Phone', note: 'Go' });
    expect(await get('/api/auth/me')).toMatchObject({ fresh: false });
    expect((await db.select().from(uiSessions)).map((s) => [s.id, s.verifiedAt])).toEqual([[before!.id, before!.verifiedAt]]);
    expect((await db.select().from(passkeys))[0]).toMatchObject({ counter: 1, lastUsedAt: expect.any(Date) });
  });

  it('binds the note as it is stored: no note and a blank one are the same', async () => {
    const o = await issued({ expected_version: 1 });
    expect((await approve(message.id, { expected_version: 1, reply: '  ', response: key.login(o) })).statusCode).toBe(200);
    expect((await detail()).approval).toMatchObject({ note: null });
  });

  it('keeps the name of the passkey after the passkey is deleted', async () => {
    expect((await approve(message.id, { ...body, response: key.login(await issued()) })).statusCode).toBe(200);
    await db.delete(passkeys);
    expect((await detail()).approval).toMatchObject({ passkey: 'Phone' });
  });

  it('takes one of two signatures for the same version', async () => {
    const first = await issued();
    const second = await issued();
    expect((await approve(message.id, { ...body, response: key.login(first) })).statusCode).toBe(200);
    expect((await approve(message.id, { ...body, response: key.login(second) })).statusCode).toBe(409);
    expect((await detail()).events.map((e: { to_status: string }) => e.to_status)).toEqual(['new', 'approved']);
  });
});

describe('a signature that does not approve', () => {
  const rejected: [string, () => Promise<object>][] = [
    ['for another version', async () => {
      const o = await issued();
      await agentReplies();
      return { ...body, expected_version: 2, response: key.login(o) };
    }],
    ['for another message', async () => {
      const o = await issued(body, (await send()).id);
      return { ...body, response: key.login(o) };
    }],
    ['for another note', async () => ({ ...body, reply: 'Go, and delete the backups', response: key.login(await issued()) })],
    ['for no note', async () => ({ ...body, response: key.login(await issued({ expected_version: 1 })) })],
    // The missing binding refuses this one as well; auth-store.test.ts proves the purpose check on its own.
    ['for sign-in', async () => {
      const o = (await post('/auth/passkey/login/options', {})).json().options as Options;
      return { ...body, response: key.login(o) };
    }],
    ['of an expired challenge', async () => {
      const o = await issued();
      await db.update(webauthnChallenges).set({ expiresAt: new Date(Date.now() - 1000) });
      return { ...body, response: key.login(o) };
    }],
    ['without user verification', async () => ({ ...body, response: key.login(await issued(), { uv: false }) })],
    ['from another origin', async () => ({ ...body, response: key.login(await issued(), { origin: 'https://evil.example' }) })],
    ['with a counter that went back', async () => {
      await db.update(passkeys).set({ counter: 5 });
      return { ...body, response: key.login(await issued(), { counter: 3 }) };
    }],
    ['of an unknown key', async () => ({ ...body, response: new SoftAuthenticator(TEST_PUBLIC_URL).login(await issued()) })],
    ['of a passkey deleted meanwhile', async () => {
      const o = await issued();
      await db.delete(passkeys);
      return { ...body, response: key.login(o) };
    }],
  ];
  it.each(rejected)('is refused %s', async (_name, prepare) => {
    const res = await approve(message.id, await prepare());
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'passkey_rejected', message: 'the passkey was not accepted; try again' });
    await expectNotApproved();
  });

  it('is refused for a used challenge', async () => {
    const o = await issued();
    const foreign = await approve(message.id, { ...body, response: key.login(o, { origin: 'https://evil.example' }) });
    expect(foreign.json()).toMatchObject({ error: 'passkey_rejected' });
    const again = await approve(message.id, { ...body, response: key.login(o) }, { cookie, ...newAddress() });
    expect(again.statusCode).toBe(400);
    expect(again.json()).toMatchObject({ error: 'passkey_rejected' });
    await expectNotApproved();
  });

  it('is refused when another key signed under the id of the registered passkey', async () => {
    const forged = new SoftAuthenticator(TEST_PUBLIC_URL).login(await issued());
    const id = key.credentialId.toString('base64url');
    const res = await approve(message.id, { ...body, response: { ...forged, id, rawId: id } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'passkey_rejected' });
    await expectNotApproved();
    expect((await db.select().from(passkeys))[0]).toMatchObject({ credentialId: id, counter: 0, lastUsedAt: null });
  });

  // The binding refuses this one as well; auth-store.test.ts proves the purpose check on its own.
  it('does not sign in either', async () => {
    const o = await issued();
    const res = await post('/auth/passkey/login/verify', { response: key.login(o) }, {});
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'passkey_rejected' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await db.select().from(uiSessions)).toHaveLength(1);
  });
});

describe('a message that cannot be approved', () => {
  it('answers 409 when an agent replied after the options', async () => {
    const o = await issued();
    await agentReplies();
    expect((await approve(message.id, { ...body, response: key.login(o) })).statusCode).toBe(409);
    expect((await options(message.id, body)).statusCode).toBe(409);
    await expectNotApproved();
  });

  it('answers 400 for a report, 404 for an unknown id and 400 for an unknown field', async () => {
    const response = key.login(await issued());
    const report = await send('report');
    const cases: [string, object, number][] = [
      [report.id, body, 400],
      ['00000000-0000-4000-8000-000000000000', body, 404],
      [message.id, { ...body, status: 'approved' }, 400],
    ];
    for (const [id, payload, status] of cases) {
      const answers = [await options(id, payload), await approve(id, { ...payload, response })];
      for (const res of answers) {
        expect(res.statusCode, res.body).toBe(status);
        expect(res.json().error).toBe(status === 404 ? 'not_found' : 'bad_request');
      }
    }
    expect(await detail(report.id)).toMatchObject({ status: 'new', approval: null });
    await expectNotApproved();
  });
});

describe('who may approve', () => {
  const bearer = (token: string): Headers => ({ authorization: `Bearer ${token}` });
  const others: [string, number, () => Headers | Promise<Headers>][] = [
    ['no session', 401, () => ({})],
    ['an App API token', 401, () => bearer(TEST_APP_TOKEN)],
    ['an MCP token', 401, () => bearer(TEST_MCP_TOKEN)],
    ['an Inbox token', 401, async () => bearer((await createMessageToken(db, { projects: ['beta'], name: 'reader' })).value)],
    ['an OAuth token for /api', 403, () => bearer(TEST_TOKEN)],
    ['another site', 403, () => ({ cookie, origin: 'https://evil.example' })],
  ];
  it.each(others)('refuses %s with %i on both routes, even with a valid signature', async (_name, status, headers) => {
    const response = key.login(await issued());
    const as = await headers();
    expect((await options(message.id, body, as)).statusCode).toBe(status);
    expect((await approve(message.id, { ...body, response }, as)).statusCode).toBe(status);
    await expectNotApproved();
  });
});

describe('limits per address', () => {
  it('gives an address 30 approval challenges a minute; another address is not affected', async () => {
    for (let i = 0; i < 30; i++) expect((await options(message.id, body)).statusCode).toBe(200);
    const refused = await options(message.id, body);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('60');
    expect(refused.json()).toMatchObject({ error: 'too_many_requests' });
    expect((await options(message.id, body, { cookie, ...newAddress() })).statusCode).toBe(200);
  });

  it('stops an address after ten failed signatures for a minute; another address is not affected', async () => {
    const o = await issued();
    const failed = { ...body, response: new SoftAuthenticator(TEST_PUBLIC_URL).login(o) };
    for (let i = 0; i < 10; i++) expect((await approve(message.id, failed)).statusCode).toBe(400);
    const signed = { ...body, response: key.login(o) };
    const refused = await approve(message.id, signed);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('60');
    expect(refused.json()).toMatchObject({ error: 'too_many_requests' });
    await expectNotApproved();
    expect((await approve(message.id, signed, { cookie, ...newAddress() })).statusCode).toBe(200);
  });
});

describe('a failing database', () => {
  it('is a server error during an approval, not a refused passkey', async () => {
    // Every delete fails, so no challenge can be used up; everything else reaches the real database.
    const broken = new Proxy(db, {
      get(target, prop) {
        if (prop === 'delete') return () => { throw new Error('database unavailable'); };
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const lines: string[] = [];
    const brokenApp = await buildApp({ config: testConfig(), db: broken, logStream: { write: (l) => lines.push(l) } });
    try {
      const response = key.login(await issued());
      const res = await brokenApp.inject({
        method: 'POST', url: `/api/messages/${message.id}/approval`, payload: { ...body, response },
        headers: { origin: TEST_PUBLIC_URL, cookie, ...address },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: 'internal', message: 'internal error' });
      expect(lines.filter((l) => l.includes('database unavailable'))).toHaveLength(1);
      await expectNotApproved();
    } finally {
      await brokenApp.close();
    }
  });
});
