import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/http/app.js';
import { issueTestAccessToken, TEST_PUBLIC_URL, testConfig, useTestDb } from '../helpers.js';

const db = useTestDb();
let app: FastifyInstance;
let token = '';
beforeAll(async () => {
  app = await buildApp({ config: testConfig(), db });
});
beforeEach(async () => {
  token = (await issueTestAccessToken(db, { resource: 'notes' })).value;
});
afterAll(() => app.close());

const NOTES = '/notes-api/v1/notes';
const LIMIT = 1_048_576;
const T = 1_798_500_000_000;
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const fields = (over: Record<string, unknown> = {}) => ({
  name: '2026-12-29-091205-milk', body: '# Milk\r\n\n and bread ', extra: 'tags: [home]', created: '2026-12-29T09:12:05+01:00',
  changed_at: T, pinned: false, archived: false, base_rev: null, ...over,
});
const without = (key: string) => Object.fromEntries(Object.entries(fields()).filter(([k]) => k !== key));
type Method = 'GET' | 'PUT' | 'DELETE';
const call = (method: Method, url: string, payload?: object) =>
  app.inject({ method, url: `${NOTES}${url}`, headers: bearer(token), ...(payload && { payload }) });
const put = (id: string, over: Record<string, unknown> = {}) => call('PUT', `/${id}`, fields(over));
const remove = (id: string, rev: string) => call('DELETE', `/${id}?base_rev=${rev}`);

type State = { version: number; rev: string };
async function create(over: Record<string, unknown> = {}): Promise<{ id: string } & State> {
  const id = randomUUID();
  const res = await put(id, over);
  expect(res.statusCode).toBe(200);
  return { id, ...(res.json() as State) };
}
const REV = expect.stringMatching(/^[0-9a-f-]{36}$/);

describe('a private note over /notes-api', () => {
  it('is stored and comes back whole', async () => {
    const id = randomUUID();
    const res = await put(id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ version: 1, rev: REV });
    const { base_rev: _, ...stored } = fields();
    const one = await call('GET', `/${id}`);
    expect(one.statusCode).toBe(200);
    expect(one.json()).toEqual({ id, ...stored, ...res.json() });
  });

  it('may repeat its id in the body and leave out created', async () => {
    const id = randomUUID();
    expect((await call('PUT', `/${id}`, { id, ...without('created') })).statusCode).toBe(200);
    expect((await call('GET', `/${id}`)).json().created).toBeNull();
  });

  it('changes from its current rev, and the same content again is a success without a new version', async () => {
    const a = await create();
    const changed = await put(a.id, { body: 'new', base_rev: a.rev });
    expect(changed.json()).toEqual({ version: 2, rev: REV });
    // The answer was lost: the client sends the same write once more.
    const again = await put(a.id, { body: 'new', base_rev: a.rev });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(changed.json());
  });

  it('is listed without its text, and a deleted one as a tombstone', async () => {
    const live = await create({ body: 'BODY-TEXT', extra: 'k: EXTRA-TEXT', pinned: true });
    const dead = await create({ name: 'dead-name' });
    const tombstone = (await remove(dead.id, dead.rev)).json() as State;
    const res = await call('GET', '');
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(['items']);
    expect((res.json().items as Array<{ id: string }>).sort((x) => (x.id === live.id ? -1 : 1))).toEqual([
      { id: live.id, name: fields().name, changed_at: T, pinned: true, archived: false, version: 1, rev: live.rev, deleted: false },
      { id: dead.id, name: null, changed_at: null, pinned: false, archived: false, ...tombstone, deleted: true },
    ]);
    for (const text of ['BODY-TEXT', 'EXTRA-TEXT', 'dead-name', '"body"', '"extra"']) expect(res.body).not.toContain(text);
  });

  it('answers a stale rev with 409 and the current state, and changes nothing', async () => {
    const a = await create();
    const now = (await put(a.id, { body: 'current', base_rev: a.rev })).json() as State;
    for (const res of [await put(a.id, { body: 'stale', base_rev: a.rev }), await put(a.id, { body: 'stale' }), await remove(a.id, a.rev)]) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'conflict', message: expect.any(String), ...now });
    }
    expect((await call('GET', `/${a.id}`)).json()).toMatchObject({ body: 'current', ...now });
  });

  it('stays deleted: 410 for reading and writing, and deleting again is a success', async () => {
    const a = await create();
    const first = await remove(a.id, a.rev);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ version: 2, rev: REV });
    const second = await remove(a.id, 'any');
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    for (const res of [await call('GET', `/${a.id}`), await put(a.id), await put(a.id, { base_rev: first.json().rev })]) {
      expect(res.statusCode).toBe(410);
      expect(res.json()).toEqual({ error: 'gone', message: expect.any(String) });
    }
  });

  it('is not found under an unknown or malformed id', async () => {
    for (const id of [randomUUID(), 'not-a-uuid']) {
      for (const res of [await call('GET', `/${id}`), await remove(id, 'any')]) {
        expect(res.statusCode, id).toBe(404);
        expect(res.json()).toEqual({ error: 'not_found', message: expect.any(String) });
      }
    }
    // A write from a rev the server never gave out is no new note.
    expect((await put(randomUUID(), { base_rev: 'any' })).statusCode).toBe(404);
  });

  it('is the same note under an id in upper case', async () => {
    const a = await create();
    const upper = a.id.toUpperCase();
    expect((await call('GET', `/${upper}`)).json().id).toBe(a.id);
    const changed = await call('PUT', `/${upper}`, { ...fields({ body: 'upper', base_rev: a.rev }), id: a.id });
    expect(changed.json()).toEqual({ version: 2, rev: REV });
    expect((await remove(upper, changed.json().rev)).json().version).toBe(3);
    expect((await call('GET', '')).json().items).toHaveLength(1);
  });

  it('is refused with 400 when the request is not exact', async () => {
    const id = randomUUID();
    const bad: Array<[string, Awaited<ReturnType<typeof call>>]> = [
      ['malformed id', await put('not-a-uuid')],
      ['another id', await put(id, { id: randomUUID() })],
      ['unknown field', await put(id, { title: 'x' })],
      ['a version', await put(id, { version: 1 })],
      ['no body at all', await call('PUT', `/${id}`)],
      ['an array', await call('PUT', `/${id}`, [])],
      ['a wrong type', await put(id, { pinned: 'yes' })],
      ['a bad name', await put(id, { name: 'a/b' })],
    ];
    for (const key of ['name', 'body', 'extra', 'changed_at', 'pinned', 'archived', 'base_rev']) {
      bad.push([`no ${key}`, await call('PUT', `/${id}`, without(key))]);
    }
    const a = await create();
    bad.push(['DELETE without base_rev', await call('DELETE', `/${a.id}`)]);
    bad.push(['DELETE with an empty one', await remove(a.id, '')]);
    bad.push(['DELETE with two', await call('DELETE', `/${a.id}?base_rev=${a.rev}&base_rev=${a.rev}`)]);
    for (const [what, res] of bad) {
      expect(res.statusCode, what).toBe(400);
      expect(res.json(), what).toEqual({ error: 'bad_request', message: expect.any(String) });
    }
    expect((await call('GET', '')).json().items).toEqual([expect.objectContaining({ id: a.id, deleted: false })]);
  });

  it('takes JSON only', async () => {
    const res = await app.inject({
      method: 'PUT', url: `${NOTES}/${randomUUID()}`, headers: { ...bearer(token), 'content-type': 'text/plain' }, payload: JSON.stringify(fields()),
    });
    expect(res.statusCode).toBe(415);
  });

  it('may hold 1 MiB of text however long its JSON is, and not one byte more', async () => {
    // Every U+0001 is six characters of JSON.
    const text = String.fromCharCode(1).repeat(LIMIT);
    const a = await create({ body: text, extra: '' });
    expect((await call('GET', `/${a.id}`)).json().body === text).toBe(true);
    const over = await put(randomUUID(), { body: text + String.fromCharCode(1), extra: '' });
    expect(over.statusCode).toBe(413);
    expect(over.json()).toEqual({ error: 'too_large', message: expect.any(String) });
  });
});

describe('no answer about notes', () => {
  it('may be kept by a cache, whatever it is', async () => {
    const a = await create();
    const url = `${NOTES}/${a.id}`;
    const answers = {
      200: await call('GET', ''), 400: await call('PUT', `/${a.id}`, {}), 401: await app.inject({ method: 'GET', url }), 404: await call('GET', '/x/y'),
      409: await remove(a.id, 'stale'), 415: await app.inject({ method: 'PUT', url, headers: { ...bearer(token), 'content-type': 'text/plain' }, payload: 'x' }),
    };
    for (const [status, res] of Object.entries(answers)) {
      expect(res.statusCode).toBe(Number(status));
      expect(res.headers['cache-control'], status).toBe('no-store');
    }
    // The 404 handler, and an answer without a body.
    for (const method of ['POST', 'HEAD'] as const) {
      const res = await app.inject({ method, url: '/notes-api/v1/nope', headers: bearer(token) });
      expect([res.statusCode, res.headers['cache-control']], method).toEqual([404, 'no-store']);
    }
  });
});

describe('a refusal of the web framework itself', () => {
  it('holds nothing of the note it was asked for', async () => {
    const a = await create({ name: 'NAME-TEXT', body: 'BODY-TEXT', extra: 'EXTRA-TEXT' });
    const long = a.id.padEnd(101, 'x');
    const url = (id: string) => `${NOTES}/${id}`;
    const huge = await put(a.id, { body: 'x'.repeat(8 * LIMIT), base_rev: a.rev });
    expect(huge.json()).toEqual({ error: 'bad_request', message: expect.any(String) });
    const refused = [
      [414, await app.inject({ method: 'PUT', url: url(long), payload: fields() })],
      [414, await put(long)],
      [414, await app.inject({ method: 'DELETE', url: `${url(long)}?base_rev=${a.rev}` })],
      [414, await remove(long, a.rev)],
      // Answered before the token is looked for.
      [400, await app.inject({ method: 'GET', url: `${url(a.id)}%zz` })],
      [413, huge],
    ] as const;
    for (const [status, res] of refused) {
      expect(res.statusCode).toBe(status);
      for (const secret of ['NAME-TEXT', 'BODY-TEXT', 'EXTRA-TEXT', a.rev]) expect(res.body, String(status)).not.toContain(secret);
    }
    expect((await app.inject({ method: 'PUT', url: url(a.id.padEnd(100, 'x')) })).statusCode).toBe(401);
    expect((await call('GET', `/${a.id}`)).json()).toMatchObject({ body: 'BODY-TEXT', rev: a.rev });
  });
});

const CHALLENGE = `Bearer resource_metadata="${TEST_PUBLIC_URL}/.well-known/oauth-protected-resource/notes-api", scope="notes"`;

describe('authentication', () => {
  const UNAUTHORIZED = { error: 'unauthorized', message: "send an OAuth access token issued for this server's /notes-api" };

  it('comes first on every path and method, known or not', async () => {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const) {
      for (const url of [NOTES, `${NOTES}/${randomUUID()}`, `${NOTES}/x/y`, '/notes-api/v1/nope', '/notes-api/v2/notes', '/notes-api', '/notes-api/']) {
        const none = await app.inject({ method, url });
        expect(none.statusCode, `${method} ${url}`).toBe(401);
        expect(none.headers['www-authenticate']).toBe(CHALLENGE);
        const wrong = await app.inject({ method, url, headers: bearer('x'.repeat(32)) });
        expect(wrong.statusCode, `${method} ${url}`).toBe(401);
        expect(wrong.headers['www-authenticate']).toBe(`${CHALLENGE}, error="invalid_token"`);
        if (method !== 'HEAD') for (const res of [none, wrong]) expect(res.json()).toEqual(UNAUTHORIZED);
      }
    }
  });

  it('comes before the body is read', async () => {
    // Both would be refused as 400 and 413 if the body were looked at.
    for (const payload of ['{"name":', JSON.stringify({ body: 'x'.repeat(9 * LIMIT) })]) {
      const res = await app.inject({ method: 'PUT', url: `${NOTES}/${randomUUID()}`, headers: { 'content-type': 'application/json' }, payload });
      expect(res.statusCode).toBe(401);
    }
  });
});

describe('unknown paths', () => {
  it('answer 404 not_found once the token is good', async () => {
    for (const [method, url] of [
      ['GET', '/notes-api'], ['GET', '/notes-api/v1/nope'], ['GET', '/notes-api/v2/notes'], ['POST', NOTES], ['PATCH', `${NOTES}/${randomUUID()}`],
      ['GET', `${NOTES}/${randomUUID()}/revisions`], ['POST', `${NOTES}/search`],
    ] as const) {
      const res = await app.inject({ method, url, headers: bearer(token) });
      expect(res.statusCode, url).toBe(404);
      expect(res.json()).toEqual({ error: 'not_found', message: expect.any(String) });
    }
  });

  it('stay in the API shape when the web UI is served, whose catch-all takes every other GET', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tabula-web-'));
    writeFileSync(join(dir, 'index.html'), '<title>Tabula</title>');
    const served = await buildApp({ config: testConfig({ webDist: dir }), db });
    try {
      for (const url of ['/notes-api', '/notes-api/', '/notes-api/v1/nope', '/notes-api/v2/notes', `${NOTES}/x/y`]) {
        const anonymous = await served.inject({ method: 'GET', url });
        expect(anonymous.statusCode, url).toBe(401);
        expect(anonymous.headers['www-authenticate'], url).toBe(CHALLENGE);
        const known = await served.inject({ method: 'GET', url, headers: bearer(token) });
        expect(known.statusCode, url).toBe(404);
        expect(known.json()).toEqual({ error: 'not_found', message: expect.any(String) });
        expect((await served.inject({ method: 'HEAD', url })).statusCode, url).toBe(401);
        expect((await served.inject({ method: 'HEAD', url, headers: bearer(token) })).statusCode, url).toBe(404);
      }
      expect((await served.inject({ method: 'GET', url: '/' })).body).toContain('<title>Tabula</title>');
    } finally {
      await served.close();
    }
  });
});

describe('the log', () => {
  const MARKER = 'SecretMarker';
  async function withLog(run: (logged: FastifyInstance) => Promise<void>): Promise<string> {
    const lines: string[] = [];
    const prevLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = 'info';
    const logged = await buildApp({ config: testConfig(), db, logStream: { write: (m) => void lines.push(m) } });
    process.env.LOG_LEVEL = prevLevel;
    try {
      await run(logged);
    } finally {
      await logged.close();
    }
    return lines.join('');
  }

  it('holds no text, name, id or token of a note, whatever goes wrong', async () => {
    const id = randomUUID();
    const url = `${NOTES}/${id}`;
    const log = await withLog(async (logged) => {
      const send = async (status: number, method: Method, path: string, payload?: object | string) => {
        const res = await logged.inject({
          method, url: path, headers: { ...bearer(token), ...(payload !== undefined && { 'content-type': 'application/json' }) }, ...(payload !== undefined && { payload }),
        });
        expect(res.statusCode, `${method} ${path}`).toBe(status);
        return res;
      };
      const marked = fields({ name: MARKER, body: MARKER, extra: MARKER, created: MARKER });
      const { rev } = (await send(200, 'PUT', url, marked)).json() as State;
      await send(200, 'GET', url);
      await send(200, 'GET', NOTES);
      await send(409, 'PUT', url, { ...marked, body: `${MARKER} 2` });
      await send(409, 'DELETE', `${url}?base_rev=${MARKER}`);
      await send(400, 'PUT', url, { ...marked, [MARKER]: MARKER });
      await send(400, 'PUT', url, { ...marked, name: `${MARKER}/` });
      await send(400, 'PUT', url, `{"body": ${MARKER}`);
      await send(404, 'GET', `${NOTES}/${MARKER}?q=${MARKER}`);
      await send(404, 'GET', `/notes-api/v1/${MARKER}?q=${MARKER}`);
      await db.execute(sql.raw(`ALTER TABLE private_notes ADD CONSTRAINT refuse_marker CHECK (body NOT LIKE '%${MARKER}%') NOT VALID`));
      try {
        const res = await send(500, 'PUT', url, { ...marked, body: `${MARKER} 3`, base_rev: rev });
        expect(res.json()).toEqual({ error: 'internal', message: 'internal error' });
      } finally {
        await db.execute(sql`ALTER TABLE private_notes DROP CONSTRAINT refuse_marker`);
      }
      await send(200, 'DELETE', `${url}?base_rev=${rev}`);
    });
    // The database error is in the log, without the values of its query.
    expect(log).toContain('refuse_marker');
    expect(log).toContain('/notes-api/***');
    for (const secret of [MARKER, id, token]) expect(log).not.toContain(secret);
  });

  it('masks both prefixes in any case, with repeated slashes and percent-encoded', async () => {
    const id = randomUUID();
    for (const [url, masked] of [
      [`/API/private-notes/${MARKER}`, '/api/private-notes/***'],
      [`//api/private-notes?q=${MARKER}`, '/api/private-notes/***'],
      [`/api//private-notes/${id}`, '/api/private-notes/***'],
      [`/api/private%2Dnotes/${id}`, '/api/private-notes/***'],
      [`/api%2Fprivate-notes/${id}`, '/api/private-notes/***'],
      [`/notes%2Dapi/v1/notes/${id}`, '/notes-api/***'],
      [`/%6eotes-api/v1/notes/${id}`, '/notes-api/***'],
      [`/%256eotes-api/v1/notes/${id}`, '/notes-api/***'],
      [`/notes-api%2Fv1%2Fnotes%2F${id}`, '/notes-api/***'],
      [`/notes-api;${id}`, '/notes-api/***'],
      // Encoded so many times over that the prefix cannot be ruled out.
      [`/%25252525256eotes-api/v1/notes/${id}`, '"/***"'],
    ] as const) {
      const log = await withLog(async (logged) => void (await logged.inject({ method: 'GET', url })));
      expect(log, url).toContain(masked);
      for (const secret of [MARKER, id]) expect(log, url).not.toContain(secret);
    }
  });

  it('masks request targets only a raw client sends: an absolute URL and dot segments', async () => {
    const id = randomUUID();
    for (const path of [
      `http://tabula.example.com/notes-api/v1/notes/${id}`, `/x/../notes-api/v1/notes/${id}`, `/x/%2e%2e/api/private-notes/${id}`,
      `/api/./private-notes/${id}`, `/api/x/../private-notes/${id}`, `/api/%2e/private-notes/${id}`, `/../x/../api/./private-notes/${id}`,
      // Hidden as they are written too, not only where the dots lead.
      `/notes-api/../v1/notes/${id}`,
      // No path before the query, and the prefix after it.
      `http://h?x/notes-api/v1/notes/${id}`,
    ]) {
      const log = await withLog(async (logged) => {
        await logged.listen({ port: 0, host: '127.0.0.1' });
        const { port } = logged.server.address() as AddressInfo;
        await new Promise<void>((resolve, reject) => {
          request({ host: '127.0.0.1', port, path, agent: false }, (res) => res.resume().on('end', resolve)).on('error', reject).end();
        });
      });
      expect(log, path).toContain('/***');
      expect(log, path).not.toContain(id);
    }
  });

  it('keeps every other path readable', async () => {
    const log = await withLog(async (logged) => {
      for (const url of ['/api/projects?x=/notes-api/y', '/files/100%25/%C4%8D', '/api/notes/1']) await logged.inject({ method: 'GET', url });
    });
    for (const url of ['/api/projects?x=/notes-api/y', '/files/100%25/%C4%8D', '/api/notes/1']) expect(log).toContain(url);
  });
});
