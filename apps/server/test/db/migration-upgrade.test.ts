import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { resolveRecord } from '../../src/domain/records.js';
import { findThoughts } from '../../src/domain/thoughts.js';

const DIR = fileURLToPath(new URL('../../drizzle/', import.meta.url));
const UPGRADE_DB = 'tabula_upgrade_test';

/** The migration files in order, each split into its statements. */
const migrations = readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((file) => ({ file, statements: readFileSync(DIR + file, 'utf8').split('--> statement-breakpoint') }));

let admin: postgres.Sql;
let client: postgres.Sql;
let upgradeUrl: string;

async function apply(files: typeof migrations) {
  for (const m of files) for (const s of m.statements) await client.unsafe(s);
}

/** Runs the migrator with the migrations up to number `last` only, as the release that had them did. */
async function migrateUpTo(c: postgres.Sql, last: number) {
  const old = mkdtempSync(join(tmpdir(), 'tabula-drizzle-'));
  try {
    cpSync(DIR, old, { recursive: true });
    const journalFile = join(old, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as { entries: { idx: number }[] };
    writeFileSync(journalFile, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx <= last) }));
    await migrate(drizzle({ client: c }), { migrationsFolder: old });
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  const url = new URL(inject('databaseUrl'));
  admin = postgres(url.href, { max: 1, onnotice: () => {} });
  await admin.unsafe(`DROP DATABASE IF EXISTS ${UPGRADE_DB}`);
  await admin.unsafe(`CREATE DATABASE ${UPGRADE_DB}`);
  url.pathname = `/${UPGRADE_DB}`;
  upgradeUrl = url.href;
  client = postgres(upgradeUrl, { max: 1, onnotice: () => {} });
});

afterAll(async () => {
  await client.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS ${UPGRADE_DB}`);
  await admin.end();
});

describe('upgrade to diacritics-free search (migrations 0011, 0012)', () => {
  it('makes accented content that existed before the upgrade searchable without diacritics', async () => {
    const before = migrations.filter((m) => m.file < '0011');
    const after = migrations.filter((m) => m.file >= '0011');
    expect(after.slice(0, 2).map((m) => m.file.slice(0, 4))).toEqual(['0011', '0012']);

    await apply(before);
    await client`INSERT INTO thoughts (title, body, source, edited_by) VALUES ('Grafická karta', 'Nová grafická karta', 'human', 'human')`;
    const old = await client`SELECT count(*)::int AS n FROM thoughts WHERE search @@ to_tsquery('simple', 'graficka:*')`;
    expect(old[0]!.n).toBe(0);

    await apply(after);
    const { db, close } = createDb(upgradeUrl);
    try {
      expect((await findThoughts(db, { query: 'graficka' })).map((h) => h.title)).toEqual(['Grafická karta']);
      expect((await findThoughts(db, { query: 'GRAFICKA' })).map((h) => h.title)).toEqual(['Grafická karta']);
    } finally {
      await close();
    }
  });
});

describe('upgrade to speaker recognition (migration 0013)', () => {
  it('leaves transcripts that existed before without diarization and without names', async () => {
    const name = 'tabula_upgrade_speakers';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0013')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO projects (id, name) VALUES ('demo', 'demo')`;
      const [r] = await c`INSERT INTO reports (project_id, title, source, edited_by) VALUES ('demo', 'Old report', 'human', 'human') RETURNING id`;
      const [a] = await c`
        INSERT INTO report_attachments (report_id, kind, mime, size, sha256, file_name, storage_key, created_by)
        VALUES (${r!.id}, 'audio', 'audio/wav', 10, 'x', 'voice.wav', 'k', 'human') RETURNING id`;
      await c`INSERT INTO report_transcripts (attachment_id, model, text, segments) VALUES (${a!.id}, 'large-v3', 'Ahoj.', ${c.json([{ start_ms: 0, end_ms: 900, text: 'Ahoj.' }])})`;
      for (const m of migrations.filter((x) => x.file >= '0013')) for (const s of m.statements) await c.unsafe(s);
      const rows = await c`SELECT diarization, speakers FROM report_transcripts`;
      expect([...rows]).toEqual([{ diarization: null, speakers: {} }]);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('upgrade to optional projects and Keep media (migration 0014)', () => {
  it('keeps the project of existing reports, sets keep_media to false, and takes a report without a project', async () => {
    const name = 'tabula_upgrade_reports';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0014')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO projects (id, name) VALUES ('demo', 'demo')`;
      await c`INSERT INTO reports (project_id, title, source, edited_by) VALUES ('demo', 'Old report', 'human', 'human')`;
      for (const m of migrations.filter((x) => x.file >= '0014')) for (const s of m.statements) await c.unsafe(s);
      expect([...(await c`SELECT project_id, keep_media FROM reports`)]).toEqual([{ project_id: 'demo', keep_media: false }]);
      await c`INSERT INTO reports (title, source, edited_by) VALUES ('Meeting', 'human', 'human')`;
      expect((await c`SELECT count(*)::int AS n FROM reports WHERE project_id IS NULL`)[0]!.n).toBe(1);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('upgrade to Fornax (migration 0016)', () => {
  it('puts running and queued jobs back in the queue without a Fornax job, and drops the workers table', async () => {
    const name = 'tabula_upgrade_fornax';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0016')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO projects (id, name) VALUES ('demo', 'demo')`;
      const [r] = await c`INSERT INTO reports (project_id, title, source, edited_by) VALUES ('demo', 'Old report', 'human', 'human') RETURNING id`;
      const attachment = async (key: string) => (await c`
        INSERT INTO report_attachments (report_id, kind, mime, size, sha256, file_name, storage_key, created_by)
        VALUES (${r!.id}, 'audio', 'audio/wav', 10, 'x', 'voice.wav', ${key}, 'human') RETURNING id`)[0]!.id as string;
      const running = await attachment('a');
      const queued = await attachment('b');
      const done = await attachment('c');
      await c`
        INSERT INTO report_jobs (attachment_id, status, attempts, run_after, lease_id, lease_until, worker, error, started_at)
        VALUES (${running}, 'running', 2, now() - interval '1 hour', gen_random_uuid(), now() + interval '5 minutes', 'studio-pc', 'the worker stopped answering (its lease ran out)', now())`;
      await c`INSERT INTO report_jobs (attachment_id, status, attempts, run_after) VALUES (${queued}, 'queued', 1, now() + interval '1 hour')`;
      await c`INSERT INTO report_jobs (attachment_id, status, attempts, finished_at) VALUES (${done}, 'done', 1, now())`;
      await c`INSERT INTO workers (name, version) VALUES ('studio-pc', '1.4.0')`;
      for (const m of migrations.filter((x) => x.file >= '0016')) for (const s of m.statements) await c.unsafe(s);
      const rows = await c`
        SELECT attachment_id, status, attempts, run_after <= now() AS due, error, started_at, fornax_job_id, fornax_change, note, progress, progress_message, submitting
        FROM report_jobs`;
      const by = (id: string) => rows.find((x) => x.attachment_id === id);
      expect(by(running)).toEqual({
        attachment_id: running, status: 'queued', attempts: 0, due: true, error: null, started_at: null,
        fornax_job_id: null, fornax_change: null, note: null, progress: null, progress_message: null, submitting: false,
      });
      expect(by(queued)).toMatchObject({ status: 'queued', attempts: 0, due: false, fornax_job_id: null, submitting: false });
      expect(by(done)).toMatchObject({ status: 'done', attempts: 1 });
      const columns = await c`SELECT column_name FROM information_schema.columns WHERE table_name = 'report_jobs'`;
      for (const gone of ['lease_id', 'lease_until', 'worker']) expect(columns.map((x) => x.column_name)).not.toContain(gone);
      expect((await c`SELECT to_regclass('public.workers') AS t`)[0]!.t).toBeNull();
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('reserving the slug "author" (migration 0021)', () => {
  it('stops with a clear error while a project has the slug', async () => {
    const name = 'tabula_upgrade_author';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0021')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO projects (id, name) VALUES ('author', 'Author')`;
      const reserve = migrations.find((m) => m.file.startsWith('0021'))!;
      await expect((async () => { for (const s of reserve.statements) await c.unsafe(s); })()).rejects.toThrow(/"author" is reserved/);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('reserving the slug "external" (migration 0026)', () => {
  it('stops with a clear error while a project has the slug', async () => {
    const name = 'tabula_upgrade_external';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0026')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO projects (id, name) VALUES ('external', 'External')`;
      const reserve = migrations.find((m) => m.file.startsWith('0026'))!;
      await expect((async () => { for (const s of reserve.statements) await c.unsafe(s); })()).rejects.toThrow(/"external" is reserved/);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });

  it('keeps existing messages valid and still enforces the sender rules', async () => {
    const name = 'tabula_upgrade_external_data';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0026')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO projects (id, name) VALUES ('alpha', 'Alpha'), ('beta', 'Beta')`;
      await c`INSERT INTO messages (to_project, from_project, type, title, body, source, created_by)
        VALUES ('beta', 'alpha', 'request', 'From a project', 'B', 'agent', 'a-agent'),
               ('beta', NULL, 'request', 'From the author', 'B', 'human', 'klara')`;
      const reserve = migrations.find((m) => m.file.startsWith('0026'))!;
      for (const s of reserve.statements) await c.unsafe(s);
      expect(await c`SELECT title, sender FROM messages ORDER BY title`).toEqual([
        { title: 'From a project', sender: null },
        { title: 'From the author', sender: null },
      ]);
      await c`INSERT INTO messages (to_project, from_project, sender, type, title, body, source, created_by)
        VALUES ('beta', NULL, 'claude.ai chat', 'request', 'External', 'B', 'agent', 'a-agent')`;
      await expect(c`INSERT INTO messages (to_project, from_project, type, title, body, source, created_by)
        VALUES ('beta', NULL, 'request', 'No description', 'B', 'agent', 'a-agent')`).rejects.toThrow(/messages_sender/);
      await expect(c`UPDATE messages SET sender = 'x' WHERE title = 'External'`).rejects.toThrow(/a sent message cannot be changed/);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('scope on access tokens (migration 0025)', () => {
  it('gives every existing access token the scope of its connection, and requires one from then on', async () => {
    const name = 'tabula_upgrade_token_scope';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0025')) for (const s of m.statements) await c.unsafe(s);
      const [client] = await c`INSERT INTO oauth_clients (client_name, redirect_uris) VALUES ('App', ARRAY['https://client.example.com/cb']) RETURNING id`;
      const connection = async (connName: string, resource: string, scope: string) =>
        (await c`
          INSERT INTO oauth_connections (client_id, name, resource, scope, redirect_uri)
          VALUES (${client!.id}, ${connName}, ${resource}, ${scope}, 'https://client.example.com/cb') RETURNING id`)[0]!.id as string;
      const klara = await connection('klara-app', 'app', 'app offline_access');
      const cli = await connection('tabula-cli', 'api', 'api');
      await c`INSERT INTO oauth_access_tokens (hash, connection_id, resource, expires_at) VALUES ('h1', ${klara}, 'app', now() + interval '1 hour')`;
      await c`INSERT INTO oauth_access_tokens (hash, connection_id, resource, expires_at) VALUES ('h2', ${cli}, 'api', now() + interval '1 hour')`;
      for (const m of migrations.filter((x) => x.file >= '0025')) for (const s of m.statements) await c.unsafe(s);
      expect(await c`SELECT hash, scope FROM oauth_access_tokens ORDER BY hash`).toEqual([
        { hash: 'h1', scope: 'app offline_access' },
        { hash: 'h2', scope: 'api' },
      ]);
      await expect(c`INSERT INTO oauth_access_tokens (hash, connection_id, resource, expires_at) VALUES ('h3', ${cli}, 'api', now())`).rejects.toThrow(/null value/);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('playbook slug on thoughts (migration 0028)', () => {
  it('leaves existing thoughts without a slug and enforces unique slugs from then on', async () => {
    const name = 'tabula_upgrade_playbook_slug';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0028')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO thoughts (title, source, edited_by) VALUES ('Old', 'human', 'human')`;
      for (const m of migrations.filter((x) => x.file >= '0028')) for (const s of m.statements) await c.unsafe(s);
      expect(await c`SELECT slug FROM thoughts`).toEqual([{ slug: null }]);
      await c`INSERT INTO thoughts (title, source, edited_by, slug) VALUES ('A', 'human', 'human', 'vault')`;
      await expect(c`INSERT INTO thoughts (title, source, edited_by, slug) VALUES ('B', 'human', 'human', 'vault')`).rejects.toThrow(/thoughts_slug_idx/);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('notes move into thoughts (migration 0029)', () => {
  const A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const C = '33333333-cccc-4ccc-8ccc-cccccccccccc';

  it('copies every note into a thought with the same id and drops notes', async () => {
    const name = 'tabula_upgrade_notes';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0029')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO notes (id, title, summary, body, tags, pinned, project_id, created_at, updated_at)
        VALUES (${A}, 'Tabula pre chat', 'Zhrnutie', 'Text', ${'{chat,mcp}'}::text[], true, 'global', '2026-11-10T10:00:00Z', '2026-11-10T16:57:25Z')`;
      await c`INSERT INTO notes (id, title, summary, body) VALUES (${B}, 'B', '', 'Len text')`;
      await c`INSERT INTO notes (id, title, summary, body) VALUES (${C}, 'C', 'Len zhrnutie', '')`;
      for (const m of migrations.filter((x) => x.file >= '0029')) for (const s of m.statements) await c.unsafe(s);
      const rows = await c`SELECT * FROM thoughts`;
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(rows).toHaveLength(3);
      expect(byId[A]).toMatchObject({ title: 'Tabula pre chat', body: 'Zhrnutie\n\nText', tags: ['chat', 'mcp'], pinned: true,
        archived: false, slug: null, source: 'human', edited_by: 'human', edited_by_model: null, version: 1 });
      expect(byId[A].created_at.toISOString()).toBe('2026-11-10T10:00:00.000Z');
      expect(byId[A].updated_at.toISOString()).toBe('2026-11-10T16:57:25.000Z');
      expect(byId[B].body).toBe('Len text');
      expect(byId[C].body).toBe('Len zhrnutie');
      expect((await c`SELECT to_regclass('notes') AS t`)[0]!.t).toBeNull();
      expect((await c`SELECT description FROM projects WHERE id = 'global'`)[0]!.description).toBe('Rules that apply to every project.');

      const { db, close } = createDb(url.href);
      try {
        const rec = await resolveRecord(db, 'tabula:' + A.slice(0, 8));
        expect(rec.type).toBe('thought');
        const found = await findThoughts(db, { query: 'zhrnut' });
        expect(found.map((t) => t.id).sort()).toEqual([A, C]);
      } finally {
        await close();
      }
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });

  it('stops and keeps the notes when a note does not fit a thought', async () => {
    const name = 'tabula_upgrade_notes_fail';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      for (const m of migrations.filter((x) => x.file < '0029')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO notes (title) VALUES (${'x'.repeat(201)})`;
      const move = migrations.find((m) => m.file.startsWith('0029'))!;
      await expect((async () => { for (const s of move.statements) await c.unsafe(s); })()).rejects.toThrow(/thoughts_title_len/);
      expect((await c`SELECT count(*)::int AS n FROM notes`)[0]!.n).toBe(1);
      expect((await c`SELECT count(*)::int AS n FROM thoughts`)[0]!.n).toBe(0);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('roles off for legacy state files (migration 0031)', () => {
  it('keeps roles on only for projects whose state files all belong to an agent', async () => {
    const name = 'tabula_upgrade_roles';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    // path, is_state, deleted
    type F = [string, boolean, boolean?];
    const shapes: Record<string, { files: F[]; on: boolean }> = {
      empty: { files: [], on: true },
      'default-agent': { files: [['docs/handoff/default-agent-agent.md', true]], on: true },
      'agent-with-state': { files: [['docs/agents/x.md', false], ['docs/handoff/x.md', true]], on: true },
      'prefixed-state': { files: [['docs/agents/x.md', false], ['docs/handoff/agent-x.md', true]], on: false },
      'outside-handoff': { files: [['docs/agents/a.md', false], ['docs/testaments/a.md', true]], on: false },
      'extra-state': { files: [['docs/agents/x.md', false], ['docs/handoff/x.md', true], ['docs/handoff/archive.md', true]], on: false },
      'default-with-agents': { files: [['docs/agents/x.md', false], ['docs/handoff/default-with-agents-agent.md', true]], on: false },
      'deleted-state': { files: [['docs/agents/x.md', false], ['docs/handoff/x.md', true], ['docs/testaments/old.md', true, true]], on: true },
      'unflagged-handoff': { files: [['docs/handoff/notes.md', false]], on: true },
    };
    try {
      for (const m of migrations.filter((x) => x.file < '0031')) for (const s of m.statements) await c.unsafe(s);
      await c`INSERT INTO projects (id, name) VALUES ('global', 'global') ON CONFLICT DO NOTHING`;
      await c`UPDATE projects SET roles_enabled = true WHERE id = 'global'`;
      for (const [id, shape] of Object.entries(shapes)) {
        await c`INSERT INTO projects (id, name) VALUES (${id}, ${id})`;
        for (const [path, isState, deleted] of shape.files) {
          await c`INSERT INTO project_files (project_id, path, content, sha256, size, updated_by, is_state, deleted_at)
            VALUES (${id}, ${path}, 'x', 'x', 1, 'cli', ${isState}, ${deleted ? new Date() : null})`;
        }
      }
      await c`INSERT INTO project_files (project_id, path, content, sha256, size, updated_by, is_state)
        VALUES ('global', 'docs/testaments/g.md', 'x', 'x', 1, 'cli', true)`;
      for (const m of migrations.filter((x) => x.file >= '0031')) for (const s of m.statements) await c.unsafe(s);
      const rows = await c`SELECT id, roles_enabled FROM projects WHERE id <> 'global'`;
      const flags = Object.fromEntries(rows.map((r) => [r.id, r.roles_enabled]));
      expect(flags).toEqual(Object.fromEntries(Object.entries(shapes).map(([id, s]) => [id, s.on])));
      // global is excluded: left as it was.
      expect((await c`SELECT roles_enabled FROM projects WHERE id = 'global'`)[0]!.roles_enabled).toBe(true);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('the approved state (migration 0032)', () => {
  it('upgrades a database with data through the migrator, takes approvals, and can be rolled back', async () => {
    const name = 'tabula_upgrade_approved';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      await migrateUpTo(c, 31);

      await c`INSERT INTO projects (id, name) VALUES ('alpha', 'Alpha'), ('beta', 'Beta')`;
      const [m] = await c`
        INSERT INTO messages (to_project, from_project, type, title, body, source, created_by, status, waiting_on, version)
        VALUES ('beta', 'alpha', 'request', 'T', 'B', 'agent', 'a-agent', 'waiting', 'author', 2) RETURNING id`;
      await c`INSERT INTO message_events (message_id, source, actor, version, from_status, to_status, waiting_on)
        VALUES (${m!.id}, 'agent', 'a-agent', 1, NULL, 'new', NULL), (${m!.id}, 'agent', 'b-agent', 2, 'new', 'waiting', 'author')`;
      await c`INSERT INTO webauthn_challenges (challenge_sha256, purpose, expires_at) VALUES ('h', 'login', now() + interval '5 minutes')`;
      const messagesBefore = await c`SELECT * FROM messages`;
      const eventsBefore = await c`SELECT * FROM message_events ORDER BY version`;
      const challengesBefore = await c`SELECT * FROM webauthn_challenges`;

      await expect(runMigrations(url.href)).resolves.toBeUndefined();

      expect([...(await c`SELECT * FROM messages`)]).toEqual([...messagesBefore]);
      expect([...(await c`SELECT * FROM message_events ORDER BY version`)]).toEqual(
        eventsBefore.map((e) => ({ ...e, passkey_name: null, passkey_credential_id: null })),
      );
      expect([...(await c`SELECT * FROM webauthn_challenges`)]).toEqual(challengesBefore.map((r) => ({ ...r, binding_sha256: null })));

      await c`UPDATE messages SET status = 'approved', waiting_on = NULL, version = 3 WHERE id = ${m!.id}`;
      await c`INSERT INTO message_events (message_id, source, actor, version, from_status, to_status, passkey_name, passkey_credential_id)
        VALUES (${m!.id}, 'human', 'human', 3, 'waiting', 'approved', 'Phone', 'cred-1')`;

      // The rollback to the previous release, which does not know the state.
      await c`UPDATE messages SET status = 'waiting', waiting_on = 'author', updated_at = clock_timestamp(), version = version + 1 WHERE status = 'approved'`;
      expect([...(await c`SELECT status, waiting_on, version FROM messages`)]).toEqual([{ status: 'waiting', waiting_on: 'author', version: 4 }]);
      expect([...(await c`SELECT to_status FROM message_events WHERE version = 3`)]).toEqual([{ to_status: 'approved' }]);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('permissions to add a passkey belong to a session (migration 0033)', () => {
  it('deletes those given without one, keeps the links and requires the session from then on', async () => {
    const name = 'tabula_upgrade_add_session';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      await migrateUpTo(c, 32);
      const [session] = await c`INSERT INTO ui_sessions (token_sha256, expires_at, verified_at) VALUES ('s', now() + interval '1 day', now()) RETURNING id`;
      for (const kind of ['add', 'link']) {
        const [r] = await c`INSERT INTO passkey_registrations (kind, token_sha256, expires_at) VALUES (${kind}, ${kind}, now() + interval '15 minutes') RETURNING id`;
        await c`INSERT INTO webauthn_challenges (challenge_sha256, purpose, registration_id, expires_at) VALUES (${kind}, 'register', ${r!.id}, now() + interval '5 minutes')`;
      }
      const linkBefore = await c`SELECT * FROM passkey_registrations WHERE kind = 'link'`;

      await expect(runMigrations(url.href)).resolves.toBeUndefined();

      expect([...(await c`SELECT * FROM passkey_registrations`)]).toEqual([{ ...linkBefore[0], session_id: null }]);
      expect([...(await c`SELECT challenge_sha256 FROM webauthn_challenges`)]).toEqual([{ challenge_sha256: 'link' }]);

      const insert = (kind: string, sessionId: string | null) =>
        c`INSERT INTO passkey_registrations (kind, token_sha256, expires_at, session_id) VALUES (${kind}, ${`${kind}-${sessionId}`}, now(), ${sessionId})`;
      await expect(insert('add', null)).rejects.toThrow(/passkey_registrations_session/);
      await expect(insert('link', session!.id)).rejects.toThrow(/passkey_registrations_session/);
      await insert('add', session!.id);
      await c`DELETE FROM ui_sessions`;
      expect([...(await c`SELECT kind FROM passkey_registrations`)]).toEqual([{ kind: 'link' }]);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('private notes (migrations 0034 and 0035)', () => {
  it('leaves thoughts and connections as they were and refuses a tombstone that still holds something', async () => {
    const name = 'tabula_upgrade_private_notes';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      await migrateUpTo(c, 33);
      await c`INSERT INTO thoughts (title, body, source, edited_by) VALUES ('Nápad', 'text', 'human', 'human')`;
      const [app] = await c`INSERT INTO oauth_clients (client_name, redirect_uris) VALUES ('An app', '{https://client.example.com/callback}') RETURNING id`;
      await c`INSERT INTO oauth_connections (client_id, name, resource, scope, redirect_uri) VALUES (${app!.id}, 'an-app', 'app', 'app', 'https://client.example.com/callback')`;
      const existing = async () => [
        [...(await c`SELECT * FROM thoughts`)], [...(await c`SELECT * FROM oauth_clients`)], [...(await c`SELECT * FROM oauth_connections`)],
      ];
      const before = await existing();
      expect(before.map((r) => r.length)).toEqual([1, 1, 1]);

      await expect(runMigrations(url.href)).resolves.toBeUndefined();
      expect(await existing()).toEqual(before);

      const live = {
        id: '00000000-0000-4000-8000-000000000001', name: 'a', body: 'b', extra: '', created: null, changed_at: 1,
        pinned: false, archived: false, version: 1, rev: 'r', deleted_at: null,
      };
      const tombstone = {
        ...live, id: '00000000-0000-4000-8000-000000000002', name: null, body: null, extra: null, changed_at: null,
        deleted_at: '2026-12-29T10:00:00Z',
      };
      const insert = async (row: Record<string, unknown>) => c`INSERT INTO private_notes ${c(row)}`;
      const leftovers = { name: 'a', body: 'b', extra: '', created: '2026', changed_at: 1, pinned: true, archived: true };
      for (const [column, value] of Object.entries(leftovers)) {
        await expect(insert({ ...tombstone, [column]: value }), column).rejects.toThrow(/private_notes_tombstone/);
      }
      for (const column of ['name', 'body', 'extra', 'changed_at']) {
        await expect(insert({ ...live, [column]: null }), column).rejects.toThrow(/private_notes_tombstone/);
      }
      await insert(tombstone);
      await insert(live);

      // Migration 0035: a connection may be made for the notes.
      await c`INSERT INTO oauth_connections (client_id, name, resource, scope, redirect_uri) VALUES (${app!.id}, 'a-notes-app', 'notes', 'notes', 'https://client.example.com/callback')`;
      expect([...(await c`SELECT name FROM oauth_connections WHERE resource = 'notes'`)]).toEqual([{ name: 'a-notes-app' }]);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});

describe('Inbox tokens for several projects (migrations 0036 and 0037)', () => {
  it('keeps every token on its project without the right to close, and can be rolled back and upgraded again', async () => {
    const name = 'tabula_upgrade_token_projects';
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(upgradeUrl);
    url.pathname = `/${name}`;
    const c = postgres(url.href, { max: 1, onnotice: () => {} });
    try {
      await migrateUpTo(c, 35);
      await c`INSERT INTO projects (id, name) VALUES ('alpha', 'Alpha'), ('beta', 'Beta')`;
      await c`INSERT INTO message_tokens (project_id, name, token_sha256, revoked_at) VALUES
        ('alpha', 'reader', 'h1', NULL), ('beta', 'reader', 'h2', NULL), ('beta', 'old', 'h3', now())`;
      const before = await c`SELECT id, name, token_sha256, created_at, last_used_at, revoked_at FROM message_tokens ORDER BY token_sha256`;

      await expect(runMigrations(url.href)).resolves.toBeUndefined();
      const tokens = () => c`SELECT t.token_sha256 AS h, p.project_id AS p, t.can_close AS close, t.revoked_at IS NOT NULL AS revoked
        FROM message_tokens t JOIN message_token_projects p ON p.token_id = t.id ORDER BY 1, 2`;
      expect([...(await c`SELECT id, name, token_sha256, created_at, last_used_at, revoked_at FROM message_tokens ORDER BY token_sha256`)]).toEqual([...before]);
      expect([...(await tokens())]).toEqual([
        { h: 'h1', p: 'alpha', close: false, revoked: false },
        { h: 'h2', p: 'beta', close: false, revoked: false },
        { h: 'h3', p: 'beta', close: false, revoked: true },
      ]);

      // The rollback to the previous release: it knows one project per token, so a token with more of them is revoked.
      const [multi] = await c`INSERT INTO message_tokens (name, token_sha256, can_close) VALUES ('multi', 'h4', true) RETURNING id`;
      await c`INSERT INTO message_token_projects VALUES (${multi!.id}, 'alpha'), (${multi!.id}, 'beta')`;
      await c.unsafe(`
        ALTER TABLE message_tokens ADD COLUMN project_id text REFERENCES projects(id) ON DELETE RESTRICT;
        UPDATE message_tokens t SET project_id = (SELECT min(p.project_id) FROM message_token_projects p WHERE p.token_id = t.id);
        UPDATE message_tokens t SET revoked_at = now()
          WHERE revoked_at IS NULL AND (SELECT count(*) FROM message_token_projects p WHERE p.token_id = t.id) > 1;
        ALTER TABLE message_tokens ALTER COLUMN project_id SET NOT NULL;`);
      await c`INSERT INTO message_tokens (project_id, name, token_sha256) VALUES ('alpha', 'made-by-old', 'h5')`;
      expect([...(await c`SELECT token_sha256 AS h, project_id AS p, revoked_at IS NOT NULL AS revoked FROM message_tokens ORDER BY 1`)]).toEqual([
        { h: 'h1', p: 'alpha', revoked: false }, { h: 'h2', p: 'beta', revoked: false }, { h: 'h3', p: 'beta', revoked: true },
        { h: 'h4', p: 'alpha', revoked: true }, { h: 'h5', p: 'alpha', revoked: false },
      ]);
      // And back up: the migrations are already recorded, so the column goes by hand.
      await c.unsafe(`
        INSERT INTO message_token_projects (token_id, project_id) SELECT id, project_id FROM message_tokens ON CONFLICT DO NOTHING;
        ALTER TABLE message_tokens DROP COLUMN project_id;`);
      expect([...(await tokens())].filter((t) => t.h === 'h5')).toEqual([{ h: 'h5', p: 'alpha', close: false, revoked: false }]);
    } finally {
      await c.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
    }
  });
});
