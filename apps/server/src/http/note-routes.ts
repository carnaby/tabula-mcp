import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { badRequest } from '../domain/errors.js';
import { deleteNote, getNote, NOTE_LIMITS, type NoteWrite, putNote } from '../domain/private-notes.js';
import { parse } from './parse.js';

/** JSON makes a control character six characters long, so the body may be larger than the text; the domain enforces the real limit. */
const PUT_BODY_LIMIT = 8 * NOTE_LIMITS.textBytes;

/** Any string: the domain answers a malformed id, so that it looks like an unknown one where the note is only looked up. */
const idParams = z.object({ id: z.string() });
const noteBody = z.strictObject({
  /** Only to be compared with the one in the URL. */
  id: z.string().optional(),
  name: z.string(),
  body: z.string(),
  extra: z.string(),
  created: z.string().nullable().default(null),
  changed_at: z.number(),
  pinned: z.boolean(),
  archived: z.boolean(),
  /** The rev the change was made from; null for a new note. */
  base_rev: z.string().nullable(),
});
const deleteQuery = z.object({ base_rev: z.string().min(1) });

/** The new state, or 409 with the current one, from which the client can decide what to do. */
const answer = (reply: FastifyReply, w: NoteWrite) =>
  w.ok ? w.state : reply.code(409).send({ error: 'conflict', message: 'the note changed on the server since your base version', ...w.state });

/** An onSend hook for every answer about notes, refusals too: neither a browser nor a proxy may keep a copy. */
export async function noStore(_req: FastifyRequest, reply: FastifyReply) {
  reply.header('cache-control', 'no-store');
}

/**
 * One private note: read, write, delete. Whoever registers these routes authenticates the request; they do not know
 * who asks and must never be registered where an MCP client or the CLI gets through.
 */
export const noteItemRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/:id', (req) => getNote(db, parse(idParams, req.params).id));

  app.put('/:id', { bodyLimit: PUT_BODY_LIMIT }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { id: repeated, base_rev: baseRev, ...fields } = parse(noteBody, req.body);
    if (repeated !== undefined && repeated.toLowerCase() !== id.toLowerCase()) throw badRequest('id must be the one in the URL');
    return answer(reply, await putNote(db, id, fields, baseRev));
  });

  app.delete('/:id', async (req, reply) =>
    answer(reply, await deleteNote(db, parse(idParams, req.params).id, parse(deleteQuery, req.query).base_rev)),
  );
};
