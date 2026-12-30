import { REF_PREFIX, refOf } from '@tabula/shared/refs';
import { and, asc, count, desc, eq, getTableColumns, gte, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { isDisplayableClientName } from '../auth/names.js';
import type { Db } from '../db/client.js';
import { messageEvents, messages } from '../db/schema.js';
import { badRequest, conflict, DomainError, forbidden, notFound } from './errors.js';
import { parseIdRef } from './ids.js';
import { type Page, type PageQuery, pageWindow } from './paging.js';
import { requireProject } from './projects.js';
import { AUTHOR_SENDER, charCount, EXTERNAL_SENDER, rejectNul } from './validation.js';

export const MESSAGE_TYPES = ['request', 'report'] as const;
export const MESSAGE_STATUSES = ['new', 'in_progress', 'waiting', 'approved', 'done', 'rejected'] as const;
/** What an update can set: `new` is only where a message starts. */
export const UPDATE_STATUSES = ['in_progress', 'waiting', 'done', 'rejected'] as const;
export const OPEN_STATUSES = ['new', 'in_progress', 'waiting', 'approved'] as const;
export const CLOSED_STATUSES = ['done', 'rejected'] as const;
export const WAITING_ON = ['author', 'sender'] as const;
export const MESSAGE_LIMITS = { title: 200, body: 50_000, reply: 20_000, sender: 80 } as const;
/** The inbox feed returns at most this many messages at once. */
const FEED_LIMIT = 200;
/** A change can commit shortly after its timestamp was taken, so the next poll looks this far back. */
const FEED_OVERLAP_MS = 5000;

export type Message = typeof messages.$inferSelect;
export type MessageEvent = typeof messageEvents.$inferSelect;
export type MessageType = (typeof MESSAGE_TYPES)[number];
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
export type MessageWaitingOn = (typeof WAITING_ON)[number];
export type MessageStatusFilter = MessageStatus | 'open' | 'archive' | 'all';

/**
 * Who changes a message. `inbox` is a narrow token, bound to the projects it may read; `canClose` lets it close what
 * it took on itself.
 */
export type MessageActor =
  | { source: 'agent' | 'human'; label: string; access: 'full'; model?: string | null }
  | { source: 'agent'; label: string; access: 'inbox'; projects: readonly string[]; canClose: boolean; model?: string | null };

export type MessagePatch = {
  /** The version the writer read; any other current version is a conflict. */
  expectedVersion: number;
  reply?: string;
  status?: MessageStatus;
  waitingOn?: MessageWaitingOn;
};

const TRANSITIONS: Record<MessageStatus, readonly MessageStatus[]> = {
  new: ['in_progress', 'waiting', 'done', 'rejected'],
  in_progress: ['waiting', 'done', 'rejected'],
  waiting: ['in_progress', 'waiting', 'done', 'rejected'],
  approved: ['in_progress', 'waiting', 'done', 'rejected'],
  done: ['in_progress', 'waiting'],
  rejected: ['in_progress', 'waiting'],
};
const INBOX_TOKEN_STATUSES: readonly MessageStatus[] = ['in_progress', 'waiting'];

const isClosed = (s: MessageStatus) => (CLOSED_STATUSES as readonly MessageStatus[]).includes(s);

function checkLimit(value: string, field: keyof typeof MESSAGE_LIMITS): void {
  rejectNul(value, field);
  const n = charCount(value);
  if (n > MESSAGE_LIMITS[field]) throw badRequest(`${field} is ${n} characters; the limit is ${MESSAGE_LIMITS[field]}`);
}

async function checkProject(db: Db, id: string, field: 'to' | 'from'): Promise<void> {
  rejectNul(id, field);
  if (id === 'global') throw badRequest(`${field} must be a project, not "global"`);
  await requireProject(db, id);
}

/** Appended where an agent passed a sender project that cannot be one: how to send from outside any project. */
const SENDER_HINT = 'If you are not working in a Tabula project, leave out from and pass sender (who you are, e.g. "claude.ai chat").';

async function checkSenderProject(db: Db, id: string): Promise<void> {
  rejectNul(id, 'from');
  if (id === 'global') throw badRequest(`from must be a project, not "global". ${SENDER_HINT}`);
  try {
    await requireProject(db, id);
  } catch (e) {
    if (e instanceof DomainError && e.code === 'not_found') throw notFound(`${e.message} ${SENDER_HINT}`);
    throw e;
  }
}

/** A sender description as stored: one line, trimmed, 1 to 80 characters. */
export function normalizeSender(raw: string): string {
  rejectNul(raw, 'sender');
  const v = raw.replace(/\s+/g, ' ').trim();
  if (!v) throw badRequest('sender must not be empty');
  if (!isDisplayableClientName(v)) throw badRequest('sender must not contain control, invisible or direction-changing characters');
  checkLimit(v, 'sender');
  return v;
}

export async function createMessage(
  db: Db,
  input: { to: string; from: string | null; sender?: string; type: MessageType; title: string; body: string; relatedTo?: string },
  editor: { source: 'agent' | 'human'; label: string; model?: string | null },
): Promise<Message> {
  const title = input.title.replace(/\s+/g, ' ').trim();
  const body = input.body.trim();
  if (!title) throw badRequest('title must not be empty');
  if (!body) throw badRequest('body must not be empty');
  checkLimit(title, 'title');
  checkLimit(body, 'body');
  await checkProject(db, input.to, 'to');
  // Three kinds of sender: a project (declared), the owner through an app, an agent outside any project (with sender).
  if (input.from !== null && input.sender !== undefined) {
    throw badRequest('pass either from (your project) or sender (who you are when you work outside any project), not both');
  }
  if (input.from === null && editor.source === 'human' && input.sender !== undefined) {
    throw badRequest('a message of the author has no sender description');
  }
  if (input.from === null && editor.source === 'agent' && input.sender === undefined) {
    throw badRequest('pass from (your project\'s slug) or, when you work outside any Tabula project, sender (who you are, e.g. "claude.ai chat")');
  }
  const sender = input.sender === undefined ? null : normalizeSender(input.sender);
  if (input.from !== null) await checkSenderProject(db, input.from);
  const relatedTo = input.relatedTo ? (await requireMessageByRef(db, input.relatedTo)).id : null;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(messages)
      .values({
        toProject: input.to, fromProject: input.from, sender, type: input.type, title, body, relatedTo, source: editor.source, createdBy: editor.label,
        createdByModel: editor.model ?? null,
      })
      .returning();
    await tx.insert(messageEvents).values({
      messageId: row!.id, source: editor.source, actor: editor.label, actorModel: editor.model ?? null, version: 1, toStatus: 'new',
    });
    return row!;
  });
}

/** The note of an approval as stored: trimmed, null when empty; checks NUL and the 20 000-character limit. */
export function normalizeReply(raw: string | undefined): string | null {
  const reply = raw?.trim() || null;
  if (reply) checkLimit(reply, 'reply');
  return reply;
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** The row locked for the rest of the transaction. With `projects`, a message to any other project does not exist. */
async function lockMessage(tx: Tx, id: string, projects?: readonly string[]): Promise<Message> {
  const [row] = await tx
    .select()
    .from(messages)
    .where(and(eq(messages.id, id), projects && inArray(messages.toProject, [...projects])))
    .for('update');
  if (!row) throw notFound(`message ${id} does not exist`);
  return row;
}

function assertVersion(m: Message, expectedVersion: number): void {
  if (expectedVersion !== m.version) {
    throw conflict(`message was changed meanwhile (now version ${m.version}, you read ${expectedVersion}). Read it again.`);
  }
}

/**
 * Whether the message is in progress because this actor set it so last. The label identifies a token within a project:
 * two active tokens of one project never share a name, and no app connection can have a colon in its name.
 */
async function tookOn(tx: Tx, m: Message, label: string): Promise<boolean> {
  if (m.status !== 'in_progress') return false;
  const last = (await listMessageEvents(tx, m.id)).findLast((e) => e.toStatus !== null);
  return last?.toStatus === 'in_progress' && last.actor === label;
}

/** Writes the next version of a locked message together with its history entry. */
async function writeVersion(
  tx: Tx,
  cur: Message,
  change: Pick<Message, 'status' | 'waitingOn' | 'closedAt'>,
  event: Omit<typeof messageEvents.$inferInsert, 'messageId' | 'version'>,
): Promise<Message> {
  const version = cur.version + 1;
  const [row] = await tx.update(messages).set({ ...change, version }).where(eq(messages.id, cur.id)).returning();
  await tx.insert(messageEvents).values({ ...event, messageId: cur.id, version });
  return row!;
}

export async function updateMessage(db: Db, id: string, patch: MessagePatch, actor: MessageActor): Promise<Message> {
  const reply = normalizeReply(patch.reply);
  return db.transaction(async (tx) => {
    // For a narrow token a message of another project is the same as no message. The projects are in the locking select
    // itself, so the token never waits on (and never learns from the wait about) a message it may not see.
    const cur = await lockMessage(tx, id, actor.access === 'inbox' ? actor.projects : undefined);
    if (patch.status === 'approved') throw forbidden('only the author approves, in the web UI with a passkey');
    const wasClosed = isClosed(cur.status);
    if (actor.access === 'inbox') {
      if (wasClosed) throw forbidden('a closed message cannot be changed with an inbox token');
      const closes = patch.status === 'done' && actor.canClose;
      if (patch.status && !closes && !INBOX_TOKEN_STATUSES.includes(patch.status)) {
        throw forbidden(`this inbox token can only set in_progress${actor.canClose ? ', waiting or done' : ' or waiting'}`);
      }
      if (closes && !(await tookOn(tx, cur, actor.label))) {
        throw forbidden('an inbox token can only close a message that it set to in_progress itself');
      }
      // Otherwise it could take the work of another over (waiting, then in_progress) and close it after all.
      if (actor.canClose && patch.status && cur.status === 'in_progress' && !(await tookOn(tx, cur, actor.label))) {
        throw forbidden('this inbox token cannot change the status of work that it did not set to in_progress itself');
      }
      // Only the author takes a message out of "waiting for the author"; until then a token can add a reply.
      if (patch.status && cur.status === 'waiting' && cur.waitingOn === 'author') {
        throw forbidden('an inbox token cannot change the status of a message waiting for the author');
      }
    }
    assertVersion(cur, patch.expectedVersion);
    if (!reply && !patch.status) throw badRequest('pass a reply, a status or both');
    if (patch.status === 'waiting' && !patch.waitingOn) throw badRequest('status waiting needs waiting_on: author or sender');
    if (patch.waitingOn && patch.status !== 'waiting') throw badRequest('waiting_on goes only with status waiting');
    // No sender project (the owner through an app, or an agent outside any project): only the author can be waited on.
    if (cur.fromProject === null && patch.waitingOn === 'sender') {
      throw badRequest('this message has no sender project; use waiting_on "author"');
    }
    if (patch.status === 'done' && actor.access === 'inbox' && !reply) throw badRequest('closing a message with an inbox token needs a reply with the result');
    if (patch.status === 'rejected' && !reply) throw badRequest('status rejected needs a reply with the reason');
    if (!patch.status && wasClosed) throw conflict('the message is closed; reopen it before replying');
    if (patch.status) {
      const same = patch.status === cur.status && patch.waitingOn === (cur.waitingOn ?? undefined);
      if (same || !TRANSITIONS[cur.status].includes(patch.status)) throw badRequest(`a message cannot go from ${cur.status} to ${patch.status}`);
    }
    // An approval covers the message as the author saw it, so a reply that does not take it on withdraws it. Once the work
    // runs, only the author's own reply does: agents report on their work there.
    const withdraws = !patch.status && (cur.status === 'approved'
      || (actor.source === 'human' && cur.status === 'in_progress' && approvalView(cur, await listMessageEvents(tx, id)) !== null));
    const move: Pick<MessagePatch, 'status' | 'waitingOn'> = withdraws ? { status: 'waiting', waitingOn: 'author' } : patch;
    const status = move.status ?? cur.status;
    const waitingOn = status === 'waiting' ? (move.waitingOn ?? cur.waitingOn) : null;
    const closedAt = isClosed(status) ? (wasClosed ? cur.closedAt : new Date()) : null;
    return writeVersion(tx, cur, { status, waitingOn, closedAt }, {
      source: actor.source, actor: actor.label, actorModel: actor.model ?? null, reply,
      fromStatus: move.status ? cur.status : null,
      toStatus: move.status ?? null,
      waitingOn: move.status === 'waiting' ? move.waitingOn : null,
    });
  });
}

/** 409 on another version, then 400 unless it is a request in new or waiting. */
export function assertApprovable(m: Message, expectedVersion: number): void {
  assertVersion(m, expectedVersion);
  if (m.type !== 'request') throw badRequest('only a request can be approved');
  if (m.status !== 'new' && m.status !== 'waiting') throw badRequest(`a message cannot be approved from ${m.status}`);
}

/**
 * The author's approval: agents act on an approved request without asking again. The caller must have verified the
 * passkey assertion for this message and version.
 */
export async function approveMessage(
  db: Db,
  id: string,
  input: { expectedVersion: number; reply: string | null; passkey: { name: string; credentialId: string } },
): Promise<Message> {
  const reply = normalizeReply(input.reply ?? undefined);
  return db.transaction(async (tx) => {
    const cur = await lockMessage(tx, id);
    assertApprovable(cur, input.expectedVersion);
    return writeVersion(tx, cur, { status: 'approved', waitingOn: null, closedAt: null }, {
      source: 'human', actor: 'human', reply, fromStatus: cur.status, toStatus: 'approved',
      passkeyName: input.passkey.name, passkeyCredentialId: input.passkey.credentialId,
    });
  });
}

/** The database or a transaction, to read from. */
type Reader = Pick<Db, 'select'>;

export async function getMessage(db: Reader, id: string): Promise<Message | undefined> {
  const [row] = await db.select().from(messages).where(eq(messages.id, id));
  return row;
}

export async function requireMessage(db: Reader, id: string): Promise<Message> {
  const m = await getMessage(db, id);
  if (!m) throw notFound(`message ${id} does not exist`);
  return m;
}

/** A message by reference or uuid. The old short form (#a1f3) never meant a message. */
export async function findMessageByRef(db: Db, raw: string): Promise<Message | undefined> {
  const ref = parseIdRef(raw);
  if (ref.kind === 'full') return getMessage(db, ref.id);
  if (ref.legacy) return undefined;
  const rows = await db.select().from(messages).where(sql`replace(${messages.id}::text, '-', '') LIKE ${`${ref.prefix}%`}`).limit(2);
  if (rows.length > 1) throw badRequest(`${REF_PREFIX}${ref.prefix} matches several messages; pass more characters`);
  return rows[0];
}

/** Messages whose id starts with the hex prefix (dashes ignored), at most 6, lowest ids first, like recordCandidates. */
export async function messageCandidates(db: Db, prefix: string): Promise<{ id: string; type: 'message'; title: string }[]> {
  const rows = await db
    .select({ id: messages.id, title: messages.title })
    .from(messages)
    .where(sql`replace(${messages.id}::text, '-', '') LIKE ${`${prefix}%`}`)
    .orderBy(asc(messages.id))
    .limit(6);
  return rows.map((r) => ({ ...r, type: 'message' as const }));
}

export async function requireMessageByRef(db: Db, raw: string): Promise<Message> {
  const m = await findMessageByRef(db, raw);
  if (!m) throw notFound(`no message matches ${raw}`);
  return m;
}

export const listMessageEvents = (db: Reader, id: string): Promise<MessageEvent[]> =>
  db.select().from(messageEvents).where(eq(messageEvents.messageId, id)).orderBy(asc(messageEvents.version));

function statusCondition(status: MessageStatusFilter): SQL | undefined {
  if (status === 'all') return undefined;
  if (status === 'open') return inArray(messages.status, [...OPEN_STATUSES]);
  if (status === 'archive') return inArray(messages.status, [...CLOSED_STATUSES]);
  return eq(messages.status, status);
}

export async function pageMessages(
  db: Db,
  f: { to?: string; from?: string; type?: MessageType; status?: MessageStatusFilter } & Pick<PageQuery<string>, 'page' | 'pageSize'>,
): Promise<Page<Message>> {
  const { page, pageSize, limit, offset } = pageWindow(f);
  const where = and(
    f.to ? eq(messages.toProject, f.to) : undefined,
    f.from ? eq(messages.fromProject, f.from) : undefined,
    f.type ? eq(messages.type, f.type) : undefined,
    statusCondition(f.status ?? 'open'),
  );
  const [items, [total]] = await Promise.all([
    db.select().from(messages).where(where).orderBy(desc(messages.updatedAt), asc(messages.id)).limit(limit).offset(offset),
    db.select({ n: count() }).from(messages).where(where),
  ]);
  return { items, total: total?.n ?? 0, page, pageSize };
}

export type MessageGroup = { to: string; count: number; waitingAuthor: number; latest: Message };

/** Recipients with at least one matching message: its count, how many wait for the author, and the newest message. */
export async function messageGroups(
  db: Db,
  f: { from?: string; type?: MessageType; status?: MessageStatusFilter },
): Promise<MessageGroup[]> {
  const where = and(
    f.from ? eq(messages.fromProject, f.from) : undefined,
    f.type ? eq(messages.type, f.type) : undefined,
    statusCondition(f.status ?? 'open'),
  );
  const [totals, newest] = await Promise.all([
    db
      .select({
        to: messages.toProject,
        count: count(),
        waitingAuthor: sql<number>`count(*) FILTER (WHERE ${messages.waitingOn} = 'author')`.mapWith(Number),
      })
      .from(messages)
      .where(where)
      .groupBy(messages.toProject),
    db
      .selectDistinctOn([messages.toProject])
      .from(messages)
      .where(where)
      .orderBy(messages.toProject, desc(messages.updatedAt), asc(messages.id)),
  ]);
  const latestOf = new Map(newest.map((m) => [m.toProject, m]));
  const groups: MessageGroup[] = [];
  for (const t of totals) {
    const latest = latestOf.get(t.to);
    if (latest) groups.push({ ...t, latest });
  }
  return groups.sort((a, b) => b.latest.updatedAt.getTime() - a.latest.updatedAt.getTime() || a.to.localeCompare(b.to));
}

/**
 * Where a feed page continues. `t` is a timestamp as UTC text with microseconds (Postgres keeps microseconds, a JS Date
 * only milliseconds, and a cut-off value would return the same rows again). With `id` the page starts after that
 * (updated_at, id); without it, at `t` itself (the overlap for changes that commit late, so items can repeat).
 * `a` (only with `id`) is the anchor: the overlap time of the first truncated page. A truncated page has no overlap of
 * its own, so the last page returns to the anchor and a change committed late during the paging is not lost.
 */
export type FeedCursor = { t: string; id?: string; a?: string };

const FEED_TIME_SQL = (col: SQL | typeof messages.updatedAt) =>
  sql<string>`to_char((${col}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Open messages for the given projects together, oldest change first. The caller passes `nextCursor` (or `nextSince`) to its next poll. */
export async function inboxFeed(
  db: Db, projects: readonly string[], from?: Date | FeedCursor,
): Promise<{ items: Message[]; nextSince: Date; nextCursor: FeedCursor; truncated: boolean }> {
  // The database clock, like updated_at (this server's clock may differ), read before the rows so that the overlap
  // never shrinks by the time the query takes. A cursor with an id continues a truncated run and keeps its anchor.
  const carried = from && !(from instanceof Date) && from.id ? (from.a ?? null) : null;
  const overlap = sql`now() - ${FEED_OVERLAP_MS}::int * interval '1 millisecond'`;
  const [clock] = await db.execute<{ now_t: string; final_t: string }>(
    sql`SELECT ${FEED_TIME_SQL(overlap)} AS now_t, ${FEED_TIME_SQL(sql`least(${carried}::timestamptz, ${overlap})`)} AS final_t`,
  );
  const start: SQL | undefined =
    !from ? undefined
    : from instanceof Date ? gte(messages.updatedAt, from)
    : from.id ? sql`(${messages.updatedAt}, ${messages.id}) > (${from.t}::timestamptz, ${from.id}::uuid)`
    : sql`${messages.updatedAt} >= ${from.t}::timestamptz`;
  const rows = await db
    .select({ ...getTableColumns(messages), updatedAtExact: FEED_TIME_SQL(messages.updatedAt) })
    .from(messages)
    .where(and(inArray(messages.toProject, [...projects]), statusCondition('open'), start))
    .orderBy(asc(messages.updatedAt), asc(messages.id))
    .limit(FEED_LIMIT + 1);
  const truncated = rows.length > FEED_LIMIT;
  const page = rows.slice(0, FEED_LIMIT);
  const items: Message[] = page.map(({ updatedAtExact: _exact, ...m }) => m);
  if (truncated) {
    const last = page.at(-1)!;
    return { items, truncated, nextSince: last.updatedAt, nextCursor: { t: last.updatedAtExact, id: last.id, a: carried ?? clock!.now_t } };
  }
  return { items, truncated, nextSince: new Date(`${clock!.now_t.slice(0, 23)}Z`), nextCursor: { t: clock!.final_t } };
}

/**
 * Message headers for an app (App API inbox-read spec §3), newest change first: at most `limit` of them and whether
 * more matched. `from: "author"` means the messages the owner sent through an app, `from: "external"` those agents sent
 * outside any project (both without a sender project). The caller
 * shows each with messageSummaryView, never with its body.
 */
export async function listMessageHeaders(
  db: Db,
  f: { to?: string; from?: string; status?: MessageStatusFilter; waitingOn?: MessageWaitingOn; limit: number },
): Promise<{ items: Message[]; truncated: boolean }> {
  const noProject = isNull(messages.fromProject);
  const sender =
    f.from === AUTHOR_SENDER ? and(noProject, eq(messages.source, 'human'))
    : f.from === EXTERNAL_SENDER ? and(noProject, eq(messages.source, 'agent'))
    : f.from ? eq(messages.fromProject, f.from)
    : undefined;
  const rows = await db
    .select()
    .from(messages)
    .where(
      and(
        f.to ? eq(messages.toProject, f.to) : undefined,
        sender,
        statusCondition(f.status ?? 'open'),
        f.waitingOn ? eq(messages.waitingOn, f.waitingOn) : undefined,
      ),
    )
    .orderBy(desc(messages.updatedAt), asc(messages.id))
    .limit(f.limit + 1);
  return { items: rows.slice(0, f.limit), truncated: rows.length > f.limit };
}

export async function messageCounts(db: Db): Promise<{ open: number; waiting_author: number }> {
  const [row] = await db
    .select({ open: count(), waiting: sql<number>`count(*) FILTER (WHERE ${messages.waitingOn} = 'author')`.mapWith(Number) })
    .from(messages)
    .where(statusCondition('open'));
  return { open: row?.open ?? 0, waiting_author: row?.waiting ?? 0 };
}

export async function deleteMessage(db: Db, id: string): Promise<void> {
  const gone = await db.delete(messages).where(eq(messages.id, id)).returning({ id: messages.id });
  if (gone.length === 0) throw notFound(`message ${id} does not exist`);
}

/**
 * The sender as every reader gets it: a project; "author" (the owner, through an app) with the app's connection name;
 * or "external" (an agent outside any project) with its connection name and its own description.
 */
export const senderView = (
  m: Pick<Message, 'fromProject' | 'createdBy' | 'source' | 'sender'>,
): { from: string; via?: string; sender?: string } => {
  if (m.fromProject !== null) return { from: m.fromProject };
  if (m.source === 'human') return { from: AUTHOR_SENDER, via: m.createdBy };
  // The messages_sender check guarantees a description on every message of an agent without a project.
  if (m.sender === null) throw new Error('an external message has no sender description');
  return { from: EXTERNAL_SENDER, via: m.createdBy, sender: m.sender };
};

/** A message in a list: never its text. The narrow API promises exactly these fields. */
export const messageSummaryView = (m: Message) => ({
  id: m.id,
  ref: refOf(m.id),
  to: m.toProject,
  ...senderView(m),
  type: m.type,
  title: m.title,
  status: m.status,
  waiting_on: m.waitingOn,
  related_to: m.relatedTo,
  version: m.version,
  created_at: m.createdAt.toISOString(),
  updated_at: m.updatedAt.toISOString(),
});

const eventView = (e: MessageEvent) => ({
  at: e.at.toISOString(),
  actor: e.actor,
  model: e.actorModel,
  source: e.source,
  version: e.version,
  from_status: e.fromStatus,
  to_status: e.toStatus,
  waiting_on: e.waitingOn,
  reply: e.reply,
  passkey: e.passkeyName,
});

export type ApprovalView = { version: number; at: string; by: 'author'; passkey: string; note: string | null };

/**
 * The approval in force, or null: the latest one while the message is approved, and while it is in progress straight
 * from approved. `events` are in version order. The status of the message counts too, because a rollback of the server
 * takes approvals back without a history entry. `version` is the one the author saw.
 */
export function approvalView(m: Pick<Message, 'status'>, events: MessageEvent[]): ApprovalView | null {
  const i = events.findLastIndex((e) => e.toStatus === 'approved');
  const approval = events[i];
  if (!approval?.passkeyName) return null;
  const since = events.slice(i + 1).filter((e) => e.toStatus !== null);
  const inForce =
    m.status === 'approved' ? since.length === 0
    : m.status === 'in_progress' && since.length === 1 && since[0]!.fromStatus === 'approved' && since[0]!.toStatus === 'in_progress';
  if (!inForce) return null;
  return { version: approval.version - 1, at: approval.at.toISOString(), by: 'author', passkey: approval.passkeyName, note: approval.reply };
}

export const messageDetailView = (m: Message, events: MessageEvent[]) => ({
  ...messageSummaryView(m),
  body: m.body,
  source: m.source,
  created_by: m.createdBy,
  model: m.createdByModel,
  closed_at: m.closedAt?.toISOString() ?? null,
  events: events.map(eventView),
  approval: approvalView(m, events),
});

/**
 * A message with its text, history and approval, all as they were at one moment: a change between two reads would show an
 * approval next to the wrong status. With `projects`, a message to any other project does not exist.
 */
export const readMessage = (db: Db, id: string, projects?: readonly string[]): Promise<ReturnType<typeof messageDetailView>> =>
  db.transaction(
    async (tx) => {
      const m = await requireMessage(tx, id);
      if (projects && !projects.includes(m.toProject)) throw notFound(`message ${id} does not exist`);
      return messageDetailView(m, await listMessageEvents(tx, id));
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
