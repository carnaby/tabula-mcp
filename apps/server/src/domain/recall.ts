import { and, asc, desc, eq, inArray, isNull, like, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { memories, projectFiles } from '../db/schema.js';
import { agentsOf, chooseRole, HANDOFF_DIR, hookNote, roleText, rolesOn } from './agents.js';
import { buildDigest, type Digest } from './digest.js';
import { badRequest } from './errors.js';
import { CLOUD_MACHINE_FILE, cloudNote } from './machines.js';
import { requireProject } from './projects.js';

/** The active global memories: every digest starts with them. */
const globalMemories = (db: Db) =>
  db
    .select({ id: memories.id, kind: memories.kind, title: memories.title, body: memories.body, updatedAt: memories.updatedAt })
    .from(memories)
    .where(and(eq(memories.projectId, 'global'), eq(memories.status, 'active')));

/** The metadata of the files matching a condition (the file list of a digest). */
const fileMetadata = (db: Db, where: SQL | undefined) =>
  db
    .select({ projectId: projectFiles.projectId, path: projectFiles.path, size: projectFiles.size, updatedAt: projectFiles.updatedAt, isState: projectFiles.isState })
    .from(projectFiles)
    .where(where);

/** The state files matching a condition, newest first (the state of a digest). */
const stateFiles = (db: Db, where: SQL | undefined) =>
  db
    .select({ projectId: projectFiles.projectId, path: projectFiles.path, content: projectFiles.content, updatedAt: projectFiles.updatedAt })
    .from(projectFiles)
    .where(and(where, eq(projectFiles.isState, true)))
    .orderBy(desc(projectFiles.updatedAt), asc(projectFiles.path));

/** The cloud environment file among the files matching a condition; part of the state though it is no state file. */
const cloudFiles = (db: Db, where: SQL | undefined) =>
  db
    .select({ projectId: projectFiles.projectId, path: projectFiles.path, content: projectFiles.content, updatedAt: projectFiles.updatedAt })
    .from(projectFiles)
    .where(and(where, eq(projectFiles.path, CLOUD_MACHINE_FILE)));

/** Which version of each handoff file matching a condition is the current one, who wrote it and when. */
const handoffOrigins = (db: Db, where: SQL | undefined) =>
  db
    .select({
      projectId: projectFiles.projectId, path: projectFiles.path, version: projectFiles.version,
      updatedBy: projectFiles.updatedBy, updatedAt: projectFiles.updatedAt,
    })
    .from(projectFiles)
    .where(and(where, like(projectFiles.path, `${HANDOFF_DIR}%`)));

/** Where the handoff of a role comes from; null without a role or a handoff file of it. */
function originLine(path: string | null, handoffs: Awaited<ReturnType<typeof handoffOrigins>>): string | null {
  const f = handoffs.find((h) => h.path === path);
  if (!f) return null;
  const at = f.updatedAt.toISOString().slice(0, 16).replace('T', ' ');
  return `Tabula: ${f.path} is version ${f.version}, written ${at} UTC by ${f.updatedBy}.`;
}

/** What roles add to a digest: the role line and the one state file to include (null: no state). */
type RoleView = { roleNote: string; statePath: string | null };

/** The role view of a project with roles on; `agent` is already trimmed and lowercased, '' meaning none. */
function roleView(project: string, names: string[], agent: string, includeState: boolean): RoleView {
  if (!includeState) {
    // An agent that asks for its own role gets that role's line (from the files on disk), never state.
    const roleNote = agent ? roleText(project, { kind: 'role', name: agent, others: names.filter((n) => n !== agent) }, 'disk') : hookNote(project, names);
    return { roleNote, statePath: null };
  }
  const choice = chooseRole({ agents: names, title: agent || null, rolesEnabled: true });
  const statePath = choice.kind === 'role' ? `${HANDOFF_DIR}${choice.name}.md` : null;
  return { roleNote: roleText(project, choice, 'mcp'), statePath };
}

type Rows = {
  rules: Awaited<ReturnType<typeof globalMemories>>;
  files: Awaited<ReturnType<typeof fileMetadata>>;
  state: Awaited<ReturnType<typeof stateFiles>>;
  cloud: Awaited<ReturnType<typeof cloudFiles>>;
  handoffs: Awaited<ReturnType<typeof handoffOrigins>>;
};

/**
 * The digest of a project; with a role view only its state file, and the role line after the header. With state it also
 * names the handoff's origin and, for a session no hook has told where it runs, the cloud environment: its file comes
 * last, so that the budget is spent on the handoff first. `global` has no computers.
 */
function digestOf(project: string, date: string, rows: Rows, view: RoleView | null, includeState: boolean): Digest {
  const cloud = includeState && project !== 'global';
  let state = view ? rows.state.filter((f) => f.path === view.statePath) : rows.state;
  if (cloud) state = [...state.filter((f) => f.path !== CLOUD_MACHINE_FILE), ...rows.cloud];
  // One line each, no blank line between them: the digest treats the whole note as one block that is never trimmed.
  const roleNote = [view?.roleNote, view && originLine(view.statePath, rows.handoffs), cloud && cloudNote()]
    .filter(Boolean)
    .join('\n');
  return buildDigest({ project, date, memories: rows.rules, files: rows.files, state, roleNote });
}

/**
 * The digest an agent reads at session start: global rules, the project state (optional) and the file list. With roles on
 * it carries the role line and only the state of the agent (given, or the only one); roles off is the plain digest.
 */
export async function recall(
  db: Db,
  projectId: string,
  opts: { includeState?: boolean; agent?: string; now?: Date } = {},
): Promise<Digest> {
  const project = await requireProject(db, projectId);
  const alive = and(eq(projectFiles.projectId, projectId), isNull(projectFiles.deletedAt));
  const includeState = opts.includeState !== false;
  const [rules, files, state, cloud, handoffs] = await Promise.all([
    globalMemories(db),
    fileMetadata(db, alive),
    includeState ? stateFiles(db, alive) : [],
    includeState ? cloudFiles(db, alive) : [],
    includeState ? handoffOrigins(db, alive) : [],
  ]);
  const date = (opts.now ?? new Date()).toISOString().slice(0, 10);
  const rows = { rules, files, state, cloud, handoffs };
  if (!rolesOn(project)) return digestOf(projectId, date, rows, null, includeState);
  const names = agentsOf(projectId, files).map((a) => a.name);
  const agent = (opts.agent ?? '').trim().toLowerCase();
  if (agent && !names.includes(agent)) {
    throw badRequest(`project ${projectId} has no agent "${agent}"; its agents: ${names.join(', ')}`);
  }
  return digestOf(projectId, date, rows, roleView(projectId, names, agent, includeState), includeState);
}

/** Rows by their project, in their order. */
function byProject<T extends { projectId: string }>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const list = map.get(row.projectId);
    if (list) list.push(row);
    else map.set(row.projectId, [row]);
  }
  return map;
}

/**
 * The digests of several projects with their state (what the Recall preview shows), from five queries whatever the
 * number of projects: the Home page's recall meter and its "Recall trimmed" warnings. One entry per agent of a project
 * with roles on (each equal to recall() for that agent); one entry with `agent: null` otherwise.
 */
export async function recallDigests(
  db: Db,
  projects: readonly { id: string; rolesEnabled: boolean }[],
  now = new Date(),
): Promise<Map<string, { agent: string | null; digest: Digest }[]>> {
  const ids = projects.map((p) => p.id);
  if (!ids.length) return new Map();
  const alive = and(inArray(projectFiles.projectId, ids), isNull(projectFiles.deletedAt));
  const [rules, files, state, cloud, handoffs] = await Promise.all([
    globalMemories(db), fileMetadata(db, alive), stateFiles(db, alive), cloudFiles(db, alive), handoffOrigins(db, alive),
  ]);
  const filesOf = byProject(files);
  const stateOf = byProject(state);
  const cloudOf = byProject(cloud);
  const handoffsOf = byProject(handoffs);
  const date = now.toISOString().slice(0, 10);
  return new Map<string, { agent: string | null; digest: Digest }[]>(
    projects.map((p) => {
      const rows = {
        rules, files: filesOf.get(p.id) ?? [], state: stateOf.get(p.id) ?? [],
        cloud: cloudOf.get(p.id) ?? [], handoffs: handoffsOf.get(p.id) ?? [],
      };
      if (!rolesOn(p)) return [p.id, [{ agent: null, digest: digestOf(p.id, date, rows, null, true) }]];
      const names = agentsOf(p.id, rows.files).map((a) => a.name);
      return [p.id, names.map((agent) => ({ agent, digest: digestOf(p.id, date, rows, roleView(p.id, names, agent, true), true) }))];
    }),
  );
}
