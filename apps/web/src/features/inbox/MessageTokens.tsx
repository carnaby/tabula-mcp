import { useEffect, useState } from 'react';
import { api } from '../../api';
import { copyText } from '../../format';
import { useQuery } from '../../hooks/data';
import { needsFreshAuth, useFreshAuth } from '../../hooks/freshAuth';
import type { Project } from '../../types';
import { Alert, Badge, Button, Field, Input, Switch, useConfirm, useToast } from '../../ui';
import { TimeAgo } from '../common';

type Draft = { projects: string[]; name: string; canClose: boolean };
const EMPTY: Draft = { projects: [], name: '', canClose: false };
/** The passkey check reloads the page, so what was filled in waits here for the way back. Never holds a token. */
const DRAFT_KEY = 'tabula-inbox-token-draft';

function savedDraft(): Draft {
  try {
    const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? 'null') as Partial<Draft> | null;
    if (!d || !Array.isArray(d.projects)) return EMPTY;
    return { projects: d.projects.filter((p) => typeof p === 'string'), name: String(d.name ?? ''), canClose: d.canClose === true };
  } catch {
    return EMPTY;
  }
}
function saveDraft(d: Draft) {
  try {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify(d));
  } catch { /* storage is off: the form is empty after the check */ }
}
function dropDraft() {
  try {
    sessionStorage.removeItem(DRAFT_KEY);
  } catch { /* storage is off */ }
}

/** Tokens that open the Inbox of the chosen projects and nothing else. A new token's value is shown only here, only once. */
export function MessageTokens({ projects }: { projects: Project[] | undefined }) {
  const tokens = useQuery((s) => api.messageTokens(s), []);
  const notify = useToast();
  const { confirm } = useConfirm();
  const askFreshAuth = useFreshAuth('#/inbox');
  const [draft, setDraft] = useState(savedDraft);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ name: string; value: string } | null>(null);

  useEffect(dropDraft, []);

  const choices = (projects ?? []).map((p) => p.id).filter((id) => id !== 'global').sort((a, b) => a.localeCompare(b));
  // Only what the person sees ticked is sent.
  const picked = choices.filter((id) => draft.projects.includes(id));
  const pick = (id: string, on: boolean) =>
    setDraft((d) => ({ ...d, projects: on ? [...d.projects, id] : d.projects.filter((p) => p !== id) }));

  const create = async () => {
    setBusy(true);
    try {
      const r = await api.createMessageToken(picked, draft.name.trim(), draft.canClose);
      setCreated({ name: r.token.name, value: r.value });
      setDraft(EMPTY);
      tokens.reload();
    } catch (e) {
      if (needsFreshAuth(e)) {
        saveDraft({ ...draft, projects: picked });
        if (!(await askFreshAuth('Creating an Inbox token'))) dropDraft();
      } else notify((e as Error).message, { tone: 'danger' });
    } finally {
      setBusy(false);
    }
  };

  const copy = async (value: string) => {
    if (await copyText(value)) notify('Copied');
    else notify('Copy failed; select the token and copy it by hand', { tone: 'danger' });
  };

  const revoke = async (id: string, tokenName: string) => {
    const ok = await confirm({ title: `Revoke ${tokenName}?`, message: 'Whatever uses this token loses access at once.', confirmLabel: 'Revoke', danger: true });
    if (!ok) return;
    try {
      await api.revokeMessageToken(id);
      tokens.reload();
    } catch (e) {
      notify((e as Error).message, { tone: 'danger' });
    }
  };

  return (
    <section className="t-card message-tokens" aria-labelledby="inbox-tokens">
      <h2 id="inbox-tokens">Inbox tokens</h2>
      <p className="t-subtle">A token lists the open messages of the projects you choose and can read any message of those projects by its id. It can reply to open messages and set them In progress or Waiting. It opens nothing else in Tabula. The projects of a token cannot be changed later; for others create a new token, and let its reader start without the old cursor.</p>
      <fieldset className="message-tokens__projects">
        <legend>Projects{picked.length > 0 && ` (${picked.length})`}</legend>
        {choices.map((id) => (
          <label key={id}>
            <input type="checkbox" checked={picked.includes(id)} onChange={(e) => pick(id, e.target.checked)} />
            {id}
          </label>
        ))}
      </fieldset>
      <Switch
        checked={draft.canClose}
        onChange={(canClose) => setDraft((d) => ({ ...d, canClose }))}
        label="May mark Done, with a reply, a message it set In progress itself"
      />
      <div className="message-tokens__form">
        <Field label="Name">
          {(id) => <Input id={id} value={draft.name} placeholder="reader" onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />}
        </Field>
        <Button icon="plus" loading={busy} disabled={picked.length === 0 || !draft.name.trim()} onClick={() => void create()}>Create token</Button>
      </div>
      {created && (
        <Alert tone="warn">
          <div className="t-stack">
            <strong>Copy the token for {created.name} now. It will not be shown again.</strong>
            <code className="t-mono message-tokens__value">{created.value}</code>
            <div>
              <Button size="sm" icon="copy" onClick={() => void copy(created.value)}>Copy</Button>{' '}
              <Button size="sm" onClick={() => setCreated(null)}>Done</Button>
            </div>
          </div>
        </Alert>
      )}
      {tokens.error && <Alert tone="danger">{tokens.error.message}</Alert>}
      {tokens.data?.map((t) => (
        <div key={t.id} className="message-tokens__row">
          <strong>{t.name}</strong>
          {t.projects.map((p) => <Badge key={p} tone="outline" icon="folder">{p}</Badge>)}
          {t.can_close && <Badge tone="outline">May mark Done</Badge>}
          {t.revoked_at ? <Badge>Revoked</Badge> : <Badge tone="success">Active</Badge>}
          <span className="t-subtle">{t.last_used_at ? <>used <TimeAgo iso={t.last_used_at} /></> : 'never used'}</span>
          <span className="t-spacer" />
          {!t.revoked_at && <Button size="sm" onClick={() => void revoke(t.id, t.name)}>Revoke</Button>}
        </div>
      ))}
    </section>
  );
}
