import { createHash, randomBytes } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { messageTokenProjects, messageTokens, projects } from '../db/schema.js';
import { badRequest, conflict, notFound } from './errors.js';
import { requireProject } from './projects.js';
import { rejectNul } from './validation.js';

const PREFIX = 'tabula_inbox_';
const NAME = /^[a-z0-9-]{1,60}$/;
/** last_used_at is informative, so a poll does not need to write it every time. */
const LAST_USED_STEP_MS = 5 * 60 * 1000;
export const MAX_TOKEN_PROJECTS = 100;

type Row = typeof messageTokens.$inferSelect;
/** `projects` never changes after the token was created, so a feed cursor cannot skip messages of a project added later. */
export type InboxToken = { id: string; projects: string[]; name: string; canClose: boolean };

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const view = (t: Row, projectIds: string[]) => ({
  id: t.id,
  projects: projectIds,
  name: t.name,
  can_close: t.canClose,
  created_at: t.createdAt.toISOString(),
  last_used_at: t.lastUsedAt?.toISOString() ?? null,
  revoked_at: t.revokedAt?.toISOString() ?? null,
});
export type MessageTokenView = ReturnType<typeof view>;

/** The projects of a token, in the order of their ids. */
const projectsOf = async (db: Pick<Db, 'select'>, tokenId: string): Promise<string[]> =>
  (
    await db
      .select({ id: messageTokenProjects.projectId })
      .from(messageTokenProjects)
      .where(eq(messageTokenProjects.tokenId, tokenId))
      .orderBy(asc(messageTokenProjects.projectId))
  ).map((p) => p.id);

/** The only moment the value exists outside the caller's hands: it is returned once and never stored. */
export async function createMessageToken(
  db: Db,
  input: { projects: string[]; name: string; canClose?: boolean },
): Promise<{ token: MessageTokenView; value: string }> {
  if (!NAME.test(input.name)) throw badRequest('name must be 1 to 60 lowercase letters, digits or dashes');
  const projectIds = [...new Set(input.projects)];
  if (projectIds.length === 0) throw badRequest('pick at least one project');
  if (projectIds.length > MAX_TOKEN_PROJECTS) throw badRequest(`a token opens at most ${MAX_TOKEN_PROJECTS} projects`);
  for (const id of projectIds) {
    rejectNul(id, 'projects');
    if (id === 'global') throw badRequest('a token belongs to projects, not to "global"');
    await requireProject(db, id);
  }
  const value = `${PREFIX}${randomBytes(32).toString('base64url')}`;
  // The history names a token, so two active tokens of one project must not share a name. An app check rather than a
  // unique index: an index could not be created where such a pair already exists. Locking the project rows, always in
  // the order of their ids, serializes creations that share a project and cannot deadlock.
  const row = await db.transaction(async (tx) => {
    await tx.select({ id: projects.id }).from(projects).where(inArray(projects.id, projectIds)).orderBy(asc(projects.id)).for('no key update');
    const [twin] = await tx
      .select({ project: messageTokenProjects.projectId })
      .from(messageTokens)
      .innerJoin(messageTokenProjects, eq(messageTokenProjects.tokenId, messageTokens.id))
      .where(and(inArray(messageTokenProjects.projectId, projectIds), eq(messageTokens.name, input.name), isNull(messageTokens.revokedAt)))
      .orderBy(asc(messageTokenProjects.projectId))
      .limit(1);
    if (twin) throw conflict(`project "${twin.project}" already has an active token named "${input.name}"; choose another name or revoke that token first`);
    const [inserted] = await tx.insert(messageTokens).values({ name: input.name, tokenSha256: sha256(value), canClose: input.canClose ?? false }).returning();
    await tx.insert(messageTokenProjects).values(projectIds.map((projectId) => ({ tokenId: inserted!.id, projectId })));
    return inserted!;
  });
  return { token: view(row, await projectsOf(db, row.id)), value };
}

export async function listMessageTokens(db: Db): Promise<MessageTokenView[]> {
  // One moment for both: a token issued between two reads would show up without its projects.
  const [tokens, links] = await db.transaction(
    async (tx) => [
      await tx.select().from(messageTokens).orderBy(desc(messageTokens.createdAt)),
      await tx.select().from(messageTokenProjects).orderBy(asc(messageTokenProjects.projectId)),
    ] as const,
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  const byToken = new Map<string, string[]>();
  for (const l of links) byToken.set(l.tokenId, [...(byToken.get(l.tokenId) ?? []), l.projectId]);
  return tokens.map((t) => view(t, byToken.get(t.id) ?? []));
}

/** The record stays, so the list still shows what existed and when it was last used. */
export async function revokeMessageToken(db: Db, id: string): Promise<MessageTokenView> {
  const [row] = await db
    .update(messageTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(messageTokens.id, id), isNull(messageTokens.revokedAt)))
    .returning();
  if (row) return view(row, await projectsOf(db, id));
  const [existing] = await db.select().from(messageTokens).where(eq(messageTokens.id, id));
  if (!existing) throw notFound(`token ${id} does not exist`);
  return view(existing, await projectsOf(db, id));
}

/** The active token with this value. Looking up its hash means the comparison reveals nothing about the value. */
export async function authenticateMessageToken(db: Db, raw: string, now = new Date()): Promise<InboxToken | undefined> {
  if (!raw.startsWith(PREFIX)) return undefined;
  const [row] = await db
    .select()
    .from(messageTokens)
    .where(and(eq(messageTokens.tokenSha256, sha256(raw)), isNull(messageTokens.revokedAt)));
  if (!row) return undefined;
  const token: InboxToken = { id: row.id, projects: await projectsOf(db, row.id), name: row.name, canClose: row.canClose };
  // Checked here, so a poll inside the step costs no write.
  if (row.lastUsedAt && row.lastUsedAt.getTime() >= now.getTime() - LAST_USED_STEP_MS) return token;
  const before = new Date(now.getTime() - LAST_USED_STEP_MS);
  await db
    .update(messageTokens)
    .set({ lastUsedAt: now })
    .where(and(eq(messageTokens.id, row.id), or(isNull(messageTokens.lastUsedAt), lt(messageTokens.lastUsedAt, before))));
  return token;
}
