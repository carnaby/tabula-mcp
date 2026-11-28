import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { memories, notes, projectFileRevisions, projectFiles, projects, reportAttachments, reportDocuments, reportJobs, reports, reportTranscripts, thoughts } from '../../src/db/schema.js';
import { seedProject, useTestDb } from '../helpers.js';

const db = useTestDb();

describe('schema', () => {
  it('has the global project seeded', async () => {
    const rows = await db.select().from(projects);
    expect(rows.map((r) => r.id)).toEqual(['global']);
  });

  it('refuses to delete the global project', async () => {
    // drizzle-orm wraps driver errors in DrizzleQueryError; the Postgres message lives on `.cause`.
    await expect(db.execute(sql`DELETE FROM projects WHERE id = 'global'`)).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/cannot be deleted/) },
    });
  });

  it('builds a weighted search vector without stemming or diacritics (the tabula config)', async () => {
    await seedProject(db, 'demo');
    await db.insert(memories).values({
      projectId: 'demo', kind: 'decision', title: 'Drizzle over Prisma',
      body: 'Migrácie sú v repe.', tags: ['orm'], source: 'human',
    });
    const [row] = await db.execute<{ search: string }>(sql`SELECT search::text AS search FROM memories`);
    expect(row!.search).toContain("'drizzle':1A");
    expect(row!.search).toMatch(/'orm':\d+B/);
    expect(row!.search).toContain("'migracie'"); // simple + unaccent: no stemming, diacritics are dropped
    expect(row!.search).toContain("'su'");
  });

  it('keeps a GIN index on every search column', async () => {
    const rows = await db.execute<{ indexname: string }>(sql`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexdef LIKE '%USING gin (search)%' ORDER BY indexname`);
    expect([...rows].map((r) => r.indexname)).toEqual([
      'memories_search_idx', 'notes_search_idx', 'project_files_search_idx', 'report_documents_search_idx',
      'report_transcripts_search_idx', 'reports_search_idx',
      'thoughts_search_idx',
    ]);
  });

  it('enforces the title length limit', async () => {
    await seedProject(db, 'demo');
    await expect(
      db.insert(memories).values({ projectId: 'demo', kind: 'fact', title: 'x'.repeat(121), body: 'b', source: 'human' }),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/memories_title_len/) } });
  });

  it('allows notes without a project (the notebook)', async () => {
    await db.insert(notes).values({ title: 'Loose note' });
    const [row] = await db.select().from(notes);
    expect(row!.projectId).toBeNull();
  });

  it('keeps one file per project and path, with a path-aware search vector', async () => {
    await seedProject(db, 'demo');
    const row = {
      projectId: 'demo', path: 'docs/handoff/state.md', content: 'Migrácie bežia z CI.', sha256: 'x', size: 1, updatedBy: 'cli',
    };
    await db.insert(projectFiles).values(row);
    await expect(db.insert(projectFiles).values(row)).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/project_files_project_path_idx/) },
    });
    const [v] = await db.execute<{ search: string }>(sql`SELECT search::text AS search FROM project_files`);
    expect(v!.search).toMatch(/'handoff':\d+A/);
    expect(v!.search).toMatch(/'md':\d+A/);
    expect(v!.search).toMatch(/'migracie':\d+C/);
  });

  it('deletes revisions together with their file', async () => {
    await seedProject(db, 'demo');
    const [f] = await db.insert(projectFiles)
      .values({ projectId: 'demo', path: 'a.md', content: 'b', sha256: 'y', size: 1, updatedBy: 'cli' })
      .returning();
    await db.insert(projectFileRevisions).values({
      fileId: f!.id, version: 1, content: 'a', sha256: 'z', size: 1, updatedBy: 'cli', createdAt: new Date(),
    });
    await db.delete(projectFiles);
    expect(await db.select().from(projectFileRevisions)).toEqual([]);
  });

  it('keeps one transcription job per recording, indexes transcripts, and drops both with the recording', async () => {
    await seedProject(db, 'demo');
    const [r] = await db.insert(reports).values({ projectId: 'demo', title: 'T', source: 'human', editedBy: 'human' }).returning();
    const [a] = await db
      .insert(reportAttachments)
      .values({
        reportId: r!.id, kind: 'audio', mime: 'audio/wav', size: 1, sha256: 'x', fileName: 'v.wav',
        storageKey: `${r!.id}/v.wav`, createdBy: 'human',
      })
      .returning();
    await db.insert(reportJobs).values({ attachmentId: a!.id });
    await expect(db.insert(reportJobs).values({ attachmentId: a!.id })).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/report_jobs_attachment_kind_idx/) },
    });
    const [job] = await db.select().from(reportJobs);
    expect(job).toMatchObject({ kind: 'transcribe', status: 'queued', attempts: 0, fornaxJobId: null, submitting: false });

    const text = 'Tlačidlo prehrávania nereaguje';
    await db.insert(reportTranscripts).values({
      attachmentId: a!.id, language: 'sk', model: 'large-v3', text, segments: [{ start_ms: 0, end_ms: 900, text }],
    });
    const [v] = await db.execute<{ search: string }>(sql`SELECT search::text AS search FROM report_transcripts`);
    expect(v!.search).toContain("'prehravania'");

    await db.delete(reportAttachments);
    expect(await db.select().from(reportJobs)).toEqual([]);
    expect(await db.select({ id: reportTranscripts.attachmentId }).from(reportTranscripts)).toEqual([]);
  });

  it('stores a document text with its search vector, refuses a longer one, and deletes it with the attachment', async () => {
    await seedProject(db, 'demo');
    const [r] = await db.insert(reports).values({ projectId: 'demo', title: 'T', source: 'human', editedBy: 'human' }).returning();
    const [a, b] = await db
      .insert(reportAttachments)
      .values(['a.pdf', 'b.pdf'].map((fileName) => ({
        reportId: r!.id, kind: 'document' as const, mime: 'application/pdf', size: 1, sha256: fileName, fileName,
        storageKey: `${r!.id}/${fileName}`, createdBy: 'human',
      })))
      .returning();
    await db.insert(reportDocuments).values({ attachmentId: a!.id, text: 'Zmluva o dielo', source: 'fornax', characters: 14, pages: 2, tables: 0, model: 'docling 2.151.1' });
    const [v] = await db.execute<{ search: string }>(sql`SELECT search::text AS search FROM report_documents`);
    expect(v!.search).toContain("'zmluva'");
    await expect(db.insert(reportDocuments).values({ attachmentId: b!.id, text: 'x'.repeat(1_000_001), source: 'file', characters: 1_000_001 }))
      .rejects.toMatchObject({ cause: { code: '23514' } });
    await expect(db.insert(reportDocuments).values({ attachmentId: b!.id, text: 'x', source: 'file', characters: 1, pages: -1 }))
      .rejects.toMatchObject({ cause: { code: '23514' } });
    await db.insert(reportJobs).values({ attachmentId: a!.id, kind: 'parse' });
    await expect(db.insert(reportJobs).values({ attachmentId: a!.id, kind: 'parse' })).rejects.toMatchObject({ cause: { code: '23505' } });
    await db.delete(reportAttachments);
    expect(await db.select().from(reportDocuments)).toEqual([]);
  });

  it('keeps playbook slugs unique and in shape, and lets any number of thoughts have none', async () => {
    const row = (slug: string | null) => ({ title: 'T', source: 'human' as const, editedBy: 'human', slug });
    await db.insert(thoughts).values([row(null), row(null), row('move-project')]);
    await expect(db.insert(thoughts).values(row('move-project'))).rejects.toMatchObject({ cause: { code: '23505', constraint_name: 'thoughts_slug_idx' } });
    for (const bad of ['cafe', 'cafebabe-tools', 'Move', 'g', 'g'.repeat(41), 'go--on', '-go']) {
      await expect(db.insert(thoughts).values(row(bad)), bad).rejects.toMatchObject({ cause: { message: expect.stringMatching(/thoughts_slug_form/) } });
    }
  });
});
