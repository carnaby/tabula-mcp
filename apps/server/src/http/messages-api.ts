import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { apiEditor, requirePerson } from '../auth/authenticate.js';
import { isFresh } from '../auth/sessions.js';
import type { Db } from '../db/client.js';
import { createMessageToken, listMessageTokens, revokeMessageToken } from '../domain/message-tokens.js';
import {
  deleteMessage, MESSAGE_STATUSES, MESSAGE_TYPES, messageCounts, messageGroups, messageSummaryView, pageMessages, readMessage,
  updateMessage,
} from '../domain/messages.js';
import { MAX_PAGE_SIZE } from '../domain/paging.js';
import { rejectNul } from '../domain/validation.js';
import { messagePatchBody, toMessagePatch } from './message-body.js';
import { parse } from './parse.js';

const idParams = z.object({ id: z.uuid() });

/** The Inbox for the web UI. Registered inside the /api plugin, so only the full token opens it. */
export const messageRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/messages', async (req) => {
    const q = parse(
      z.object({
        to: z.string().optional(),
        from: z.string().optional(),
        type: z.enum(MESSAGE_TYPES).optional(),
        status: z.enum([...MESSAGE_STATUSES, 'open', 'archive', 'all']).optional(),
        page: z.coerce.number().int().min(1).optional(),
        pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
      }),
      req.query,
    );
    if (q.to) rejectNul(q.to, 'to');
    if (q.from) rejectNul(q.from, 'from');
    const page = await pageMessages(db, q);
    return { ...page, items: page.items.map(messageSummaryView) };
  });

  app.get('/messages/counts', () => messageCounts(db));

  app.get('/messages/groups', async (req) => {
    const q = parse(
      z.object({
        from: z.string().optional(),
        type: z.enum(MESSAGE_TYPES).optional(),
        status: z.enum([...MESSAGE_STATUSES, 'open', 'archive', 'all']).optional(),
      }),
      req.query,
    );
    if (q.from) rejectNul(q.from, 'from');
    const groups = await messageGroups(db, q);
    return { groups: groups.map((g) => ({ to: g.to, count: g.count, waiting_author: g.waitingAuthor, latest: messageSummaryView(g.latest) })) };
  });

  app.get('/messages/:id', async (req) => readMessage(db, parse(idParams, req.params).id));

  app.patch('/messages/:id', async (req) => {
    const { id } = parse(idParams, req.params);
    return messageSummaryView(await updateMessage(db, id, toMessagePatch(parse(messagePatchBody, req.body)), { ...apiEditor(req), access: 'full' }));
  });

  // Deleting destroys the history, approvals included, so agents with a full token cannot do it.
  app.delete('/messages/:id', { preHandler: requirePerson }, async (req, reply) => {
    await deleteMessage(db, parse(idParams, req.params).id);
    return reply.code(204).send();
  });

  // Narrow tokens outlive an OAuth connection, so only the person's web session may issue, list or revoke them.
  app.get('/message-tokens', { preHandler: requirePerson }, () => listMessageTokens(db));

  // Issuing needs a passkey check at most 5 minutes old, like deleting a passkey: a stolen cookie cannot mint a permanent
  // token. Listing and revoking need none.
  app.post('/message-tokens', { preHandler: requirePerson }, async (req, reply) => {
    const p = req.principal!;
    if (p.kind !== 'session' || !isFresh(p.session, new Date())) {
      return reply.code(403).send({ error: 'fresh_auth_required', message: 'confirm with your passkey first (at most 5 minutes ago)' });
    }
    // Strict: a misspelled can_close must not quietly issue another token than the person confirmed.
    const b = parse(z.strictObject({ projects: z.array(z.string()), name: z.string(), can_close: z.boolean().optional() }), req.body);
    return reply.code(201).send(await createMessageToken(db, { projects: b.projects, name: b.name, canClose: b.can_close }));
  });

  app.delete('/message-tokens/:id', { preHandler: requirePerson }, async (req) => revokeMessageToken(db, parse(idParams, req.params).id));
};
