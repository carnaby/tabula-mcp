import { editNote, newNote, type NoteFields, normalizeNoteText } from '@tabula/shared/notes';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { invalidate, useUnsavedGuard } from '../hooks/data';
import { href } from '../router';
import type { PrivateNote } from '../types';
import { useConfirm, useToast } from '../ui';

/** Typed text with the version it was started from. Only that rev may be overwritten without asking. */
type Draft = {
  text: string;
  /** What the text is compared with to see whether it is unsaved; null when the note is gone, and then it always is. */
  base: string | null;
  rev: string | null;
};
/** A new note on its way to the server; gone when it got there and was deleted, so that its id is used up. */
type Attempt = { id: string; fields: NoteFields; gone?: boolean };
type State = {
  /** The last version this page knows; null for a new note. */
  note: PrivateNote | null;
  /** null while the note is only read. */
  draft: Draft | null;
  /** Kept from the first attempt on: when its answer is lost, a retry must name the same note, not make a second one. */
  attempt: Attempt | null;
  /** text: a save runs and the editor is read-only; other: a change that leaves the draft alone. */
  busy: 'text' | 'other' | null;
  /** The server has another version than the draft started from, or no note any more. */
  warning: 'changed' | 'deleted' | null;
  error: string;
  /** Deleted elsewhere while nothing typed was at stake. */
  gone: boolean;
};

const NOW_SHOWN = 'This note was changed elsewhere; its current version is shown now.';
const NOTHING_DONE = 'This note was changed elsewhere, so nothing was done.';
const DELETE_MESSAGE =
  'Its text and all earlier versions are removed for good. Database backups keep a copy until they expire. A connected notes app removes the note when it next syncs.';

const hasStatus = (e: unknown, ...statuses: number[]) => e instanceof ApiError && statuses.includes(e.status);
/** 410 is a deleted note, 404 one the server does not know: to the person both mean that it is not there. */
export const isGone = (e: unknown) => hasStatus(e, 404, 410);
const reason = (e: unknown) => (hasStatus(e, 413) ? 'a note can have at most 1 MiB of text' : (e as Error).message);
/** No answer came (fetch throws its own error then), so nobody knows whether the server did what it was asked. */
const isUnanswered = (e: unknown) => !(e instanceof ApiError);
/** Saving again is always safe: the server takes the same content twice as one. */
const saveFailed = (e: unknown) =>
  isUnanswered(e) ? 'Not saved for certain: the connection was lost. Save again.' : `Not saved: ${reason(e)}`;
/** The same for a person who has left the page, where nothing can be done about it any more. */
const saveFailedAfterLeaving = (e: unknown) => {
  if (isUnanswered(e)) return 'The note may not have been saved: the connection was lost.';
  const why = hasStatus(e, 409) ? 'it was changed elsewhere'
    : isGone(e) ? 'it was deleted elsewhere'
    : hasStatus(e, 401) ? 'you are signed out'
    : reason(e);
  return `The note was not saved: ${why}`;
};

const startDraft = (note: PrivateNote | null): Draft => ({ text: note?.body ?? '', base: note?.body ?? '', rev: note?.rev ?? null });
/** Compared as it would be saved, so opening a note with CRLF line endings is not a change. */
const isDirty = (d: Draft | null) => !!d && (d.base === null || normalizeNoteText(d.text) !== normalizeNoteText(d.base));

const put = async (id: string, fields: NoteFields, baseRev: string | null, stay = false): Promise<PrivateNote> => ({
  ...fields, id, ...(await api.putPrivateNote(id, fields, baseRev, stay)),
});

/**
 * One open private note: what is known of it, the typed text and every way it reaches the server. A connected app may
 * change or delete the note at any time, so each answer (saved, 409, 410, nothing at all) is settled here, and the
 * draft ends only by a successful save or by the person's own choice.
 */
export function usePrivateNote(initial: PrivateNote | null, routeId: string) {
  const [state, setState] = useState<State>(() => ({
    note: initial, draft: initial ? null : startDraft(null), attempt: null, busy: null, warning: null, error: '', gone: false,
  }));
  // Answers arrive long after the render that asked, so they read the current state from here.
  const ref = useRef(state);
  const update = useCallback((patch: Partial<State>) => {
    ref.current = { ...ref.current, ...patch };
    setState(ref.current);
  }, []);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { confirm } = useConfirm();
  const notify = useToast();
  /** The text of the last save that ended without an answer, until a later version shows whether the server has it. */
  const unanswered = useRef<string | null>(null);
  /** Whether a newer version is that very save, so nobody else's change. Asked once. */
  const isOwnSave = (latest: PrivateNote) => {
    const text = unanswered.current;
    unanswered.current = null;
    return text !== null && text === normalizeNoteText(latest.body);
  };

  const dirty = isDirty(state.draft);
  const dirtyRef = useUnsavedGuard(dirty);
  /** Goes to another address without the question about unsaved changes, unless the person has already left the page. */
  const leaveTo = (address: string) => {
    if (!mounted.current) return;
    dirtyRef.current = false;
    window.location.replace(address);
  };

  // ---------- What the server says ----------

  /** A newer version: a page with nothing typed shows it; typed text stays, keeps its old rev and gets the warning. */
  const adopt = useCallback((latest: PrivateNote) => {
    const { draft } = ref.current;
    // Also settles a save whose answer was lost: its text is now on screen, or the warning says what is wrong.
    if (draft && isDirty(draft) && normalizeNoteText(draft.text) !== normalizeNoteText(latest.body)) update({ note: latest, warning: 'changed', error: '' });
    else update({ note: latest, draft: draft && startDraft(latest), warning: null, error: '' });
  }, [update]);

  /**
   * The note is gone with all its earlier versions, so the text in the editor may be its last copy, typed or not. It
   * stays and counts as unsaved whatever is typed or undone, a cleared editor too (undo brings the text back): every way
   * out asks first.
   */
  const deletedElsewhere = useCallback(() => {
    const { draft, attempt } = ref.current;
    update(draft ? { warning: 'deleted', error: '', draft: { ...draft, base: null }, attempt: attempt && { ...attempt, gone: true } } : { gone: true });
  }, [update]);

  /** Shows the current version after a 409; false when it could not be loaded, 'own' when it is a save whose answer was lost. */
  const reload = async (id: string): Promise<boolean | 'own'> => {
    if (!mounted.current) return false;
    try {
      const latest = await api.privateNote(id);
      if (isOwnSave(latest)) {
        const { draft } = ref.current;
        // Whatever was typed since goes on from the person's own text: no other version is at stake.
        update({ note: latest, draft: draft && { ...draft, base: latest.body, rev: latest.rev }, warning: null, error: '' });
        return 'own';
      }
      adopt(latest);
      return true;
    } catch (e) {
      if (isGone(e)) deletedElsewhere();
      else if (mounted.current) notify(reason(e), { tone: 'danger' });
      return false;
    }
  };

  const checking = useRef(false);
  /** Looks for a newer version. A failure stays silent: the next save will tell. */
  const check = useCallback(async () => {
    const { note, busy } = ref.current;
    if (!note || busy || checking.current) return;
    checking.current = true;
    /** False when the person has left, or a save was started since the question was sent: that answer decides. */
    const stillAsked = () => mounted.current && !ref.current.busy && ref.current.note?.id === note.id;
    try {
      const latest = await api.privateNote(note.id);
      if (!stillAsked() || latest.version <= ref.current.note!.version) return;
      const { draft } = ref.current;
      // The typed text itself: a save whose answer was lost did get there, so the editing ends as after any save.
      const saved = !!draft && isDirty(draft) && normalizeNoteText(draft.text) === normalizeNoteText(latest.body);
      const own = isOwnSave(latest);
      adopt(latest);
      if (saved) update({ draft: null });
      if (ref.current.warning) return;
      if (saved || own) {
        invalidate('privateNotes');
        notify('Saved');
      } else notify(NOW_SHOWN, { tone: 'neutral' });
    } catch (e) {
      if (isGone(e) && stillAsked()) deletedElsewhere();
    } finally {
      checking.current = false;
    }
  }, [adopt, deletedElsewhere, notify]);

  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onFocus);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('focus', onFocus);
    };
  }, [check]);

  // ---------- The text ----------

  /** Everything that ends a draft goes through here: success shows the note it returns, any failure gives the editor back. */
  const finishDraft = async (work: (s: State & { draft: Draft }) => Promise<PrivateNote>, done: string, failed: (e: unknown) => string) => {
    const s = ref.current;
    const { draft } = s;
    if (!draft || s.busy) return;
    update({ busy: 'text', error: '' });
    try {
      const note = await work({ ...s, draft });
      unanswered.current = null;
      update({ note, draft: null, attempt: null, warning: null });
      invalidate('privateNotes');
      notify(done);
      // A new note gets its own address.
      if (note.id !== routeId) leaveTo(href.privateNote(note.id));
    } catch (e) {
      if (hasStatus(e, 409)) update({ warning: 'changed' });
      else if (isGone(e)) deletedElsewhere();
      else update({ error: failed(e) });
    } finally {
      update({ busy: null });
    }
  };
  const saveDraft = (work: (s: State & { draft: Draft }) => Promise<PrivateNote>) =>
    finishDraft(async (s) => {
      try {
        return await work(s);
      } catch (e) {
        if (isUnanswered(e)) unanswered.current = normalizeNoteText(s.draft.text);
        // The editor, which would show it, is gone with the page.
        if (!mounted.current) notify(saveFailedAfterLeaving(e), { tone: 'danger' });
        throw e;
      }
    }, 'Saved', saveFailed);

  const create = (attempt: Attempt) => {
    update({ attempt });
    return put(attempt.id, attempt.fields, null, true);
  };
  /** A retry: the same note with the same fields again, unless the text has changed since. */
  const createAgain = (attempt: Attempt, text: string) => {
    const body = normalizeNoteText(text);
    return create(body === attempt.fields.body ? attempt : { ...attempt, fields: editNote(attempt.fields, { body }, new Date()) });
  };

  /** The text of a deleted note is on its way as another one; until that is saved, Save only tries it again. */
  const copying = (s: State) => s.warning === 'deleted' && !!s.attempt && !s.attempt.gone;
  const canSave = (s: State) =>
    !s.busy && (!s.warning || copying(s)) && isDirty(s.draft) && (!!s.note || !!normalizeNoteText(s.draft!.text));

  const save = async () => {
    if (!canSave(ref.current)) return;
    await saveDraft(({ note, draft, attempt }) => {
      const body = normalizeNoteText(draft.text);
      const now = new Date();
      if (note) return put(note.id, editNote(note, { body }, now), draft.rev, true);
      return attempt ? createAgain(attempt, body) : create({ id: crypto.randomUUID(), fields: newNote(body, now) });
    });
  };

  /** Only the text is mine: what the other side renamed, pinned or archived stays. Another 409 warns again. */
  const keepMine = () =>
    saveDraft(async ({ note, draft, attempt }) => {
      const theirs = await api.privateNote(note?.id ?? attempt!.id, undefined, true);
      return put(theirs.id, editNote(theirs, { body: normalizeNoteText(draft.text) }, new Date()), theirs.rev, true);
    });

  const loadTheirs = async () => {
    const ok = await confirm({ title: 'Load their version?', message: 'Your unsaved text will be lost.', confirmLabel: 'Load', danger: true });
    if (ok) await finishDraft(({ note, attempt }) => api.privateNote(note?.id ?? attempt!.id), 'Loaded their version', (e) => `Not loaded: ${reason(e)}`);
  };

  /**
   * A deleted id can never be used again, so the text continues as another note. Its id is fixed by the first attempt;
   * until one has succeeded the text may still be the last copy, so the warning and the draft stay as they are.
   */
  const saveAsNew = () =>
    saveDraft(({ note, draft, attempt }) => {
      if (attempt && !attempt.gone) return createAgain(attempt, draft.text);
      const { extra, pinned } = note ?? attempt!.fields;
      update({ note: null });
      return create({ id: crypto.randomUUID(), fields: { ...newNote(draft.text, new Date()), extra, pinned } });
    });

  const type = (text: string) => {
    const { draft, busy } = ref.current;
    // The editor is read-only during a save; this also stops input that was already on its way.
    if (draft && busy !== 'text') update({ draft: { ...draft, text } });
  };

  const edit = () => update({ draft: startDraft(ref.current.note), error: '' });

  const cancel = async () => {
    const asked = ref.current;
    const question = asked.warning === 'deleted'
      ? { title: 'Discard this text?', message: 'The note was deleted elsewhere, so this may be its last copy.' }
      : { title: 'Discard your edits?', message: 'What you typed was not saved.' };
    if (isDirty(asked.draft) && !(await confirm({ ...question, confirmLabel: 'Discard', cancelLabel: 'Keep editing', danger: true }))) return;
    const { note, warning, busy, error } = ref.current;
    // Deleted while the question was open: the answer was about the edits, not about the last copy.
    if (busy === 'text' || (warning === 'deleted' && asked.warning !== 'deleted')) return;
    if (!note || warning === 'deleted') {
      update({ draft: startDraft(null) });
      leaveTo(href.privateNotes());
      return;
    }
    update({ draft: null, warning: null, error: '' });
    // After a failed save the server may have the text all the same, when only its answer was lost.
    if (warning || error) void check();
  };

  // ---------- The rest of the note ----------

  /** Pin, archive, restore a version: written from the version on screen, never over a newer one. */
  const change = async (make: (n: PrivateNote, now: Date) => NoteFields, done: string) => {
    const { note: before, busy } = ref.current;
    if (!before || busy) return;
    let ownSave = false;
    update({ busy: 'other' });
    try {
      const after = await put(before.id, make(before, new Date()), before.rev);
      const { draft } = ref.current;
      update({
        // The same version back: the server had this content already and stored nothing.
        note: after.version === before.version ? before : after,
        // Our own change must not look like someone else's to the draft. One that was behind already stays behind.
        draft: draft && draft.rev === before.rev ? { ...draft, rev: after.rev } : draft,
      });
      invalidate('privateNotes');
      notify(done);
    } catch (e) {
      if (hasStatus(e, 409)) {
        const shown = await reload(before.id);
        ownSave = shown === 'own';
        if (!ownSave) notify(shown && mounted.current ? `${NOTHING_DONE} Its current version is shown now.` : NOTHING_DONE, { tone: 'danger' });
      } else if (isGone(e)) deletedElsewhere();
      else notify(reason(e), { tone: 'danger' });
    } finally {
      update({ busy: null });
    }
    // Only the person's own save was newer, so the change is made on top of it. Not twice: that save is settled now.
    if (ownSave) await change(make, done);
  };

  const remove = async () => {
    for (let again = false; ; again = true) {
      // Taken before the question: only the version the person was asked about may be deleted.
      const { note } = ref.current;
      if (!note) return;
      const message = again ? `${NOTHING_DONE} Its current version is shown now. ${DELETE_MESSAGE}` : DELETE_MESSAGE;
      if (!(await confirm({ title: 'Delete this note?', message, confirmLabel: 'Delete', danger: true }))) return;
      if (ref.current.busy) return;
      update({ busy: 'other' });
      try {
        await api.deletePrivateNote(note.id, note.rev).catch((e: unknown) => {
          if (!isGone(e)) throw e;
        });
        invalidate('privateNotes');
        notify('Note deleted');
        leaveTo(href.privateNotes());
        return;
      } catch (e) {
        if (!hasStatus(e, 409)) {
          notify(reason(e), { tone: 'danger' });
          return;
        }
        const current = await reload(note.id);
        // Left meanwhile, or the new version could not be loaded: there is nothing to ask again about.
        if (!mounted.current || (!current && !ref.current.gone)) {
          notify(NOTHING_DONE, { tone: 'danger' });
          return;
        }
        if (!current) return;
      } finally {
        update({ busy: null });
      }
    }
  };

  return { ...state, dirty, canSave: canSave(state), type, edit, cancel, save, keepMine, loadTheirs, saveAsNew, change, remove };
}
