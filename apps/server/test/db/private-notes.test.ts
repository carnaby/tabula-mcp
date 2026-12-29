import { randomUUID } from 'node:crypto';
import type { NoteFields } from '@tabula/shared/notes';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { describe, expect, inject, it } from 'vitest';
import {
  deleteNote, getNote, getNoteRevision, KEEP_NOTE_REVISIONS, listNoteHeads, listNoteRevisions, listNotes, NOTE_LIMITS,
  type NoteState, type NoteWrite, putNote,
} from '../../src/domain/private-notes.js';
import { useTestDb } from '../helpers.js';

const db = useTestDb();
const T = 1_798_500_000_000;
const note = (over: Partial<NoteFields> = {}): NoteFields => ({
  name: '2026-12-29-091205-note', body: 'text', extra: '', created: null, changed_at: T, pinned: false, archived: false, ...over,
});

function accepted(w: NoteWrite): NoteState {
  expect(w.ok).toBe(true);
  return w.state;
}
async function write(id: string, fields: NoteFields, from: NoteState | null = null): Promise<NoteState> {
  return accepted(await putNote(db, id, fields, from?.rev ?? null));
}
async function create(over: Partial<NoteFields> = {}): Promise<{ id: string; state: NoteState }> {
  const id = randomUUID();
  return { id, state: await write(id, note(over)) };
}
const rows = async () => [...(await db.execute(sql`SELECT * FROM private_notes ORDER BY id`))];
const revisionRows = async () => [...(await db.execute(sql`SELECT * FROM private_note_revisions`))];

describe('writing a private note', () => {
  it('creates version 1 and gives back every field exactly', async () => {
    const id = randomUUID();
    const fields = note({
      name: 'Nákup 🎉', body: '\u{feff}  # Kúpiť\r\n\r\nmlieko  \r\ncafe\u{301}\n\t', extra: 'tags: [doma]\nx: 1',
      created: '2026-12-29T09:12:05+01:00', pinned: true, archived: true,
    });
    const state = await write(id, fields);
    expect(state).toEqual({ version: 1, rev: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(await getNote(db, id)).toEqual({ id, ...fields, ...state });
    expect(await listNoteHeads(db)).toEqual([
      { id, name: 'Nákup 🎉', changed_at: T, pinned: true, archived: true, deleted: false, ...state },
    ]);
    expect(await listNoteRevisions(db, id)).toEqual([]);
  });

  it('updates from the current rev', async () => {
    const { id, state } = await create();
    const fields = note({ name: 'other', body: 'new', extra: 'a: 1', created: 'yesterday', changed_at: T + 5, pinned: true, archived: true });
    const next = await write(id, fields, state);
    expect(next.version).toBe(2);
    expect(next.rev).not.toBe(state.rev);
    expect(await getNote(db, id)).toEqual({ id, ...fields, ...next });
    expect(await getNoteRevision(db, id, 1)).toEqual({ version: 1, changed_at: T, body: 'text', extra: '' });
  });

  it('refuses an old or missing rev with the current state and changes nothing', async () => {
    const { id, state } = await create();
    const current = await write(id, note({ body: 'two' }), state);
    const before = [await rows(), await revisionRows()];
    for (const base of [state.rev, null, '', 'not a rev']) {
      expect(await putNote(db, id, note({ body: 'three' }), base)).toEqual({ ok: false, state: current });
      expect(await putNote(db, id, note({ body: 'two', pinned: true }), base)).toEqual({ ok: false, state: current });
    }
    expect([await rows(), await revisionRows()]).toEqual(before);
  });

  it('takes content it already has as success, whatever the rev and changed_at', async () => {
    const { id, state } = await create();
    const current = await write(id, note({ body: 'two' }), state);
    const before = [await rows(), await revisionRows()];
    for (const base of [state.rev, null, current.rev]) {
      expect(await putNote(db, id, note({ body: 'two' }), base)).toEqual({ ok: true, state: current });
      expect(await putNote(db, id, note({ body: 'two', changed_at: T + 99 }), base)).toEqual({ ok: true, state: current });
    }
    expect([await rows(), await revisionRows()]).toEqual(before);
    expect((await getNote(db, id)).changed_at).toBe(T);
  });

  it('counts every field but changed_at as a change', async () => {
    let { id, state } = await create();
    const changes: Partial<NoteFields>[] = [
      { name: 'renamed' }, { body: 'text ' }, { extra: 'x: 1' }, { created: '2026' }, { pinned: true }, { archived: true },
    ];
    for (const [i, change] of changes.entries()) {
      state = await write(id, note(change), state);
      expect(state.version).toBe(i + 2);
      expect(await getNote(db, id)).toMatchObject(note(change));
    }
  });

  it('does not know an id it never had', async () => {
    const id = randomUUID();
    await expect(putNote(db, id, note(), randomUUID())).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(deleteNote(db, id, randomUUID())).rejects.toMatchObject({ code: 'not_found' });
    await expect(getNote(db, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(listNoteRevisions(db, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getNoteRevision(db, id, 1)).rejects.toMatchObject({ code: 'not_found' });
    expect(await rows()).toEqual([]);
  });

  it('refuses a malformed id before the database sees it', async () => {
    const id = 'secret-id';
    const calls = [
      () => putNote(db, id, note(), null), () => deleteNote(db, id, 'x'), () => getNote(db, id),
      () => listNoteRevisions(db, id), () => getNoteRevision(db, id, 1),
    ];
    for (const [i, call] of calls.entries()) {
      const e = await call().then(() => undefined, (x: Error) => x);
      expect(e).toMatchObject({ code: i === 0 ? 'bad_request' : 'not_found', message: expect.not.stringContaining(id) });
    }
  });
});

describe('deleting a private note', () => {
  it('leaves a tombstone with nothing but its state, and is final', async () => {
    const { id, state } = await create({ extra: 'x: 1', created: '2026', pinned: true, archived: true });
    const second = await write(id, note({ body: 'two', extra: 'x: 1', created: '2026', pinned: true, archived: true }), state);
    expect(await revisionRows()).toHaveLength(1);

    const gone = accepted(await deleteNote(db, id, second.rev));
    expect(gone.version).toBe(3);
    expect([state.rev, second.rev]).not.toContain(gone.rev);
    expect(await rows()).toEqual([{
      id, name: null, body: null, extra: null, created: null, changed_at: null, pinned: false, archived: false,
      version: 3, rev: gone.rev, deleted_at: expect.anything(),
    }]);
    expect(await revisionRows()).toEqual([]);

    const before = await rows();
    for (const base of [second.rev, gone.rev, 'anything']) {
      expect(await deleteNote(db, id, base)).toEqual({ ok: true, state: gone });
    }
    for (const base of [gone.rev, second.rev, null]) {
      await expect(putNote(db, id, note(), base)).rejects.toMatchObject({ code: 'gone', status: 410 });
    }
    await expect(getNote(db, id)).rejects.toMatchObject({ code: 'gone' });
    await expect(listNoteRevisions(db, id)).rejects.toMatchObject({ code: 'gone' });
    await expect(getNoteRevision(db, id, 1)).rejects.toMatchObject({ code: 'gone' });
    expect(await rows()).toEqual(before);
    expect(await listNoteHeads(db)).toEqual([
      { id, name: null, changed_at: null, pinned: false, archived: false, deleted: true, ...gone },
    ]);
  });

  it('keeps the note when the rev is stale', async () => {
    const { id, state } = await create();
    const current = await write(id, note({ body: 'two' }), state);
    expect(await deleteNote(db, id, state.rev)).toEqual({ ok: false, state: current });
    expect(await getNote(db, id)).toMatchObject({ body: 'two', ...current });
    expect(await listNoteRevisions(db, id)).toHaveLength(1);
  });
});

describe('earlier versions', () => {
  it('keeps the last 20, newest first', async () => {
    let { id, state } = await create({ body: 'body 1', changed_at: T + 1 });
    for (let v = 2; v <= 26; v++) state = await write(id, note({ body: `body ${v}`, changed_at: T + v }), state);
    expect(state.version).toBe(26);
    const kept = await listNoteRevisions(db, id);
    expect(KEEP_NOTE_REVISIONS).toBe(20);
    expect(kept).toEqual(Array.from({ length: 20 }, (_, i) => ({ version: 25 - i, changed_at: T + 25 - i })));
    expect(await getNoteRevision(db, id, 6)).toEqual({ version: 6, changed_at: T + 6, body: 'body 6', extra: '' });
    for (const version of [5, 26, 0, -1, 1.5, Number.NaN, 3_000_000_000]) {
      await expect(getNoteRevision(db, id, version)).rejects.toMatchObject({ code: 'not_found' });
    }
  });

  it('prunes only the note that is written', async () => {
    const other = await create({ body: 'a' });
    await write(other.id, note({ body: 'b' }), other.state);
    let { id, state } = await create({ body: 'body 1' });
    for (let v = 2; v <= 23; v++) state = await write(id, note({ body: `body ${v}` }), state);
    expect((await listNoteRevisions(db, other.id)).map((r) => r.version)).toEqual([1]);
  });

  it('stores one for a change of body or extra only', async () => {
    let { id, state } = await create();
    for (const over of [{ pinned: true }, { archived: true }, { name: 'renamed' }, { created: '2026' }]) {
      state = await write(id, note(over), state);
    }
    expect(state.version).toBe(5);
    expect(await listNoteRevisions(db, id)).toEqual([]);
    state = await write(id, note({ created: '2026', extra: 'x: 1' }), state);
    expect((await listNoteRevisions(db, id)).map((r) => r.version)).toEqual([5]);
    await write(id, note({ created: '2026', extra: 'x: 2' }), state);
    expect(await getNoteRevision(db, id, 6)).toMatchObject({ body: 'text', extra: 'x: 1' });
  });

  it('does not lose an earlier text to pinning', async () => {
    let { id, state } = await create({ body: 'first' });
    state = await write(id, note({ body: 'second' }), state);
    for (let i = 0; i < 30; i++) state = await write(id, note({ body: 'second', pinned: i % 2 === 0 }), state);
    await write(id, note({ body: 'third' }), state);
    const texts = await Promise.all((await listNoteRevisions(db, id)).map(async (r) => (await getNoteRevision(db, id, r.version)).body));
    expect(texts).toEqual(['second', 'first']);
  });
});

describe('what a private note may hold', () => {
  const refused: [string, Partial<NoteFields>][] = [
    ['an empty name', { name: '' }],
    ['a name of 201 characters', { name: 'x'.repeat(201) }],
    ['a slash in the name', { name: 'a/b' }],
    ['a backslash in the name', { name: 'a\\b' }],
    ['a colon in the name', { name: 'a:b' }],
    ['a name that starts with a dot', { name: '.a' }],
    ['U+0007 in the name', { name: 'a\u{7}b' }],
    ['U+0085 in the name', { name: 'a\u{85}b' }],
    ['a newline in the name', { name: 'a\nb' }],
    ['created of 65 characters', { created: '1'.repeat(65) }],
    ['created of two lines', { created: '2026\n12' }],
    ['created with a carriage return', { created: '2026\r12' }],
    ['a negative changed_at', { changed_at: -1 }],
    ['a fractional changed_at', { changed_at: 1.5 }],
    ['a changed_at no Date can hold', { changed_at: 8_640_000_000_000_001 }],
    ['a changed_at that is no number', { changed_at: Number.NaN }],
    ...(['name', 'body', 'extra', 'created'] as const).flatMap((field): [string, Partial<NoteFields>][] => [
      [`NUL in ${field}`, { [field]: 'a\u{0}b' }],
      [`a lone high surrogate in ${field}`, { [field]: 'a\u{d83c}b' }],
      [`a lone low surrogate in ${field}`, { [field]: 'a\u{df89}b' }],
    ]),
  ];
  it.each(refused)('refuses %s and stores nothing', async (_, over) => {
    await expect(putNote(db, randomUUID(), note(over), null)).rejects.toMatchObject({ code: 'bad_request' });
    expect(await rows()).toEqual([]);
    const { id, state } = await create();
    const before = await rows();
    await expect(putNote(db, id, note(over), state.rev)).rejects.toMatchObject({ code: 'bad_request' });
    expect(await rows()).toEqual(before);
  });

  it('never repeats the text or the name in a refusal', async () => {
    for (const over of [{ name: 'heslo/x' }, { body: 'heslo\u{0}' }, { extra: 'heslo\u{d83c}' }, { created: 'heslo\n' }]) {
      const e = await putNote(db, randomUUID(), note(over), null).then(() => undefined, (x: Error) => x);
      expect(e).toMatchObject({ code: 'bad_request', message: expect.not.stringContaining('heslo') });
    }
  });

  it('limits body and extra together to 1 MiB of UTF-8', async () => {
    const half = NOTE_LIMITS.textBytes / 2;
    const body = 'č'.repeat(half / 2);
    const extra = 'x'.repeat(half);
    await expect(putNote(db, randomUUID(), note({ body, extra: `${extra}x` }), null)).rejects.toMatchObject({ code: 'too_large', status: 413 });
    expect(await rows()).toEqual([]);
    const { id } = await create({ body, extra });
    const stored = await getNote(db, id);
    expect(stored.body === body && stored.extra === extra).toBe(true);
  });

  it('accepts the longest name and created, the bounds of changed_at and an empty body', async () => {
    const fields = note({ name: '🎉'.repeat(200), created: '🎉'.repeat(64), body: '', changed_at: 8_640_000_000_000_000 });
    const { id, state } = await create(fields);
    expect(await getNote(db, id)).toMatchObject(fields);
    await write(id, note({ changed_at: 0 }), state);
    expect((await getNote(db, id)).changed_at).toBe(0);
  });
});

describe('listing and searching private notes', () => {
  const ids = async (query?: string) => (await listNotes(db, query)).map((n) => n.id);

  it('puts pinned notes first, then the newest, and leaves tombstones out', async () => {
    const old = await create({ body: '\n\n## Old one\nmore', changed_at: T });
    const fresh = await create({ body: 'Fresh', changed_at: T + 2, archived: true });
    const pinnedOld = await create({ body: '', name: 'just a name', changed_at: T - 9, pinned: true });
    const pinnedNew = await create({ body: `${'\u{a0}\n '.repeat(2000)}- After blanks`, changed_at: T - 8, pinned: true });
    const dead = await create({ body: 'Dead', changed_at: T + 9 });
    await deleteNote(db, dead.id, dead.state.rev);
    expect(await listNotes(db)).toEqual([
      { id: pinnedNew.id, title: 'After blanks', changed_at: T - 8, pinned: true, archived: false, ...pinnedNew.state },
      { id: pinnedOld.id, title: 'just a name', changed_at: T - 9, pinned: true, archived: false, ...pinnedOld.state },
      { id: fresh.id, title: 'Fresh', changed_at: T + 2, pinned: false, archived: true, ...fresh.state },
      { id: old.id, title: 'Old one', changed_at: T, pinned: false, archived: false, ...old.state },
    ]);
    expect(await ids('')).toHaveLength(4);
    expect(await ids(' \n\t ')).toHaveLength(4);
    expect(await ids('dead')).toEqual([]);
  });

  it('finds every word anywhere in a word, without case and diacritics', async () => {
    const { id } = await create({ body: 'Kúpiť čučoriedky\nmlieko', archived: true });
    const decomposed = await create({ body: 'Kúpiť ČUČORIEDKY'.normalize('NFD'), changed_at: T - 1 });
    expect(await ids('cucor MLIEKO')).toEqual([id]);
    expect(await ids('mlieko  cucor')).toEqual([id]);
    expect(await ids('oriedk')).toEqual([id, decomposed.id]);
    expect(await ids('čučor'.normalize('NFD'))).toEqual([id, decomposed.id]);
    expect(await ids('cucor chlieb')).toEqual([]);
  });

  it('takes % and _ as plain characters', async () => {
    const percent = await create({ body: 'zľava 50% dnes' });
    const underscore = await create({ body: 'snake_case', changed_at: T - 1 });
    await create({ body: 'nothing special', changed_at: T - 2 });
    expect(await ids('%')).toEqual([percent.id]);
    expect(await ids('0%')).toEqual([percent.id]);
    expect(await ids('_')).toEqual([underscore.id]);
    expect(await ids('\\')).toEqual([]);
  });

  it('reads the whole body and nothing but the body', async () => {
    const { id } = await create({ body: `${'slovo '.repeat(40_000)}ihla`, name: 'onlyname', extra: 'tags: [onlyextra]' });
    expect(await ids('ihla')).toEqual([id]);
    expect(await ids('onlyname')).toEqual([]);
    expect(await ids('onlyextra')).toEqual([]);
  });

  it('refuses a query the database could not take', async () => {
    for (const query of ['a\u{0}', 'a\u{d83c}']) await expect(listNotes(db, query)).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('two writers at once', () => {
  const waiting = async () => (await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"private_note%'`))[0]!.n;

  /**
   * The calls start while another connection holds a lock, each only once the one before it waits on a lock. The lock is
   * released when all of them wait, after what its holder does `last`. Waiting for a locked row they get through in this
   * order; a lock of the whole table lets them all go on at once, so the two races to create a note may end either way.
   */
  async function settling<T>(
    lock: (c: postgres.Sql) => Promise<unknown>, calls: (() => Promise<T>)[], last: (c: postgres.Sql) => Promise<unknown> = async () => {},
  ): Promise<PromiseSettledResult<T>[]> {
    const locker = postgres(inject('databaseUrl'), { max: 1, onnotice: () => {} });
    try {
      await locker`BEGIN`;
      await lock(locker);
      const results: Promise<T>[] = [];
      for (const start of calls) {
        const result = start();
        // Without this a failure below would leave an unhandled rejection behind.
        result.catch(() => {});
        results.push(result);
        const deadline = Date.now() + 5000;
        while ((await waiting()) < results.length) {
          if (Date.now() > deadline) throw new Error('the calls never queued on the lock');
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      await last(locker);
      await locker`COMMIT`;
      return await Promise.allSettled(results);
    } finally {
      await locker.end();
    }
  }
  /** The same for writers none of which may be refused with an error. */
  const racing = async (...args: Parameters<typeof settling<NoteWrite>>): Promise<NoteWrite[]> =>
    (await settling(...args)).map((r) => {
      if (r.status === 'rejected') throw r.reason;
      return r.value;
    });
  const holdRow = (id: string) => async (c: postgres.Sql) => c`SELECT 1 FROM private_notes WHERE id = ${id} FOR UPDATE`;

  it('accepts one of two updates from the same rev', async () => {
    const { id, state } = await create();
    const texts = ['from A', 'from B'];
    const results = await racing(
      holdRow(id),
      texts.map((body) => () => putNote(db, id, note({ body }), state.rev)),
    );
    const winner = results.findIndex((r) => r.ok);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(results[1 - winner]!.state).toEqual(results[winner]!.state);
    expect(await getNote(db, id)).toMatchObject({ body: texts[winner], version: 2, rev: results[winner]!.state.rev });
    expect((await listNoteRevisions(db, id)).map((r) => r.version)).toEqual([1]);
  });

  it('accepts one of two different creates of one id', async () => {
    const id = randomUUID();
    const texts = ['from A', 'from B'];
    const results = await racing(
      async (c) => c`LOCK TABLE private_notes IN SHARE MODE`,
      texts.map((body) => () => putNote(db, id, note({ body }), null)),
    );
    const winner = results.findIndex((r) => r.ok);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(results[1 - winner]!.state).toEqual(results[winner]!.state);
    expect(await getNote(db, id)).toMatchObject({ body: texts[winner], version: 1 });
    expect(await listNoteRevisions(db, id)).toEqual([]);
  });

  it('takes two equal creates of one id as one', async () => {
    const id = randomUUID();
    const results = await racing(
      async (c) => c`LOCK TABLE private_notes IN SHARE MODE`,
      [T, T + 1].map((changed_at) => () => putNote(db, id, note({ changed_at }), null)),
    );
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(results[0]!.state).toEqual(results[1]!.state);
  });

  it('does not delete a text saved just before the delete', async () => {
    const { id, state } = await create({ body: 'old' });
    const [update, del] = await racing(holdRow(id), [
      () => putNote(db, id, note({ body: 'just saved' }), state.rev), () => deleteNote(db, id, state.rev),
    ]);
    expect(update).toEqual({ ok: true, state: { version: 2, rev: expect.any(String) } });
    expect(del).toEqual({ ok: false, state: update!.state });
    expect(await getNote(db, id)).toMatchObject({ body: 'just saved', ...update!.state });
    expect(await getNoteRevision(db, id, 1)).toMatchObject({ body: 'old' });
  });

  it('takes two deletes from the same rev as one', async () => {
    const { id, state } = await create();
    const [first, second] = await racing(holdRow(id), [() => deleteNote(db, id, state.rev), () => deleteNote(db, id, state.rev)]);
    expect(first).toEqual({ ok: true, state: { version: 2, rev: expect.any(String) } });
    expect(second).toEqual(first);
    expect(await rows()).toEqual([expect.objectContaining({ id, body: null, ...first!.state })]);
  });

  it('does not bring back a note deleted just before the update', async () => {
    const { id, state } = await create();
    const later = await write(id, note({ body: 'two' }), state);
    const [del, update] = await settling<NoteWrite>(holdRow(id), [
      () => deleteNote(db, id, later.rev), () => putNote(db, id, note({ body: 'three' }), later.rev),
    ]);
    expect(del).toEqual({ status: 'fulfilled', value: { ok: true, state: { version: 3, rev: expect.any(String) } } });
    expect(update).toMatchObject({ status: 'rejected', reason: { code: 'gone' } });
    expect(await rows()).toEqual([expect.objectContaining({ id, name: null, body: null, version: 3, deleted_at: expect.anything() })]);
    expect(await revisionRows()).toEqual([]);
  });

  it('answers 410 for the earlier versions of a note deleted while they are read', async () => {
    const { id, state } = await create();
    await write(id, note({ body: 'two' }), state);
    const results = await settling<unknown>(
      async (c) => c`LOCK TABLE private_note_revisions IN ACCESS EXCLUSIVE MODE`,
      [() => listNoteRevisions(db, id), () => getNoteRevision(db, id, 1)],
      async (c) => {
        await c`DELETE FROM private_note_revisions WHERE note_id = ${id}`;
        await c`UPDATE private_notes SET name = NULL, body = NULL, extra = NULL, changed_at = NULL, version = 3, deleted_at = now() WHERE id = ${id}`;
      },
    );
    for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { code: 'gone' } });
  });
});
