import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { refOf } from '@tabula/shared/refs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reportAttachments } from '../../src/db/schema.js';
import { putFile } from '../../src/domain/files.js';
import { createMemory } from '../../src/domain/memories.js';
import { createMessageToken } from '../../src/domain/message-tokens.js';
import { createMessage } from '../../src/domain/messages.js';
import { listNoteHeads } from '../../src/domain/private-notes.js';
import { createReport } from '../../src/domain/reports.js';
import { setSyncConfig } from '../../src/domain/sync-config.js';
import { createThought, HUMAN, updateThought } from '../../src/domain/thoughts.js';
import { buildApp } from '../../src/http/app.js';
import { MediaStore } from '../../src/media/store.js';
import { finishNextJob, issueTestAccessToken, seedProject, TEST_MCP_TOKEN, TEST_PUBLIC_URL, TEST_TOKEN, testConfig, useTestDb, useTestTokens } from '../helpers.js';
import { PNG, silentWav } from '../media-fixtures.js';
import { signedInCookie } from '../oauth-flow.js';

/**
 * No path an AI can take reaches the private notes, not even as a count or as "exists, but not for you". Every read is
 * compared with what it answered before the notes existed, and a note's id with an id nobody has.
 */

/** In the notes and in every other record, and sent in queries: a search that looked at the notes would find them. */
const WORD = 'kvasnica';
/** Only in the notes and never sent: wherever it appears, a note leaked. */
const MARKER = 'tajomstvoxyz';
const FILE = `docs/${WORD}.md`;
const OTHER_FILE = `docs/other-${WORD}.md`;

const db = useTestDb();
useTestTokens(db);
const mediaDir = mkdtempSync(join(tmpdir(), 'tabula-isolation-'));
const config = testConfig({
  // Nothing listens there: the status of the transcription is answered at once, without the network.
  fornax: { url: 'http://127.0.0.1:1', token: 'f'.repeat(32), priority: 'high' },
  media: { dir: mediaDir, maxBytes: 10 * 1024 * 1024, purgeAfterHours: 24, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
});
const store = new MediaStore(mediaDir, config.media.maxBytes);
let app: FastifyInstance;
let base: string;
beforeAll(async () => {
  app = await buildApp({ config, db, store });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(() => app.close());

// ---------- What is there besides the notes ----------

type Seed = Record<
  'rule' | 'file' | 'sha' | 'othersha' | 'thought' | 'thoughtref' | 'report' | 'photo' | 'audio' | 'document' | 'video' | 'message', string
>;

/** One record of every kind an agent can read, each with WORD in it; the file and the thought have an earlier version. */
async function seedRecords(): Promise<Seed> {
  await seedProject(db, 'demo');
  await seedProject(db, 'other');
  await setSyncConfig(db, 'demo', { sync: ['docs/**'], state: [] });
  const rule = await createMemory(db, { projectId: 'global', kind: 'rule', title: `Rule ${WORD}`, body: WORD, source: 'agent', agentLabel: 'test' });
  const put = async (path: string, content: string, baseSha256: string | null) => {
    const r = await putFile(db, 'demo', { path, content, baseSha256, isState: true }, 'cli');
    if (!r.ok) throw new Error('the file was not stored');
    return r.sha256;
  };
  const sha = await put(FILE, `# ${WORD} again`, await put(FILE, `# ${WORD}`, null));
  const files = await app.inject({ method: 'GET', url: '/api/projects/demo/files', headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  const file = /"id":"([0-9a-f-]{36})"/.exec(files.body)![1]!;
  const othersha = await put(OTHER_FILE, WORD, null);
  const thought = await createThought(db, { title: `Thought ${WORD}`, body: WORD, tags: [WORD] }, HUMAN);
  await updateThought(db, thought.id, { body: `${WORD} again`, expectedVersion: 1 }, HUMAN);
  const report = await createReport(db, { projectId: 'demo', title: `Report ${WORD}`, body: WORD }, HUMAN);
  const message = await createMessage(
    db, { to: 'demo', from: 'other', type: 'request', title: `Message ${WORD}`, body: WORD }, { source: 'agent', label: 'test' },
  );

  const upload = async (body: Buffer, type: string, name: string) => {
    const res = await fetch(`${base}/api/reports/${report.id}/attachments`, {
      method: 'POST', body: new Uint8Array(body), headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'content-type': type, 'x-file-name': name },
    });
    expect(res.status, name).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const photo = await upload(PNG, 'image/png', 'photo.png');
  const document = await upload(Buffer.from(`# ${WORD}\n`), 'text/markdown', 'text.md');
  const audio = await upload(silentWav(1), 'audio/wav', 'voice.wav');
  await finishNextJob(db, {
    language: 'sk', model: 'large-v3', durationMs: 20_000, diarization: { model: 'test', speakers: 2 },
    segments: [
      { start_ms: 12_000, end_ms: 15_000, text: `Kde je ${WORD}?`, speaker: 'S1' },
      { start_ms: 16_000, end_ms: 17_000, text: 'V chladničke.', speaker: 'S2' },
    ],
  });
  // A video whose frame is already saved: get_frame answers with it, so the test needs no ffmpeg.
  const attachment = { reportId: report.id, size: PNG.length, sha256: '0'.repeat(64), createdBy: 'human' };
  const [video] = await db
    .insert(reportAttachments)
    .values({ ...attachment, kind: 'video', mime: 'video/mp4', fileName: 'clip.mp4', storageKey: `${report.id}/${randomUUID()}.mp4`, durationMs: 3000 })
    .returning({ id: reportAttachments.id });
  const frame = `${report.id}/${randomUUID()}.jpg`;
  await store.writeBuffer(frame, PNG);
  await db.insert(reportAttachments).values({ ...attachment, kind: 'frame', mime: 'image/jpeg', fileName: 'frame.jpg', storageKey: frame, sourceId: video!.id, atMs: 1000 });
  return {
    rule: rule.id, file, sha, othersha, thought: thought.id, thoughtref: refOf(thought.id), report: report.id, photo, audio, document,
    video: video!.id, message: message.id,
  };
}

// ---------- The notes ----------

type NoteIds = { live: string; archived: string; deleted: string; twin: string; unused: string };

/** The client chooses a note's id, so the ids are known before the notes exist. */
function chooseNoteIds(s: Seed): NoteIds {
  const taken = new Set(Object.values(s).map((id) => id.slice(0, 4)));
  // Its first 4 characters are asked for too: they must not happen to be those of another record.
  const fresh = (): string => {
    const id = randomUUID();
    if (taken.has(id.slice(0, 4))) return fresh();
    taken.add(id.slice(0, 4));
    return id;
  };
  return {
    live: fresh(), archived: fresh(), deleted: fresh(), unused: fresh(),
    // Begins like the thought's id: if notes were looked up at all, the thought's reference would turn ambiguous.
    twin: s.thought.slice(0, 8) + randomUUID().slice(8),
  };
}

/** Creates the notes the way the web UI does; returns what no answer may contain unless the request sent it. */
async function createNotes(ids: NoteIds, cookie: string): Promise<string[]> {
  const revs: string[] = [];
  const send = async (method: 'PUT' | 'DELETE', url: string, payload?: object): Promise<string> => {
    const res = await app.inject({ method, url: `/api/private-notes/${url}`, headers: { cookie, origin: TEST_PUBLIC_URL }, ...(payload && { payload }) });
    expect(res.statusCode, res.body).toBe(200);
    revs.push(res.json().rev);
    return res.json().rev;
  };
  const put = (id: string, over: object = {}) =>
    send('PUT', id, {
      name: `${WORD}-${MARKER}`, body: `# ${WORD} ${MARKER}\n\n${WORD}`, extra: `tags: [${WORD}, ${MARKER}]`, created: new Date().toISOString(),
      changed_at: Date.now(), pinned: false, archived: false, base_rev: null, ...over,
    });
  // Changed once, so that an earlier version is there to leak as well.
  await put(ids.live, { body: `${WORD} ${MARKER} changed`, pinned: true, base_rev: await put(ids.live) });
  await put(ids.archived, { archived: true });
  await send('DELETE', `${ids.deleted}?base_rev=${await put(ids.deleted)}`);
  await put(ids.twin);
  const { unused: _, twin, ...own } = ids;
  return [MARKER, ...revs, twin, ...Object.values(own).flatMap((id) => [id, id.replaceAll('-', ''), refOf(id)])];
}

// ---------- Probes ----------

/** The forms in which a record's id is passed, with the hex of each. */
const formsOf = (id: string) => [id, refOf(id), `#${id.slice(0, 4)}`].map((ref) => ({ ref, hex: ref.replace(/^(tabula:|#)/, '') }));
type Form = ReturnType<typeof formsOf>[number];

/** In a probe: replaced by a note's id, in each form. The other names in braces are those of the Seed. */
const NOTE = '{note}';
const usesNote = (probe: unknown) => JSON.stringify(probe).includes(NOTE);
const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{([a-z]+)\}/g, (_, name: string) => {
    if (values[name] === undefined) throw new Error(`a probe names an unknown value: ${name}`);
    return values[name];
  });

/** Without what is new in every answer: the signatures of media links and the time an Inbox feed was read. */
const stable = (answer: string) =>
  answer.replace(/exp=\d+&sig=[\w-]+/g, 'signed').replace(/"next_(since|cursor)":"[^"]*"/g, '"next_$1":""');

const mask = (answer: string, id: string, form: Form) => answer.replaceAll(id, 'ID').replaceAll(form.hex, 'ID');

function expectNothingOfNotes(answer: string, sent: string, secrets: string[], what: string): void {
  for (const secret of secrets) if (!sent.includes(secret)) expect(answer, what).not.toContain(secret);
}

/** Asks for each note in each form, and for an id nobody has: only the id itself may differ. */
async function expectNotesUnknown(ids: NoteIds, secrets: string[], what: string, ask: (ref: string) => Promise<string>): Promise<void> {
  const unused = formsOf(ids.unused);
  const expected = [];
  for (const form of unused) expected.push(mask(await ask(form.ref), ids.unused, form));
  for (const kind of ['live', 'archived', 'deleted'] as const) {
    for (const [i, form] of formsOf(ids[kind]).entries()) {
      const answer = await ask(form.ref);
      expectNothingOfNotes(answer, form.ref, secrets, `${what}, ${kind} note as ${form.ref}`);
      expect(mask(answer, ids[kind], form), `${what}, ${kind} note as ${form.ref}`).toBe(expected[i]);
    }
  }
}

/**
 * Arguments for every MCP tool. A new tool or a new parameter fails the test until it is here; at least one probe of
 * each tool must succeed, because a call that only fails proves nothing. {thoughtref} is the short reference that would
 * turn ambiguous if the notes were looked up.
 */
const PROBES: Record<string, object[]> = {
  list_projects: [{}],
  recall: [{ project: 'demo' }, { project: 'demo', agent: 'demo-agent' }, { project: 'demo', include_state: false }, { project: 'global' }, { project: WORD }],
  search: [
    { query: WORD }, { query: WORD, project: 'demo' }, { query: WORD, kind: 'rule' }, { query: WORD, include_deprecated: true, limit: 50 }, { query: NOTE },
  ],
  get: [
    ...['{rule}', '{file}', '{thought}', '{thoughtref}', '{report}', '{photo}', '{audio}', '{document}', '{video}', '{message}'].map((id) => ({ id })),
    { id: `tabula:${WORD}` }, { id: NOTE },
  ],
  list_files: [{ project: 'demo' }],
  read_file: [
    { project: 'demo', path: FILE }, { project: 'demo', path: FILE, offset: 2 }, { project: 'demo', path: FILE, version: 1 },
    { project: 'demo', path: FILE, history: true }, { project: 'demo', path: WORD },
  ],
  find_thoughts: [{}, { query: WORD }, { tag: WORD }, { playbooks: true }, { limit: 1, offset: 1 }, { query: NOTE }],
  list_reports: [{}, { query: WORD, status: 'all' }, { project: 'demo' }, { project: 'none' }, { limit: 50 }, { query: NOTE }],
  get_report: [{ id: '{report}' }, { id: NOTE }],
  view_attachment: [{ id: '{photo}' }, { id: NOTE }],
  get_transcript: [{ attachment_id: '{audio}' }, { attachment_id: '{audio}', offset: 5 }, { attachment_id: NOTE }],
  get_document: [{ attachment_id: '{document}' }, { attachment_id: '{document}', offset: 2 }, { attachment_id: NOTE }],
  list_messages: [{ project: 'demo' }, { project: 'demo', status: 'all', limit: 50 }, { project: 'other', box: 'sent' }],
  get_message: [{ id: '{message}' }, { id: NOTE }],

  get_frame: [{ video_id: '{video}', at: 1 }, { video_id: NOTE, at: 1 }],
  remember: [
    { project: 'global', kind: 'fact', title: WORD, body: WORD, tags: [WORD] },
    { project: 'global', kind: 'fact', title: WORD, body: WORD, supersedes_id: NOTE },
  ],
  deprecate: [{ id: '{rule}', reason: WORD }, { id: NOTE, reason: WORD }],
  setup_project: [{ id: WORD, name: WORD, description: WORD }, { id: 'demo' }],
  write_file: [{ project: 'demo', path: `docs/new-${WORD}.md`, content: WORD }, { project: 'demo', path: FILE, content: WORD, base_sha256: '{sha}' }],
  delete_file: [{ project: 'demo', path: OTHER_FILE, base_sha256: '{othersha}' }],
  save_thought: [{ title: WORD, body: WORD, tags: [WORD], slug: WORD }],
  update_thought: [
    { id: '{thought}', title: WORD, body: WORD, tags: [WORD], expected_version: 2 }, { id: '{thoughtref}', append: WORD },
    { id: '{thoughtref}', slug: `${WORD}-2` }, { id: '{thoughtref}', archived: true }, { id: NOTE, append: WORD }, { id: NOTE, archived: true },
  ],
  create_report: [{ project: 'demo', title: WORD, description: WORD }],
  update_report: [
    { id: '{report}', title: WORD, triage: WORD, status: 'triaged', expected_version: 1 }, { id: '{report}', append_triage: WORD }, { id: NOTE, append_triage: WORD },
  ],
  name_speakers: [{ attachment_id: '{audio}', names: { S1: WORD } }, { attachment_id: NOTE, names: { S1: WORD } }],
  edit_transcript: [
    { attachment_id: '{audio}', edits: [{ at: '0:12', from: WORD, to: 'droždie' }] },
    { attachment_id: NOTE, edits: [{ at: '0:12', from: WORD, to: 'droždie' }] },
  ],
  send_message: [
    { to: 'demo', from: 'other', type: 'request', title: WORD, body: WORD, related_to: '{message}' },
    { to: 'demo', sender: WORD, type: 'report', title: WORD, body: WORD },
    { to: 'demo', from: 'other', type: 'request', title: WORD, body: WORD, related_to: NOTE },
  ],
  update_message: [
    { id: '{message}', as_project: 'demo', expected_version: 1, reply: WORD, status: 'waiting', waiting_on: 'sender' },
    { id: '{message}', as_project: 'demo', expected_version: 2, reply: WORD, status: 'done' },
    { id: NOTE, as_project: 'demo', expected_version: 1, reply: WORD, status: 'done' },
  ],
};
/** Tools that change something: never in the comparison with the time before the notes. Any other tool counts as a read. */
const WRITES = new Set([
  'get_frame', 'remember', 'deprecate', 'setup_project', 'write_file', 'delete_file', 'save_thought', 'update_thought', 'create_report',
  'update_report', 'name_speakers', 'edit_transcript', 'send_message', 'update_message',
]);

async function connect(): Promise<Client> {
  const client = new Client({ name: 'tabula-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TEST_MCP_TOKEN}` } } }));
  return client;
}
/** Everything a client is told before it calls a tool. */
async function introduction() {
  const client = await connect();
  try {
    return { instructions: client.getInstructions(), capabilities: client.getServerCapabilities(), tools: (await client.listTools()).tools };
  } finally {
    await client.close();
  }
}

/** Every GET route of the APIs, as registered: the tree of printRoutes, where a line continues the path of its parent. */
function apiGetRoutes(): string[] {
  const parents: string[] = [];
  const routes: string[] = [];
  for (const line of app.printRoutes({ method: 'GET', commonPrefix: false }).split('\n').filter((l) => l.trim())) {
    const m = /^((?:│ {3}| {4})*)[├└]── (\S+)( \(GET\))?$/.exec(line);
    if (!m) throw new Error(`printRoutes writes something else than this test reads: ${line}`);
    const depth = m[1]!.length / 4;
    parents[depth] = (depth ? parents[depth - 1]! : '') + m[2]!;
    if (m[3]) routes.push(parents[depth]!);
  }
  return routes.filter((r) => /^\/(api|app-api|inbox-api)(\/|$)/.test(r)).sort();
}

/** The route that serves a URL: a fixed segment wins over a parameter, as in the router. */
function routeOf(url: string, routes: string[]): string {
  const path = url.split('?')[0]!;
  const params = (route: string) => route.split(':').length;
  const matching = routes.filter((r) => new RegExp(`^${r.replace(/[.*]/g, '\\$&').replace(/:\w+/g, '[^/]+')}$`).test(path));
  const [route] = matching.sort((a, b) => params(a) - params(b));
  if (!route) throw new Error(`no route serves ${url}`);
  return route;
}

/** GET routes that give an app's token 403: only the person sees them. Checked in the test, with the live note's id. */
const ONLY_THE_PERSON = [
  '/api/private-notes', '/api/private-notes/', '/api/private-notes/:id', '/api/private-notes/:id/revisions', '/api/private-notes/:id/revisions/:version',
  '/api/auth/me', '/api/security', '/api/message-tokens',
];
/** GET routes that exist only to answer 404 in the shape of their API. Checked in the test. */
const NOTHING_THERE = ['/app-api', '/app-api/', '/app-api/*', '/inbox-api/v1', '/inbox-api/v1/', '/inbox-api/v1/*'];

describe('private notes', () => {
  it('are out of reach of every MCP tool', async () => {
    const s = await seedRecords();
    const ids = chooseNoteIds(s);
    const cookie = await signedInCookie(db);
    const client = await connect();
    try {
      const told = await introduction();
      const names = told.tools.map((t) => t.name).sort();
      expect(Object.keys(PROBES).sort()).toEqual(names);
      const unprobed = told.tools.flatMap((t) => {
        // The model is added to every call that writes.
        const sent = new Set([...PROBES[t.name]!.flatMap((args) => Object.keys(args)), ...(WRITES.has(t.name) ? ['model'] : [])]);
        return Object.keys(t.inputSchema.properties ?? {}).filter((key) => !sent.has(key)).map((key) => `${t.name}.${key}`);
      });
      expect(unprobed, 'parameters without a probe').toEqual([]);
      // Tools are all there is to probe: no resources, prompts or completions.
      expect(Object.keys(told.capabilities ?? {})).toEqual(['tools']);
      expect(JSON.stringify(told)).not.toMatch(/private.?notes?|notes-api/i);

      const reached = new Set<string>();
      const call = async (tool: string, args: object, note = ''): Promise<string> => {
        const filled = JSON.parse(fill(JSON.stringify(args), { ...s, note })) as Record<string, unknown>;
        const r = await client.callTool({ name: tool, arguments: WRITES.has(tool) ? { ...filled, model: 'test-model' } : filled });
        if (!r.isError) reached.add(tool);
        return stable(JSON.stringify({ content: r.content, isError: r.isError === true }));
      };
      const probes = Object.entries(PROBES).flatMap(([tool, list]) => list.map((args) => ({ tool, args, what: `${tool} ${JSON.stringify(args)}` })));
      const reads = probes.filter((p) => !WRITES.has(p.tool));
      const readAll = async () => {
        const answers: Array<{ what: string; sent: string; answer: string }> = [];
        for (const { tool, args, what } of reads) {
          const refs = usesNote(args) ? [ids.live, ids.archived, ids.deleted].flatMap((id) => formsOf(id).map((f) => f.ref)) : [''];
          for (const ref of refs) answers.push({ what: `${what} ${ref}`, sent: ref, answer: await call(tool, args, ref) });
        }
        return answers;
      };

      const before = await readAll();
      const secrets = await createNotes(ids, cookie);
      const heads = await listNoteHeads(db);
      expect(heads.map((h) => h.id).sort()).toEqual([ids.live, ids.archived, ids.deleted, ids.twin].sort());

      const after = await readAll();
      for (const [i, { what, sent, answer }] of after.entries()) {
        expectNothingOfNotes(answer, sent, secrets, what);
        expect(answer, what).toBe(before[i]!.answer);
      }
      expect(await introduction()).toEqual(told);

      // First the ids, which change nothing, and only then the calls that write.
      for (const { tool, args, what } of probes.filter((p) => usesNote(p.args))) {
        await expectNotesUnknown(ids, secrets, what, (ref) => call(tool, args, ref));
      }
      for (const { tool, args, what } of probes.filter((p) => WRITES.has(p.tool) && !usesNote(p.args))) {
        const answer = await call(tool, args);
        expect(answer, what).toContain('"isError":false');
        expectNothingOfNotes(answer, '', secrets, what);
      }
      expect([...reached].sort()).toEqual(names);
      expect(await listNoteHeads(db)).toEqual(heads);
    } finally {
      await client.close();
    }
  }, 240_000);

  it('are out of reach of every other API an app or an agent has', async () => {
    const s = await seedRecords();
    const ids = chooseNoteIds(s);
    const cookie = await signedInCookie(db);
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
    const appToken = (await issueTestAccessToken(db, { resource: 'app', name: 'klara', scope: 'app inbox:read offline_access' })).value;
    const inboxToken = (await createMessageToken(db, { projects: ['demo'], name: 'reader' })).value;
    const session = { cookie, origin: TEST_PUBLIC_URL };

    type Request = { as: string; headers: Record<string, string>; method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: object };
    const get = (as: string, headers: Record<string, string>, urls: string[]): Request[] => urls.map((url) => ({ as, headers, method: 'GET', url }));
    const API_READS = [
      `/api/search?q=${WORD}`, '/api/dashboard?tz=UTC', '/api/activity', '/api/activity?type=thoughts', '/api/recall/demo', '/api/projects',
      '/api/projects/demo/session-start', '/api/projects/demo/session-start?title=demo-agent', `/api/projects/demo/session-start?title=${WORD}`,
      '/api/projects/demo/agents', '/api/projects/demo/snippet', '/api/projects/demo/sync-config', '/api/projects/demo/files',
      `/api/projects/demo/files/content?path=${encodeURIComponent(FILE)}`, `/api/projects/demo/files/revisions?path=${encodeURIComponent(FILE)}`,
      `/api/projects/demo/files/revisions/content?version=1&path=${encodeURIComponent(FILE)}`,
      '/api/settings/copy-prompt', '/api/settings/tidy-prompt', '/api/settings/compact-prompt', '/api/transcription/status',
      `/api/thoughts?q=${WORD}`, '/api/thoughts?archived=all', '/api/thoughts/tags', '/api/thoughts/{thought}', '/api/thoughts/{thought}/revisions',
      `/api/memories?q=${WORD}`, '/api/memories?status=all',
      '/api/memories/{rule}', '/api/memories/{rule}/chain', `/api/reports?q=${WORD}`, '/api/reports?status=all', '/api/reports/counts', '/api/reports/{report}',
      '/api/reports/{report}/speaker-names', '/api/attachments/{document}/document', '/api/messages', '/api/messages?status=all',
      '/api/messages/counts', '/api/messages/groups', '/api/messages/{message}',
      // The thought whose id begins like a note's.
      '/api/resolve/{thoughtref}',
    ];
    const API_NOTE_READS = [
      '/api/resolve/{note}', '/api/search?q={note}', '/api/thoughts?q={note}', '/api/thoughts/{note}', '/api/thoughts/{note}/revisions', '/api/memories/{note}',
      '/api/memories/{note}/chain', '/api/reports/{note}', '/api/reports/{note}/speaker-names', '/api/attachments/{note}/document', '/api/messages/{note}',
    ];
    const reads: Request[] = [
      ...get('api token', bearer(TEST_TOKEN), [...API_READS, ...API_NOTE_READS]),
      ...get('session', session, [...API_READS, ...API_NOTE_READS]),
      ...get('app token', bearer(appToken), ['/app-api/v1/projects', '/app-api/v1/messages', '/app-api/v1/messages?status=all']),
      ...get('inbox token', bearer(inboxToken), ['/inbox-api/v1/messages', '/inbox-api/v1/messages/{message}', '/inbox-api/v1/messages/{note}']),
    ];
    const write = (as: string, headers: Record<string, string>, method: Request['method'], url: string, payload?: object): Request => ({ as, headers, method, url, payload });
    const noteWrites: Request[] = [
      ...([['api token', bearer(TEST_TOKEN)], ['session', session]] as const).flatMap(([as, headers]) => [
        write(as, headers, 'PATCH', '/api/thoughts/{note}', { archived: true }),
        write(as, headers, 'PATCH', '/api/memories/{note}', { title: WORD }),
        write(as, headers, 'PATCH', '/api/reports/{note}', { status: 'triaged' }),
        write(as, headers, 'PATCH', '/api/messages/{note}', { expected_version: 1, status: 'done' }),
        write(as, headers, 'POST', '/api/memories', { projectId: 'global', kind: 'fact', title: WORD, body: WORD, supersedesId: NOTE }),
        ...['thoughts', 'memories', 'reports', 'attachments', 'messages'].map((kind) => write(as, headers, 'DELETE', `/api/${kind}/{note}`)),
      ]),
      write('app token', bearer(appToken), 'POST', '/app-api/v1/messages', { to: 'demo', type: 'request', title: WORD, body: WORD, related_to: NOTE }),
      write('inbox token', bearer(inboxToken), 'PATCH', '/inbox-api/v1/messages/{note}', { expected_version: 1, status: 'done' }),
    ];

    const nameOf = (r: Request) => `${r.method} ${r.url} (${r.as})`;
    const ask = async (r: Request, note = ''): Promise<{ status: number; answer: string }> => {
      const url = fill(r.url, Object.fromEntries(Object.entries({ ...s, note }).map(([k, v]) => [k, encodeURIComponent(v)])));
      const res = await app.inject({
        method: r.method, url, headers: r.headers,
        ...(r.payload && { payload: JSON.parse(fill(JSON.stringify(r.payload), { ...s, note })) as object }),
      });
      return { status: res.statusCode, answer: `${res.statusCode} ${stable(res.body)}` };
    };
    const readAll = async () => {
      const answers: Array<{ what: string; sent: string; answer: string }> = [];
      for (const r of reads) {
        const refs = r.url.includes(NOTE) ? [ids.live, ids.archived, ids.deleted].flatMap((id) => formsOf(id).map((f) => f.ref)) : [''];
        for (const ref of refs) {
          const { status, answer } = await ask(r, ref);
          // A refused request would prove nothing.
          if (!ref) expect(status, nameOf(r)).toBe(200);
          answers.push({ what: `${nameOf(r)} ${ref}`, sent: ref, answer });
        }
      }
      return answers;
    };

    // A new route fails here until it is asked above; a probe with a note's id alone does not count, it only gets errors.
    const routes = apiGetRoutes();
    const asked = reads.filter((r) => !r.url.includes(NOTE)).map((r) => routeOf(r.url, routes));
    expect([...new Set([...asked, ...ONLY_THE_PERSON, ...NOTHING_THERE])].sort()).toEqual(routes);

    const before = await readAll();
    const secrets = await createNotes(ids, cookie);
    const heads = await listNoteHeads(db);
    expect(heads).toHaveLength(4);
    const statusOf = async (route: string, token: string) =>
      (await app.inject({ method: 'GET', url: route.replace(':id', ids.live).replace(':version', '1'), headers: bearer(token) })).statusCode;
    for (const route of ONLY_THE_PERSON) expect(await statusOf(route, TEST_TOKEN), route).toBe(403);
    for (const route of NOTHING_THERE) expect(await statusOf(route, route.startsWith('/app-api') ? appToken : inboxToken), route).toBe(404);

    const after = await readAll();
    for (const [i, { what, sent, answer }] of after.entries()) {
      expectNothingOfNotes(answer, sent, secrets, what);
      expect(answer, what).toBe(before[i]!.answer);
    }
    for (const r of [...reads.filter((x) => x.url.includes(NOTE)), ...noteWrites]) {
      await expectNotesUnknown(ids, secrets, nameOf(r), async (ref) => (await ask(r, ref)).answer);
    }
    expect(await listNoteHeads(db)).toEqual(heads);
  }, 240_000);
});
