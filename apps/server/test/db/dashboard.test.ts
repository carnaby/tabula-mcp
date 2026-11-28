import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { refOf } from '@tabula/shared/refs';
import { describe, expect, it } from 'vitest';
import {
  projectFileRevisions, projectFiles, projects, reportAttachments, reportJobs, reports, reportTranscripts, thoughts,
} from '../../src/db/schema.js';
import { dashboard, LARGE_FILE_BYTES } from '../../src/domain/dashboard.js';
import { deleteFile, putFile, setStatePaths } from '../../src/domain/files.js';
import { recallDigests } from '../../src/domain/recall.js';
import { seedProject, useTestDb } from '../helpers.js';

const db = useTestDb();
/** A moment `hours` before the real now: the dashboard compares with the real clock. */
const ago = (hours: number) => new Date(Date.now() - hours * 3600_000);

async function report(o: {
  title: string; project?: string | null; status?: 'new' | 'triaged' | 'done'; created: Date; updated?: Date; version?: number; keepMedia?: boolean;
}) {
  const [r] = await db
    .insert(reports)
    .values({
      projectId: o.project === undefined ? 'demo' : o.project, title: o.title, status: o.status ?? 'new', source: 'human', editedBy: 'human',
      version: o.version ?? 1, keepMedia: o.keepMedia ?? false, createdAt: o.created, updatedAt: o.updated ?? o.created,
      closedAt: o.status === 'done' ? (o.updated ?? o.created) : null,
    })
    .returning();
  return r!;
}

type JobState = { status: 'queued' | 'running' | 'done' | 'failed'; runAfter?: Date; finishedAt?: Date; error?: string };

/** A voice note of a report, with its transcription job and its transcript as asked. */
async function recording(reportId: string, o: { job?: JobState; transcribed?: boolean; purged?: boolean } = {}) {
  const id = randomUUID();
  await db.insert(reportAttachments).values({
    id, reportId, kind: 'audio', mime: 'audio/wav', size: 10, sha256: 'x', fileName: 'voice.wav', storageKey: `${reportId}/${id}.wav`,
    createdBy: 'human', purgedAt: o.purged ? new Date() : null,
  });
  if (o.job) {
    await db.insert(reportJobs).values({
      attachmentId: id, status: o.job.status, runAfter: o.job.runAfter ?? new Date(), finishedAt: o.job.finishedAt ?? null, error: o.job.error ?? null,
    });
  }
  if (o.transcribed) await db.insert(reportTranscripts).values({ attachmentId: id, model: 'large-v3', text: 'Ahoj', segments: [] });
  return id;
}

/** A document of a report with its parse job as asked. */
async function parseJob(reportId: string, o: { job?: JobState; purged?: boolean; fileName?: string } = {}) {
  const id = randomUUID();
  await db.insert(reportAttachments).values({
    id, reportId, kind: 'document', mime: 'application/pdf', size: 10, sha256: 'x', fileName: o.fileName ?? 'Zmluva.pdf', storageKey: `${reportId}/${id}.pdf`,
    createdBy: 'human', purgedAt: o.purged ? new Date() : null,
  });
  if (o.job) {
    await db.insert(reportJobs).values({
      attachmentId: id, kind: 'parse', status: o.job.status, runAfter: o.job.runAfter ?? new Date(), finishedAt: o.job.finishedAt ?? null, error: o.job.error ?? null,
    });
  }
  return id;
}

describe('dashboard: waiting for you', () => {
  it('lists new and triaged reports and failed transcriptions of open reports, oldest first', async () => {
    await seedProject(db, 'demo');
    const freshAt = ago(2);
    const failedAt = ago(1);
    const meetingAt = ago(72);
    const triagedAt = ago(30);
    const fresh = await report({ title: 'Fresh bug', created: freshAt });
    const meeting = await report({ title: 'Weekly planning', project: null, created: meetingAt });
    const triaged = await report({ title: 'Player freezes', status: 'triaged', created: ago(100), updated: triagedAt, version: 2 });
    const failed = await recording(fresh.id, { job: { status: 'failed', finishedAt: failedAt, error: 'ffmpeg exited with 1' } });

    const d = await dashboard(db);
    expect(d.waiting.map((w) => [w.type, w.title])).toEqual([
      ['new_report', 'Weekly planning'],
      ['triaged', 'Player freezes'],
      ['new_report', 'Fresh bug'],
      ['transcription_failed', 'Fresh bug'],
    ]);
    expect(d.waiting[0]).toMatchObject({ id: meeting.id, ref: refOf(meeting.id), project: null, since: meetingAt.toISOString(), version: 1, transcript: null });
    expect(d.waiting[1]).toMatchObject({ id: triaged.id, project: 'demo', since: triagedAt.toISOString(), version: 2 });
    expect(d.waiting[2]).toMatchObject({ id: fresh.id, since: freshAt.toISOString(), transcript: 'failed', media: 1 });
    expect(d.waiting[3]).toMatchObject({
      id: fresh.id, ref: refOf(fresh.id), attachment_id: failed, file_name: 'voice.wav', error: 'ffmpeg exited with 1', since: failedAt.toISOString(),
    });
  });

  it('shows the strongest transcript state across the recordings: running, queued, failed, done', async () => {
    await seedProject(db, 'demo');
    const mixedRunning = await report({ title: 'Running and queued', created: ago(9) });
    await recording(mixedRunning.id, { job: { status: 'queued' } });
    await recording(mixedRunning.id, { job: { status: 'running' } });
    const mixedFailed = await report({ title: 'Failed and done', created: ago(8) });
    await recording(mixedFailed.id, { job: { status: 'done' }, transcribed: true });
    await recording(mixedFailed.id, { job: { status: 'failed', finishedAt: ago(1) } });
    const queuedFailed = await report({ title: 'Queued and failed', created: ago(7) });
    await recording(queuedFailed.id, { job: { status: 'failed', finishedAt: ago(1) } });
    await recording(queuedFailed.id, { job: { status: 'queued' } });

    const by = Object.fromEntries((await dashboard(db)).waiting.filter((w) => w.type === 'new_report').map((w) => [w.title, w]));
    expect(by['Running and queued']).toMatchObject({ transcript: 'running', media: 2 });
    expect(by['Failed and done']).toMatchObject({ transcript: 'failed', media: 2 });
    expect(by['Queued and failed']).toMatchObject({ transcript: 'queued', media: 2 });
  });

  it('leaves out closed reports, and failed transcriptions of closed reports or deleted recordings', async () => {
    await seedProject(db, 'demo');
    const closed = await report({ title: 'Closed one', status: 'done', created: ago(50), updated: ago(10), version: 2 });
    await recording(closed.id, { job: { status: 'failed', finishedAt: ago(5) } });
    const open = await report({ title: 'Open one', created: ago(5) });
    await recording(open.id, { job: { status: 'failed', finishedAt: ago(4) }, purged: true });

    const d = await dashboard(db);
    expect(d.waiting.map((w) => [w.type, w.title])).toEqual([['new_report', 'Open one']]);
  });

  it('tells how the recordings of a new report stand and counts those on disk, with Keep media', async () => {
    await seedProject(db, 'demo');
    const done = await report({ title: 'Done', created: ago(9) });
    await recording(done.id, { job: { status: 'done' }, transcribed: true });
    const waiting = await report({ title: 'Waiting', created: ago(8), keepMedia: true });
    await recording(waiting.id, { job: { status: 'queued' } });
    await recording(waiting.id, { job: { status: 'done' }, transcribed: true });
    const running = await report({ title: 'Running', created: ago(7) });
    await recording(running.id, { job: { status: 'running' } });
    await report({ title: 'Text only', created: ago(6) });

    const by = Object.fromEntries((await dashboard(db)).waiting.map((w) => [w.title, w]));
    expect(by.Done).toMatchObject({ transcript: 'done', media: 1, keep_media: false });
    expect(by.Waiting).toMatchObject({ transcript: 'queued', media: 2, keep_media: true });
    expect(by.Running).toMatchObject({ transcript: 'running', media: 1 });
    expect(by['Text only']).toMatchObject({ transcript: null, media: 0 });
  });

  it('does not count a purged recording in a report', async () => {
    await seedProject(db, 'demo');
    const r = await report({ title: 'Reopened', created: ago(60) });
    await recording(r.id, { job: { status: 'done' }, transcribed: true, purged: true });
    await recording(r.id, { job: { status: 'done' }, transcribed: true });
    expect((await dashboard(db)).waiting).toEqual([expect.objectContaining({ title: 'Reopened', media: 1 })]);
  });

  it('counts documents on disk with the recordings as the media that closing deletes', async () => {
    await seedProject(db, 'demo');
    const r = await report({ title: 'Contract', created: ago(5) });
    await recording(r.id, { job: { status: 'done' }, transcribed: true });
    for (const purged of [false, false, true]) {
      const id = randomUUID();
      await db.insert(reportAttachments).values({
        id, reportId: r.id, kind: 'document', mime: 'application/pdf', size: 10, sha256: 'x', fileName: 'a.pdf', storageKey: `${r.id}/${id}.pdf`,
        createdBy: 'human', purgedAt: purged ? new Date() : null,
      });
    }
    const docsOnly = await report({ title: 'Documents only', created: ago(4) });
    const id = randomUUID();
    await db.insert(reportAttachments).values({
      id, reportId: docsOnly.id, kind: 'document', mime: 'text/plain; charset=utf-8', size: 3, sha256: 'x', fileName: 'a.txt',
      storageKey: `${docsOnly.id}/${id}.txt`, createdBy: 'human',
    });
    await report({ title: 'Text only', created: ago(3) });

    const by = Object.fromEntries((await dashboard(db)).waiting.map((w) => [w.title, w]));
    expect(by.Contract).toMatchObject({ transcript: 'done', media: 3 });
    expect(by['Documents only']).toMatchObject({ transcript: null, media: 1 });
    expect(by['Text only']).toMatchObject({ media: 0 });
  });

  it('does not call a report failed because of a purged recording', async () => {
    await seedProject(db, 'demo');
    const r = await report({ title: 'Reopened', created: ago(60) });
    await recording(r.id, { job: { status: 'failed', finishedAt: ago(5) }, purged: true });
    await recording(r.id, { job: { status: 'done' }, transcribed: true });
    expect((await dashboard(db)).waiting).toEqual([expect.objectContaining({ type: 'new_report', transcript: 'done' })]);
  });
});

describe('dashboard: documents', () => {
  it('lists a failed reading of a document of an open report, not of a closed report or a deleted file', async () => {
    await seedProject(db, 'demo');
    const failedAt = ago(1);
    const open = await report({ title: 'Open one', created: ago(5) });
    const doc = await parseJob(open.id, { job: { status: 'failed', finishedAt: failedAt, error: 'boom' } });
    await parseJob(open.id, { job: { status: 'failed', finishedAt: ago(2), error: 'gone' }, purged: true, fileName: 'Deleted.pdf' });
    const closed = await report({ title: 'Closed one', status: 'done', created: ago(50), updated: ago(10), version: 2 });
    await parseJob(closed.id, { job: { status: 'failed', finishedAt: ago(5), error: 'old' } });

    const d = await dashboard(db);
    expect(d.waiting.filter((w) => w.type === 'document_failed')).toEqual([
      expect.objectContaining({ id: open.id, attachment_id: doc, file_name: 'Zmluva.pdf', error: 'boom', since: failedAt.toISOString(), transcript: null }),
    ]);
  });

  it('leaves the transcript state of a report to its recordings', async () => {
    await seedProject(db, 'demo');
    const r = await report({ title: 'Mixed', created: ago(5) });
    await recording(r.id, { job: { status: 'done' }, transcribed: true });
    await parseJob(r.id, { job: { status: 'failed', finishedAt: ago(1), error: 'boom' } });
    const d = await dashboard(db);
    expect(d.waiting.find((w) => w.type === 'new_report')).toMatchObject({ transcript: 'done' });
  });

  it('counts documents that waited for the worker more than 24 hours in the Fornax warning', async () => {
    await seedProject(db, 'demo');
    const r = await report({ title: 'Meeting', created: ago(40) });
    await recording(r.id, { job: { status: 'queued', runAfter: ago(25) } });
    await parseJob(r.id, { job: { status: 'queued', runAfter: ago(23) } });
    expect((await dashboard(db)).warnings.filter((w) => w.type === 'recordings_waiting')).toEqual([
      expect.objectContaining({ count: 1 }),
    ]);
    const oldest = ago(26);
    await parseJob(r.id, { job: { status: 'queued', runAfter: oldest } });
    await parseJob(r.id, { job: { status: 'queued', runAfter: ago(50) }, purged: true });
    const closed = await report({ title: 'Closed', status: 'done', created: ago(80), updated: ago(70), version: 2 });
    await parseJob(closed.id, { job: { status: 'queued', runAfter: ago(60) } });
    expect((await dashboard(db)).warnings.filter((w) => w.type === 'recordings_waiting')).toEqual([
      { type: 'recordings_waiting', project: null, count: 2, oldest: oldest.toISOString() },
    ]);
    const off = await dashboard(db, new Date(), { transcriptionEnabled: false });
    expect(off.warnings.filter((w) => w.type === 'recordings_waiting')).toEqual([]);
  });
});

describe('dashboard: warnings', () => {
  it('warns about a recall that had to be trimmed, with its steps, and not about one that fits', async () => {
    await seedProject(db, 'alpha');
    await seedProject(db, 'beta');
    const state = Array.from({ length: 600 }, (_, i) => `- Step ${i}: something that happened in this session.`).join('\n');
    await putFile(db, 'alpha', { path: 'docs/handoff/alpha-agent.md', content: state, baseSha256: null }, 'cli');
    await setStatePaths(db, 'alpha', ['docs/handoff/alpha-agent.md']);
    await putFile(db, 'beta', { path: 'docs/plan.md', content: 'Plan', baseSha256: null }, 'cli');

    const d = await dashboard(db);
    const alpha = (await recallDigests(db, [{ id: 'alpha', rolesEnabled: true }])).get('alpha')![0]!.digest;
    expect(d.warnings.filter((w) => w.type === 'recall_trimmed')).toEqual([
      { type: 'recall_trimmed', project: 'alpha', steps: ['state-truncated'], tokens: alpha.tokens },
    ]);
  });

  it('judges the recall of each agent on its own: two agents under budget together over warn about nothing', async () => {
    await seedProject(db, 'acme');
    const put = (path: string, content: string) => putFile(db, 'acme', { path, content, baseSha256: null, force: true, isState: path.startsWith('docs/handoff/') }, 'cli');
    const medium = 'a short line of state\n'.repeat(320);
    await put('docs/agents/acme-agent.md', '# Agent');
    await put('docs/agents/ships-3d.md', '# Agent');
    await put('docs/handoff/acme-agent.md', medium);
    await put('docs/handoff/ships-3d.md', medium);

    const fits = await dashboard(db);
    expect(fits.warnings.filter((w) => w.type === 'recall_trimmed')).toEqual([]);
    const together = await recallDigests(db, [{ id: 'acme', rolesEnabled: false }]);
    expect(together.get('acme')![0]!.digest.trimmed).toContain('state-truncated');
    const [first, second] = (await recallDigests(db, [{ id: 'acme', rolesEnabled: true }])).get('acme')!;
    expect(fits.projects[0]!.recall_tokens).toBe(Math.max(first!.digest.tokens, second!.digest.tokens));

    // One agent over the budget: a warning that names it; the other stays quiet.
    await put('docs/handoff/ships-3d.md', Array.from({ length: 600 }, (_, i) => `- Step ${i}: something that happened.`).join('\n'));
    const over = await dashboard(db);
    const ships = (await recallDigests(db, [{ id: 'acme', rolesEnabled: true }])).get('acme')!.find((e) => e.agent === 'ships-3d')!;
    expect(over.warnings.filter((w) => w.type === 'recall_trimmed')).toEqual([
      { type: 'recall_trimmed', project: 'acme', agent: 'ships-3d', steps: ['state-truncated'], tokens: ships.digest.tokens },
    ]);
    expect(over.projects[0]!.recall_tokens).toBe(ships.digest.tokens);
  });

  it('warns without an agent when roles are off', async () => {
    await seedProject(db, 'acme');
    await db.update(projects).set({ rolesEnabled: false }).where(eq(projects.id, 'acme'));
    const big = Array.from({ length: 600 }, (_, i) => `- Step ${i}: something that happened.`).join('\n');
    await putFile(db, 'acme', { path: 'docs/handoff/state.md', content: big, baseSha256: null }, 'cli');
    await setStatePaths(db, 'acme', ['docs/handoff/state.md']);
    const warnings = (await dashboard(db)).warnings.filter((w) => w.type === 'recall_trimmed');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toHaveProperty('agent');
  });

  it('warns about a file just over half the file limit, not one at it or just under it, and not a deleted one', async () => {
    await seedProject(db, 'demo');
    const put = (path: string, bytes: number) => putFile(db, 'demo', { path, content: 'a'.repeat(bytes), baseSha256: null }, 'cli');
    await put('logs/over.txt', LARGE_FILE_BYTES + 1);
    await put('logs/at.txt', LARGE_FILE_BYTES);
    await put('logs/under.txt', LARGE_FILE_BYTES - 1);
    await put('logs/gone.txt', LARGE_FILE_BYTES + 10);
    await deleteFile(db, 'demo', 'logs/gone.txt');

    const d = await dashboard(db);
    expect(d.warnings.filter((w) => w.type === 'large_file')).toEqual([
      {
        type: 'large_file', project: 'demo', id: expect.any(String), ref: expect.stringMatching(/^tabula:[0-9a-f]{8}$/), path: 'logs/over.txt',
        size: LARGE_FILE_BYTES + 1, limit: 1_048_576,
      },
    ]);
  });

  it('warns about recordings that have waited for the worker more than 24 hours', async () => {
    await seedProject(db, 'demo');
    const r = await report({ title: 'Meeting', created: ago(40) });
    await recording(r.id, { job: { status: 'queued', runAfter: ago(23) } });
    expect((await dashboard(db)).warnings.filter((w) => w.type === 'recordings_waiting')).toEqual([]);

    const oldest = ago(30);
    await recording(r.id, { job: { status: 'queued', runAfter: ago(25) } });
    await recording(r.id, { job: { status: 'queued', runAfter: oldest } });
    expect((await dashboard(db)).warnings.filter((w) => w.type === 'recordings_waiting')).toEqual([
      { type: 'recordings_waiting', project: null, count: 2, oldest: oldest.toISOString() },
    ]);
  });

  it('has no recordings warning on a server without a worker, and says so', async () => {
    await seedProject(db, 'demo');
    const r = await report({ title: 'Meeting', created: ago(60) });
    await recording(r.id, { job: { status: 'queued', runAfter: ago(25) } });
    const off = await dashboard(db, new Date(), { transcriptionEnabled: false });
    expect(off.warnings.filter((w) => w.type === 'recordings_waiting')).toEqual([]);
    expect(off.transcription_enabled).toBe(false);
    const on = await dashboard(db);
    expect(on.warnings.filter((w) => w.type === 'recordings_waiting')).toHaveLength(1);
    expect(on.transcription_enabled).toBe(true);
  });

  it('does not warn about a large file of global: the web has no file view for it', async () => {
    await putFile(db, 'global', { path: 'rules/big.md', content: 'a'.repeat(LARGE_FILE_BYTES + 1), baseSha256: null }, 'cli');
    expect((await dashboard(db)).warnings.filter((w) => w.type === 'large_file')).toEqual([]);
  });

  it('does not warn about a purged recording that waited more than 24 hours: the worker skips it', async () => {
    await seedProject(db, 'demo');
    const r = await report({ title: 'Meeting', created: ago(60) });
    await recording(r.id, { job: { status: 'queued', runAfter: ago(40) }, purged: true });
    expect((await dashboard(db)).warnings.filter((x) => x.type === 'recordings_waiting')).toEqual([]);
  });
});

describe('dashboard: projects', () => {
  it('lists the projects by activity with file and open report counts and the recall estimate, without global', async () => {
    await seedProject(db, 'alpha');
    await seedProject(db, 'beta');
    await report({ title: 'Open', project: 'beta', created: ago(48) });
    await report({ title: 'Triaged', project: 'beta', status: 'triaged', created: ago(49) });
    await report({ title: 'Closed', project: 'beta', status: 'done', created: ago(50) });
    await putFile(db, 'beta', { path: 'docs/a.md', content: 'A', baseSha256: null }, 'cli');
    await putFile(db, 'alpha', { path: 'docs/b.md', content: 'B', baseSha256: null }, 'cli');
    await putFile(db, 'alpha', { path: 'docs/c.md', content: 'C', baseSha256: null }, 'cli');

    const d = await dashboard(db);
    expect(d.projects.map((p) => p.id)).toEqual(['alpha', 'beta']);
    expect(d.projects[0]).toMatchObject({ name: 'alpha', file_count: 2, open_reports: 0 });
    expect(d.projects[1]).toMatchObject({ name: 'beta', file_count: 1, open_reports: 2 });
    expect(d.projects[0]!.last_activity_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const digests = await recallDigests(db, [{ id: 'alpha', rolesEnabled: true }, { id: 'beta', rolesEnabled: true }]);
    expect(d.projects.map((p) => p.recall_tokens)).toEqual([digests.get('alpha')![0]!.digest.tokens, digests.get('beta')![0]!.digest.tokens]);
    expect(d.recall_budget).toBe(3000);
  });
});

describe('dashboard: activity bars', () => {
  const NOW = new Date('2026-11-10T12:00:00Z');
  const at = (iso: string) => new Date(iso);
  async function fileAt(project: string, path: string, iso: string, o: { deleted?: boolean; version?: number } = {}) {
    const [f] = await db
      .insert(projectFiles)
      .values({
        projectId: project, path, content: 'x', sha256: 'x', size: 1, updatedBy: 'cli', version: o.version ?? 1,
        createdAt: at(iso), updatedAt: at(iso), deletedAt: o.deleted ? at(iso) : null,
      })
      .returning();
    return f!;
  }
  const activity = async (id: string, tz?: string) => (await dashboard(db, NOW, { tz })).projects.find((p) => p.id === id)!.activity;

  it('counts the changes of each local day, oldest first, today last', async () => {
    await seedProject(db, 'alpha');
    await seedProject(db, 'beta');
    // Bratislava is UTC+1 in November: local midnight is 23:00 UTC. 22:59:59 is still the 9th, 23:00:00 is the 10th.
    await fileAt('alpha', 'docs/a.md', '2026-11-09T22:59:59Z');
    await fileAt('alpha', 'docs/b.md', '2026-11-09T23:00:00Z');
    await fileAt('alpha', 'docs/c.md', '2026-11-10T11:00:00Z');
    // The oldest of the 14 days (28 October) and one second before it.
    await fileAt('alpha', 'docs/d.md', '2026-10-27T23:00:00Z');
    await fileAt('alpha', 'docs/e.md', '2026-10-27T22:59:59Z');
    await fileAt('beta', 'docs/f.md', '2026-11-05T12:00:00Z');
    // A report counts its creation and its later update, and its transcript: events, not merged rows.
    const r = await report({ title: 'Bug', project: 'beta', created: at('2026-11-05T09:00:00Z'), updated: at('2026-11-05T10:00:00Z'), version: 2 });
    const a = await recording(r.id);
    await db.insert(reportTranscripts).values({ attachmentId: a, model: 'large-v3', text: 'Ahoj', segments: [], createdAt: at('2026-11-05T11:00:00Z') });

    const alpha = await activity('alpha', 'Europe/Bratislava');
    expect(alpha).toHaveLength(14);
    expect(alpha[13]).toBe(2);
    expect(alpha[12]).toBe(1);
    expect(alpha[0]).toBe(1);
    expect(alpha.reduce((s, n) => s + n, 0)).toBe(4);
    const beta = await activity('beta', 'Europe/Bratislava');
    expect(beta[8]).toBe(4);
    expect(beta.reduce((s, n) => s + n, 0)).toBe(4);
    // The same instants in UTC fall on other days.
    const utc = await activity('alpha', 'UTC');
    expect([utc[13], utc[12]]).toEqual([1, 2]);
  });

  it('does not count a deleted file with its versions, a report without a project or thoughts', async () => {
    await seedProject(db, 'alpha');
    const gone = await fileAt('alpha', 'docs/gone.md', '2026-11-10T09:00:00Z', { deleted: true, version: 2 });
    await db.insert(projectFileRevisions).values({ fileId: gone.id, version: 1, content: 'x', sha256: 'x', size: 1, updatedBy: 'cli', createdAt: at('2026-11-10T08:00:00Z') });
    await report({ title: 'Meeting', project: null, created: at('2026-11-10T09:00:00Z') });
    await db.insert(thoughts).values({ title: 'Idea', source: 'human', editedBy: 'human', createdAt: at('2026-11-10T09:00:00Z'), updatedAt: at('2026-11-10T09:00:00Z') });
    expect(await activity('alpha')).toEqual(Array(14).fill(0));
  });

  it('counts local days across a daylight saving change', async () => {
    await seedProject(db, 'alpha');
    const now = new Date('2026-11-02T12:00:00Z');
    // Bratislava went from UTC+2 to UTC+1 on 25 October; the 14 days are 20 October to 2 November.
    await fileAt('alpha', 'docs/a.md', '2026-10-19T22:00:00Z');
    await fileAt('alpha', 'docs/b.md', '2026-10-19T21:59:59Z');
    await fileAt('alpha', 'docs/c.md', '2026-10-24T22:00:00Z');
    await fileAt('alpha', 'docs/d.md', '2026-10-25T22:59:59Z');
    await fileAt('alpha', 'docs/e.md', '2026-10-25T23:00:00Z');
    const a = (await dashboard(db, now, { tz: 'Europe/Bratislava' })).projects[0]!.activity;
    expect(a).toEqual([1, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('counts the earlier versions of a live file too', async () => {
    await seedProject(db, 'alpha');
    const f = await fileAt('alpha', 'docs/a.md', '2026-11-10T09:00:00Z', { version: 2 });
    await db.insert(projectFileRevisions).values({ fileId: f.id, version: 1, content: 'x', sha256: 'x', size: 1, updatedBy: 'cli', createdAt: at('2026-11-09T09:00:00Z') });
    const a = await activity('alpha', 'UTC');
    expect([a[12], a[13]]).toEqual([1, 1]);
  });
});
