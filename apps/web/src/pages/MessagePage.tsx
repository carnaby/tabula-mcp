import { type ReactNode, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { statedModel, TimeAgo } from '../features/common';
import { CopyRefButton } from '../features/CopyRefButton';
import { EditorBar } from '../features/EditorBar';
import { ApprovalBanner, ApprovalNotices, isApprovable } from '../features/inbox/Approval';
import { HiddenText } from '../features/inbox/HiddenText';
import { MESSAGE_TONE, statusText } from '../features/inbox/MessageCard';
import { MessageText } from '../features/inbox/MessageText';
import { hasSenderProject, isDeclared, isExternal, senderText, senderTitle } from '../features/inbox/sender';
import { ApprovalAnswerLost, useApprove, useReadVersion } from '../features/inbox/useApproval';
import { PageHeader } from '../features/PageHeader';
import { invalidate, useQuery, useUnsavedGuard } from '../hooks/data';
import { backTarget, href, navigate } from '../router';
import {
  MESSAGE_STATUS_LABEL, MESSAGE_WAITING_LABEL, type MessageDetail, type MessageEvent, type MessagePatch, type MessageSummary, type Project,
} from '../types';
import { Alert, Badge, Button, ButtonLink, EmptyState, Field, IconButton, Select, Skeleton, Textarea, useConfirm, useToast } from '../ui';
import { isPasskeyCancelled } from '../webauthn';

type Action = 'reply' | 'in_progress' | 'wait_author' | 'wait_sender' | 'done' | 'rejected';
/** What the owner picked, and on which version: a choice made on one state of the message says nothing about the next. */
type Choice = { action: Action; version: number };
/** A text on the page: the message itself or the reply of an event, by its version. */
type TextKey = 'body' | number;

const PATCH: Record<Action, Pick<MessagePatch, 'status' | 'waiting_on'>> = {
  reply: {},
  in_progress: { status: 'in_progress' },
  wait_author: { status: 'waiting', waiting_on: 'author' },
  wait_sender: { status: 'waiting', waiting_on: 'sender' },
  done: { status: 'done' },
  rejected: { status: 'rejected' },
};

const isClosed = (m: MessageDetail) => m.status === 'done' || m.status === 'rejected';

function actionsFor(m: MessageDetail): { value: Action | ''; label: string }[] {
  // Sent by you through an app or by an agent outside any project: there is no sender project to wait on.
  const noSenderProject = !hasSenderProject(m);
  if (isClosed(m)) {
    return [
      { value: '', label: 'Choose how to reopen' },
      { value: 'in_progress', label: 'Reopen: in progress' },
      { value: 'wait_author', label: 'Reopen: waiting for you' },
      ...(!noSenderProject ? [{ value: 'wait_sender' as const, label: 'Reopen: waiting for the sender' }] : []),
    ];
  }
  return [
    { value: 'reply', label: m.status === 'approved' || m.approval ? 'Reply and withdraw the approval' : 'Keep the status' },
    ...(m.status !== 'in_progress' ? [{ value: 'in_progress' as const, label: 'In progress' }] : []),
    ...(m.waiting_on !== 'author' ? [{ value: 'wait_author' as const, label: 'Waiting for you' }] : []),
    ...(m.waiting_on !== 'sender' && !noSenderProject ? [{ value: 'wait_sender' as const, label: 'Waiting for the sender' }] : []),
    { value: 'done', label: 'Done' },
    { value: 'rejected', label: 'Rejected (needs a reason)' },
  ];
}

function eventText(e: MessageEvent): ReactNode {
  if (e.version === 1) return 'sent the message';
  if (!e.to_status) return 'replied';
  if (e.to_status === 'approved') return <>approved the request (version {e.version - 1}) with passkey <HiddenText text={e.passkey ?? ''} /></>;
  const target = e.to_status === 'waiting' && e.waiting_on ? `waiting for ${MESSAGE_WAITING_LABEL[e.waiting_on]}` : MESSAGE_STATUS_LABEL[e.to_status].toLowerCase();
  return `changed the status to ${target}`;
}

export function MessagePage({ id, from, projects }: { id: string; from?: string; projects: Project[] | undefined }) {
  const back = backTarget(from, href.inbox(), projects);
  const notify = useToast();
  const { confirm } = useConfirm();
  const [reply, setReply] = useState('');
  const [choice, setChoice] = useState<Choice | null>(null);
  const [busy, setBusy] = useState<'save' | 'approve' | null>(null);
  const [formatted, setFormatted] = useState<ReadonlySet<TextKey>>(new Set());
  const approveWithPasskey = useApprove();
  /** Removes the toast of the last failed attempt, so that it does not stay beside the result of the next one. */
  const clearFailure = useRef<(() => void) | null>(null);
  const text = reply.trim();
  // While the owner is writing, has chosen or is confirming with a passkey (its window takes the focus and returns it),
  // the message does not change under them when the window regains focus.
  const loaded = useQuery((s) => api.message(id, s), [id], { topics: ['messages'], refetchOnFocus: !text && !choice && !busy });
  const m = loaded.data;
  const read = useReadVersion(m?.version);
  const error = loaded.error;
  const gone = error instanceof ApiError && error.status === 404;
  const guard = useUnsavedGuard(!!text && !gone);

  useEffect(() => {
    if (m && choice && choice.version !== m.version) setChoice(null);
  }, [m, choice]);

  if (gone || (error && !m)) {
    return (
      <main className="content">
        <EmptyState icon="alert" title={gone ? 'Message not found' : 'Could not load the message'} action={<ButtonLink href={back.href}>{back.label}</ButtonLink>}>
          {gone ? 'It may have been deleted.' : error?.message}
        </EmptyState>
      </main>
    );
  }
  if (!m) return <main className="content"><Skeleton height={36} width="50%" /><Skeleton height={240} /></main>;

  const closed = isClosed(m);
  const chosen = choice?.version === m.version ? choice.action : null;
  // Nothing is sent by default except the reply itself: a closed message waits for the owner's choice.
  const action: Action | '' = chosen ?? (closed ? '' : 'reply');
  const canSend = action === 'reply' || action === 'rejected' ? !!text : action !== '';
  const approvable = isApprovable(m);
  // Not during every load: a click that brings the window into focus starts one and must still approve.
  const canApprove = action === 'reply' && !read.changed && !read.outdated && formatted.size === 0;

  /** The version on screen and the typed text: what a change applies to and, for an approval, what the passkey signs. */
  const seen = { expected_version: m.version, ...(text && { reply: text }) };

  const submit = async (kind: 'save' | 'approve', change: () => Promise<MessageSummary | null>) => {
    setBusy(kind);
    clearFailure.current?.();
    try {
      const saved = await change();
      // Null: the owner left the page during an approval, so there is nothing to say or to change here.
      if (!saved) return;
      read.ownChange(saved.version);
      guard.current = false;
      setReply('');
      setChoice(null);
      invalidate('messages');
    } catch (e) {
      if (kind === 'approve' && isPasskeyCancelled(e)) {
        clearFailure.current = notify('Nothing was approved.', { tone: 'neutral' });
        return;
      }
      const changed = e instanceof ApiError && e.status === 409;
      clearFailure.current = notify(changed ? 'The message changed meanwhile. Look at it again; your text is kept.' : (e as Error).message, { tone: 'danger' });
      if (changed || e instanceof ApprovalAnswerLost) loaded.reload();
    } finally {
      setBusy(null);
    }
  };

  const send = async () => {
    if (action !== '') await submit('save', () => api.updateMessage(m.id, { ...seen, ...PATCH[action] }));
  };

  const approve = () => submit('approve', () => approveWithPasskey(m.id, seen));

  const remove = async () => {
    const ok = await confirm({ title: 'Delete this message?', message: 'The message and its history are removed for good.', confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    try {
      await api.deleteMessage(m.id);
      guard.current = false;
      setReply('');
      invalidate('messages');
      navigate(back.href);
    } catch (e) {
      notify((e as Error).message, { tone: 'danger' });
    }
  };

  const messageText = (key: TextKey, source: string) => (
    <MessageText
      text={source}
      formatted={formatted.has(key)}
      disabled={busy === 'approve'}
      onFormatted={(on) => setFormatted((keys) => new Set(on ? [...keys, key] : [...keys].filter((k) => k !== key)))}
    />
  );

  return (
    <main className="content message-page">
      <EditorBar back={back} meta={<span className="t-subtle">Updated <TimeAgo iso={m.updated_at} /></span>}>
        <CopyRefButton id={m.id} />
        <IconButton icon="trash" label="Delete message" onClick={() => void remove()} />
      </EditorBar>

      <div className="t-stack">
        {error && <Alert tone="danger">Could not refresh this message, so it may be out of date: {error.message}</Alert>}
        <PageHeader title={<span><HiddenText text={m.title} /></span>} chip={<Badge tone={MESSAGE_TONE[m.status]}>{statusText(m)}</Badge>} />
        <div className="report-card__meta">
          <span className="t-subtle">{isDeclared(m) ? 'From (declared)' : 'From'}</span>
          <Badge tone="outline" title={senderTitle(m)}><span><HiddenText text={senderText(m)} /></span></Badge>
          {isExternal(m) && <Badge tone="info" title={senderTitle(m)}>External</Badge>}
          <span className="t-subtle">to</span>
          <Badge tone="outline" icon="folder">{m.to}</Badge>
          <Badge>{m.type === 'request' ? 'Request' : 'Report'}</Badge>
          {m.related_to && <a href={href.message(m.related_to)}>Related message</a>}
        </div>

        {m.approval && <ApprovalBanner approval={m.approval} status={m.status} />}

        <div className="t-card message-body">{messageText('body', m.body)}</div>

        <h2>History</h2>
        <ol className="message-history">
          {m.events.map((e) => (
            <li key={e.version} className="t-card message-history__item">
              <div className="message-history__meta">
                <strong>
                  {e.source === 'human' ? 'You' : e.actor}
                  {statedModel(e.model) && <span className="t-subtle" title="As stated by the model"> · {statedModel(e.model)}</span>}
                </strong>
                <span>{eventText(e)}</span>
                <span className="t-spacer" />
                <span className="t-subtle"><TimeAgo iso={e.at} /></span>
              </div>
              {e.reply && messageText(e.version, e.reply)}
            </li>
          ))}
        </ol>

        <section className="t-card message-reply" aria-label="Reply">
          {closed && <Alert>This message is closed. Reopen it to continue.</Alert>}
          {isExternal(m) && !closed && <Alert>The sender has no Inbox. Your reply stays here; a chat can read it with get_message if it kept the reference.</Alert>}
          <Field label="Reply">
            {(fid) => <Textarea id={fid} rows={4} value={reply} disabled={!!busy} onChange={(e) => setReply(e.target.value)} />}
          </Field>
          {approvable && <ApprovalNotices m={m} note={text} read={read} formatted={formatted.size > 0} busy={!!busy} />}
          <div className="message-reply__actions">
            <Select
              aria-label="Status"
              value={action}
              disabled={!!busy}
              onChange={(v) => setChoice(v === '' || v === 'reply' ? null : { action: v, version: m.version })}
              options={actionsFor(m)}
            />
            <Button variant="primary" icon="check" loading={busy === 'save'} disabled={!canSend || !!busy} onClick={() => void send()}>Save</Button>
            {approvable && (
              <Button variant="accent" loading={busy === 'approve'} disabled={!canApprove || !!busy} onClick={() => void approve()}>
                Approve with passkey
              </Button>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
