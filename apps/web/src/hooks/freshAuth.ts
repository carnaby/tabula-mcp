import { ApiError } from '../api';
import { useConfirm } from '../ui';

/** The server refused because the last passkey check is older than 5 minutes. */
export const needsFreshAuth = (e: unknown): boolean => e instanceof ApiError && e.data.error === 'fresh_auth_required';

/**
 * Offers the passkey check the server asks for instead of a dead error. The check is a full sign-in page, so the page
 * reloads on return (to `returnHash`, e.g. '#/inbox') and the person repeats the action, now with a fresh session.
 * The server's sign-in page accepts only a local path as `next`. Answers whether the person went on to the check.
 */
export function useFreshAuth(returnHash: string): (what: string) => Promise<boolean> {
  const { confirm } = useConfirm();
  return async (what) => {
    const message = `${what} needs a passkey check from the last 5 minutes.`;
    if (!(await confirm({ title: 'Confirm with your passkey', message, confirmLabel: 'Continue' }))) return false;
    window.location.assign(`/signin?next=${encodeURIComponent(`/${returnHash}`)}&reason=fresh`);
    return true;
  };
}
