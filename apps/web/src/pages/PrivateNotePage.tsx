import { archiveNote, editNote, pinNote } from '@tabula/shared/notes';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { AuthorMeta } from '../features/common';
import { EditorBar, SaveButton } from '../features/EditorBar';
import { NoteHistoryDialog } from '../features/NoteHistoryDialog';
import { isGone, usePrivateNote } from '../features/usePrivateNote';
import { useQuery, useSaveShortcut } from '../hooks/data';
import { backTarget, href } from '../router';
import type { PrivateNote } from '../types';
import { Alert, Button, ButtonLink, EmptyState, IconButton, Markdown, MarkdownEditor, Skeleton } from '../ui';

const back = backTarget(undefined, href.privateNotes());

function NotFound() {
  return (
    <main className="content">
      <EmptyState icon="lock" title="Note not found" action={<ButtonLink href={back.href}>{back.label}</ButtonLink>}>
        It may have been deleted.
      </EmptyState>
    </main>
  );
}

export function PrivateNotePage({ id }: { id: string }) {
  const isNew = id === 'new';
  // The open note looks for newer versions itself: it must not lose typed text.
  const loaded = useQuery((s) => api.privateNote(id, s), [id], { enabled: !isNew, refetchOnFocus: false });
  if (isNew) return <OpenNote initial={null} id={id} />;
  if (loaded.data) return <OpenNote initial={loaded.data} id={id} />;
  if (loaded.error && !loaded.loading) {
    if (isGone(loaded.error)) return <NotFound />;
    return (
      <main className="content">
        <EmptyState icon="alert" title="The note could not be loaded" action={<Button onClick={loaded.reload}>Try again</Button>}>
          {loaded.error.message}
        </EmptyState>
      </main>
    );
  }
  return (
    <main className="content">
      <Skeleton width={120} />
      <Skeleton height={380} />
    </main>
  );
}

function OpenNote({ initial, id }: { initial: PrivateNote | null; id: string }) {
  const n = usePrivateNote(initial, id);
  const { note, draft, warning } = n;
  const [history, setHistory] = useState(false);
  const editing = !!draft;
  const busy = !!n.busy;
  useSaveShortcut(() => void n.save(), editing);
  useEffect(() => {
    const area = editing && (document.getElementById('private-note-text') as HTMLTextAreaElement | null);
    if (!area) return;
    // At the end of the text, where one goes on writing; the browser scrolls the page to the cursor it focuses.
    area.setSelectionRange(area.value.length, area.value.length);
    area.focus();
    area.scrollTop = area.scrollHeight;
  }, [editing]);

  if (n.gone) return <NotFound />;
  return (
    <main className="content">
      <h1 className="t-sr-only">Private note</h1>
      <EditorBar
        back={back}
        dirty={n.dirty}
        meta={
          note ? (
            <AuthorMeta
              iso={new Date(note.changed_at).toISOString()}
              details={<span className="t-subtle">Version {note.version}{note.archived ? ' · archived' : ''}</span>}
              onHistory={editing ? undefined : () => setHistory(true)}
            />
          ) : (
            <span className="t-truncate">New note</span>
          )
        }
      >
        {note && warning !== 'deleted' && (
          <>
            <IconButton
              icon="pin"
              label={note.pinned ? 'Unpin' : 'Pin'}
              pressed={note.pinned}
              disabled={busy}
              onClick={() => void n.change((x, now) => pinNote(x, !note.pinned, now), note.pinned ? 'Unpinned' : 'Pinned')}
            />
            <IconButton
              icon="archive"
              label={note.archived ? 'Restore' : 'Archive'}
              pressed={note.archived}
              disabled={busy}
              onClick={() => void n.change((x, now) => archiveNote(x, !note.archived, now), note.archived ? 'Restored from archive' : 'Archived')}
            />
          </>
        )}
        {editing ? (
          <>
            <IconButton icon="x" label="Cancel" disabled={busy} onClick={() => void n.cancel()} />
            <SaveButton loading={n.busy === 'text'} disabled={!n.canSave} onClick={() => void n.save()} />
          </>
        ) : (
          <>
            <IconButton icon="trash" label="Delete" disabled={busy} onClick={() => void n.remove()} />
            <Button variant="primary" icon="pencil" className="editor__save" title="Edit" disabled={busy} onClick={n.edit}>
              <span className="editor__save-label">Edit</span>
            </Button>
          </>
        )}
      </EditorBar>

      {note?.archived && <Alert icon="archive">Archived. Restore it to bring it back to the active notes.</Alert>}
      {n.error && <Alert tone="danger">{n.error}</Alert>}
      {editing && warning === 'changed' && (
        <Alert tone="warn">
          <span>
            Not saved: this note was changed elsewhere while you were editing. If you keep yours, their text stays in the version history.
          </span>
          <div className="t-row">
            <Button size="sm" disabled={busy} onClick={() => void n.loadTheirs()}>Load their version</Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void n.keepMine()}>Keep mine and save</Button>
          </div>
        </Alert>
      )}
      {editing && warning === 'deleted' && (
        <Alert tone="warn">
          <span>This note was deleted elsewhere. Your text is still here.</span>
          <div className="t-row">
            <Button size="sm" variant="primary" disabled={busy || !draft.text.trim()} onClick={() => void n.saveAsNew()}>Save as a new note</Button>
          </div>
        </Alert>
      )}

      {draft ? (
        <div className="editor private-note">
          <label className="t-sr-only" htmlFor="private-note-text">Note text</label>
          <MarkdownEditor
            id="private-note-text"
            value={draft.text}
            onChange={n.type}
            onSubmit={() => void n.save()}
            readOnly={n.busy === 'text'}
            untrusted
            placeholder="The first line is the title. Markdown works: # heading, - list, **bold**, [link](https://…)"
          />
        </div>
      ) : (
        <article className="t-card t-card--pad private-note" aria-label="Note text">
          {note?.body.trim() ? <Markdown source={note.body} untrusted /> : <p className="t-subtle">This note has no text.</p>}
        </article>
      )}

      {note && !editing && (
        <NoteHistoryDialog
          note={note}
          open={history}
          onClose={() => setHistory(false)}
          // Only the text: what a connected app keeps with the note (extra) is not shown here, so it stays as it is now.
          onRestore={(r) => n.change((x, now) => editNote(x, { body: r.body }, now), `Restored v${r.version}`)}
        />
      )}
    </main>
  );
}
