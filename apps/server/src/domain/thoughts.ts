import { refOf } from '@tabula/shared/refs';
import { and, asc, count, desc, eq, isNotNull, lte, ne, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { thoughtRevisions, thoughts } from '../db/schema.js';
import { badRequest, conflict, isUniqueViolation, notFound } from './errors.js';
import { matchesPrefix, type Page, type PageQuery, pageWindow, prefixTsQuery } from './paging.js';
import { normalizeSlug, normalizeTags, validateThoughtText } from './validation.js';

/** Older agent revisions beyond this many are dropped; revisions written by the human are never pruned. */
export const KEEP_REVISIONS = 50;

const cols = {
  id: thoughts.id,
  title: thoughts.title,
  body: thoughts.body,
  tags: thoughts.tags,
  slug: thoughts.slug,
  pinned: thoughts.pinned,
  archived: thoughts.archived,
  source: thoughts.source,
  editedBy: thoughts.editedBy,
  editedByModel: thoughts.editedByModel,
  version: thoughts.version,
  createdAt: thoughts.createdAt,
  updatedAt: thoughts.updatedAt,
};

export type Thought = {
  id: string;
  title: string;
  body: string;
  tags: string[];
  slug: string | null;
  pinned: boolean;
  archived: boolean;
  source: 'agent' | 'human';
  editedBy: string;
  editedByModel: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};

export type ThoughtRevision = {
  id: string;
  thoughtId: string;
  version: number;
  title: string;
  body: string;
  tags: string[];
  editedBy: string;
  editedByModel: string | null;
  createdAt: Date;
};

/** Who is writing: the human in the UI, or an agent with its label. */
export type Editor = { source: 'agent' | 'human'; label: string; model?: string | null };
export const HUMAN: Editor = { source: 'human', label: 'human' };

export async function getThought(db: Db, id: string): Promise<Thought | undefined> {
  const [row] = await db.select(cols).from(thoughts).where(eq(thoughts.id, id));
  return row;
}

/** A playbook is found by its slug, exactly; archived thoughts keep theirs. */
export async function getThoughtBySlug(db: Db, slug: string): Promise<Thought | undefined> {
  const [row] = await db.select(cols).from(thoughts).where(eq(thoughts.slug, slug));
  return row;
}

/** The "taken" error naming the holder of a slug; undefined when nobody holds it, so the caller rethrows the original. */
async function slugTaken(db: Db, slug: string): Promise<Error | undefined> {
  const holder = await getThoughtBySlug(db, slug);
  if (!holder) return undefined;
  return badRequest(`slug "${slug}" is already used by thought ${refOf(holder.id)} (${holder.title}); choose another slug`);
}

export async function createThought(
  db: Db,
  input: { title: string; body?: string; tags?: string[]; pinned?: boolean; slug?: string | null },
  editor: Editor,
): Promise<Thought> {
  const text = validateThoughtText({ title: input.title, body: input.body ?? '' });
  const slug = normalizeSlug(input.slug) ?? null;
  try {
    const [row] = await db
      .insert(thoughts)
      .values({
        ...text,
        tags: normalizeTags(input.tags),
        slug,
        pinned: input.pinned ?? false,
        source: editor.source,
        editedBy: editor.label,
        editedByModel: editor.model ?? null,
      })
      .returning(cols);
    return row!;
  } catch (e) {
    if (slug && isUniqueViolation(e)) throw (await slugTaken(db, slug)) ?? e;
    throw e;
  }
}

export type ThoughtPatch = {
  title?: string;
  body?: string;
  /** Appended to the body after a blank line (agents adding to an existing thought). */
  append?: string;
  tags?: string[];
  /** A playbook slug; null or blank removes it. Not versioned: it never touches the version, a revision or updatedAt. */
  slug?: string | null;
  pinned?: boolean;
  archived?: boolean;
  /** Reject the write if someone else changed the thought since this version was read. */
  expectedVersion?: number;
};

/**
 * Content changes (title, body, tags) bump the version and keep the previous one as a revision;
 * pinning, archiving and the slug do not.
 */
export async function updateThought(db: Db, id: string, patch: ThoughtPatch, editor: Editor): Promise<Thought> {
  const slug = normalizeSlug(patch.slug);
  try {
    return await updateThoughtTx(db, id, patch, slug, editor);
  } catch (e) {
    if (slug && isUniqueViolation(e)) throw (await slugTaken(db, slug)) ?? e;
    throw e;
  }
}

function updateThoughtTx(db: Db, id: string, patch: ThoughtPatch, slug: string | null | undefined, editor: Editor): Promise<Thought> {
  return db.transaction(async (tx) => {
    const [cur] = await tx.select(cols).from(thoughts).where(eq(thoughts.id, id)).for('update');
    if (!cur) throw notFound(`thought ${id} does not exist`);
    if (patch.expectedVersion !== undefined && patch.expectedVersion !== cur.version) {
      throw conflict(
        `thought was changed meanwhile by ${cur.editedBy} (now version ${cur.version}, you edited ${patch.expectedVersion}). Reload it and apply your change again.`,
      );
    }

    let body = patch.body ?? cur.body;
    if (patch.append?.trim()) body = body.trim() ? `${body.trimEnd()}\n\n${patch.append.trim()}` : patch.append.trim();
    const text = validateThoughtText({ title: patch.title ?? cur.title, body });
    const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : cur.tags;
    const contentChanged = text.title !== cur.title || text.body !== cur.body || tags.join('\u0001') !== cur.tags.join('\u0001');

    if (contentChanged) {
      await tx.insert(thoughtRevisions).values({
        thoughtId: cur.id, version: cur.version, title: cur.title, body: cur.body, tags: cur.tags,
        editedBy: cur.editedBy, editedByModel: cur.editedByModel, createdAt: cur.updatedAt,
      });
      await tx
        .delete(thoughtRevisions)
        .where(
          and(
            eq(thoughtRevisions.thoughtId, cur.id),
            lte(thoughtRevisions.version, cur.version - KEEP_REVISIONS),
            ne(thoughtRevisions.editedBy, HUMAN.label),
          ),
        );
    }

    const [row] = await tx
      .update(thoughts)
      .set({
        ...(contentChanged && { ...text, tags, editedBy: editor.label, editedByModel: editor.model ?? null, version: cur.version + 1 }),
        ...(slug !== undefined && { slug }),
        ...(patch.pinned !== undefined && { pinned: patch.pinned }),
        ...(patch.archived !== undefined && { archived: patch.archived }),
        ...(!contentChanged && { updatedAt: cur.updatedAt }),
      })
      .where(eq(thoughts.id, id))
      .returning(cols);
    return row!;
  });
}

export async function deleteThought(db: Db, id: string): Promise<void> {
  const deleted = await db.delete(thoughts).where(eq(thoughts.id, id)).returning({ id: thoughts.id });
  if (deleted.length === 0) throw notFound(`thought ${id} does not exist`);
}

export async function listRevisions(db: Db, id: string): Promise<ThoughtRevision[]> {
  if (!(await getThought(db, id))) throw notFound(`thought ${id} does not exist`);
  return db.select().from(thoughtRevisions).where(eq(thoughtRevisions.thoughtId, id)).orderBy(desc(thoughtRevisions.version));
}

/** Restoring is itself an edit: the current text becomes a revision, so a restore can be undone too. */
export async function restoreRevision(db: Db, id: string, revisionId: string, editor: Editor): Promise<Thought> {
  const [rev] = await db
    .select()
    .from(thoughtRevisions)
    .where(and(eq(thoughtRevisions.id, revisionId), eq(thoughtRevisions.thoughtId, id)));
  if (!rev) throw notFound(`revision ${revisionId} of thought ${id} does not exist`);
  return updateThought(db, id, { title: rev.title, body: rev.body, tags: rev.tags }, editor);
}

export const THOUGHT_SORTS = ['updatedAt', 'createdAt', 'title'] as const;
export type ThoughtSort = (typeof THOUGHT_SORTS)[number];

export type ThoughtFilter = {
  q?: string; tag?: string; archived?: boolean | 'all'; source?: 'agent' | 'human';
  /** Only thoughts with a slug. */
  playbooks?: boolean;
};

function thoughtWhere(f: ThoughtFilter) {
  const tsq = prefixTsQuery(f.q);
  const archived = f.archived ?? false;
  return and(
    archived !== 'all' ? eq(thoughts.archived, archived) : undefined,
    f.tag ? sql`${f.tag.trim().toLowerCase()} = ANY(${thoughts.tags})` : undefined,
    f.source ? eq(thoughts.source, f.source) : undefined,
    f.playbooks ? isNotNull(thoughts.slug) : undefined,
    tsq ? matchesPrefix(thoughts.search, tsq) : undefined,
  );
}

export async function pageThoughts(db: Db, f: ThoughtFilter & PageQuery<ThoughtSort>): Promise<Page<Thought>> {
  const { page, pageSize, limit, offset } = pageWindow(f);
  const where = thoughtWhere(f);
  const order = (f.dir ?? 'desc') === 'asc' ? asc : desc;
  const primary = f.sort ? [order(thoughts[f.sort])] : [desc(thoughts.pinned), desc(thoughts.updatedAt)];
  const [items, [total]] = await Promise.all([
    db.select(cols).from(thoughts).where(where).orderBy(...primary, asc(thoughts.id)).limit(limit).offset(offset),
    db.select({ n: count() }).from(thoughts).where(where),
  ]);
  return { items, total: total?.n ?? 0, page, pageSize };
}

export async function thoughtTags(db: Db): Promise<{ tag: string; count: number }[]> {
  const rows = await db.execute<{ tag: string; count: number }>(sql`
    SELECT t AS tag, count(*)::int AS count
    FROM thoughts, unnest(tags) AS t
    WHERE NOT archived
    GROUP BY t
    ORDER BY count DESC, t`);
  return [...rows];
}

export type ThoughtHit = {
  id: string; title: string; slug: string | null; tags: string[]; snippet: string; version: number; edited_by: string; model: string | null; updated_at: string;
};

/** For agents: newest first without a query, best match first with one; `offset` skips that many for the next page. */
export async function findThoughts(db: Db, p: { query?: string; tag?: string; playbooks?: boolean; limit?: number; offset?: number }): Promise<ThoughtHit[]> {
  const limit = Math.min(Math.max(Math.trunc(p.limit ?? 10), 1), 50);
  const offset = Math.max(Math.trunc(p.offset ?? 0), 0);
  const tsq = prefixTsQuery(p.query);
  const where = thoughtWhere({ q: p.query, tag: p.tag, playbooks: p.playbooks });
  const snippet = tsq
    ? sql<string>`ts_headline('tabula', ${thoughts.body}, to_tsquery('tabula', ${tsq}), 'MaxWords=30, MinWords=10, MaxFragments=1, StartSel=**, StopSel=**')`
    : sql<string>`left(${thoughts.body}, 200)`;
  const rows = await db
    .select({
      id: thoughts.id, title: thoughts.title, slug: thoughts.slug, tags: thoughts.tags, snippet, version: thoughts.version,
      editedBy: thoughts.editedBy, editedByModel: thoughts.editedByModel, updatedAt: thoughts.updatedAt,
    })
    .from(thoughts)
    .where(where)
    .orderBy(
      ...(tsq ? [desc(sql`ts_rank(${thoughts.search}, to_tsquery('tabula', ${tsq}))`)] : []),
      ...(p.playbooks ? [asc(thoughts.slug)] : [desc(thoughts.updatedAt)]),
      asc(thoughts.id),
    )
    .limit(limit)
    .offset(offset);
  return rows.map((r) => ({
    id: r.id, title: r.title, slug: r.slug, tags: r.tags, snippet: r.snippet, version: r.version, edited_by: r.editedBy, model: r.editedByModel, updated_at: r.updatedAt.toISOString(),
  }));
}
