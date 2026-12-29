/**
 * Names, titles and times of private notes, decided in one place for the server and the web UI. Every function
 * that takes `now` reads local time from its getters, and none changes the note it is given.
 */
export type NoteFields = {
  name: string;
  body: string;
  extra: string;
  created: string | null;
  changed_at: number;
  pinned: boolean;
  archived: boolean;
};

const TITLE_LENGTH = 80;
const SLUG_LENGTH = 40;

/** The first line with text, without the Markdown marks it starts with; '' when there is none. */
export function noteTitle(body: string): string {
  for (const line of body.split(/\r\n?|\n/)) {
    const title = line.replace(/^[\s#*>-]+/, '').trimEnd();
    if (!title) continue;
    // By code points, so that the cut never leaves half of a surrogate pair.
    const chars = [...title];
    return chars.length > TITLE_LENGTH ? `${chars.slice(0, TITLE_LENGTH - 1).join('').trimEnd()}…` : title;
  }
  return '';
}

const two = (n: number) => String(n).padStart(2, '0');
const day = (now: Date) => `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
const clock = (now: Date, separator: string) => [now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join(separator);

/** "2026-12-29T09:12:05+01:00": local time with its offset, so that the day reads as the writer saw it. */
function localIso(now: Date): string {
  const offset = -now.getTimezoneOffset();
  const minutes = Math.abs(offset);
  return `${day(now)}T${clock(now, ':')}${offset < 0 ? '-' : '+'}${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
}

/** "2026-12-29-091205-nakup-na-vikend": sorts by time and holds no character a file name could not. */
export function noteName(text: string, now: Date): string {
  const slug = noteTitle(text)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, SLUG_LENGTH)
    .replace(/^-|-$/g, '');
  return `${day(now)}-${clock(now, '')}-${slug || 'note'}`;
}

/** Typed text as it is saved: LF line endings, no blank space around it. */
export function normalizeNoteText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

export function newNote(text: string, now: Date): NoteFields {
  const body = normalizeNoteText(text);
  return { name: noteName(body, now), body, extra: '', created: localIso(now), changed_at: now.getTime(), pinned: false, archived: false };
}

/** `body` is stored exactly as given: the caller normalizes typed text. */
export function editNote(n: NoteFields, text: { body: string; extra?: string }, now: Date): NoteFields {
  return { ...n, body: text.body, extra: text.extra ?? n.extra, changed_at: now.getTime() };
}

export function pinNote(n: NoteFields, pinned: boolean, now: Date): NoteFields {
  return { ...n, pinned, changed_at: now.getTime() };
}

/** Archiving is not a change of the note, so its time stays; bringing it back is one. */
export function archiveNote(n: NoteFields, archived: boolean, now: Date): NoteFields {
  return { ...n, archived, changed_at: archived ? n.changed_at : now.getTime() };
}
