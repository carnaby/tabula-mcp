import { useEffect, useState } from 'react';
import { api } from '../api';
import { useQuery } from '../hooks/data';
import { copyText } from '../format';
import { Alert, Badge, Button, Select, Skeleton, useToast } from '../ui';
import { InfoLine } from './PageHeader';

export const TRIM_LABELS: Record<string, string> = {
  'files-collapsed': 'file list collapsed',
  'facts-omitted': 'facts collapsed',
  'gotchas-first-sentence': 'gotchas shortened',
  'rules-first-sentence': 'rules shortened',
  'state-truncated': 'state shortened',
};

/** The meter's fill (percent of the budget) and colour; shared by the Recall preview and Home's project rows. */
export function recallMeter(tokens: number, budget: number, over = false): { pct: number; level: 'ok' | 'warn' | 'over' } {
  const pct = Math.min(100, Math.round((tokens / budget) * 100));
  return { pct, level: over || tokens > budget ? 'over' : pct > 80 ? 'warn' : 'ok' };
}

export function RecallPanel({ project, agent: preselected }: { project: string; agent?: string }) {
  const agents = useQuery((s) => api.agents(project, s), [project], { topics: ['files', 'projects'] });
  const [picked, setPicked] = useState<string | undefined>(undefined);
  // A new link to another agent of the same project overrides an earlier pick.
  useEffect(() => setPicked(undefined), [project, preselected]);
  const names = agents.data?.rolesEnabled ? agents.data.agents.map((a) => a.name) : [];
  const several = names.length > 1;
  // The digest of one agent only when there are several; wait for the list so the first fetch is the right one.
  const agent = several ? picked ?? (preselected && names.includes(preselected) ? preselected : names[0]) : undefined;
  const q = useQuery((s) => api.recall(project, s, agent), [project, agent], {
    topics: ['memories', 'files'],
    enabled: !!agents.data || !!agents.error,
  });
  const notify = useToast();
  const d = q.data;
  const { pct, level } = d ? recallMeter(d.tokens, d.budget, d.overBudget) : { pct: 0, level: 'ok' as const };

  return (
    <div className="t-stack">
      <InfoLine
        label="About the recall preview"
        more="The global rules, the project state and the list of synced files. Claude Code asks for it without the state (the files are on disk); claude.ai gets it as shown."
      >
        The exact digest an agent receives from <code className="t-mono">recall("{project}"{agent ? `, agent: "${agent}"` : ''})</code>.
      </InfoLine>
      {agents.error && <Alert tone="danger">{agents.error.message}</Alert>}
      {q.error && <Alert tone="danger">{q.error.message}</Alert>}
      <div className="t-card t-card--pad t-stack">
        <div className="meter">
          <div className="meter__label">
            <span>Token budget</span>
            <span>{d ? `~${d.tokens} / ${d.budget}` : '…'}</span>
          </div>
          <div className="meter__bar"><div className="meter__fill" data-level={level} style={{ width: `${pct}%` }} /></div>
        </div>
        <div className="t-row">
          {d?.trimmed.length ? d.trimmed.map((s) => <Badge key={s} tone="accent">{TRIM_LABELS[s] ?? s}</Badge>) : d && <Badge tone="success" icon="check">Nothing trimmed</Badge>}
          <span className="t-spacer" />
          {several && agent && (
            <Select
              size="sm"
              aria-label="Agent"
              value={agent}
              onChange={setPicked}
              options={names.map((n) => ({ value: n, label: n }))}
            />
          )}
          <Button size="sm" icon="refresh" onClick={q.reload} loading={q.loading && !!d}>Refresh</Button>
          <Button size="sm" icon="copy" disabled={!d} onClick={async () => notify((await copyText(d!.text)) ? 'Digest copied' : 'Copy failed', { tone: 'default' })}>Copy</Button>
        </div>
        {level === 'over' && <Alert tone="danger">Over budget even after trimming. Shorten the global rules.</Alert>}
      </div>
      {d ? <pre className="digest">{d.text}</pre> : <Skeleton height={320} />}
    </div>
  );
}
