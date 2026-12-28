import type { Db } from '../db/client.js';
import { listFiles } from './files.js';
import { SLUG } from './validation.js';

export const AGENTS_DIR = 'docs/agents/';
export const HANDOFF_DIR = 'docs/handoff/';

/** The word that means "no role"; never an agent's name. */
const NO_ROLE = 'none';

export type AgentInfo = { name: string; knowledge: boolean; stateUpdatedAt: Date | null; isDefault: boolean };

/** An agent's name passes the slug rule (not "none"), or is exactly `<project>-agent`, which may be longer. */
export function isAgentName(project: string, name: string): boolean {
  return name === `${project}-agent` || (SLUG.test(name) && name !== NO_ROLE);
}

/** Roles apply to a project that has them switched on, never to `global`. */
export function rolesOn(project: { id: string; rolesEnabled: boolean }): boolean {
  return project.id !== 'global' && project.rolesEnabled;
}

/** The agents of a project from its live files: `docs/agents/<n>.md`, sorted by name; the default agent when none. */
export function agentsOf(project: string, files: readonly { path: string; updatedAt: Date }[]): AgentInfo[] {
  const updated = new Map(files.map((f) => [f.path, f.updatedAt]));
  const names: string[] = [];
  for (const { path } of files) {
    if (!path.startsWith(AGENTS_DIR) || !path.endsWith('.md')) continue;
    const name = path.slice(AGENTS_DIR.length, -'.md'.length);
    if (!name.includes('/') && isAgentName(project, name)) names.push(name);
  }
  const info = (name: string, isDefault: boolean): AgentInfo => ({
    name,
    knowledge: !isDefault,
    stateUpdatedAt: updated.get(`${HANDOFF_DIR}${name}.md`) ?? null,
    isDefault,
  });
  if (names.length === 0) return [info(`${project}-agent`, true)];
  return names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((n) => info(n, false));
}

export async function listAgents(db: Db, projectId: string): Promise<AgentInfo[]> {
  return agentsOf(projectId, await listFiles(db, projectId));
}

export type RoleChoice =
  | { kind: 'off' }
  | { kind: 'role'; name: string; others: string[] }
  | { kind: 'ask'; agents: string[] }
  /** `title` as given (trimmed); `name` is the new agent it would create (the normalised title, always a valid name). */
  | { kind: 'unknown'; title: string; name: string; agents: string[] };

/**
 * The role of a session from the agents of its project and its title (case and surrounding spaces do not matter). A title
 * that is neither an agent nor a valid agent name ("Fix login bug": an automatic title) counts as no title.
 */
export function chooseRole(i: { agents: string[]; title?: string | null; rolesEnabled: boolean }): RoleChoice {
  if (!i.rolesEnabled) return { kind: 'off' };
  const title = (i.title ?? '').trim();
  const wanted = title.toLowerCase();
  if (i.agents.includes(wanted)) return { kind: 'role', name: wanted, others: i.agents.filter((a) => a !== wanted) };
  // The project slug is not known here, so the `<project>-agent` exemption cannot apply to a new name.
  if (title && SLUG.test(wanted) && wanted !== NO_ROLE) return { kind: 'unknown', title, name: wanted, agents: i.agents };
  const [only] = i.agents;
  if (i.agents.length === 1 && only !== undefined) return { kind: 'role', name: only, others: [] };
  return { kind: 'ask', agents: i.agents };
}

export type RoleClient = 'disk' | 'mcp';

/**
 * Only a typed answer renames the session (the prompt hook); a pick in a question dialog is a tool result that no hook can
 * turn into a session title (PostToolUse ignores sessionTitle, Claude Code 2.1.332), so the user renames it.
 */
const RENAME_HINT =
  'If they pick an existing agent in a question dialog instead of typing its name, tell them to run /rename <name> so the role holds after /clear.';

/** The "Tabula:" line a session gets for its role; '' when roles are off. */
export function roleText(project: string, c: RoleChoice, client: RoleClient): string {
  switch (c.kind) {
    case 'off':
      return '';
    case 'role': {
      const others = c.others.length ? c.others.join(', ') : 'none';
      const n = c.name;
      const tail = `Other agents of this project: ${others}; do not read their files.`;
      return client === 'disk'
        ? `Tabula: your role in project ${project} is ${n}. Read docs/handoff/${n}.md and docs/agents/${n}.md now; a missing file means a new agent without experience yet. At the end of your first reply say "Role: ${n}". At handoff write these two files and run tabula push. ${tail}`
        : `Tabula: your role in project ${project} is ${n}. Its state docs/handoff/${n}.md is in this recall when it exists (read it with read_file if it is cut off); read docs/agents/${n}.md with read_file now; a missing file means a new agent without experience yet. At the end of your first reply say "Role: ${n}". At handoff save these two files (and your computer's environment file when it changed) with write_file. ${tail}`;
    }
    case 'ask': {
      const head = `Tabula: project ${project} has the agents ${c.agents.join(', ')}. Before any work ask the user which role to take, or none; read no handoff until they answer.`;
      return client === 'disk'
        ? `${head} When they name an agent, read docs/handoff/<name>.md and docs/agents/<name>.md, say "Role: <name>" and use these two files at handoff. ${RENAME_HINT} With no role, read no handoff, write none, and say "Role: none".`
        : `${head} When they name an agent, call recall again with agent: "<name>" and follow its role line. With no role, read no handoff, write none, and say "Role: none".`;
    }
    case 'unknown': {
      if (client === 'mcp') throw new Error('roleText: an unknown title never reaches recall over MCP');
      const head = `Tabula: this session is named "${c.title}", but project ${project} has no agent of that name (agents: ${c.agents.join(', ')}).`;
      const create = `a new agent ${c.name} (its files docs/agents/${c.name}.md and docs/handoff/${c.name}.md are created at its first handoff), `;
      return `${head} Ask the user: ${create}one of the existing agents, or no role. Read no handoff until they answer. ${RENAME_HINT}`;
    }
  }
}

export function noRoleText(): string {
  return 'Tabula: no role for this session. Read no handoff and write none at handoff. At the end of your first reply say "Role: none".';
}

/** The role line of a recall without state (the SessionStart hook prints the real role line). */
export function hookNote(project: string, agents: string[]): string {
  const [only] = agents;
  if (agents.length === 1 && only !== undefined) {
    return `Tabula: the agent of project ${project} is ${only}. Follow the "Tabula:" role line a hook printed (at session start or after the user's answer); without one, take the role ${only}: read docs/handoff/${only}.md and docs/agents/${only}.md, say "Role: ${only}" and use these two files at handoff.`;
  }
  return `Tabula: project ${project} has the agents ${agents.join(', ')}. Follow the "Tabula:" role line a hook printed (at session start or after the user's answer); without one, ask the user which role to take, or none, before reading any handoff.`;
}

/** The body of a new agent's knowledge file ("Add agent"). */
export function agentFileTemplate(name: string, project: string): string {
  return `# Agent: ${name}\n\n## Identity and role\nNew agent of project ${project}; no experience yet. The next sessions fill this file at handoff.\n`;
}
