import { randomUUID } from 'node:crypto';
import { type NoteFields, noteTitle } from '@tabula/shared/notes';
import { and, asc, desc, eq, isNull, notInArray, type SQL, sql, type SQLWrapper } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { privateNoteRevisions, privateNotes } from '../db/schema.js';
import { badRequest, gone, notFound, tooLarge } from './errors.js';
import { charCount, isUuid, rejectNul } from './validation.js';

/** textBytes: body and extra together, in UTF-8. */
export const NOTE_LIMITS = { textBytes: 1_048_576, nameChars: 200, createdChars: 64 } as const;
/** Earlier texts kept per note; older ones are deleted in the same transaction. */
export const KEEP_NOTE_REVISIONS = 20;

/** The last millisecond a JavaScript Date can hold. */
const MAX_TIME = 8_640_000_000_000_000;
const MAX_VERSION = 2_147_483_647;
/** Enough of a text to find its title in; the list never reads whole notes. */
const TITLE_SOURCE_CHARS = 1000;
/** What \s matches in JavaScript, so that the database skips the same blank start as noteTitle. */
const WHITESPACE = '\t\n\v\f\r \u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}';

export type NoteState = { version: number; rev: string };
/** A tombstone has no name and no changed_at. */
export type NoteHead = NoteState & {
  id: string; name: string | null; changed_at: number | null; pinned: boolean; archived: boolean; deleted: boolean;
};
export type Note = NoteFields & NoteState & { id: string };
export type NoteListItem = NoteState & { id: string; title: string; changed_at: number; pinned: boolean; archived: boolean };
export type NoteRevisionMeta = { version: number; changed_at: number };
export type NoteRevision = NoteRevisionMeta & { body: string; extra: string };
/** ok: false means that baseRev is not the current rev; state is always the current one. */
export type NoteWrite = { ok: true; state: NoteState } | { ok: false; state: NoteState };

// No message of this module names a note, its id or its text: messages reach answers and logs.
const noteNotFound = () => notFound('the note does not exist');
const noteGone = () => gone('the note was deleted');
const versionNotFound = () => notFound(`this version of the note is not kept (only the last ${KEEP_NOTE_REVISIONS} earlier texts are)`);

/** Postgres cannot store a NUL, and a lone surrogate would silently come back as U+FFFD. */
function requireStorable(value: string, field: string): void {
  rejectNul(value, field);
  if (/\p{Surrogate}/u.test(value)) throw badRequest(`${field} must be valid Unicode text`);
}

/**
 * Everything the tables would refuse is refused here: a violated constraint would make Postgres print the whole row,
 * the text with it, into its own log.
 */
function validateNote(n: NoteFields): void {
  requireStorable(n.name, 'name');
  const nameChars = charCount(n.name);
  if (nameChars < 1 || nameChars > NOTE_LIMITS.nameChars) throw badRequest(`name must have 1 to ${NOTE_LIMITS.nameChars} characters`);
  if (/[/\\:\p{Cc}]/u.test(n.name)) throw badRequest('name must not contain "/", "\\", ":" or control characters');
  if (n.name.startsWith('.')) throw badRequest('name must not start with a dot');
  requireStorable(n.body, 'body');
  requireStorable(n.extra, 'extra');
  if (Buffer.byteLength(n.body) + Buffer.byteLength(n.extra) > NOTE_LIMITS.textBytes) {
    throw tooLarge(`body and extra together must not exceed ${NOTE_LIMITS.textBytes} bytes (1 MiB)`);
  }
  if (n.created !== null) {
    requireStorable(n.created, 'created');
    if (charCount(n.created) > NOTE_LIMITS.createdChars) throw badRequest(`created must have at most ${NOTE_LIMITS.createdChars} characters`);
    if (/[\r\n]/.test(n.created)) throw badRequest('created must be a single line');
  }
  if (!Number.isInteger(n.changed_at) || n.changed_at < 0 || n.changed_at > MAX_TIME) {
    throw badRequest('changed_at must be a time in whole milliseconds since 1970');
  }
}

type Row = typeof privateNotes.$inferSelect;
type LiveRow = Row & { name: string; body: string; extra: string; changedAt: number };
/** The check private_notes_tombstone guarantees the fields of a live row. */
const isLive = (row: Row): row is LiveRow => row.deletedAt === null;
const stateOf = (row: NoteState): NoteState => ({ version: row.version, rev: row.rev });

/** Every note with its state, tombstones too: what a client compares its own copy with. */
export async function listNoteHeads(db: Db): Promise<NoteHead[]> {
  return db
    .select({
      id: privateNotes.id,
      name: privateNotes.name,
      changed_at: privateNotes.changedAt,
      pinned: privateNotes.pinned,
      archived: privateNotes.archived,
      deleted: sql<boolean>`${privateNotes.deletedAt} IS NOT NULL`,
      version: privateNotes.version,
      rev: privateNotes.rev,
    })
    .from(privateNotes)
    .orderBy(asc(privateNotes.id));
}

/** Text as the search compares it: without case and diacritics, however the letters are composed. */
const folded = (text: SQLWrapper): SQL => sql`lower(unaccent(normalize(${text}, NFC)))`;

/** Live notes, archived ones too: pinned first, then the newest. With a query, those whose body has all its words. */
export async function listNotes(db: Db, query = ''): Promise<NoteListItem[]> {
  requireStorable(query, 'query');
  const words = [...new Set(query.split(/\s+/).filter(Boolean))];
  const rows = await db
    .select({
      id: privateNotes.id,
      name: privateNotes.name,
      start: sql<string>`left(ltrim(${privateNotes.body}, ${WHITESPACE}), ${TITLE_SOURCE_CHARS}::int)`,
      changed_at: sql<number>`${privateNotes.changedAt}`.mapWith(privateNotes.changedAt),
      pinned: privateNotes.pinned,
      archived: privateNotes.archived,
      version: privateNotes.version,
      rev: privateNotes.rev,
    })
    .from(privateNotes)
    .where(and(
      isNull(privateNotes.deletedAt),
      ...words.map((word) => sql`strpos(${folded(privateNotes.body)}, ${folded(sql`${word}::text`)}) > 0`),
    ))
    .orderBy(desc(privateNotes.pinned), desc(privateNotes.changedAt), asc(privateNotes.id));
  return rows.map(({ name, start, ...item }) => ({ ...item, title: noteTitle(start) || name! }));
}

export async function getNote(db: Db, id: string): Promise<Note> {
  if (!isUuid(id)) throw noteNotFound();
  const [row] = await db.select().from(privateNotes).where(eq(privateNotes.id, id));
  if (!row) throw noteNotFound();
  if (!isLive(row)) throw noteGone();
  return {
    id: row.id, name: row.name, body: row.body, extra: row.extra, created: row.created, changed_at: row.changedAt,
    pinned: row.pinned, archived: row.archived, ...stateOf(row),
  };
}

/** Everything but changed_at: a different time alone is not a change. */
const sameContent = (row: LiveRow, n: NoteFields): boolean =>
  row.name === n.name && row.body === n.body && row.extra === n.extra && row.created === n.created
  && row.pinned === n.pinned && row.archived === n.archived;

/**
 * Optimistic locking: the write is accepted only from the current rev; null means "a new note". Content the server
 * already has is a success whatever the rev, so a client that lost the answer can simply send the note again.
 */
export async function putNote(db: Db, id: string, fields: NoteFields, baseRev: string | null): Promise<NoteWrite> {
  if (!isUuid(id)) throw badRequest('id must be a UUID');
  validateNote(fields);
  const values = {
    name: fields.name, body: fields.body, extra: fields.extra, created: fields.created, changedAt: fields.changed_at,
    pinned: fields.pinned, archived: fields.archived, rev: randomUUID(),
  };
  return db.transaction(async (tx): Promise<NoteWrite> => {
    const lock = async () => (await tx.select().from(privateNotes).where(eq(privateNotes.id, id)).for('update'))[0];
    let cur = await lock();
    if (!cur) {
      if (baseRev !== null) throw noteNotFound();
      const [created] = await tx
        .insert(privateNotes)
        .values({ id, version: 1, ...values })
        .onConflictDoNothing({ target: privateNotes.id })
        .returning({ version: privateNotes.version, rev: privateNotes.rev });
      if (created) return { ok: true, state: created };
      // Another writer created the same id meanwhile: continue as an update of its row.
      cur = await lock();
      if (!cur) throw new Error('a private note vanished during insert');
    }
    if (!isLive(cur)) throw noteGone();
    if (sameContent(cur, fields)) return { ok: true, state: stateOf(cur) };
    if (baseRev !== cur.rev) return { ok: false, state: stateOf(cur) };

    if (cur.body !== fields.body || cur.extra !== fields.extra) {
      await tx.insert(privateNoteRevisions).values({
        noteId: cur.id, version: cur.version, body: cur.body, extra: cur.extra, changedAt: cur.changedAt,
      });
      // The kept ones are counted, not computed from the version: pinning and renaming leave gaps between them.
      const kept = tx
        .select({ version: privateNoteRevisions.version })
        .from(privateNoteRevisions)
        .where(eq(privateNoteRevisions.noteId, cur.id))
        .orderBy(desc(privateNoteRevisions.version))
        .limit(KEEP_NOTE_REVISIONS);
      await tx
        .delete(privateNoteRevisions)
        .where(and(eq(privateNoteRevisions.noteId, cur.id), notInArray(privateNoteRevisions.version, kept)));
    }
    const version = cur.version + 1;
    await tx.update(privateNotes).set({ ...values, version }).where(eq(privateNotes.id, cur.id));
    return { ok: true, state: { version, rev: values.rev } };
  });
}

/** Removes the text, the name and every earlier version for good; the tombstone keeps only the state and the time. */
export async function deleteNote(db: Db, id: string, baseRev: string): Promise<NoteWrite> {
  if (!isUuid(id)) throw noteNotFound();
  return db.transaction(async (tx): Promise<NoteWrite> => {
    const [cur] = await tx.select().from(privateNotes).where(eq(privateNotes.id, id)).for('update');
    if (!cur) throw noteNotFound();
    if (!isLive(cur)) return { ok: true, state: stateOf(cur) };
    if (baseRev !== cur.rev) return { ok: false, state: stateOf(cur) };
    const state = { version: cur.version + 1, rev: randomUUID() };
    await tx.delete(privateNoteRevisions).where(eq(privateNoteRevisions.noteId, cur.id));
    await tx
      .update(privateNotes)
      .set({
        name: null, body: null, extra: null, created: null, changedAt: null, pinned: false, archived: false,
        deletedAt: sql`now()`, ...state,
      })
      .where(eq(privateNotes.id, cur.id));
    return { ok: true, state };
  });
}

const revisionMeta = { version: privateNoteRevisions.version, changed_at: privateNoteRevisions.changedAt };

/**
 * The revisions of a live note are read in one statement with its state: between two statements a delete could take them
 * away, and a deleted note would look like one that has none. A note without a matching revision is one row of nulls.
 */
function requireLive<R>(rows: { deletedAt: Date | null; revision: R | null }[]): R[] {
  if (!rows[0]) throw noteNotFound();
  if (rows[0].deletedAt !== null) throw noteGone();
  return rows.flatMap((row) => row.revision ?? []);
}

export async function listNoteRevisions(db: Db, id: string): Promise<NoteRevisionMeta[]> {
  if (!isUuid(id)) throw noteNotFound();
  return requireLive(await db
    .select({ deletedAt: privateNotes.deletedAt, revision: revisionMeta })
    .from(privateNotes)
    .leftJoin(privateNoteRevisions, eq(privateNoteRevisions.noteId, privateNotes.id))
    .where(eq(privateNotes.id, id))
    .orderBy(desc(privateNoteRevisions.version)));
}

export async function getNoteRevision(db: Db, id: string, version: number): Promise<NoteRevision> {
  if (!isUuid(id)) throw noteNotFound();
  // No note has a version 0: a number the column could not hold is looked up as that one, so that a deleted note is still 410.
  const wanted = Number.isInteger(version) && version >= 1 && version <= MAX_VERSION ? version : 0;
  const [revision] = requireLive(await db
    .select({ deletedAt: privateNotes.deletedAt, revision: { ...revisionMeta, body: privateNoteRevisions.body, extra: privateNoteRevisions.extra } })
    .from(privateNotes)
    .leftJoin(privateNoteRevisions, and(eq(privateNoteRevisions.noteId, privateNotes.id), eq(privateNoteRevisions.version, wanted)))
    .where(eq(privateNotes.id, id)));
  if (!revision) throw versionNotFound();
  return revision;
}
