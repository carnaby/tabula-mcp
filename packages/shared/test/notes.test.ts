import { describe, expect, it } from 'vitest';
import { archiveNote, editNote, newNote, noteName, noteTitle, normalizeNoteText, pinNote, type NoteFields } from '../src/notes.js';

const now = new Date(2026, 11, 29, 9, 12, 5);

/** A stored note with values no function would produce by itself, so that a kept field is visible. */
const stored: NoteFields = Object.freeze({
  name: '2026-01-02-030405-old',
  body: 'old',
  extra: 'tags: a',
  created: '2026-01-02T03:04:05+01:00',
  changed_at: 1000,
  pinned: false,
  archived: false,
});

describe('noteTitle', () => {
  it('is the first line with text, without its leading marks', () => {
    expect(noteTitle('\n\n## Nákup na víkend\n- mlieko')).toBe('Nákup na víkend');
    expect(noteTitle('  > * - # item #1 - done')).toBe('item #1 - done');
    expect(noteTitle('---\n * \n- milk')).toBe('milk');
    expect(noteTitle('first\r\nsecond')).toBe('first');
    expect(noteTitle('first\rsecond')).toBe('first');
  });

  it('is empty when there is no text', () => {
    expect(noteTitle('  \n')).toBe('');
    expect(noteTitle('')).toBe('');
    expect(noteTitle('#\n> ')).toBe('');
  });

  it('is at most 80 characters, the cut marked', () => {
    expect(noteTitle('a'.repeat(80))).toBe('a'.repeat(80));
    expect(noteTitle('a'.repeat(100))).toBe(`${'a'.repeat(79)}…`);
    // no space before the mark
    expect(noteTitle(`${'a'.repeat(77)}  ${'b'.repeat(20)}`)).toBe(`${'a'.repeat(77)}…`);
    // never half of a surrogate pair
    expect(noteTitle('🎉'.repeat(100))).toBe(`${'🎉'.repeat(79)}…`);
  });
});

describe('noteName', () => {
  it('is the local time and a slug of the title', () => {
    expect(noteName('# Nákup na víkend', now)).toBe('2026-12-29-091205-nakup-na-vikend');
    expect(noteName('\n- Mlieko, chlieb!\nmaslo', now)).toBe('2026-12-29-091205-mlieko-chlieb');
  });

  it('cuts the slug to 40 characters with no dash at either end', () => {
    expect(noteName('a'.repeat(100), now)).toBe(`2026-12-29-091205-${'a'.repeat(40)}`);
    expect(noteName(`(${'a'.repeat(39)} bbb)`, now)).toBe(`2026-12-29-091205-${'a'.repeat(39)}`);
  });

  it('falls back to "note" when nothing is left', () => {
    expect(noteName('🎉', now)).toBe('2026-12-29-091205-note');
    expect(noteName('', now)).toBe('2026-12-29-091205-note');
  });
});

describe('normalizeNoteText', () => {
  it('turns CRLF and CR into LF and trims', () => {
    expect(normalizeNoteText(' \r\n a\r\nb\rc\n\n ')).toBe('a\nb\nc');
  });
});

describe('newNote', () => {
  it('has a name, the creation time with its offset, and normalized text', () => {
    const n = newNote('\r\n# Title\r\ntext\n', now);
    expect(n).toEqual({
      name: '2026-12-29-091205-title',
      body: '# Title\ntext',
      extra: '',
      created: expect.stringMatching(/^2026-12-29T09:12:05[+-]\d\d:\d\d$/),
      changed_at: now.getTime(),
      pinned: false,
      archived: false,
    });
    expect(Date.parse(n.created!)).toBe(now.getTime());
  });

  it('writes an offset west of Greenwich that is no whole hour', () => {
    const there = new Date(now);
    there.getTimezoneOffset = () => 210;
    expect(newNote('text', there).created).toBe('2026-12-29T09:12:05-03:30');
  });
});

describe('changes to a note', () => {
  // `stored` is frozen: a function that changed its input would throw here.
  it('editNote replaces the text as given and keeps the rest', () => {
    expect(editNote(stored, { body: ' new\r\n' }, now)).toEqual({ ...stored, body: ' new\r\n', changed_at: now.getTime() });
    expect(editNote(stored, { body: 'new', extra: '' }, now)).toEqual({ ...stored, body: 'new', extra: '', changed_at: now.getTime() });
  });

  it('pinNote counts as a change both ways', () => {
    expect(pinNote(stored, true, now)).toEqual({ ...stored, pinned: true, changed_at: now.getTime() });
    expect(pinNote(stored, false, now)).toEqual({ ...stored, pinned: false, changed_at: now.getTime() });
  });

  it('archiveNote keeps the time when archiving and sets it when bringing back', () => {
    expect(archiveNote(stored, true, now)).toEqual({ ...stored, archived: true });
    expect(archiveNote(stored, false, now)).toEqual({ ...stored, archived: false, changed_at: now.getTime() });
  });
});
