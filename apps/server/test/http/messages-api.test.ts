import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { refOf } from '@tabula/shared/refs';
import { createMessageToken, listMessageTokens } from '../../src/domain/message-tokens.js';
import { approveMessage, createMessage, getMessage, type Message, updateMessage } from '../../src/domain/messages.js';
import { memories, messages } from '../../src/db/schema.js';
import { buildApp } from '../../src/http/app.js';
import { seedProject, TEST_PUBLIC_URL, TEST_TOKEN, testConfig, useTestDb, useTestTokens } from '../helpers.js';
import { signedInCookie } from '../oauth-flow.js';

const db = useTestDb();
useTestTokens(db);
let app: FastifyInstance;
let message: Message;
/** The web UI: its session cookie, sent from Tabula's own origin. */
let ui: Record<string, string>;

beforeAll(async () => {
  app = await buildApp({ config: testConfig(), db });
});
afterAll(() => app.close());
beforeEach(async () => {
  await seedProject(db, 'alpha');
  await seedProject(db, 'beta');
  ui = { cookie: await signedInCookie(db), origin: TEST_PUBLIC_URL };
  message = await createMessage(db, { to: 'beta', from: 'alpha', type: 'request', title: 'Open a port', body: 'Text' }, { source: 'agent', label: 'test' });
});

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: ui, ...(payload && { payload }) });
const full = { source: 'human' as const, label: 'human', access: 'full' as const };

describe('/api/messages', () => {
  it('needs sign-in', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/messages' })).statusCode).toBe(401);
  });

  it.each(['/api/messages', '/api/messages/counts', '/api/messages/groups', '/api/message-tokens'])('refuses a narrow token on %s', async (url) => {
    const { value } = await createMessageToken(db, { projects: ['beta'], name: 'reader' });
    expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${value}` } })).statusCode).toBe(401);
  });

  it('keeps messages out of the quick search of the web', async () => {
    expect((await call('GET', '/api/search?q=port')).json()).toEqual([]);
  });

  it('lists with filters and keeps closed messages in the archive', async () => {
    expect((await call('GET', '/api/messages?to=beta&from=alpha&type=request')).json()).toMatchObject({ total: 1, items: [{ id: message.id, to: 'beta' }] });
    expect((await call('GET', '/api/messages?to=alpha')).json().total).toBe(0);
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'done' }, full);
    expect((await call('GET', '/api/messages')).json().total).toBe(0);
    expect((await call('GET', '/api/messages?status=archive')).json().total).toBe(1);
    expect((await call('GET', '/api/messages?status=nonsense')).statusCode).toBe(400);
  });

  it('counts open messages', async () => {
    expect((await call('GET', '/api/messages/counts')).json()).toEqual({ open: 1, waiting_author: 0 });
  });

  it('shows the detail with history', async () => {
    expect((await call('GET', `/api/messages/${message.id}`)).json()).toMatchObject({ body: 'Text', events: [{ version: 1 }] });
    expect((await call('GET', '/api/messages/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });

  it('closes, reopens and records the human', async () => {
    const res = await call('PATCH', `/api/messages/${message.id}`, { expected_version: 1, status: 'rejected', reply: 'No' });
    expect(res.json()).toMatchObject({ status: 'rejected', version: 2 });
    const open = await call('PATCH', `/api/messages/${message.id}`, { expected_version: 2, status: 'in_progress' });
    expect(open.json()).toMatchObject({ status: 'in_progress', version: 3 });
    const detail = (await call('GET', `/api/messages/${message.id}`)).json();
    expect(detail.events[1]).toMatchObject({ actor: 'human', source: 'human', reply: 'No' });
  });

  it('never changes the sent text', async () => {
    // The reply makes the patch valid otherwise, so only the strict schema can refuse it.
    const res = await call('PATCH', `/api/messages/${message.id}`, { expected_version: 1, reply: 'x', body: 'New', title: 'New' });
    expect(res.statusCode).toBe(400);
    expect(await getMessage(db, message.id)).toMatchObject({ body: 'Text', title: 'Open a port', version: 1 });
  });

  it.each(['to', 'from'])('answers 400 for a NUL in %s', async (field) => {
    expect((await call('GET', `/api/messages?${field}=%00`)).statusCode).toBe(400);
  });

  it('answers a stale version with 409', async () => {
    await call('PATCH', `/api/messages/${message.id}`, { expected_version: 1, reply: 'One' });
    expect((await call('PATCH', `/api/messages/${message.id}`, { expected_version: 1, reply: 'Two' })).statusCode).toBe(409);
  });

  it.each([
    ['the session', () => ui],
    ['a full OAuth token', () => ({ authorization: `Bearer ${TEST_TOKEN}` })],
  ])('does not let %s approve with PATCH', async (_name, headers) => {
    const res = await app.inject({ method: 'PATCH', url: `/api/messages/${message.id}`, headers: headers(), payload: { expected_version: 1, status: 'approved' } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ message: 'only the author approves, in the web UI with a passkey' });
    expect(await getMessage(db, message.id)).toMatchObject({ status: 'new', version: 1 });
  });

  it('shows the approval in the detail', async () => {
    await approveMessage(db, message.id, { expectedVersion: 1, reply: 'Go', passkey: { name: 'Phone', credentialId: 'cred-1' } });
    const res = await call('GET', `/api/messages/${message.id}`);
    expect(res.json()).toMatchObject({ status: 'approved', approval: { version: 1, by: 'author', passkey: 'Phone', note: 'Go' } });
    expect(res.body).not.toContain('cred-1');
  });

  it('withdraws the approval during the work with a reply of the web session, not with one of an /api OAuth token', async () => {
    await approveMessage(db, message.id, { expectedVersion: 1, reply: null, passkey: { name: 'Phone', credentialId: 'cred-1' } });
    await updateMessage(db, message.id, { expectedVersion: 2, status: 'in_progress' }, { source: 'agent', label: 'test', access: 'full' });
    const reply = (version: number, headers: Record<string, string>) =>
      app.inject({ method: 'PATCH', url: `/api/messages/${message.id}`, headers, payload: { expected_version: version, reply: 'Wait' } });
    expect((await reply(3, { authorization: `Bearer ${TEST_TOKEN}` })).json()).toMatchObject({ status: 'in_progress', version: 4 });
    expect((await call('GET', `/api/messages/${message.id}`)).json().approval).not.toBeNull();
    expect((await reply(4, ui)).json()).toMatchObject({ status: 'waiting', waiting_on: 'author', version: 5 });
    expect((await call('GET', `/api/messages/${message.id}`)).json().approval).toBeNull();
  });

  it('deletes only for the web session: an /api OAuth token gets 403', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/api/messages/${message.id}`, headers: { authorization: `Bearer ${TEST_TOKEN}` } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'forbidden' });
    expect(await getMessage(db, message.id)).toBeDefined();
  });

  it('deletes', async () => {
    expect((await call('DELETE', `/api/messages/${message.id}`)).statusCode).toBe(204);
    expect(await getMessage(db, message.id)).toBeUndefined();
  });
});

describe('/api/messages/groups', () => {
  it('needs sign-in', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/messages/groups' })).statusCode).toBe(401);
  });

  it('groups open messages by recipient, newest group first, with the count and the newest message', async () => {
    await createMessage(db, { to: 'alpha', from: 'beta', type: 'report', title: 'First', body: 'x' }, { source: 'agent', label: 'test' });
    const second = await createMessage(db, { to: 'alpha', from: 'beta', type: 'request', title: 'Second', body: 'x' }, { source: 'agent', label: 'test' });
    const { groups } = (await call('GET', '/api/messages/groups')).json();
    expect(groups).toMatchObject([
      { to: 'alpha', count: 2, waiting_author: 0, latest: { id: second.id, title: 'Second', to: 'alpha', from: 'beta' } },
      { to: 'beta', count: 1, waiting_author: 0, latest: { id: message.id } },
    ]);
    expect(groups[0].latest).not.toHaveProperty('body');
  });

  it('moves a group to the top when an older message changes', async () => {
    await createMessage(db, { to: 'alpha', from: 'beta', type: 'report', title: 'Later', body: 'x' }, { source: 'agent', label: 'test' });
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'in_progress' }, full);
    expect((await call('GET', '/api/messages/groups')).json().groups.map((g: { to: string }) => g.to)).toEqual(['beta', 'alpha']);
  });

  it('counts the messages that wait for the author', async () => {
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'waiting', waitingOn: 'author' }, full);
    const other = await createMessage(db, { to: 'beta', from: 'alpha', type: 'request', title: 'Second', body: 'Text' }, { source: 'agent', label: 'test' });
    await updateMessage(db, other.id, { expectedVersion: 1, status: 'waiting', waitingOn: 'sender' }, full);
    expect((await call('GET', '/api/messages/groups')).json().groups).toMatchObject([{ to: 'beta', count: 2, waiting_author: 1 }]);
  });

  it('applies the status, sender and type filters to counts and groups', async () => {
    await createMessage(db, { to: 'beta', from: null, type: 'report', title: 'From the author', body: 'x' }, { source: 'human', label: 'web' });
    expect((await call('GET', '/api/messages/groups')).json().groups).toMatchObject([{ to: 'beta', count: 2, latest: { from: 'author' } }]);
    expect((await call('GET', '/api/messages/groups?from=alpha')).json().groups).toMatchObject([{ to: 'beta', count: 1, latest: { id: message.id } }]);
    expect((await call('GET', '/api/messages/groups?type=request')).json().groups).toMatchObject([{ to: 'beta', count: 1 }]);
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'done' }, full);
    expect((await call('GET', '/api/messages/groups?status=archive')).json().groups).toMatchObject([{ to: 'beta', count: 1, latest: { id: message.id } }]);
    expect((await call('GET', '/api/messages/groups?type=request')).json().groups).toEqual([]);
    expect((await call('GET', '/api/messages/groups?status=nonsense')).statusCode).toBe(400);
  });

  it('shows a message from an agent outside any project as external in its group', async () => {
    await createMessage(db, { to: 'alpha', from: null, sender: 'claude.ai chat', type: 'request', title: 'Outside', body: 'x' }, { source: 'agent', label: 'claude-ai' });
    expect((await call('GET', '/api/messages/groups')).json().groups[0]).toMatchObject({ to: 'alpha', count: 1, latest: { from: 'external', via: 'claude-ai', sender: 'claude.ai chat' } });
  });
});

describe('/api/message-tokens', () => {
  it.each([
    ['GET', '/api/message-tokens'],
    ['POST', '/api/message-tokens'],
    ['DELETE', '/api/message-tokens/00000000-0000-4000-8000-000000000000'],
  ] as const)('is for the web session only: an /api OAuth token gets 403 on %s %s', async (method, url) => {
    const res = await app.inject({
      method, url, headers: { authorization: `Bearer ${TEST_TOKEN}` }, ...(method === 'POST' && { payload: { projects: ['beta'], name: 'reader' } }),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'forbidden' });
    expect(await listMessageTokens(db)).toEqual([]);
  });

  it('needs a passkey check from the last 5 minutes to issue a token, but not to list or revoke', async () => {
    const stale = { cookie: await signedInCookie(db, { verifiedAgoMs: 10 * 60_000 }), origin: TEST_PUBLIC_URL };
    const create = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/api/message-tokens', headers, payload: { projects: ['beta'], name: 'reader' } });
    const refused = await create(stale);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: 'fresh_auth_required' });
    expect(await listMessageTokens(db)).toEqual([]);
    const fresh = await create({ cookie: await signedInCookie(db, { verifiedAgoMs: 60_000 }), origin: TEST_PUBLIC_URL });
    expect(fresh.statusCode).toBe(201);
    const { token } = fresh.json();
    expect((await app.inject({ method: 'GET', url: '/api/message-tokens', headers: stale })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/message-tokens/${token.id}`, headers: stale })).statusCode).toBe(200);
  });

  it('shows the value once and lists only the metadata', async () => {
    const created = await call('POST', '/api/message-tokens', { projects: ['beta'], name: 'reader' });
    expect(created.statusCode).toBe(201);
    const { value, token } = created.json();
    expect(value).toMatch(/^tabula_inbox_/);
    const list = await call('GET', '/api/message-tokens');
    expect(list.json()).toMatchObject([{ id: token.id, projects: ['beta'], name: 'reader', revoked_at: null }]);
    expect(list.body).not.toContain(value);
  });

  it('revokes a token and keeps its record', async () => {
    const { token, value } = (await call('POST', '/api/message-tokens', { projects: ['beta'], name: 'reader' })).json();
    expect((await call('DELETE', `/api/message-tokens/${token.id}`)).json().revoked_at).toEqual(expect.any(String));
    expect((await app.inject({ method: 'GET', url: '/inbox-api/v1/messages', headers: { authorization: `Bearer ${value}` } })).statusCode).toBe(401);
    expect((await call('GET', '/api/message-tokens')).json()).toHaveLength(1);
  });

  it('refuses a second active token with the same name in one project, and allows it once the first is revoked', async () => {
    const first = (await call('POST', '/api/message-tokens', { projects: ['beta'], name: 'reader' })).json();
    const twin = await call('POST', '/api/message-tokens', { projects: ['beta'], name: 'reader' });
    expect(twin.statusCode).toBe(409);
    expect(twin.json()).toMatchObject({ error: 'conflict', message: expect.stringMatching(/"beta" already has an active token named "reader"/) });
    expect((await call('POST', '/api/message-tokens', { projects: ['alpha'], name: 'reader' })).statusCode).toBe(201);
    await call('DELETE', `/api/message-tokens/${first.token.id}`);
    expect((await call('POST', '/api/message-tokens', { projects: ['beta'], name: 'reader' })).statusCode).toBe(201);
    expect((await call('GET', '/api/message-tokens')).json()).toHaveLength(3);
  });

  it('issues a token for several projects that may close messages, and lists both', async () => {
    const created = await call('POST', '/api/message-tokens', { projects: ['beta', 'alpha'], name: 'runner', can_close: true });
    expect(created.statusCode).toBe(201);
    expect(created.json().token).toMatchObject({ projects: ['alpha', 'beta'], can_close: true });
    await call('POST', '/api/message-tokens', { projects: ['beta'], name: 'reader' });
    expect((await call('GET', '/api/message-tokens')).json()).toMatchObject([
      { name: 'reader', projects: ['beta'], can_close: false }, { name: 'runner', projects: ['alpha', 'beta'], can_close: true },
    ]);
  });

  it.each([
    ['no project', { projects: [], name: 'reader' }],
    ['the old single project', { project: 'beta', name: 'reader' }],
    ['a misspelled can_close', { projects: ['beta'], name: 'reader', canClose: true }],
  ])('answers 400 for %s and issues nothing', async (_name, body) => {
    expect((await call('POST', '/api/message-tokens', body)).statusCode).toBe(400);
    expect(await listMessageTokens(db)).toEqual([]);
  });

  it('answers 400 for a NUL in the project', async () => {
    expect((await call('POST', '/api/message-tokens', { projects: [`a${String.fromCharCode(0)}b`], name: 'reader' })).statusCode).toBe(400);
  });
});

describe('references and Home', () => {
  it('resolves a message reference for the UI', async () => {
    expect((await call('GET', `/api/resolve/${refOf(message.id)}`)).json()).toMatchObject({
      type: 'message', id: message.id, project: 'beta', title: 'Open a port', status: 'new',
    });
  });

  it('lists a message among the candidates of a short reference, like any other record', async () => {
    const msg = { toProject: 'beta', fromProject: 'alpha', type: 'request' as const, body: 'x', source: 'agent' as const, createdBy: 'test' };
    await db.insert(memories).values({ id: 'abcd1000-0000-4000-8000-000000000000', projectId: 'global', kind: 'rule', title: 'Rule', body: 'b', source: 'human' });
    await db.insert(messages).values([
      { ...msg, id: 'abcd2000-0000-4000-8000-000000000000', title: 'Message' },
      { ...msg, id: 'abce1000-0000-4000-8000-000000000000', title: 'First message' },
      { ...msg, id: 'abce2000-0000-4000-8000-000000000000', title: 'Second message' },
    ]);
    const candidates = async (ref: string) => {
      const res = await call('GET', `/api/resolve/${ref}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/ambiguous/);
      return (res.json().candidates as Array<{ type: string; ref: string; title: string }>).sort((a, b) => a.ref.localeCompare(b.ref));
    };
    expect(await candidates('tabula:abcd')).toEqual([
      { type: 'memory', id: 'abcd1000-0000-4000-8000-000000000000', ref: 'tabula:abcd1000', title: 'Rule' },
      { type: 'message', id: 'abcd2000-0000-4000-8000-000000000000', ref: 'tabula:abcd2000', title: 'Message' },
    ]);
    expect((await candidates('tabula:abce')).map((c) => [c.type, c.ref])).toEqual([['message', 'tabula:abce1000'], ['message', 'tabula:abce2000']]);
    expect((await call('GET', '/api/resolve/tabula:abce1')).json()).toMatchObject({ type: 'message', id: 'abce1000-0000-4000-8000-000000000000' });
    expect((await call('GET', '/api/resolve/tabula:abcd1')).json()).toMatchObject({ type: 'memory', id: 'abcd1000-0000-4000-8000-000000000000' });
    // Eight characters shared by a record and a message are ambiguous too, as for two records.
    await db.insert(messages).values({ ...msg, id: 'abcd1000-0000-4000-8000-000000000001', title: 'Twin' });
    expect((await candidates('tabula:abcd1000')).map((c) => c.type)).toEqual(['memory', 'message']);
  });

  it('still answers 404 for an unknown reference', async () => {
    expect((await call('GET', '/api/resolve/tabula:00000000')).statusCode).toBe(404);
  });

  it('shows on Home only messages that wait for the author', async () => {
    const before = (await call('GET', '/api/dashboard')).json();
    expect(before.waiting).toEqual([]);
    await updateMessage(db, message.id, { expectedVersion: 1, status: 'waiting', waitingOn: 'sender' }, full);
    expect((await call('GET', '/api/dashboard')).json().waiting).toEqual([]);
    await updateMessage(db, message.id, { expectedVersion: 2, status: 'waiting', waitingOn: 'author' }, full);
    expect((await call('GET', '/api/dashboard')).json().waiting).toMatchObject([
      { type: 'message_waiting', id: message.id, ref: refOf(message.id), title: 'Open a port', project: 'beta', from: 'alpha', version: 3 },
    ]);
  });

  it('refuses to let a message of the author wait on the sender, and shows it on Home when it waits on the author', async () => {
    const own = await createMessage(db, { to: 'beta', from: null, type: 'request', title: 'Renew it', body: 'By Friday.' }, { source: 'human', label: 'klara' });
    const refused = await call('PATCH', `/api/messages/${own.id}`, { expected_version: 1, status: 'waiting', waiting_on: 'sender' });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().message).toContain('waiting_on "author"');
    const waits = await call('PATCH', `/api/messages/${own.id}`, { expected_version: 1, status: 'waiting', waiting_on: 'author' });
    expect(waits.json()).toMatchObject({ status: 'waiting', waiting_on: 'author', version: 2 });
    const waiting = (await call('GET', '/api/dashboard')).json().waiting;
    expect(waiting).toMatchObject([{ type: 'message_waiting', id: own.id, title: 'Renew it', project: 'beta', from: 'author', via: 'klara', version: 2 }]);
    expect((await call('GET', '/api/messages/counts')).json()).toMatchObject({ waiting_author: 1 });
  });

  it('shows a message from an agent outside any project on Home as external when it waits on the author', async () => {
    const ext = await createMessage(db, { to: 'beta', from: null, sender: 'claude.ai chat', type: 'request', title: 'Add a job type', body: 'B' }, { source: 'agent', label: 'claude-ai' });
    expect((await call('PATCH', `/api/messages/${ext.id}`, { expected_version: 1, status: 'waiting', waiting_on: 'sender' })).statusCode).toBe(400);
    await call('PATCH', `/api/messages/${ext.id}`, { expected_version: 1, status: 'waiting', waiting_on: 'author' });
    const waiting = (await call('GET', '/api/dashboard')).json().waiting;
    expect(waiting).toMatchObject([{ type: 'message_waiting', id: ext.id, from: 'external', via: 'claude-ai', sender: 'claude.ai chat' }]);
    expect((await call('GET', `/api/messages/${ext.id}`)).json()).toMatchObject({ from: 'external', via: 'claude-ai', sender: 'claude.ai chat' });
  });
});
