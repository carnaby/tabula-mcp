import { useState } from 'react';
import { api } from '../api';
import { timeAgo } from '../format';
import { invalidate, useQuery } from '../hooks/data';
import { href } from '../router';
import { Alert, Badge, Button, EmptyState, Field, Input, Skeleton, Switch, useToast } from '../ui';
import { InfoLine } from './PageHeader';

const HANDOFF_DIR = 'docs/handoff/';
const AGENTS_DIR = 'docs/agents/';

export function AgentsPanel({ project }: { project: string }) {
  // The list tells whether roles are on; the switch reloads it and never trusts the PATCH response.
  const q = useQuery((s) => api.agents(project, s), [project], { topics: ['files', 'projects'] });
  const notify = useToast();
  const [switching, setSwitching] = useState(false);
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string>();
  const d = q.data;

  const setRoles = async (rolesEnabled: boolean) => {
    setSwitching(true);
    try {
      await api.updateProject(project, { rolesEnabled });
      invalidate('projects');
      q.reload();
    } catch (e) {
      notify((e as Error).message, { tone: 'danger' });
    } finally {
      setSwitching(false);
    }
  };

  const add = async () => {
    setAdding(true);
    setAddError(undefined);
    try {
      await api.addAgent(project, name.trim());
      setName('');
      invalidate('files');
      q.reload();
      notify('Agent added');
    } catch (e) {
      setAddError((e as Error).message);
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="t-stack">
      <InfoLine
        label="About agents"
        more="An agent is a role in this project: it has its own knowledge file (docs/agents/<name>.md) and its own state file (docs/handoff/<name>.md). A session takes the role from its title and gets only that state file."
      >
        Roles give each agent of this project its own state file.
      </InfoLine>
      {q.error && <Alert tone="danger">{q.error.message}</Alert>}
      <div className="t-card t-card--pad t-stack">
        <Switch checked={!!d?.rolesEnabled} disabled={!d || switching} onChange={(v) => void setRoles(v)} label="Roles" />
        {d && !d.rolesEnabled && <p className="t-subtle">Sessions get all state files as before.</p>}
      </div>
      {d?.rolesEnabled && (
        <>
          <div className="t-card t-card--pad t-stack">
            {d.agents.length === 0 && <EmptyState icon="bot" title="No agents">There is no agent yet.</EmptyState>}
            <ul className="t-stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {d.agents.map((a) => (
                <li key={a.name} className="t-row">
                  <strong className="t-mono">{a.name}</strong>
                  {a.isDefault && <Badge tone="outline">default</Badge>}
                  {a.knowledge
                    ? <a href={href.file(project, `${AGENTS_DIR}${a.name}.md`)}>Knowledge file</a>
                    : <span className="t-subtle">No knowledge file</span>}
                  <span className="t-spacer" />
                  {a.stateUpdatedAt
                    ? <a href={href.file(project, `${HANDOFF_DIR}${a.name}.md`)}>State changed {timeAgo(a.stateUpdatedAt)}</a>
                    : <span className="t-subtle">No state yet</span>}
                </li>
              ))}
            </ul>
          </div>
          <form
            className="t-card t-card--pad t-stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim() && !adding) void add();
            }}
          >
            <Field label="Add agent" hint="Lowercase letters, digits and dashes; the file docs/agents/<name>.md is created.">
              {(id) => <Input id={id} className="t-mono" autoComplete="off" spellCheck={false} value={name} onChange={(e) => { setName(e.target.value); setAddError(undefined); }} />}
            </Field>
            {addError && <Alert tone="danger">{addError}</Alert>}
            <div className="t-row">
              <Button type="submit" variant="primary" icon="plus" loading={adding} disabled={!name.trim()}>Add agent</Button>
            </div>
          </form>
        </>
      )}
      {!d && !q.error && <Skeleton height={160} />}
    </div>
  );
}
