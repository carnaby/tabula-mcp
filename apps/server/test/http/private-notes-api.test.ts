import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { oauthConnections } from '../../src/db/schema.js';
import { buildApp } from '../../src/http/app.js';
import { issueTestAccessToken, TEST_PUBLIC_URL, testConfig, useTestDb } from '../helpers.js';
import { signedInCookie } from '../oauth-flow.js';

const db = useTestDb();
let app: FastifyInstance;
let cookie = '';
beforeAll(async () => {
  app = await buildApp({ config: testConfig({ publicUrl: TEST_PUBLIC_URL }), db });
});
beforeEach(async () => {
  cookie = await signedInCookie(db);
});
afterAll(() => app.close());

const NOTES = '/api/private-notes';
const T = 1_798_500_000_000;
const fields = (over: Record<string, unknown> = {}) => ({
  name: '2026-12-29-091205-milk', body: '# Milk\n\nand bread', extra: 'tags: [home]', created: '2026-12-29T09:12:05+01:00',
  changed_at: T, pinned: false, archived: false, base_rev: null, ...over,
});
type Method = 'GET' | 'PUT' | 'POST' | 'DELETE';
/** As the browser sends it: the session cookie and the web UI's own origin. */
const web = (method: Method, url: string, payload?: object) =>
  app.inject({ method, url: `${NOTES}${url}`, headers: { cookie, origin: TEST_PUBLIC_URL }, ...(payload && { payload }) });
type State = { version: number; rev: string };
const put = async (id: string, over: Record<string, unknown> = {}): Promise<State> => {
  const res = await web('PUT', `/${id}`, fields(over));
  expect(res.statusCode).toBe(200);
  return res.json() as State;
};
const items = async (q?: string) => {
  const res = q === undefined ? await web('GET', '') : await web('POST', '/search', { q });
  expect(res.statusCode).toBe(200);
  return res.json().items as Array<Record<string, unknown>>;
};

describe('private notes in the web UI', () => {
  it('live their whole life with no app connected', async () => {
    const id = randomUUID();
    const first = await put(id);
    expect(await items()).toEqual([{ id, title: 'Milk', changed_at: T, pinned: false, archived: false, ...first }]);
    expect(await items('BREAD milk')).toEqual(await items());
    expect(await items('cheese')).toEqual([]);
    for (const blank of ['', ' \n ']) expect(await items(blank)).toEqual(await items());

    const second = await put(id, { body: '# Cheese', changed_at: T + 1, base_rev: first.rev });
    const pinned = await put(id, { body: '# Cheese', changed_at: T + 2, pinned: true, base_rev: second.rev });
    const archived = await put(id, { body: '# Cheese', changed_at: T + 3, pinned: true, archived: true, base_rev: pinned.rev });
    expect(await items()).toMatchObject([{ id, title: 'Cheese', pinned: true, archived: true }]);
    const restored = await put(id, { body: '# Cheese', changed_at: T + 4, base_rev: archived.rev });
    expect((await web('GET', `/${id}`)).json()).toMatchObject({ body: '# Cheese', pinned: false, archived: false, ...restored });

    const revisions = await web('GET', `/${id}/revisions`);
    expect(revisions.statusCode).toBe(200);
    expect(revisions.json()).toEqual({ items: [{ version: 1, changed_at: T }] });
    const earlier = await web('GET', `/${id}/revisions/1`);
    expect(earlier.statusCode).toBe(200);
    expect(earlier.json()).toEqual({ version: 1, changed_at: T, body: fields().body, extra: fields().extra });
    for (const version of ['2', '0', '1.5', 'x']) expect((await web('GET', `/${id}/revisions/${version}`)).statusCode, version).toBe(404);

    const deleted = await web('DELETE', `/${id}?base_rev=${restored.rev}`);
    expect(deleted.statusCode).toBe(200);
    expect(await items()).toEqual([]);
    for (const url of [`/${id}`, `/${id}/revisions`, `/${id}/revisions/1`]) expect((await web('GET', url)).statusCode, url).toBe(410);
    expect(await db.select().from(oauthConnections)).toEqual([]);
  });

  it('are kept by no cache, whatever the answer is', async () => {
    const id = randomUUID();
    await put(id);
    const answers = {
      200: await web('GET', ''), 400: await web('PUT', `/${id}`, {}), 401: await app.inject({ method: 'GET', url: `${NOTES}/${id}` }),
      403: await app.inject({ method: 'DELETE', url: `${NOTES}/${id}?base_rev=x`, headers: { cookie } }),
      404: await web('GET', `/${randomUUID()}`), 409: await web('DELETE', `/${id}?base_rev=stale`),
    };
    for (const [status, res] of Object.entries(answers)) {
      expect(res.statusCode).toBe(Number(status));
      expect(res.headers['cache-control'], status).toBe('no-store');
    }
  });

  it('takes only an exact search of at most 200 characters', async () => {
    expect((await web('POST', '/search', { q: 'a'.repeat(200) })).statusCode).toBe(200);
    for (const payload of [{ q: 'a'.repeat(201) }, {}, { q: 1 }, { q: 'a', limit: 1 }, []]) {
      const res = await web('POST', '/search', payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json()).toEqual({ error: 'bad_request', message: expect.any(String) });
    }
  });

  it('are the same notes a notes app syncs', async () => {
    const bearer = { authorization: `Bearer ${(await issueTestAccessToken(db, { resource: 'notes' })).value}` };
    const sync = (method: 'GET' | 'PUT', id: string, payload?: object) =>
      app.inject({ method, url: `/notes-api/v1/notes/${id}`, headers: bearer, ...(payload && { payload }) });
    const { base_rev: _, ...stored } = fields({ body: '# Milk\r\n\n and bread ' });

    const here = randomUUID();
    const state = await put(here, stored);
    expect((await sync('GET', here)).json()).toEqual({ id: here, ...stored, ...state });

    const there = randomUUID();
    const res = await sync('PUT', there, { ...stored, base_rev: null });
    expect(res.statusCode).toBe(200);
    expect((await web('GET', `/${there}`)).json()).toEqual({ id: there, ...stored, ...res.json() });
  });

  it('are changed only from the web UI\'s own origin', async () => {
    const id = randomUUID();
    const { rev } = await put(id);
    const before = (await web('GET', `/${id}`)).json();
    const other = randomUUID();
    for (const headers of [{ cookie }, { cookie, origin: 'https://evil.example' }]) {
      for (const [method, url, payload] of [
        ['PUT', `/${id}`, fields({ body: 'forged', base_rev: rev })],
        ['PUT', `/${other}`, fields()],
        ['DELETE', `/${id}?base_rev=${rev}`, undefined],
        ['POST', '/search', { q: 'milk' }],
      ] as const) {
        const res = await app.inject({ method, url: `${NOTES}${url}`, headers, ...(payload && { payload }) });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        expect(res.body).not.toContain('milk');
      }
    }
    expect((await web('GET', `/${id}`)).json()).toEqual(before);
    expect(await items()).toHaveLength(1);
  });

  it('are closed to an app\'s /api token, which learns nothing about any note', async () => {
    const id = randomUUID();
    const first = await put(id);
    const { rev } = await put(id, { body: 'now', base_rev: first.rev });
    const dead = randomUUID();
    const gone = await put(dead);
    expect((await web('DELETE', `/${dead}?base_rev=${gone.rev}`)).statusCode).toBe(200);
    const before = (await web('GET', `/${id}`)).json();

    const token = (await issueTestAccessToken(db, { resource: 'api', name: 'tabula-cli' })).value;
    const requests: Array<[Method, string, object?]> = [
      ['GET', ''],
      ['POST', '/search', { q: 'now' }],
      ['POST', '/search', {}],
    ];
    for (const note of [id, dead, randomUUID(), 'not-a-uuid']) {
      requests.push(
        ['GET', `/${note}`],
        ['PUT', `/${note}`, fields({ body: 'by an app', base_rev: rev })],
        ['PUT', `/${note}`, {}],
        ['DELETE', `/${note}?base_rev=${rev}`],
        ['DELETE', `/${note}`],
        ['GET', `/${note}/revisions`],
        ['GET', `/${note}/revisions/1`],
      );
    }
    const bodies = new Set<string>();
    for (const [method, url, payload] of requests) {
      // With the cookie and origin of the owner too: a token is judged as a token.
      for (const extra of [{}, { cookie, origin: TEST_PUBLIC_URL }]) {
        const res = await app.inject({
          method, url: `${NOTES}${url}`, headers: { authorization: `Bearer ${token}`, ...extra }, ...(payload && { payload }),
        });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        bodies.add(res.body);
      }
    }
    expect([...bodies].map((b) => JSON.parse(b))).toEqual([{ error: 'forbidden', message: expect.any(String) }]);
    expect((await web('GET', `/${id}`)).json()).toEqual(before);
    expect(await items()).toHaveLength(1);
  });

  it('leave no search word and no id in the log', async () => {
    const lines: string[] = [];
    const prevLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = 'info';
    const logged = await buildApp({ config: testConfig({ publicUrl: TEST_PUBLIC_URL }), db, logStream: { write: (m) => void lines.push(m) } });
    process.env.LOG_LEVEL = prevLevel;
    const id = randomUUID();
    const WORD = 'SecretMarker';
    try {
      const send = async (status: number, method: Method, url: string, payload?: object) => {
        const res = await logged.inject({ method, url: `${NOTES}${url}`, headers: { cookie, origin: TEST_PUBLIC_URL }, ...(payload && { payload }) });
        expect(res.statusCode, `${method} ${url}`).toBe(status);
        return res;
      };
      const { rev } = (await send(200, 'PUT', `/${id}`, fields({ body: WORD }))).json() as State;
      await send(200, 'POST', '/search', { q: WORD });
      await send(400, 'POST', '/search', { q: WORD, [WORD]: WORD });
      await send(200, 'GET', `/${id}`);
      await send(200, 'GET', `/${id}/revisions`);
      await send(404, 'GET', `/${id}/revisions/1`);
      await send(404, 'GET', `/${id}/${WORD}`);
      await send(200, 'DELETE', `/${id}?base_rev=${rev}`);
    } finally {
      await logged.close();
    }
    const log = lines.join('');
    expect(log).toContain('/api/private-notes/***');
    for (const secret of [WORD, id]) expect(log).not.toContain(secret);
  });
});
