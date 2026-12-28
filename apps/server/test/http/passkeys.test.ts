import type { FastifyInstance } from 'fastify';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRegistration } from '../../src/auth/passkeys/registrations.js';
import { createSession } from '../../src/auth/sessions.js';
import { passkeyRegistrations, passkeys, uiSessions, webauthnChallenges } from '../../src/db/schema.js';
import { createMessage, requireMessage } from '../../src/domain/messages.js';
import { buildApp } from '../../src/http/app.js';
import { registerPasskey } from '../passkey-session.js';
import { SoftAuthenticator } from '../soft-authenticator.js';
import { issueTestAccessToken, seedProject, TEST_PUBLIC_URL, testConfig, useTestDb } from '../helpers.js';

const db = useTestDb();
let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ config: testConfig({ publicUrl: TEST_PUBLIC_URL }), db });
});
afterAll(() => app.close());

const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload, headers: { origin: TEST_PUBLIC_URL, ...headers } });
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie'] ?? '').split(';')[0]!;
const me = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/api/auth/me', headers });
/** An address of its own for a test that fails on purpose: the per-address limits of one app outlive a test. */
const from = (n: number) => ({ 'x-forwarded-for': `203.0.113.${n}` });

async function register(name = 'Laptop') {
  const token = await createRegistration(db, 'link', new Date());
  const key = new SoftAuthenticator(TEST_PUBLIC_URL);
  const { options } = (await post('/auth/passkey/register/options', { token })).json();
  const res = await post('/auth/passkey/register/verify', { token, name, response: key.register(options) });
  expect(res.statusCode).toBe(200);
  return { key, token, cookie: cookieOf(res) };
}

async function signIn(key: SoftAuthenticator, headers: Record<string, string> = {}, opts: Parameters<SoftAuthenticator['login']>[1] = {}) {
  const { options } = (await post('/auth/passkey/login/options', {}, headers)).json();
  return post('/auth/passkey/login/verify', { response: key.login(options, opts) }, headers);
}

describe('passkey registration', () => {
  it('stores the passkey, uses up the link and signs in', async () => {
    const { cookie, token } = await register('Laptop');
    const [p] = await db.select().from(passkeys);
    expect(p).toMatchObject({ name: 'Laptop', counter: 0, transports: ['internal'] });
    const [reg] = await db.select().from(passkeyRegistrations);
    expect(reg!.usedAt).not.toBeNull();
    expect((await post('/auth/passkey/register/options', { token }, from(1))).json()).toMatchObject({ error: 'link_invalid' });
    expect((await me({ cookie })).json()).toEqual({ via: 'session', fresh: true, passkeys: 1, publicUrl: TEST_PUBLIC_URL });
  });

  it('names the passkey after the device when no name is given', async () => {
    const token = await createRegistration(db, 'link', new Date());
    const key = new SoftAuthenticator(TEST_PUBLIC_URL);
    const ua = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36' };
    const { options } = (await post('/auth/passkey/register/options', { token }, ua)).json();
    expect((await post('/auth/passkey/register/verify', { token, name: '  ', response: key.register(options) }, ua)).statusCode).toBe(200);
    expect((await db.select().from(passkeys))[0]!.name).toBe('Chrome on Windows');
  });

  it('refuses an expired link, a response for another origin and a request from another site', async () => {
    const expired = await createRegistration(db, 'link', new Date(Date.now() - 16 * 60_000));
    expect((await post('/auth/passkey/register/options', { token: expired }, from(2))).statusCode).toBe(400);
    const token = await createRegistration(db, 'link', new Date());
    expect((await post('/auth/passkey/register/options', { token }, { origin: 'https://evil.example' })).statusCode).toBe(403);
    const key = new SoftAuthenticator(TEST_PUBLIC_URL);
    const { options } = (await post('/auth/passkey/register/options', { token })).json();
    const res = await post('/auth/passkey/register/verify', { token, name: 'x', response: key.register(options, { origin: 'https://evil.example' }) });
    expect(res.statusCode).toBe(400);
    expect(await db.select().from(passkeys)).toHaveLength(0);
  });

  it('refuses a passkey that did not verify the user', async () => {
    const token = await createRegistration(db, 'link', new Date());
    const key = new SoftAuthenticator(TEST_PUBLIC_URL);
    const { options } = (await post('/auth/passkey/register/options', { token })).json();
    const res = await post('/auth/passkey/register/verify', { token, name: 'x', response: key.register(options, { uv: false }) });
    expect(res.json()).toMatchObject({ error: 'passkey_rejected' });
    expect(await db.select().from(passkeys)).toHaveLength(0);
    expect((await db.select().from(passkeyRegistrations))[0]!.usedAt).toBeNull();
  });

  it('refuses a challenge issued for another registration link', async () => {
    // One of each kind: a second permission of the same kind would end the first.
    const { session, token: value } = await createSession(db, { userAgent: 'test', now: new Date() });
    const first = await createRegistration(db, 'link', new Date());
    const second = await createRegistration(db, 'add', new Date(), session.id);
    const key = new SoftAuthenticator(TEST_PUBLIC_URL);
    const { options } = (await post('/auth/passkey/register/options', { token: first })).json();
    const res = await post(
      '/auth/passkey/register/verify', { token: second, name: 'x', response: key.register(options) }, { cookie: `tabula_session=${value}` },
    );
    expect(res.json()).toMatchObject({ error: 'passkey_rejected' });
    expect(await db.select().from(passkeys)).toHaveLength(0);
    expect((await db.select().from(passkeyRegistrations)).map((r) => r.usedAt)).toEqual([null, null]);
  });

  it('stops an address after ten unknown links for a minute; a valid link does not count', async () => {
    const token = await createRegistration(db, 'link', new Date());
    const address = { 'x-forwarded-for': '203.0.113.60' };
    for (let i = 0; i < 12; i++) expect((await post('/auth/passkey/register/options', { token }, address)).statusCode).toBe(200);
    for (let i = 0; i < 10; i++) expect((await post('/auth/passkey/register/options', { token: `unknown-${i}` }, address)).statusCode).toBe(400);
    const limited = await post('/auth/passkey/register/options', { token }, address);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
    const response = { id: 'x', rawId: 'x', type: 'public-key', response: {} };
    expect((await post('/auth/passkey/register/verify', { token, name: 'x', response }, address)).statusCode).toBe(429);
    expect((await post('/auth/passkey/register/options', { token }, { 'x-forwarded-for': '203.0.113.61' })).statusCode).toBe(200);
  });
});

describe('passkey sign-in', () => {
  it('starts a session and moves the counter', async () => {
    const { key } = await register();
    const res = await signIn(key);
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toMatch(/^tabula_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Strict$/);
    expect((await db.select().from(passkeys))[0]).toMatchObject({ counter: 1, lastUsedAt: expect.any(Date) });
    expect((await me({ cookie: cookieOf(res) })).json()).toMatchObject({ via: 'session', fresh: true });
  });

  it('refuses a replay, a challenge it did not issue, another origin, a counter that went back and an unknown key', async () => {
    const { key } = await register();
    const at = from(3);
    const { options } = (await post('/auth/passkey/login/options', {}, at)).json();
    // An authenticator without a counter: only the used challenge can refuse the replay.
    const response = key.login(options, { counter: 0 });
    expect((await post('/auth/passkey/login/verify', { response }, at)).statusCode).toBe(200);
    const replay = await post('/auth/passkey/login/verify', { response }, at);
    expect(replay.statusCode).toBe(400);
    expect(replay.json()).toMatchObject({ error: 'passkey_rejected' });
    const forged = { challenge: Buffer.from('not issued by the server').toString('base64url') } as PublicKeyCredentialRequestOptionsJSON;
    expect((await post('/auth/passkey/login/verify', { response: key.login(forged) }, at)).statusCode).toBe(400);
    expect((await signIn(key, at, { origin: 'https://evil.example' })).statusCode).toBe(400);
    expect((await signIn(key, at, { counter: 5 })).statusCode).toBe(200);
    expect((await signIn(key, at, { counter: 3 })).statusCode).toBe(400);
    expect((await signIn(key, at, { counter: 5 })).statusCode).toBe(400);
    expect((await db.select().from(passkeys))[0]!.counter).toBe(5);
    expect((await signIn(new SoftAuthenticator(TEST_PUBLIC_URL), at)).json()).toMatchObject({ error: 'passkey_rejected' });
    expect((await post('/auth/passkey/login/options', {}, { origin: 'https://evil.example' })).statusCode).toBe(403);
  });

  it('refuses a passkey that did not verify the user', async () => {
    const { key } = await register();
    expect((await signIn(key, from(4), { uv: false })).json()).toMatchObject({ error: 'passkey_rejected' });
    expect((await db.select().from(passkeys))[0]).toMatchObject({ counter: 0, lastUsedAt: null });
  });

  it('refuses a signature of another key under the id of a registered passkey', async () => {
    const { key } = await register();
    await db.delete(uiSessions);
    const { options } = (await post('/auth/passkey/login/options', {}, from(8))).json();
    const id = key.credentialId.toString('base64url');
    const response = { ...new SoftAuthenticator(TEST_PUBLIC_URL).login(options), id, rawId: id };
    const res = await post('/auth/passkey/login/verify', { response }, from(8));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'passkey_rejected' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await db.select().from(uiSessions)).toHaveLength(0);
    expect((await db.select().from(passkeys))[0]).toMatchObject({ credentialId: id, counter: 0, lastUsedAt: null });
  });

  it('confirms an open session instead of starting another one', async () => {
    const { key, cookie } = await register();
    await db.update(uiSessions).set({ verifiedAt: new Date(Date.now() - 3600_000) });
    expect((await me({ cookie })).json()).toMatchObject({ fresh: false });
    const res = await signIn(key, { cookie });
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await db.select().from(uiSessions)).toHaveLength(1);
    expect((await me({ cookie })).json()).toMatchObject({ fresh: true });
  });

  it('sends the cookie again when a sign-in renewed the open session', async () => {
    const { key, cookie } = await register();
    await db.update(uiSessions).set({ lastUsedAt: new Date(Date.now() - 2 * 3600_000) });
    const res = await signIn(key, { cookie, ...from(7) });
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toBe(`${cookie}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict`);
  });

  it('stops an address after ten failures for a minute', async () => {
    const stranger = new SoftAuthenticator(TEST_PUBLIC_URL);
    const address = { 'x-forwarded-for': '203.0.113.50' };
    for (let i = 0; i < 10; i++) expect((await signIn(stranger, address)).statusCode).toBe(400);
    expect((await signIn(stranger, address)).statusCode).toBe(429);
    expect((await signIn(stranger, { 'x-forwarded-for': '203.0.113.51' })).statusCode).toBe(400);
  });

  it('gives an address 30 sign-in challenges a minute; another address is not affected', async () => {
    for (let i = 0; i < 30; i++) expect((await post('/auth/passkey/login/options', {}, from(90))).statusCode).toBe(200);
    const refused = await post('/auth/passkey/login/options', {}, from(90));
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('60');
    expect(refused.json()).toEqual({ error: 'too_many_requests', message: 'too many passkey attempts from this address; wait a minute' });
    expect((await post('/auth/passkey/login/options', {}, from(91))).statusCode).toBe(200);
  });
});

describe('adding a passkey', () => {
  type Headers = Record<string, string>;
  type Options = PublicKeyCredentialRequestOptionsJSON;
  const addOptions = async (headers: Headers): Promise<Options> => {
    const res = await post('/auth/passkey/add/options', {}, headers);
    expect(res.statusCode).toBe(200);
    return res.json().options;
  };
  const addPermissions = async () => (await db.select().from(passkeyRegistrations)).filter((r) => r.kind === 'add');
  /** The permission to register a passkey, signed by `key` in the session of the cookie. */
  const permission = async (key: SoftAuthenticator, headers: Headers): Promise<string> => {
    const res = await post('/auth/passkey/add/verify', { response: key.login(await addOptions(headers)) }, headers);
    expect(res.statusCode).toBe(200);
    return res.json().token;
  };
  const otherSession = async (): Promise<string> =>
    `tabula_session=${(await createSession(db, { userAgent: 'other', now: new Date() })).token}`;
  const LINK_INVALID = { error: 'link_invalid', message: 'this registration link is invalid, used or expired; ask for a new one' };
  /** A request waiting for approval, and the options to sign for approving it. */
  const approvalOptions = async (headers: Headers): Promise<{ id: string; options: Options }> => {
    await seedProject(db, 'alpha');
    await seedProject(db, 'beta');
    const { id } = await createMessage(db, { to: 'beta', from: 'alpha', type: 'request', title: 'Open a port', body: 'Text' }, { source: 'agent', label: 'test' });
    const res = await post(`/api/messages/${id}/approval/options`, { expected_version: 1 }, headers);
    expect(res.statusCode).toBe(200);
    return { id, options: res.json().options };
  };

  it('gives the permission only for a signature made for adding, by an existing passkey', async () => {
    const { key, cookie } = await registerPasskey(app, db);
    // An authenticator without a counter: only the used challenge can refuse the replay below.
    const response = key.login(await addOptions({ cookie }), { counter: 0 });
    const res = await post('/auth/passkey/add/verify', { response }, { cookie });
    expect(res.statusCode).toBe(200);
    const second = new SoftAuthenticator(TEST_PUBLIC_URL);
    const { token } = res.json();
    const reg = (await post('/auth/passkey/register/options', { token }, { cookie })).json();
    expect((await post('/auth/passkey/register/verify', { token, name: 'Phone', response: second.register(reg.options) }, { cookie })).statusCode).toBe(200);
    expect(await db.select().from(passkeys)).toHaveLength(2);
    const replay = await post('/auth/passkey/add/verify', { response }, { cookie });
    expect(replay.statusCode).toBe(400);
    expect(replay.json()).toMatchObject({ error: 'passkey_rejected' });
    expect(await addPermissions()).toHaveLength(1);
  });

  const strangers: [string, number, (cookie: string) => Promise<Headers>][] = [
    ['without a session', 20, async () => ({})],
    ['in another session', 21, async () => ({ cookie: await otherSession() })],
    ['after signing out', 22, async (cookie) => {
      const res = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, origin: TEST_PUBLIC_URL } });
      expect(res.statusCode).toBe(204);
      return { cookie };
    }],
    ['once its session expired', 23, async (cookie) => {
      await db.update(uiSessions).set({ expiresAt: new Date(Date.now() - 1000) });
      return { cookie };
    }],
  ];
  it.each(strangers)('gives a permission that is an invalid link %s', async (_name, n, become) => {
    const { key, cookie } = await registerPasskey(app, db);
    const token = await permission(key, { cookie, ...from(n) });
    const { options } = (await post('/auth/passkey/register/options', { token }, { cookie, ...from(n) })).json();
    const response = new SoftAuthenticator(TEST_PUBLIC_URL).register(options);
    const headers = { ...from(n), ...(await become(cookie)) };
    const answers = [
      await post('/auth/passkey/register/options', { token }, headers),
      await post('/auth/passkey/register/verify', { token, name: 'Mine', response }, headers),
    ];
    for (const res of answers) {
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual(LINK_INVALID);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(await db.select().from(passkeys)).toHaveLength(1);
  });

  it('counts a permission of another session as a failed link, so it cannot be tried without limit', async () => {
    const { key, cookie } = await registerPasskey(app, db);
    const token = await permission(key, { cookie, ...from(24) });
    for (let i = 0; i < 10; i++) expect((await post('/auth/passkey/register/options', { token }, from(24))).statusCode).toBe(400);
    expect((await post('/auth/passkey/register/options', { token }, from(24))).statusCode).toBe(429);
    expect((await post('/auth/passkey/register/options', { token }, { cookie, ...from(25) })).statusCode).toBe(200);
  });

  it('ends the older permission with a new one', async () => {
    const { key, cookie } = await registerPasskey(app, db);
    const headers = { cookie, ...from(26) };
    const first = await permission(key, headers);
    const second = await permission(key, headers);
    expect((await post('/auth/passkey/register/options', { token: first }, headers)).json()).toEqual(LINK_INVALID);
    expect((await post('/auth/passkey/register/options', { token: second }, headers)).statusCode).toBe(200);
  });

  it('takes a session of any age and does not refresh it', async () => {
    const { key, cookie } = await registerPasskey(app, db);
    await db.update(uiSessions).set({ verifiedAt: new Date(Date.now() - 3600_000) });
    const before = await db.select().from(uiSessions);
    const options = await addOptions({ cookie });
    expect(options).toMatchObject({ userVerification: 'required' });
    expect(options.allowCredentials ?? []).toEqual([]);
    const res = await post('/auth/passkey/add/verify', { response: key.login(options) }, { cookie });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ token: expect.any(String) });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await db.select().from(uiSessions)).toEqual(before);
    expect((await db.select().from(passkeys))[0]).toMatchObject({ counter: 1, lastUsedAt: expect.any(Date) });
    expect(await addPermissions()).toHaveLength(1);
  });

  const rejected: [string, number, (key: SoftAuthenticator, headers: Headers) => Promise<object>][] = [
    // The missing or different binding refuses the first two as well; auth-store.test.ts proves the purpose check on its own.
    ['for sign-in', 10, async (key, headers) => key.login((await post('/auth/passkey/login/options', {}, headers)).json().options)],
    ['for an approval', 11, async (key, headers) => key.login((await approvalOptions(headers)).options)],
    ['for another session', 12, async (key, headers) => key.login(await addOptions({ ...headers, cookie: await otherSession() }))],
    ['of an expired challenge', 13, async (key, headers) => {
      const options = await addOptions(headers);
      await db.update(webauthnChallenges).set({ expiresAt: new Date(Date.now() - 1000) });
      return key.login(options);
    }],
    ['of an unknown key', 14, async (_key, headers) => new SoftAuthenticator(TEST_PUBLIC_URL).login(await addOptions(headers))],
    ['of another key under the id of the registered passkey', 15, async (key, headers) => {
      const id = key.credentialId.toString('base64url');
      return { ...new SoftAuthenticator(TEST_PUBLIC_URL).login(await addOptions(headers)), id, rawId: id };
    }],
    ['without user verification', 27, async (key, headers) => key.login(await addOptions(headers), { uv: false })],
    ['from another origin', 28, async (key, headers) => key.login(await addOptions(headers), { origin: 'https://evil.example' })],
    ['with a counter that went back', 29, async (key, headers) => {
      await db.update(passkeys).set({ counter: 5 });
      return key.login(await addOptions(headers), { counter: 3 });
    }],
    ['of a passkey deleted meanwhile', 30, async (key, headers) => {
      const options = await addOptions(headers);
      await db.delete(passkeys);
      return key.login(options);
    }],
  ];
  it.each(rejected)('refuses a signature %s', async (_name, n, sign) => {
    const { key, cookie } = await registerPasskey(app, db);
    const headers = { cookie, ...from(n) };
    const response = await sign(key, headers);
    const before = await db.select().from(passkeys);
    const res = await post('/auth/passkey/add/verify', { response }, headers);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'passkey_rejected' });
    expect(await addPermissions()).toEqual([]);
    expect(await db.select().from(passkeys)).toEqual(before);
  });

  it('refuses a signature once its session is gone', async () => {
    const { key, cookie } = await registerPasskey(app, db);
    const headers = { cookie, ...from(31) };
    const response = key.login(await addOptions(headers));
    await db.delete(uiSessions);
    const res = await post('/auth/passkey/add/verify', { response }, headers);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized', message: 'sign in again' });
    expect(await addPermissions()).toEqual([]);
  });

  it('refuses it too when the session ends right before the permission is stored', async () => {
    const { key, cookie } = await registerPasskey(app, db);
    const headers = { origin: TEST_PUBLIC_URL, cookie, ...from(32) };
    // The permission is the only thing this request stores in a transaction.
    const signedOut = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return async (...args: Parameters<typeof db.transaction>) => {
            await db.delete(uiSessions);
            return db.transaction(...args);
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const racing = await buildApp({ config: testConfig({ publicUrl: TEST_PUBLIC_URL }), db: signedOut });
    try {
      const response = key.login(await addOptions(headers));
      const res = await racing.inject({ method: 'POST', url: '/auth/passkey/add/verify', payload: { response }, headers });
      expect(await db.select().from(uiSessions)).toEqual([]);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'unauthorized', message: 'sign in again' });
      expect(await addPermissions()).toEqual([]);
    } finally {
      await racing.close();
    }
  });

  it('refuses a request without a session or from another site, even with a valid signature', async () => {
    const { key, cookie } = await registerPasskey(app, db);
    const response = key.login(await addOptions({ cookie, ...from(16) }));
    const api = await issueTestAccessToken(db, { resource: 'api' });
    const signInAgain = { error: 'unauthorized', message: 'sign in again' };
    const cases: [Headers, number, object][] = [
      [{}, 401, signInAgain],
      [{ authorization: `Bearer ${api.value}` }, 401, signInAgain],
      [{ cookie, origin: 'https://evil.example' }, 403, { error: 'forbidden', message: 'cross-origin request refused' }],
    ];
    for (const [headers, status, answer] of cases) {
      for (const [url, payload] of [['/auth/passkey/add/options', {}], ['/auth/passkey/add/verify', { response }]] as const) {
        const res = await post(url, payload, { ...from(16), ...headers });
        expect(res.statusCode, url).toBe(status);
        expect(res.json()).toEqual(answer);
      }
    }
    expect(await addPermissions()).toEqual([]);
  });

  it('gives a challenge that neither signs in nor approves', async () => {
    const { key, cookie } = await registerPasskey(app, db);
    const headers = { cookie, ...from(17) };
    const signIn = await post('/auth/passkey/login/verify', { response: key.login(await addOptions(headers)) }, from(17));
    expect(signIn.statusCode).toBe(400);
    expect(signIn.json()).toMatchObject({ error: 'passkey_rejected' });
    expect(signIn.headers['set-cookie']).toBeUndefined();
    expect(await db.select().from(uiSessions)).toHaveLength(1);
    const { id } = await approvalOptions(headers);
    const approval = await post(`/api/messages/${id}/approval`, { expected_version: 1, response: key.login(await addOptions(headers)) }, headers);
    expect(approval.statusCode).toBe(400);
    expect(approval.json()).toMatchObject({ error: 'passkey_rejected' });
    expect((await requireMessage(db, id)).status).toBe('new');
  });

  it('shares the limits of the sign-in', async () => {
    const { key, cookie } = await registerPasskey(app, db);
    const response = key.login(await addOptions({ cookie, ...from(18) }));
    for (let i = 0; i < 29; i++) expect((await post('/auth/passkey/login/options', {}, from(18))).statusCode).toBe(200);
    const stranger = new SoftAuthenticator(TEST_PUBLIC_URL);
    for (let i = 0; i < 10; i++) expect((await signIn(stranger, from(19))).statusCode).toBe(400);
    const refused = [
      [await post('/auth/passkey/add/options', {}, { cookie, ...from(18) }), 'too many passkey attempts from this address; wait a minute'],
      [await post('/auth/passkey/add/verify', { response }, { cookie, ...from(19) }), 'too many failed passkey attempts from this address; wait a minute'],
    ] as const;
    for (const [res, message] of refused) {
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBe('60');
      expect(res.json()).toEqual({ error: 'too_many_requests', message });
    }
    expect(await addPermissions()).toEqual([]);
  });
});

describe('/api/auth', () => {
  it('signs out: the session is deleted and the cookie cleared', async () => {
    const { cookie } = await register();
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, origin: TEST_PUBLIC_URL } });
    expect(res.statusCode).toBe(204);
    expect(res.headers['set-cookie']).toBe('tabula_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict');
    expect(await db.select().from(uiSessions)).toHaveLength(0);
    expect((await me({ cookie })).statusCode).toBe(401);
  });

  it('signs out a session due for renewal: the one cookie sent clears it', async () => {
    const { cookie } = await register();
    await db.update(uiSessions).set({ lastUsedAt: new Date(Date.now() - 2 * 3600_000) });
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, origin: TEST_PUBLIC_URL } });
    expect(res.statusCode).toBe(204);
    const sent = [res.headers['set-cookie'] ?? []].flat();
    expect(sent.filter((c) => c.startsWith('tabula_session='))).toEqual(['tabula_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict']);
    expect(await db.select().from(uiSessions)).toHaveLength(0);
  });

  it('refuses an app connection', async () => {
    const api = await issueTestAccessToken(db, { resource: 'api' });
    expect((await me({ authorization: `Bearer ${api.value}` })).statusCode).toBe(403);
  });
});

describe('a failing database', () => {
  it('is a server error during a ceremony, not a refused passkey', async () => {
    // Every delete fails, so no challenge can be used up; everything else reaches the real database.
    const broken = new Proxy(db, {
      get(target, prop) {
        if (prop === 'delete') return () => { throw new Error('database unavailable'); };
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const lines: string[] = [];
    const brokenApp = await buildApp({ config: testConfig({ publicUrl: TEST_PUBLIC_URL }), db: broken, logStream: { write: (l) => lines.push(l) } });
    const call = (url: string, payload: object) => brokenApp.inject({ method: 'POST', url, payload, headers: { origin: TEST_PUBLIC_URL, ...from(5) } });
    try {
      const { key } = await register();
      const login = (await call('/auth/passkey/login/options', {})).json();
      expect((await call('/auth/passkey/login/verify', { response: key.login(login.options) })).json()).toEqual({ error: 'internal', message: 'internal error' });
      const token = await createRegistration(db, 'link', new Date());
      const reg = (await call('/auth/passkey/register/options', { token })).json();
      const res = await call('/auth/passkey/register/verify', { token, name: 'x', response: new SoftAuthenticator(TEST_PUBLIC_URL).register(reg.options) });
      expect(res.statusCode).toBe(500);
      expect(lines.filter((l) => l.includes('database unavailable'))).toHaveLength(2);
    } finally {
      await brokenApp.close();
    }
  });
});
