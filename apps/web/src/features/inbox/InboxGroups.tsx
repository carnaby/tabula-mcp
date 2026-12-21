import { useId, useState } from 'react';
import { api } from '../../api';
import { useClampPage, useQuery } from '../../hooks/data';
import type { MessageStatusFilter, MessageType, Project } from '../../types';
import { Alert, Badge, Button, EmptyState, Icon, Pagination, Skeleton } from '../../ui';
import { TimeAgo } from '../common';
import { MessageCard } from './MessageCard';

const PAGE_SIZE = 25;

// Opening a message unmounts the Inbox, so the open groups outlive the component to still be open on Back (a reload starts collapsed).
let lastExpanded: ReadonlySet<string> = new Set();

type Scope = { status: MessageStatusFilter; from: string; type: MessageType | '' };

/** The messages of one recipient, loaded when its group is opened. */
function InboxGroupMessages({ to, status, from, type }: Scope & { to: string }) {
  const [page, setPage] = useState(1);
  const list = useQuery(
    (s) => api.messages({ to, status, from: from || undefined, type: type || undefined, page, pageSize: PAGE_SIZE }, s),
    [to, status, from, type, page],
    { topics: ['messages'] },
  );
  useClampPage(list.data?.total, page, PAGE_SIZE, setPage);
  return (
    <div className="t-stack">
      {list.error && <Alert tone="danger">{list.error.message}</Alert>}
      {!list.data && !list.error && <Skeleton height={76} style={{ borderRadius: 12 }} />}
      {list.data && (
        <div className="report-list" style={{ opacity: list.loading ? 0.6 : 1 }}>
          {list.data.items.map((m) => <MessageCard key={m.id} m={m} />)}
        </div>
      )}
      {list.data && list.data.total > PAGE_SIZE && (
        <div className="list-foot">
          <span>{list.data.total} messages</span>
          <Pagination page={page} pageSize={PAGE_SIZE} total={list.data.total} onPage={setPage} />
        </div>
      )}
    </div>
  );
}

/** The Inbox grouped by recipient project, newest group first; a group's messages load when it is opened. */
export function InboxGroups({ status, from, type, projects, filtered, onReset }: Scope & { projects: Project[] | undefined; filtered: boolean; onReset: () => void }) {
  const uid = useId();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(lastExpanded);
  const groups = useQuery(
    (s) => api.messageGroups({ status, from: from || undefined, type: type || undefined }, s),
    [status, from, type],
    { topics: ['messages'] },
  );
  const toggle = (to: string) => {
    const next = new Set(expanded);
    if (!next.delete(to)) next.add(to);
    lastExpanded = next;
    setExpanded(next);
  };

  return (
    <>
      {groups.error && <Alert tone="danger">{groups.error.message}</Alert>}
      {!groups.data && !groups.error && <div className="t-stack">{[0, 1, 2].map((i) => <Skeleton key={i} height={76} style={{ borderRadius: 12 }} />)}</div>}
      {groups.data?.groups.length === 0 &&
        (filtered ? (
          <EmptyState icon="search" title="No messages match" action={<Button onClick={onReset}>Clear filters</Button>} />
        ) : (
          <EmptyState icon="mail" title="No open messages">Projects send requests and reports here through their agents.</EmptyState>
        ))}
      {groups.data && groups.data.groups.length > 0 && (
        <div className="file-groups">
          {groups.data.groups.map((g, i) => {
            const open = expanded.has(g.to);
            const id = `${uid}-group-${i}`;
            const label = projects?.find((p) => p.id === g.to)?.name || g.to;
            return (
              <section key={g.to} className="file-group" aria-label={`Messages to ${label}`}>
                <button type="button" className="file-group__head" aria-expanded={open} aria-controls={id} onClick={() => toggle(g.to)}>
                  <Icon name="chevronDown" className="t-icon file-group__chevron" />
                  <Icon name="folder" />
                  <span className="file-group__path">{label}</span>
                  <span className="file-group__count">{g.count}</span>
                  {g.waiting_author > 0 && <Badge tone="decision">{g.waiting_author} waiting for you</Badge>}
                  <span className="inbox-group__title" title={g.latest.title}>{g.latest.title}</span>
                  <span className="file-group__latest"><TimeAgo iso={g.latest.updated_at} /></span>
                </button>
                <div id={id} hidden={!open}>
                  {open && <InboxGroupMessages key={`${status}|${from}|${type}`} to={g.to} status={status} from={from} type={type} />}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
