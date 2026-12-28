import type { ReactNode } from 'react';
import { fullDate, timeAgo } from '../format';
import { KIND_INFO, type MemoryKind, type Project, type Source } from '../types';
import { Badge, cx, Icon, type IconName, Markdown, Popover, Select } from '../ui';

export function KindBadge({ kind }: { kind: MemoryKind }) {
  return <Badge tone={kind} title={KIND_INFO[kind].hint}>{KIND_INFO[kind].label}</Badge>;
}

type AuthorKind = 'you' | 'code' | 'ai' | 'agent';
const AUTHOR_CLASS: Record<AuthorKind, string | false> = { you: false, code: 't-avatar--code', ai: 't-avatar--ai', agent: 't-avatar--agent' };

/** Who wrote it, from the source and the client label agents send ("claude-code", "claude-ai", …). */
function authorBase(source: Source, label?: string | null): { kind: AuthorKind; name: string; title: string } {
  const agent = source === 'agent' || (label !== undefined && label !== null && label !== 'human');
  if (!agent) return { kind: 'you', name: 'You', title: 'Written by you' };
  // "claude-code-2" is Claude Code on another machine (the consent page proposes a free variant of a taken name): the
  // same name, with the real label in the tooltip so the two can be told apart.
  const plain = (label ?? '').trim().toLowerCase().replace(/[\s_.]+/g, '-');
  const key = plain.replace(/^(claude-code|claude-ai)-\d+$/, '$1');
  const which = key !== plain && label ? ` (${label})` : '';
  if (key === 'claude-code') return { kind: 'code', name: 'Claude Code', title: `Written by Claude Code${which}` };
  if (key === 'claude-ai') return { kind: 'ai', name: 'claude.ai', title: `Written by claude.ai${which}` };
  return label ? { kind: 'agent', name: label, title: `Written by agent ${label}` } : { kind: 'agent', name: 'Agent', title: 'Written by an agent' };
}

/** The model an agent named, or null: "unknown" (stored when a client named none) is not worth showing. */
export const statedModel = (model?: string | null): string | null => (model && model !== 'unknown' ? model : null);

/**
 * Who wrote it. `label` is the app connection (verified by its token); `model` is what the agent said it is, shown next
 * to the name and marked as stated by the model (spec §5).
 */
export function authorInfo(source: Source, label?: string | null, model?: string | null): { kind: AuthorKind; name: string; title: string } {
  const base = authorBase(source, label);
  const m = statedModel(model);
  return m ? { ...base, title: `${base.title}; model ${m} (as stated by the model)` } : base;
}

/** Records that keep only who edited them last ("human" or the agent's label) as an author. */
export const authorOf = (by: string, model?: string | null): { source: Source; label: string; model?: string | null } => ({
  source: by === 'human' ? 'human' : 'agent', label: by, model,
});

/** The author's icon: a person for you, the spark for Claude Code and claude.ai, a bot for any other agent. */
export const authorIcon = (kind: AuthorKind): IconName => (kind === 'you' ? 'user' : kind === 'agent' ? 'bot' : 'claude');

/**
 * Who wrote it as a coloured icon: you (grey person), Claude Code (red spark), claude.ai (orange spark), any other
 * agent (bot). `compact` shows the icon only; the name is then in the tooltip and the accessible name.
 */
export function Author({ source, label, model, compact }: { source: Source; label?: string | null; model?: string | null; compact?: boolean }) {
  const a = authorInfo(source, label, model);
  const icon = authorIcon(a.kind);
  const shown = statedModel(model);
  return (
    <span className="t-author" title={a.title}>
      <span className={cx('t-avatar', AUTHOR_CLASS[a.kind])} {...(compact ? { role: 'img', 'aria-label': a.title } : {})}>
        <Icon name={icon} />
      </span>
      {!compact && (
        <span className="t-truncate">
          {a.name}
          {shown && <span className="t-subtle" title="As stated by the model"> · {shown}</span>}
        </span>
      )}
    </span>
  );
}

/**
 * The editor bar's "who and when": the author icon and the relative time; a tap opens a small panel with the name,
 * the full date, `details` and, when the record keeps versions, a "Version history" item.
 */
export function AuthorMeta({
  author, iso, heading = 'Last edited', details, onHistory,
}: {
  /** Omit for records that don't store who wrote them. */
  author?: { source: Source; label?: string | null; model?: string | null };
  iso: string;
  heading?: string;
  details?: ReactNode;
  onHistory?: () => void;
}) {
  const a = author && authorInfo(author.source, author.label, author.model);
  return (
    <Popover
      className="author-meta"
      triggerLabel={`${a ? `${a.title}, ` : `${heading} `}${timeAgo(iso)}. Details`}
      trigger={
        <>
          {author && <Author source={author.source} label={author.label} model={author.model} compact />}
          <span className="t-truncate">{timeAgo(iso)}</span>
        </>
      }
    >
      {(close, labelId) => (
        <>
          <div className="author-meta__info">
            <span className="t-subtle" id={labelId}>{heading}{a ? ' by' : ''}</span>
            {author && <Author source={author.source} label={author.label} model={author.model} />}
            {statedModel(author?.model) && <span className="t-subtle">Model as stated by the model; not verified.</span>}
            <time dateTime={iso}>{fullDate(iso)}</time>
            {details}
          </div>
          {onHistory && (
            <>
              <hr />
              <button type="button" className="t-popover__item" onClick={() => { close(); onHistory(); }}>
                <Icon name="history" /> Version history
              </button>
            </>
          )}
        </>
      )}
    </Popover>
  );
}

export function TimeAgo({ iso }: { iso: string }) {
  return <time dateTime={iso} title={fullDate(iso)} className="t-nowrap">{timeAgo(iso)}</time>;
}

export function ProjectSelect({
  projects, value, onChange, allowAll, placeholder, noProject, size, id,
}: {
  projects: Project[] | undefined;
  value: string;
  onChange: (v: string) => void;
  allowAll?: boolean;
  /** An empty first option ("Pick a project…") for a value that is not chosen yet. */
  placeholder?: boolean;
  /** A "No project" option with this value (reports: '' in the form, 'none' in the list filter). */
  noProject?: string;
  size?: 'sm';
  id?: string;
}) {
  // The API lists projects by activity (the sidebar's order); a picker stays alphabetical with Global first.
  const rank = (id: string) => (id === 'global' ? 0 : 1);
  const sorted = [...(projects ?? [])].sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
  return (
    <Select
      id={id}
      size={size}
      aria-label="Project"
      value={value}
      onChange={onChange}
      options={[
        ...(allowAll ? [{ value: '', label: 'All projects' }] : []),
        ...(placeholder ? [{ value: '', label: 'Pick a project…' }] : []),
        ...(noProject !== undefined ? [{ value: noProject, label: 'No project' }] : []),
        ...sorted.map((p) => ({ value: p.id, label: p.id === 'global' ? 'Global' : p.id })),
      ]}
    />
  );
}

/** "**word**" from ts_headline → <mark>; everything else rendered as text. */
export function Highlighted({ text }: { text: string }) {
  const parts = text.split(/\*\*(.+?)\*\*/g);
  return <>{parts.map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : p))}</>;
}

export const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);

/** File text: Markdown (sanitized) for .md files, plain text otherwise. */
export function FileContent({ path, content }: { path: string; content: string }) {
  return isMarkdown(path) ? <Markdown source={content} /> : <pre className="digest">{content}</pre>;
}
