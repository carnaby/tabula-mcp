import { hiddenCharacters } from '@tabula/shared/hidden-characters';
import type { MessageApproval, MessageDetail, MessageStatus } from '../../types';
import { Alert } from '../../ui';
import { TimeAgo } from '../common';

/** Only the owner approves, and only a request nobody works on yet; the server checks the same. */
export const isApprovable = (m: MessageDetail): boolean => m.type === 'request' && (m.status === 'new' || m.status === 'waiting');

/** The approval in force. */
export function ApprovalBanner({ approval, status }: { approval: MessageApproval; status: MessageStatus }) {
  return (
    <Alert>
      Approved by you <TimeAgo iso={approval.at} /> with passkey {approval.passkey} (version {approval.version}).
      {status === 'approved' && ' Any reply withdraws the approval.'}
    </Alert>
  );
}

/** Agents receive characters the owner cannot see, so the owner learns about them before approving. */
export function HiddenCharactersWarning({ m }: { m: MessageDetail }) {
  const codes = new Set([m.title, m.body, ...m.events.map((e) => e.reply ?? '')].flatMap(hiddenCharacters));
  if (codes.size === 0) return null;
  return (
    <Alert tone="warn">
      This request contains hidden characters ({[...codes].join(', ')}). They are marked in the exact text, and agents receive them.
    </Alert>
  );
}
