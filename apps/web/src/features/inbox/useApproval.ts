import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import type { MessageSummary } from '../../types';
import { signWithPasskey } from '../../webauthn';

/** The approval was sent and the server's own answer did not come back, so it may be stored. */
export class ApprovalAnswerLost extends Error {
  constructor() {
    super('The answer was lost, so it is not known whether the request was approved. Look at its status.');
  }
}

/**
 * Approves a request with one passkey signature for exactly the given version and note. Leaving the page ends a running
 * approval, so the passkey window never signs a message that is no longer on screen; the result is then null.
 */
export function useApprove() {
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);

  return async (id: string, seen: { expected_version: number; reply?: string }): Promise<MessageSummary | null> => {
    const controller = new AbortController();
    running.current = controller;
    const { signal } = controller;
    try {
      // Safari opens the passkey window only as a result of the click: nothing but this request may come before it.
      const { options } = await api.approvalOptions(id, seen);
      signal.throwIfAborted();
      const response = await signWithPasskey(options, signal);
      // Whatever provides the passkey may ignore the signal.
      signal.throwIfAborted();
      return await api.approveMessage(id, { ...seen, response }).catch((e: unknown) => {
        // A 5xx can come from a proxy that lost the server's answer, so it says as little as a network error.
        throw e instanceof ApiError && e.status < 500 ? e : new ApprovalAnswerLost();
      });
    } catch (e) {
      if (signal.aborted) return null;
      throw e;
    }
  };
}

export type ReadVersion = {
  /** Set when the message on screen is newer than what the owner has read. */
  changed: { from: number; to: number } | null;
  /** The page still shows a version before the owner's own last change; the new one is loading. */
  outdated: boolean;
  confirm: () => void;
  /** The owner's own change made this version. It says nothing about somebody else's change they have not read yet. */
  ownChange: (version: number) => void;
};

/** Follows which version of the message the owner has read: the first one shown, their own changes and what they confirm. */
export function useReadVersion(shown: number | undefined): ReadVersion {
  const [read, setRead] = useState(shown);
  const [own, setOwn] = useState(0);
  if (read === undefined && shown !== undefined) setRead(shown);
  // Right after an own change the page still shows the version before it.
  const changed = read !== undefined && shown !== undefined && shown > read ? { from: read, to: shown } : null;
  return {
    changed,
    outdated: shown !== undefined && shown < own,
    confirm: () => setRead(shown),
    ownChange: (version) => {
      setOwn(version);
      if (!changed) setRead(version);
    },
  };
}
