import { hiddenCharacters } from '@tabula/shared/hidden-characters';
import { useMemo } from 'react';
import type { MessageApproval, MessageDetail, MessageStatus } from '../../types';
import { Alert, Button } from '../../ui';
import { TimeAgo } from '../common';
import { HiddenText } from './HiddenText';
import { senderText } from './sender';
import type { ReadVersion } from './useApproval';

/** Only the owner approves, and only a request nobody works on yet; the server checks the same. */
export const isApprovable = (m: MessageDetail): boolean => m.type === 'request' && (m.status === 'new' || m.status === 'waiting');

/** The approval in force. */
export function ApprovalBanner({ approval, status }: { approval: MessageApproval; status: MessageStatus }) {
  return (
    <Alert>
      Approved by you <TimeAgo iso={approval.at} /> with passkey <HiddenText text={approval.passkey} /> (version {approval.version}).{' '}
      {status === 'approved'
        ? 'Any reply withdraws the approval.'
        : 'Your reply withdraws the approval. The agent learns it when it next reads or writes the message.'}
    </Alert>
  );
}

/** "U+200B, U+202E": each code once; empty when there is none. */
const hiddenCodes = (texts: string[]): string => [...new Set(texts.flatMap((t) => hiddenCharacters(t)))].join(', ');

/**
 * What the owner should know before approving, because an approval covers exactly what they saw: characters they cannot
 * see (agents receive them), a change they have not read and a view that can leave parts out.
 */
export function ApprovalNotices({
  m, note, read, formatted, busy,
}: { m: MessageDetail; note: string; read: ReadVersion; formatted: boolean; busy: boolean }) {
  // The message can be long, and the page renders again with every key typed into the note.
  const inMessage = useMemo(() => hiddenCodes([senderText(m), m.title, m.body, ...m.events.map((e) => e.reply ?? '')]), [m]);
  const inNote = hiddenCodes([note]);
  return (
    <>
      {inMessage && (
        <Alert tone="warn">
          This request contains hidden characters ({inMessage}). They are marked in the exact text, and agents receive them.
        </Alert>
      )}
      {inNote && <Alert tone="warn">Your note contains hidden characters ({inNote}). Agents receive them.</Alert>}
      {read.changed && (
        <Alert tone="warn">
          This message changed while it was open (version {read.changed.from} is now {read.changed.to}). Read what is new before you approve.
          <div className="t-row"><Button size="sm" disabled={busy} onClick={read.confirm}>I have read it</Button></div>
        </Alert>
      )}
      {formatted && <Alert>Switch every text back to the exact view before you approve.</Alert>}
    </>
  );
}
