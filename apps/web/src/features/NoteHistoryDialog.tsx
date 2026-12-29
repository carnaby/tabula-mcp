import { useState } from 'react';
import { api } from '../api';
import { fullDate } from '../format';
import { useQuery } from '../hooks/data';
import type { PrivateNote, PrivateNoteRevision } from '../types';
import { Alert, Button, Dialog, EmptyState, Markdown, Skeleton } from '../ui';
import { TimeAgo } from './common';

const iso = (ms: number) => new Date(ms).toISOString();

/** The earlier texts of a private note. `onRestore` settles every outcome itself; the dialog then closes so that it is seen. */
export function NoteHistoryDialog({
  note, open, onClose, onRestore,
}: { note: PrivateNote; open: boolean; onClose: () => void; onRestore: (r: PrivateNoteRevision) => Promise<void> }) {
  const revs = useQuery((s) => api.privateNoteRevisions(note.id, s), [note.id, note.version], { enabled: open, refetchOnFocus: false });
  const [selected, setSelected] = useState<number | null>(null);
  const content = useQuery((s) => api.privateNoteRevision(note.id, selected!, s), [note.id, selected], {
    enabled: open && selected !== null, refetchOnFocus: false,
  });
  // The text that replaced the selected one: that of the next newer version, null while it is the current one.
  const at = revs.data?.items.findIndex((r) => r.version === selected) ?? -1;
  const newer = at > 0 ? revs.data!.items[at - 1]!.version : null;
  const next = useQuery((s) => api.privateNoteRevision(note.id, newer!, s), [note.id, newer], {
    enabled: open && newer !== null, refetchOnFocus: false,
  });
  const nextBody = newer === null ? note.body : next.data?.version === newer ? next.data.body : null;
  const [busy, setBusy] = useState(false);
  const shown = selected !== null && content.data?.version === selected ? content.data : null;
  const close = () => {
    setSelected(null);
    onClose();
  };
  const restore = async () => {
    if (!shown) return;
    setBusy(true);
    await onRestore(shown);
    setBusy(false);
    close();
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Version history"
      size="lg"
      footer={
        <>
          <Button onClick={close}>Close</Button>
          {/* With the current text there is nothing to restore: the server would store nothing. */}
          <Button variant="primary" icon="undo" disabled={!shown || shown.body === note.body} loading={busy} onClick={() => void restore()}>Restore this version</Button>
        </>
      }
    >
      <Alert icon="history">Tabula keeps the last 20 earlier texts of each note. Restoring saves the old text as a new version.</Alert>
      <div className="revision-list">
        <div className="revision" style={{ cursor: 'default' }}>
          <div className="revision__text">
            <strong>v{note.version} · current</strong>
            <span className="t-subtle"><TimeAgo iso={iso(note.changed_at)} /></span>
          </div>
        </div>
        {revs.error && <Alert tone="danger">{revs.error.message}</Alert>}
        {!revs.data && !revs.error && <Skeleton height={44} />}
        {revs.data?.items.length === 0 && <EmptyState icon="history" title="No earlier versions">The text of this note hasn't changed yet.</EmptyState>}
        {revs.data?.items.map((r) => (
          <button key={r.version} type="button" className="revision" aria-pressed={selected === r.version} onClick={() => setSelected(r.version)}>
            <div className="revision__text">
              <strong>v{r.version}</strong>
              <span className="t-subtle" title={fullDate(iso(r.changed_at))}><TimeAgo iso={iso(r.changed_at)} /></span>
            </div>
          </button>
        ))}
      </div>
      {selected !== null && (shown ? (
        <>
          {at >= 0 && shown.body === nextBody && (
            <p className="t-subtle">Same text as the next version: only what a connected app keeps with the note differs.</p>
          )}
          <div className="t-card t-card--pad private-note"><Markdown source={shown.body} untrusted /></div>
        </>
      ) : content.error && !content.loading ? (
        <Alert tone="danger">{content.error.message}</Alert>
      ) : (
        <Skeleton height={200} />
      ))}
    </Dialog>
  );
}
