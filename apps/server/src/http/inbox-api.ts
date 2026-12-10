import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { notFound } from '../domain/errors.js';
import { authenticateMessageToken, type InboxToken } from '../domain/message-tokens.js';
import { type FeedCursor, getMessage, inboxFeed, listMessageEvents, messageDetailView, messageSummaryView, updateMessage } from '../domain/messages.js';
import { bearerToken } from './auth.js';
import { messagePatchBody, toMessagePatch } from './message-body.js';
import { parse } from './parse.js';

const BODY_LIMIT = 128 * 1024;
const idParams = z.object({ id: z.uuid() });
/** Bounds of `since`: some well-formed dates, such as the year 0000, make the query fail. */
const SINCE_MIN = Date.UTC(2000, 0, 1);
const SINCE_MAX = Date.UTC(2100, 0, 1);
/** The cursor is opaque to clients: base64url of this JSON. Its time keeps microseconds, which `since` cannot. */
const cursorTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
  .refine((t) => {
    const ms = Date.parse(t.slice(0, 23) + 'Z');
    // The round trip rejects dates JavaScript would roll over (February 31), which the database refuses.
    return ms >= SINCE_MIN && ms < SINCE_MAX && new Date(ms).toISOString() === t.slice(0, 23) + 'Z';
  }, { error: 'cursor time must be a real date in the years 2000 to 2099' });
const cursorBody = z.strictObject({ t: cursorTime, id: z.uuid().optional(), a: cursorTime.optional() });
const encodeCursor = (c: FeedCursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');
const cursorParam = z.string().max(200).transform((raw, ctx) => {
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    ctx.addIssue({ code: 'custom', message: 'cursor is not valid' });
    return z.NEVER;
  }
  const r = cursorBody.safeParse(json);
  if (!r.success) {
    ctx.addIssue({ code: 'custom', message: 'cursor is not valid' });
    return z.NEVER;
  }
  return r.data;
});
const listQuery = z
  .strictObject({
    since: z.iso
      .datetime({ offset: true })
      .refine((s) => Date.parse(s) >= SINCE_MIN && Date.parse(s) < SINCE_MAX, { error: 'since must be in the years 2000 to 2099' })
      .optional(),
    cursor: cursorParam.optional(),
  })
  .refine((q) => !(q.since && q.cursor), { error: 'pass since or cursor, not both' });

/**
 * The API of a narrow token: the messages of one project and nothing else. It is registered next to the /api plugin, so
 * it does not inherit that plugin's authentication, and it accepts no other credential. Every other route accepts only
 * an OAuth access token or the session cookie, which is why a narrow token opens nothing there.
 */
export const inboxApiRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  const tokens = new WeakMap<FastifyRequest, InboxToken>();
  const tokenOf = (req: FastifyRequest) => tokens.get(req)!;

  // Bodies are JSON only: without this, Fastify's default text/plain parser would hand the handler a string (400)
  // instead of refusing the type (415), as the README and the App API do.
  app.removeContentTypeParser('text/plain');

  // Before the body is read: only a valid token gets that far.
  app.addHook('onRequest', async (req, reply) => {
    const raw = bearerToken(req);
    const token = raw ? await authenticateMessageToken(db, raw) : undefined;
    if (!token) return reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'unauthorized' });
    tokens.set(req, token);
  });

  // Runs after the authentication hook, so an unknown path without a token is a 401, like every other path here.
  app.setNotFoundHandler((req, reply) => {
    req.log.info({ req }, 'route not found');
    return reply.code(404).send({ error: 'not_found', message: 'no such endpoint in the Inbox API' });
  });

  // When the web UI is served, its wildcard GET (and HEAD) route at the root would answer an unknown GET here before the
  // 404 handler, without authentication and in the root's shape; these more specific routes keep it in the API.
  app.get('/*', async () => {
    throw notFound('no such endpoint in the Inbox API');
  });
  // The wildcard does not match the bare prefix: '/' here is both /inbox-api/v1 and /inbox-api/v1/.
  app.get('/', async () => {
    throw notFound('no such endpoint in the Inbox API');
  });

  app.get('/messages', async (req) => {
    const q = parse(listQuery, req.query);
    const feed = await inboxFeed(db, tokenOf(req).projectId, q.cursor ?? (q.since ? new Date(q.since) : undefined));
    return {
      items: feed.items.map(messageSummaryView),
      next_since: feed.nextSince.toISOString(),
      next_cursor: encodeCursor(feed.nextCursor),
      truncated: feed.truncated,
    };
  });

  app.get('/messages/:id', async (req) => {
    const { id } = parse(idParams, req.params);
    const m = await getMessage(db, id);
    // A message of another project is answered exactly like one that does not exist.
    if (!m || m.toProject !== tokenOf(req).projectId) throw notFound(`message ${id} does not exist`);
    return messageDetailView(m, await listMessageEvents(db, id));
  });

  app.patch('/messages/:id', { bodyLimit: BODY_LIMIT }, async (req) => {
    const { id } = parse(idParams, req.params);
    const token = tokenOf(req);
    const patch = toMessagePatch(parse(messagePatchBody, req.body));
    const m = await updateMessage(db, id, patch, { source: 'agent', label: `token:${token.name}`, access: 'inbox', project: token.projectId });
    return messageSummaryView(m);
  });
};
