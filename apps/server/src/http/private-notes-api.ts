import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requirePerson } from '../auth/authenticate.js';
import type { Db } from '../db/client.js';
import { getNoteRevision, listNoteRevisions, listNotes } from '../domain/private-notes.js';
import { noStore, noteItemRoutes } from './note-routes.js';
import { parse } from './parse.js';

const idParams = z.object({ id: z.string() });
/** Short on purpose: every word of a query costs one pass over all notes. */
const searchBody = z.strictObject({ q: z.string().max(200) });
const revisionParams = z.object({ id: z.string(), version: z.string() });

/**
 * Private notes for the web UI, under /api/private-notes. Only the person: the OAuth tokens that reach the rest of
 * /api belong to agents. Registered inside /api, after its authentication.
 */
export const ownerNoteRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.addHook('onSend', noStore);
  // For the whole plugin, so that it runs before any check of an id or a field and before any query: an app's token
  // gets the same answer whether a note exists or not.
  app.addHook('preHandler', requirePerson);

  app.get('/', async () => ({ items: await listNotes(db) }));
  // POST, so that the search words stay out of the URL.
  app.post('/search', async (req) => ({ items: await listNotes(db, parse(searchBody, req.body).q) }));

  app.get('/:id/revisions', async (req) => ({ items: await listNoteRevisions(db, parse(idParams, req.params).id) }));
  // The domain answers a version it does not keep, whatever was typed, with 404.
  app.get('/:id/revisions/:version', (req) => {
    const { id, version } = parse(revisionParams, req.params);
    return getNoteRevision(db, id, Number(version));
  });

  await app.register(noteItemRoutes, { db });
};
