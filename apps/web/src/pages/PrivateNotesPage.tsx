import { useState } from 'react';
import { api } from '../api';
import { TimeAgo } from '../features/common';
import { ListToolbar } from '../features/ListToolbar';
import { PageHeader } from '../features/PageHeader';
import { useDebounced, useQuery } from '../hooks/data';
import { href } from '../router';
import { Alert, Badge, ButtonLink, EmptyState, Icon, SearchInput, Segmented, Skeleton } from '../ui';

type View = { q: string; tab: 'active' | 'archived' };
// Opening a note unmounts the list, so its tab and search word outlive it here, for Back. Only in memory: a search word
// of a private note belongs neither in the address nor in the browser's storage.
let lastView: View = { q: '', tab: 'active' };

export function PrivateNotesPage() {
  const [view, setViewState] = useState(lastView);
  const setView = (patch: Partial<View>) => {
    lastView = { ...lastView, ...patch };
    setViewState(lastView);
  };
  const word = useDebounced(view.q.trim());
  const list = useQuery(
    async (s) => ({ word, items: (await (word ? api.searchPrivateNotes(word, s) : api.privateNotes(s))).items }),
    [word],
    { topics: ['privateNotes'] },
  );
  // Of the answer on screen: while the next one loads, the rows still belong to the previous question.
  const searching = !!(list.data?.word ?? word);
  const items = list.data?.items.filter((n) => searching || n.archived === (view.tab === 'archived'));

  return (
    <main className="content">
      <PageHeader title="Private notes" description="You share Thoughts with AI; Private notes are only for you." />

      <ListToolbar
        search={<SearchInput value={view.q} onChange={(q) => setView({ q })} placeholder="Search notes" />}
        quick={
          !searching && (
            <Segmented
              label="Archive"
              value={view.tab}
              onChange={(tab) => setView({ tab })}
              options={[{ value: 'active', label: 'Active' }, { value: 'archived', label: 'Archived', icon: 'archive' }]}
            />
          )
        }
        action={<ButtonLink href={href.privateNote('new')} variant="primary" icon="plus">New note</ButtonLink>}
      />

      {list.error && <Alert tone="danger">{list.error.message}</Alert>}
      {!list.data && !list.error && <div className="t-stack">{[0, 1, 2].map((i) => <Skeleton key={i} height={48} style={{ borderRadius: 12 }} />)}</div>}

      {items?.length === 0 &&
        (searching ? (
          <EmptyState icon="search" title="No notes match">The search looks for all the words in active and archived notes.</EmptyState>
        ) : view.tab === 'archived' ? (
          <EmptyState icon="archive" title="The archive is empty">Archived notes are kept here until you restore or delete them.</EmptyState>
        ) : (
          <EmptyState icon="lock" title="No active notes">Write one here; no other app is needed.</EmptyState>
        ))}

      {items && items.length > 0 && (
        <div className="note-rows" style={{ opacity: list.loading ? 0.6 : 1 }}>
          {items.map((n) => (
            <a key={n.id} href={href.privateNote(n.id)} className="t-card t-card--interactive note-row">
              {n.pinned && <><Icon name="pin" /><span className="t-sr-only">Pinned</span></>}
              <span className="note-row__title">{n.title}</span>
              {searching && n.archived && <Badge icon="archive">Archived</Badge>}
              <span className="note-row__time"><TimeAgo iso={new Date(n.changed_at).toISOString()} /></span>
            </a>
          ))}
        </div>
      )}
    </main>
  );
}
