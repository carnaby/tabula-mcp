import { sql } from 'drizzle-orm';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { authenticateMessageToken, createMessageToken, listMessageTokens, revokeMessageToken } from '../../src/domain/message-tokens.js';
import { approveMessage, createMessage, getMessage, listMessageEvents, type Message, updateMessage } from '../../src/domain/messages.js';
import { buildApp } from '../../src/http/app.js';
import { seedProject, TEST_PUBLIC_URL, TEST_TOKEN, testConfig, useTestDb, useTestTokens } from '../helpers.js';
import { signedInCookie } from '../oauth-flow.js';

const db = useTestDb();
useTestTokens(db);
const logs: string[] = [];
let app: FastifyInstance;
let token: string;
let tokenId: string;
let message: Message;

beforeAll(async () => {
  // The suite runs at warn, where a request writes nothing; the log test needs the request lines.
  const prevLevel = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = 'info';
  app = await buildApp({ config: testConfig(), db, logStream: { write: (m) => void logs.push(m) } });
  process.env.LOG_LEVEL = prevLevel;
});
afterAll(() => app.close());

const send = (to = 'beta', from = 'alpha') =>
  createMessage(db, { to, from, type: 'request', title: 'Open a port', body: 'SECRET-BODY', relatedTo: undefined }, { source: 'agent', label: 'test' });

beforeEach(async () => {
  await seedProject(db, 'alpha');
  await seedProject(db, 'beta');
  const created = await createMessageToken(db, { projects: ['beta'], name: 'reader' });
  token = created.value;
  tokenId = created.token.id;
  message = await send();
});

const call = (method: 'GET' | 'PATCH' | 'POST' | 'DELETE' | 'PUT', url: string, payload?: object, bearer = token) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${bearer}` }, ...(payload && { payload }) });
const base = '/inbox-api/v1/messages';

describe('narrow token issuing', () => {
  it('has the agreed format and stores only a hash', async () => {
    expect(token).toMatch(/^tabula_inbox_[A-Za-z0-9_-]{43}$/);
    const rows = await db.execute<{ row: string }>(sql`SELECT message_tokens::text AS row FROM message_tokens`);
    expect([...rows].map((r) => r.row).join()).not.toContain(token);
    expect([...rows].map((r) => r.row).join()).not.toContain(token.slice('tabula_inbox_'.length));
  });

  it('refuses a bad name, an unknown project and global', async () => {
    await expect(createMessageToken(db, { projects: ['beta'], name: 'Bad Name' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(createMessageToken(db, { projects: ['nope'], name: 'x' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(createMessageToken(db, { projects: ['global'], name: 'x' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(createMessageToken(db, { projects: [`a${String.fromCharCode(0)}b`], name: 'x' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('creates one active token when several with the same name are created at once', async () => {
    // Open the pool's connections first; otherwise the creations wait for new connections one by one and never overlap.
    await Promise.all(Array.from({ length: 8 }, () => db.execute(sql`SELECT pg_sleep(0.05)`)));
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => createMessageToken(db, { projects: ['alpha'], name: 'racer' })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason)).toEqual(
      Array.from({ length: 7 }, () => expect.objectContaining({ code: 'conflict' })),
    );
    expect((await listMessageTokens(db)).filter((t) => t.projects.includes('alpha') && t.name === 'racer' && !t.revoked_at)).toHaveLength(1);
  });

  it('never writes the token to the log', async () => {
    logs.length = 0;
    await call('GET', base);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join()).not.toContain(token);
  });

  it('masks a token sent by mistake in the URL', async () => {
    logs.length = 0;
    const res = await app.inject({ method: 'GET', url: `${base}?token=${token}` });
    expect(res.statusCode).toBe(401);
    expect(logs.join()).toContain('token=tabula_inbox_***');
    expect(logs.join()).not.toContain(token.slice('tabula_inbox_'.length));
  });

  it('records when the token was last used', async () => {
    expect((await listMessageTokens(db))[0]!.last_used_at).toBeNull();
    await call('GET', base);
    expect((await listMessageTokens(db))[0]!.last_used_at).toEqual(expect.any(String));
  });
});

describe('last use of the token', () => {
  /** The database with a count of the UPDATE statements started through it. */
  const counting = () => {
    const seen = { updates: 0 };
    const proxy = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'update') seen.updates += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    return { seen, proxy };
  };

  it('writes only when the recorded time is older than the step', async () => {
    const { seen, proxy } = counting();
    const t0 = new Date('2030-01-01T00:00:00Z');
    await authenticateMessageToken(proxy, token, t0);
    expect(seen.updates).toBe(1);
    await authenticateMessageToken(proxy, token, new Date(t0.getTime() + 60_000));
    expect(seen.updates).toBe(1);
    expect((await listMessageTokens(db))[0]!.last_used_at).toBe(t0.toISOString());
    await authenticateMessageToken(proxy, token, new Date(t0.getTime() + 6 * 60_000));
    expect(seen.updates).toBe(2);
  });
});

describe('what the narrow token opens', () => {
  it('lists open messages of its project with the agreed fields and no text', async () => {
    await send('alpha', 'beta');
    const res = await call('GET', base);
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.items.map((m: { id: string }) => m.id)).toEqual([message.id]);
    expect(Object.keys(b.items[0]).sort()).toEqual([
      'created_at', 'from', 'id', 'ref', 'related_to', 'status', 'title', 'to', 'type', 'updated_at', 'version', 'waiting_on',
    ]);
    expect(res.body).not.toContain('SECRET-BODY');
    expect(b.truncated).toBe(false);
    expect(Date.parse(b.next_since)).not.toBeNaN();
  });

  it('shows the app connection of a message of the author as via, and no sender description', async () => {
    const own = await createMessage(db, { to: 'beta', from: null, type: 'request', title: 'Renew it', body: 'By Friday.' }, { source: 'human', label: 'klara' });
    const item = (await call('GET', base)).json().items.find((m: { id: string }) => m.id === own.id);
    expect(item).toMatchObject({ from: 'author', via: 'klara' });
    expect(item).not.toHaveProperty('sender');
    expect((await call('GET', `${base}/${own.id}`)).json()).toMatchObject({ from: 'author', via: 'klara' });
  });

  it('returns a cursor next to next_since and pages with it', async () => {
    const first = (await call('GET', base)).json();
    expect(JSON.parse(Buffer.from(first.next_cursor, 'base64url').toString())).toEqual({ t: expect.stringMatching(/\.\d{6}Z$/) });
    // Within the overlap the message comes back.
    expect((await call('GET', `${base}?cursor=${first.next_cursor}`)).json().items.map((m: { id: string }) => m.id)).toEqual([message.id]);
    // 201 more, all within one millisecond in 2030: two pages, nothing twice.
    await db.execute(sql`INSERT INTO messages (to_project, from_project, type, title, body, source, created_by, updated_at)
      SELECT 'beta', 'alpha', 'request', 'M' || n, 'Text', 'agent', 'test', timestamptz '2030-01-01 00:00:00+00' + n * interval '1 microsecond'
      FROM generate_series(1, 201) n`);
    const page1 = (await call('GET', `${base}?since=2030-01-01T00:00:00Z`)).json();
    expect(page1).toMatchObject({ truncated: true, next_since: expect.any(String) });
    expect(page1.items).toHaveLength(200);
    const page2 = (await call('GET', `${base}?cursor=${page1.next_cursor}`)).json();
    expect(page2.truncated).toBe(false);
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0].title).toBe('M201');
  });

  it('answers 400 for a cursor together with since, and for a bad cursor', async () => {
    const { next_cursor: cursor } = (await call('GET', base)).json();
    expect((await call('GET', `${base}?cursor=${cursor}&since=2030-01-01T00:00:00Z`)).statusCode).toBe(400);
    const encode = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    for (const bad of [
      'garbage', '', encode('x'), encode({}), encode({ t: 'yesterday' }), encode({ t: '2030-01-01T00:00:00.000000Z', extra: 1 }),
      encode({ t: '2030-01-01T00:00:00.000000Z', id: 'nope' }), encode({ t: '1999-12-31T23:59:59.000000Z' }),
      encode({ t: '2100-01-01T00:00:00.000000Z' }), encode({ t: '2030-02-31T00:00:00.000000Z' }), encode({ t: '2030-01-01T00:00:00Z' }),
      encode({ t: '2030-01-01T00:00:00.000000Z', a: 'x' }), encode({ t: '2030-01-01T00:00:00.000000Z', a: '2100-01-01T00:00:00.000000Z' }),
    ]) {
      expect((await call('GET', `${base}?cursor=${bad}`)).statusCode, bad).toBe(400);
    }
    const ok = encode({ t: '2030-01-01T00:00:00.123456Z', id: '00000000-0000-4000-8000-000000000000', a: '2029-12-31T23:59:55.000000Z' });
    expect((await call('GET', `${base}?cursor=${ok}`)).statusCode).toBe(200);
  });

  it('filters by time', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    expect((await call('GET', `${base}?since=${encodeURIComponent(future)}`)).json().items).toEqual([]);
  });

  it('reads the detail, also of a closed message', async () => {
    const closed = await updateMessage(db, message.id, { expectedVersion: 1, status: 'done' }, { source: 'human', label: 'human', access: 'full' });
    const res = await call('GET', `${base}/${closed.id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ body: 'SECRET-BODY', status: 'done', events: [{ version: 1 }, { version: 2 }] });
  });

  it('replies and sets in_progress or waiting, recorded under the token name', async () => {
    const res = await call('PATCH', `${base}/${message.id}`, { expected_version: 1, reply: 'Checking', status: 'in_progress' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'in_progress', version: 2 });
    const waiting = await call('PATCH', `${base}/${message.id}`, { expected_version: 2, status: 'waiting', waiting_on: 'author' });
    expect(waiting.json()).toMatchObject({ status: 'waiting', waiting_on: 'author', version: 3 });
    expect((await listMessageEvents(db, message.id))[1]).toMatchObject({ actor: 'token:reader', source: 'agent', reply: 'Checking' });
  });

  it('cannot approve', async () => {
    const res = await call('PATCH', `${base}/${message.id}`, { expected_version: 1, status: 'approved' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ message: 'only the author approves, in the web UI with a passkey' });
    expect(await getMessage(db, message.id)).toMatchObject({ status: 'new', version: 1 });
  });

  it('reads an approval in the detail, without the credential id', async () => {
    await approveMessage(db, message.id, { expectedVersion: 1, reply: 'Go', passkey: { name: 'Phone', credentialId: 'cred-1' } });
    const res = await call('GET', `${base}/${message.id}`);
    expect(res.json()).toMatchObject({ status: 'approved', approval: { version: 1, by: 'author', passkey: 'Phone', note: 'Go' } });
    expect(res.body).not.toContain('cred-1');
  });

  describe('on an approved message', () => {
    const url = () => `${base}/${message.id}`;
    beforeEach(async () => {
      await approveMessage(db, message.id, { expectedVersion: 1, reply: 'Go', passkey: { name: 'Phone', credentialId: 'cred-1' } });
    });

    it('lists it in the feed as approved', async () => {
      expect((await call('GET', base)).json().items).toMatchObject([{ id: message.id, status: 'approved', waiting_on: null, version: 2 }]);
    });

    it('takes the work on, and the approval stays in force', async () => {
      const given = (await call('GET', url())).json().approval;
      const res = await call('PATCH', url(), { expected_version: 2, status: 'in_progress' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'in_progress', version: 3 });
      expect(given).toMatchObject({ version: 1, note: 'Go' });
      expect((await call('GET', url())).json()).toMatchObject({ status: 'in_progress', approval: given });
    });

    it('withdraws the approval with a reply without a status, and then cannot start with the old version', async () => {
      const res = await call('PATCH', url(), { expected_version: 2, reply: 'One question' });
      expect(res.json()).toMatchObject({ status: 'waiting', waiting_on: 'author', version: 3 });
      expect((await call('GET', url())).json().approval).toBeNull();
      expect((await call('PATCH', url(), { expected_version: 2, status: 'in_progress' })).statusCode).toBe(403);
      expect(await getMessage(db, message.id)).toMatchObject({ status: 'waiting', version: 3 });
    });
  });

  it('answers a stale version with 409', async () => {
    await call('PATCH', `${base}/${message.id}`, { expected_version: 1, reply: 'One' });
    expect((await call('PATCH', `${base}/${message.id}`, { expected_version: 1, reply: 'Two' })).statusCode).toBe(409);
  });
});

describe('what the narrow token never opens', () => {
  it('hides messages of another project', async () => {
    const foreign = await send('alpha', 'beta');
    expect((await call('GET', `${base}/${foreign.id}`)).statusCode).toBe(404);
    expect((await call('PATCH', `${base}/${foreign.id}`, { expected_version: 1, reply: 'Hi' })).statusCode).toBe(404);
    expect((await getMessage(db, foreign.id))!.version).toBe(1);
  });

  it('does not wait for the lock on a message of another project', { timeout: 5000 }, async () => {
    const foreign = await send('alpha', 'beta');
    // Hold the row lock on a dedicated connection: a request that locks by id alone would block here.
    const locker = postgres(inject('databaseUrl'), { max: 1, onnotice: () => {} });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: ReturnType<typeof call> | undefined;
    try {
      await locker`BEGIN`;
      await locker`SELECT id FROM messages WHERE id = ${foreign.id} FOR UPDATE`;
      pending = call('PATCH', `${base}/${foreign.id}`, { expected_version: 1, reply: 'Hi' });
      // A blocked request must fail the test, not hang it: the lock is released in finally.
      const res = await Promise.race([pending, new Promise<'blocked'>((r) => { timer = setTimeout(() => r('blocked'), 2000); })]);
      expect(res === 'blocked' ? res : res.statusCode).toBe(404);
    } finally {
      clearTimeout(timer);
      await locker`ROLLBACK`;
      // A request that was blocked finishes now; wait for it so it cannot outlive the test.
      await pending?.catch(() => {});
      await locker.end();
    }
    expect((await getMessage(db, foreign.id))!.version).toBe(1);
  });

  it('answers a message of another project exactly like a message that does not exist', async () => {
    const foreign = await send('alpha', 'beta');
    const missing = '00000000-0000-4000-8000-000000000000';
    const answer = async (method: 'GET' | 'PATCH', id: string) => {
      const res = await call(method, `${base}/${id}`, method === 'PATCH' ? { expected_version: 1, reply: 'Hi' } : undefined);
      return { status: res.statusCode, body: res.body.replaceAll(id, '<id>') };
    };
    for (const method of ['GET', 'PATCH'] as const) {
      const a = await answer(method, foreign.id);
      expect(a.status, method).toBe(404);
      expect(a, method).toEqual(await answer(method, missing));
    }
  });

  it('answers 403 before 409: a stale version on a closed message or on a status change of a message waiting for the author', async () => {
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'done' }, { source: 'human', label: 'human', access: 'full' });
    expect((await call('PATCH', `${base}/${message.id}`, { expected_version: 1, reply: 'Late' })).statusCode).toBe(403);
    const waiting = await send();
    await updateMessage(db, waiting.id, { expectedVersion: 1, status: 'waiting', waitingOn: 'author' }, { source: 'human', label: 'human', access: 'full' });
    expect((await call('PATCH', `${base}/${waiting.id}`, { expected_version: 1, status: 'in_progress' })).statusCode).toBe(403);
    // A plain reply to the same message is not a 403 rule, so there the stale version is a 409.
    expect((await call('PATCH', `${base}/${waiting.id}`, { expected_version: 1, reply: 'More' })).statusCode).toBe(409);
  });

  it('answers 404, not 403, for a closed message of another project', async () => {
    const foreign = await send('alpha', 'beta');
    await updateMessage(db, foreign.id, { expectedVersion: 1, status: 'done' }, { source: 'human', label: 'human', access: 'full' });
    const res = await call('PATCH', `${base}/${foreign.id}`, { expected_version: 2, status: 'in_progress' });
    expect(res.statusCode).toBe(404);
    expect(await getMessage(db, foreign.id)).toMatchObject({ status: 'done', version: 2 });
  });

  it.each([
    ['done', { expected_version: 1, status: 'done' }],
    ['rejected', { expected_version: 1, status: 'rejected', reply: 'No' }],
    ['new', { expected_version: 1, status: 'new' }],
  ])('refuses status %s', async (_name, body) => {
    expect((await call('PATCH', `${base}/${message.id}`, body)).statusCode).toBe(403);
  });

  it('refuses reopening and replying to a closed message', async () => {
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'done' }, { source: 'human', label: 'human', access: 'full' });
    expect((await call('PATCH', `${base}/${message.id}`, { expected_version: 2, status: 'in_progress' })).statusCode).toBe(403);
    expect((await call('PATCH', `${base}/${message.id}`, { expected_version: 2, reply: 'Late' })).statusCode).toBe(403);
  });

  it.each([
    ['in_progress', { status: 'in_progress' }],
    ['waiting for the sender', { status: 'waiting', waiting_on: 'sender' }],
  ])('refuses to move a message waiting for the author to %s', async (_name, change) => {
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'waiting', waitingOn: 'author' }, { source: 'human', label: 'human', access: 'full' });
    expect((await call('PATCH', `${base}/${message.id}`, { expected_version: 2, ...change })).statusCode).toBe(403);
    expect(await getMessage(db, message.id)).toMatchObject({ status: 'waiting', waitingOn: 'author', version: 2 });
  });

  it('still replies to a message waiting for the author, which keeps waiting', async () => {
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'waiting', waitingOn: 'author' }, { source: 'human', label: 'human', access: 'full' });
    const res = await call('PATCH', `${base}/${message.id}`, { expected_version: 2, reply: 'One more detail' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'waiting', waiting_on: 'author', version: 3 });
  });

  it('has no way to create or delete', async () => {
    expect((await call('POST', base, { to: 'beta' })).statusCode).toBe(404);
    expect((await call('DELETE', `${base}/${message.id}`)).statusCode).toBe(404);
    expect(await getMessage(db, message.id)).toBeDefined();
  });

  it.each([
    ['POST', '/mcp'],
    ['GET', '/api/projects'],
    ['GET', '/api/reports'],
    ['GET', '/api/thoughts'],
    ['GET', '/api/memories'],
    ['GET', '/api/dashboard'],
    ['GET', '/api/resolve/tabula:abcd1234'],
  ] as const)('is refused on %s %s', async (method, url) => {
    expect((await call(method, url, method === 'POST' ? {} : undefined)).statusCode).toBe(401);
  });

  it.each([
    ['GET', '/api/message-tokens'],
    ['GET', '/app-api/v1/projects'],
  ] as const)('is refused on %s %s', async (method, url) => {
    expect((await call(method, url)).statusCode).toBe(401);
  });

  it('does not open the connector route', async () => {
    expect((await call('POST', `/mcp/${token}`, {})).statusCode).toBe(404);
  });
});

describe('a token for several projects', () => {
  let several: string;
  beforeEach(async () => {
    await seedProject(db, 'gamma');
    several = (await createMessageToken(db, { projects: ['beta', 'alpha', 'beta'], name: 'multi' })).value;
  });

  it('lists the messages of all its projects in one feed, oldest change first, and of no other', async () => {
    const toAlpha = await send('alpha', 'beta');
    await send('gamma', 'alpha');
    const feed = (await call('GET', base, undefined, several)).json();
    expect(feed.items.map((m: { id: string; to: string }) => [m.id, m.to])).toEqual([[message.id, 'beta'], [toAlpha.id, 'alpha']]);
  });

  it('pages over all its projects with one cursor', async () => {
    await db.execute(sql`INSERT INTO messages (to_project, from_project, type, title, body, source, created_by, updated_at)
      SELECT CASE WHEN n % 2 = 0 THEN 'alpha' ELSE 'beta' END, 'gamma', 'request', 'M' || n, 'Text', 'agent', 'test',
        timestamptz '2030-01-01 00:00:00+00' + n * interval '1 microsecond'
      FROM generate_series(1, 201) n`);
    const page1 = (await call('GET', `${base}?since=2030-01-01T00:00:00Z`, undefined, several)).json();
    const page2 = (await call('GET', `${base}?cursor=${page1.next_cursor}`, undefined, several)).json();
    expect(page1.truncated).toBe(true);
    expect(page2.truncated).toBe(false);
    const titles = [...page1.items, ...page2.items].map((m: { title: string }) => m.title);
    expect(titles).toEqual(Array.from({ length: 201 }, (_, i) => `M${i + 1}`));
  });

  it('reads and answers a message of each of its projects; one of another project does not exist', async () => {
    const toAlpha = await send('alpha', 'beta');
    const toGamma = await send('gamma', 'alpha');
    for (const m of [message, toAlpha]) {
      expect((await call('GET', `${base}/${m.id}`, undefined, several)).statusCode).toBe(200);
      expect((await call('PATCH', `${base}/${m.id}`, { expected_version: 1, reply: 'Seen' }, several)).statusCode).toBe(200);
    }
    const missing = await call('GET', `${base}/00000000-0000-4000-8000-000000000000`, undefined, several);
    const foreign = await call('GET', `${base}/${toGamma.id}`, undefined, several);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.body.replaceAll(toGamma.id, 'ID')).toBe(missing.body.replaceAll('00000000-0000-4000-8000-000000000000', 'ID'));
    expect((await call('PATCH', `${base}/${toGamma.id}`, { expected_version: 1, reply: 'Hi' }, several)).statusCode).toBe(404);
    expect(await getMessage(db, toGamma.id)).toMatchObject({ version: 1 });
  });

  it.each([
    ['done', { status: 'done', reply: 'x' }],
    ['approved', { status: 'approved' }],
    ['in_progress', { status: 'in_progress' }],
  ])('answers 404 to %s on a message of another project, whatever its state, also with the right to close', async (_name, change) => {
    const { value } = await createMessageToken(db, { projects: ['alpha', 'beta'], name: 'closing', canClose: true });
    const other = { source: 'agent', label: 'other-agent', access: 'full' } as const;
    const [fresh, taken, closed] = [await send('gamma', 'alpha'), await send('gamma', 'alpha'), await send('gamma', 'alpha')];
    await updateMessage(db, taken.id, { expectedVersion: 1, status: 'in_progress' }, other);
    await updateMessage(db, closed.id, { expectedVersion: 1, status: 'done' }, other);
    const answer = async (id: string) => {
      const res = await call('PATCH', `${base}/${id}`, { expected_version: 1, ...change }, value);
      return { code: res.statusCode, body: res.body.replaceAll(id, 'ID') };
    };
    const missing = await answer('00000000-0000-4000-8000-000000000000');
    expect(missing.code).toBe(404);
    for (const m of [fresh, taken, closed]) expect(await answer(m.id)).toEqual(missing);
  });

  it('does not wait for the lock on a message of another project', { timeout: 10_000 }, async () => {
    const foreign = await send('gamma', 'alpha');
    const locker = postgres(inject('databaseUrl'), { max: 1, onnotice: () => {} });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: ReturnType<typeof call> | undefined;
    try {
      await locker`BEGIN`;
      await locker`SELECT id FROM messages WHERE id = ${foreign.id} FOR UPDATE`;
      pending = call('PATCH', `${base}/${foreign.id}`, { expected_version: 1, reply: 'Hi' }, several);
      const blocked = new Promise<'blocked'>((resolve) => (timer = setTimeout(() => resolve('blocked'), 5000)));
      const res = await Promise.race([pending, blocked]);
      expect(res === 'blocked' ? res : res.statusCode).toBe(404);
    } finally {
      clearTimeout(timer);
      await locker`ROLLBACK`;
      await locker.end();
      await pending;
    }
  });

  it('answers a new message and hands it to the author in one change, and the approval names that version', async () => {
    const res = await call('PATCH', `${base}/${message.id}`, { expected_version: 1, reply: '  Findings\n', status: 'waiting', waiting_on: 'author' }, several);
    expect(res.json()).toMatchObject({ status: 'waiting', waiting_on: 'author', version: 2 });
    await approveMessage(db, message.id, { expectedVersion: 2, reply: null, passkey: { name: 'Phone', credentialId: 'cred-1' } });
    const detail = (await call('GET', `${base}/${message.id}`, undefined, several)).json();
    expect(detail.approval.version).toBe(res.json().version);
    expect(detail.events[1]).toMatchObject({ actor: 'token:multi', version: 2, reply: 'Findings' });
  });

  it('refuses no project, too many, and global or an unknown one among good ones, and issues nothing', async () => {
    const before = (await listMessageTokens(db)).length;
    const attempt = (projects: string[]) => createMessageToken(db, { projects, name: 'x' });
    await expect(attempt([])).rejects.toMatchObject({ code: 'bad_request' });
    await expect(attempt(Array.from({ length: 101 }, (_, i) => `p${i}`))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(attempt(['beta', 'global'])).rejects.toMatchObject({ code: 'bad_request' });
    await expect(attempt(['beta', 'nope'])).rejects.toMatchObject({ code: 'not_found' });
    expect(await listMessageTokens(db)).toHaveLength(before);
  });

  it('cannot share a name with an active token it has any project in common with', async () => {
    await expect(createMessageToken(db, { projects: ['gamma', 'beta'], name: 'reader' })).rejects.toMatchObject({
      code: 'conflict', message: expect.stringContaining('"beta" already has'),
    });
    await expect(createMessageToken(db, { projects: ['gamma', 'alpha'], name: 'reader' })).resolves.toBeDefined();
  });

  it('creates one active token when overlapping sets in opposite orders are created at once', async () => {
    await Promise.all(Array.from({ length: 8 }, () => db.execute(sql`SELECT pg_sleep(0.05)`)));
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => createMessageToken(db, { projects: i % 2 ? ['alpha', 'beta', 'gamma'] : ['gamma', 'beta', 'alpha'], name: 'racer' })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason)).toEqual(
      Array.from({ length: 7 }, () => expect.objectContaining({ code: 'conflict' })),
    );
  });
});

describe('a token that may close what it took on', () => {
  let closer: string;
  const url = () => `${base}/${message.id}`;
  const full = { source: 'agent', label: 'other-agent', access: 'full' } as const;
  const author = { source: 'human', label: 'human', access: 'full' } as const;
  const patch = (body: object, bearer = closer) => call('PATCH', url(), body, bearer);
  const refused = async (res: Awaited<ReturnType<typeof call>>) => {
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ message: 'an inbox token can only close a message that it set to in_progress itself' });
    expect((await getMessage(db, message.id))!.closedAt).toBeNull();
  };
  beforeEach(async () => {
    closer = (await createMessageToken(db, { projects: ['beta'], name: 'closer', canClose: true })).value;
  });

  it('closes approved work it took on, with the result', async () => {
    await approveMessage(db, message.id, { expectedVersion: 1, reply: 'Go', passkey: { name: 'Phone', credentialId: 'cred-1' } });
    await patch({ expected_version: 2, status: 'in_progress' });
    await patch({ expected_version: 3, reply: 'Half way' });
    const res = await patch({ expected_version: 4, status: 'done', reply: 'Changed two files' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'done', version: 5 });
    expect(await getMessage(db, message.id)).toMatchObject({ status: 'done', closedAt: expect.any(Date) });
    expect((await listMessageEvents(db, message.id)).at(-1)).toMatchObject({ actor: 'token:closer', toStatus: 'done', reply: 'Changed two files' });
    // Closed is closed, also for the token that did it.
    expect((await patch({ expected_version: 5, status: 'in_progress' })).statusCode).toBe(403);
  });

  it.each([undefined, '  '])('needs a reply to close (%j)', async (reply) => {
    await patch({ expected_version: 1, status: 'in_progress' });
    expect((await patch({ expected_version: 2, status: 'done', reply })).statusCode).toBe(400);
    expect(await getMessage(db, message.id)).toMatchObject({ status: 'in_progress', version: 2 });
  });

  it('does not close a new, a waiting or an approved message', async () => {
    await refused(await patch({ expected_version: 1, status: 'done', reply: 'x' }));
    await patch({ expected_version: 1, status: 'in_progress' });
    await patch({ expected_version: 2, status: 'waiting', waiting_on: 'sender' });
    await refused(await patch({ expected_version: 3, status: 'done', reply: 'x' }));
    await approveMessage(db, message.id, { expectedVersion: 3, reply: null, passkey: { name: 'Phone', credentialId: 'cred-1' } });
    await refused(await patch({ expected_version: 4, status: 'done', reply: 'x' }));
  });

  it.each([
    ['another agent', full],
    ['the author', author],
  ])('does not close a message %s set to in progress', async (_name, actor) => {
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'in_progress' }, actor);
    await refused(await patch({ expected_version: 2, status: 'done', reply: 'x' }));
    // Nor does it take the work over on the way through waiting; a reply is still welcome.
    const over = await patch({ expected_version: 2, status: 'waiting', waiting_on: 'sender' });
    expect(over.statusCode).toBe(403);
    expect(over.json()).toMatchObject({ message: 'this inbox token cannot change the status of work that it did not set to in_progress itself' });
    expect((await patch({ expected_version: 2, reply: 'A remark' })).json()).toMatchObject({ status: 'in_progress', version: 3 });
  });

  it('learns with a 403 that another agent took the approved work first', async () => {
    await approveMessage(db, message.id, { expectedVersion: 1, reply: null, passkey: { name: 'Phone', credentialId: 'cred-1' } });
    await updateMessage(db, message.id, { expectedVersion: 2, status: 'in_progress' }, full);
    expect((await patch({ expected_version: 2, status: 'in_progress' })).statusCode).toBe(403);
    expect((await patch({ expected_version: 2, status: 'in_progress' }, token)).statusCode).toBe(409);
  });

  it('closes what an earlier token with the same name took on', async () => {
    const [old] = (await listMessageTokens(db)).filter((t) => t.name === 'closer');
    await patch({ expected_version: 1, status: 'in_progress' });
    await revokeMessageToken(db, old!.id);
    const successor = (await createMessageToken(db, { projects: ['beta'], name: 'closer', canClose: true })).value;
    expect((await patch({ expected_version: 2, status: 'done', reply: 'Finished' }, successor)).json()).toMatchObject({ status: 'done' });
  });

  it('leaves a token without the right to close as it was: it may still hand any open work back', async () => {
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'in_progress' }, full);
    expect((await patch({ expected_version: 2, status: 'waiting', waiting_on: 'sender' }, token)).statusCode).toBe(200);
  });

  it('does not close a message another token took on, nor one that was taken over since', async () => {
    await patch({ expected_version: 1, status: 'in_progress' }, token);
    await refused(await patch({ expected_version: 2, status: 'done', reply: 'x' }));
    expect((await patch({ expected_version: 2, status: 'waiting', waiting_on: 'sender' })).statusCode).toBe(403);
    await patch({ expected_version: 2, status: 'waiting', waiting_on: 'sender' }, token);
    await patch({ expected_version: 3, status: 'in_progress' });
    await updateMessage(db, message.id, { expectedVersion: 4, status: 'waiting', waitingOn: 'sender' }, full);
    await updateMessage(db, message.id, { expectedVersion: 5, status: 'in_progress' }, full);
    await refused(await patch({ expected_version: 6, status: 'done', reply: 'x' }));
  });

  it('does not close work whose approval the author withdrew meanwhile', async () => {
    await approveMessage(db, message.id, { expectedVersion: 1, reply: null, passkey: { name: 'Phone', credentialId: 'cred-1' } });
    await patch({ expected_version: 2, status: 'in_progress' });
    await updateMessage(db, message.id, { expectedVersion: 3, reply: 'Stop' }, author);
    expect((await patch({ expected_version: 3, status: 'done', reply: 'x' })).statusCode).toBe(403);
    expect(await getMessage(db, message.id)).toMatchObject({ status: 'waiting', waitingOn: 'author' });
  });

  it('goes by the status of the message too, which a rollback of the server changes without a history entry', async () => {
    await patch({ expected_version: 1, status: 'in_progress' });
    await db.execute(sql`UPDATE messages SET status = 'waiting', waiting_on = 'sender', version = 3 WHERE id = ${message.id}`);
    await refused(await patch({ expected_version: 3, status: 'done', reply: 'x' }));
  });

  it('answers a stale version with 409 and changes nothing', async () => {
    await patch({ expected_version: 1, status: 'in_progress' });
    await updateMessage(db, message.id, { expectedVersion: 2, reply: 'One more thing' }, author);
    expect((await patch({ expected_version: 2, status: 'done', reply: 'x' })).statusCode).toBe(409);
    expect(await getMessage(db, message.id)).toMatchObject({ status: 'in_progress', version: 3 });
  });

  it.each([['rejected'], ['approved'], ['new']])('still cannot set %s', async (status) => {
    await patch({ expected_version: 1, status: 'in_progress' });
    expect((await patch({ expected_version: 2, status, reply: 'x' })).statusCode).toBe(403);
  });

  it('is only for a token issued with it: any other cannot close even its own work', async () => {
    await patch({ expected_version: 1, status: 'in_progress' }, token);
    const res = await patch({ expected_version: 2, status: 'done', reply: 'x' }, token);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ message: 'this inbox token can only set in_progress or waiting' });
  });
});

describe('authentication of the narrow API', () => {
  it.each([
    ['an /api OAuth token', TEST_TOKEN],
    ['an unknown token', `tabula_inbox_${'a'.repeat(43)}`],
  ])('refuses %s', async (_name, bearer) => {
    const res = await call('GET', base, undefined, bearer);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
  });

  it('refuses a web session cookie', async () => {
    const cookie = await signedInCookie(db);
    const res = await app.inject({ method: 'GET', url: base, headers: { cookie, origin: TEST_PUBLIC_URL } });
    expect(res.statusCode).toBe(401);
  });

  it('refuses a patch with a revoked token and changes nothing', async () => {
    await revokeMessageToken(db, tokenId);
    expect((await call('PATCH', `${base}/${message.id}`, { expected_version: 1, reply: 'Late' })).statusCode).toBe(401);
    expect(await getMessage(db, message.id)).toMatchObject({ version: 1, status: 'new' });
  });

  it('answers 401 under the prefix without a token, even for a path that does not exist', async () => {
    const res = await app.inject({ method: 'GET', url: '/inbox-api/v1/nothing-here' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
  });

  it('answers 404 under the prefix with a valid token for a path that does not exist', async () => {
    const res = await call('GET', '/inbox-api/v1/nothing-here');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'not_found' });
  });

  it('stays in the Inbox API when the web UI is served, whose catch-all takes every other GET', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tabula-web-'));
    writeFileSync(join(dir, 'index.html'), '<title>Tabula</title>');
    const served = await buildApp({ config: testConfig({ webDist: dir }), db });
    try {
      for (const url of ['/inbox-api/v1', '/inbox-api/v1/', '/inbox-api/v1/nothing-here', '/inbox-api/v1/messages/x/y']) {
        const anonymous = await served.inject({ method: 'GET', url });
        expect(anonymous.statusCode, url).toBe(401);
        expect(anonymous.json(), url).toEqual({ error: 'unauthorized' });
        const known = await served.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
        expect(known.statusCode, url).toBe(404);
        expect(known.json(), url).toEqual({ error: 'not_found', message: expect.any(String) });
        expect((await served.inject({ method: 'HEAD', url })).statusCode, url).toBe(401);
        expect((await served.inject({ method: 'HEAD', url, headers: { authorization: `Bearer ${token}` } })).statusCode, url).toBe(404);
      }
      expect((await served.inject({ method: 'GET', url: '/' })).body).toContain('<title>Tabula</title>');
      expect((await served.inject({ method: 'GET', url: `${base}`, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
    } finally {
      await served.close();
    }
  });

  it('refuses a request without a token', async () => {
    expect((await app.inject({ method: 'GET', url: base })).statusCode).toBe(401);
  });

  it('stops accepting a revoked token at once, with the same answer', async () => {
    await revokeMessageToken(db, tokenId);
    const res = await call('GET', base);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
  });

  it('keeps a second token of the project working', async () => {
    const second = await createMessageToken(db, { projects: ['beta'], name: 'rotated' });
    await revokeMessageToken(db, tokenId);
    expect((await call('GET', base, undefined, second.value)).statusCode).toBe(200);
  });
});

describe('malformed input', () => {
  it('answers 400 for an id that is not a uuid and for a bad since', async () => {
    expect((await call('GET', `${base}/not-a-uuid`)).statusCode).toBe(400);
    expect((await call('PATCH', `${base}/not-a-uuid`, { expected_version: 1, reply: 'x' })).statusCode).toBe(400);
    expect((await call('GET', `${base}?since=yesterday`)).statusCode).toBe(400);
  });

  it('answers 400 for an unknown query parameter, such as a misspelled since', async () => {
    expect((await call('GET', `${base}?sinse=2030-01-01T00:00:00Z`)).statusCode).toBe(400);
  });

  it.each(['0000-01-01T00:00:00Z', '9999-12-31T23:59:59-23:59', '1999-12-31T23:59:59Z', '2100-01-01T00:00:00Z'])(
    'answers 400 for since %s, outside the years 2000 to 2099',
    async (since) => {
      expect((await call('GET', `${base}?since=${encodeURIComponent(since)}`)).statusCode).toBe(400);
    },
  );

  it('accepts since at the edges of the allowed years', async () => {
    for (const since of ['2000-01-01T00:00:00Z', '2099-12-31T23:59:59Z']) {
      expect((await call('GET', `${base}?since=${encodeURIComponent(since)}`)).statusCode).toBe(200);
    }
  });

  it.each([
    ['a text field', { expected_version: 1, reply: 'x', body: 'New text' }],
    ['a title', { expected_version: 1, reply: 'x', title: 'New title' }],
    ['no version', { reply: 'x' }],
    ['an unknown status', { expected_version: 1, status: 'closed' }],
  ])('refuses a patch with %s and changes nothing', async (_name, body) => {
    expect((await call('PATCH', `${base}/${message.id}`, body)).statusCode).toBe(400);
    expect((await getMessage(db, message.id))!).toMatchObject({ version: 1, body: 'SECRET-BODY', title: 'Open a port' });
  });

  it('refuses a body that is not JSON with 415, and every 401 asks for a Bearer token', async () => {
    const res = await app.inject({
      method: 'PATCH', url: `${base}/${message.id}`, payload: 'reply=x',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(res.statusCode).toBe(415);
    expect(res.json()).toMatchObject({ error: 'bad_request' });
    // Plain text too: Fastify parses it by default, and the body would reach the handler as a string.
    const text = await app.inject({
      method: 'PATCH', url: `${base}/${message.id}`, payload: '{"expected_version":1,"reply":"x"}',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
    });
    expect(text.statusCode).toBe(415);
    expect((await app.inject({ method: 'GET', url: base })).headers['www-authenticate']).toBe('Bearer');
  });

  it('refuses a body over the limit', async () => {
    const res = await call('PATCH', `${base}/${message.id}`, { expected_version: 1, reply: 'x'.repeat(130 * 1024) });
    expect(res.statusCode).toBe(413);
  });
});
