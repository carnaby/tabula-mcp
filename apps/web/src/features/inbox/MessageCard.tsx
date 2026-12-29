import { href } from '../../router';
import { MESSAGE_STATUS_LABEL, MESSAGE_WAITING_LABEL, type MessageStatus, type MessageSummary } from '../../types';
import { Badge, type BadgeTone } from '../../ui';
import { TimeAgo } from '../common';
import { isDeclared, isExternal, senderText, senderTitle } from './sender';

export const MESSAGE_TONE: Record<MessageStatus, BadgeTone> = {
  new: 'accent', in_progress: 'info', waiting: 'decision', approved: 'success', done: 'success', rejected: 'neutral',
};

export const statusText = (m: Pick<MessageSummary, 'status' | 'waiting_on'>) =>
  m.status === 'waiting' && m.waiting_on ? `Waiting for ${MESSAGE_WAITING_LABEL[m.waiting_on]}` : MESSAGE_STATUS_LABEL[m.status];

export function MessageCard({ m }: { m: MessageSummary }) {
  return (
    <a href={href.message(m.id)} className="t-card t-card--interactive report-card">
      <div className="report-card__top">
        <span className="report-card__title">{m.title}</span>
        <Badge tone={MESSAGE_TONE[m.status]}>{statusText(m)}</Badge>
      </div>
      <div className="report-card__meta">
        <Badge tone="outline" title={senderTitle(m)}>from {senderText(m)}{isDeclared(m) && ' (declared)'}</Badge>
        {isExternal(m) && <Badge tone="info">External</Badge>}
        <span className="t-subtle">to</span>
        <Badge tone="outline" icon="folder">{m.to}</Badge>
        <Badge>{m.type === 'request' ? 'Request' : 'Report'}</Badge>
        <span className="t-spacer" />
        <span className="t-subtle"><TimeAgo iso={m.updated_at} /></span>
      </div>
    </a>
  );
}
