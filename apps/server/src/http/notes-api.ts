import type { FastifyPluginAsync } from 'fastify';
import { type AuthContext, notesAuth } from '../auth/authenticate.js';
import type { Db } from '../db/client.js';
import { notFound } from '../domain/errors.js';
import { listNoteHeads } from '../domain/private-notes.js';
import { noStore, noteItemRoutes } from './note-routes.js';

const NO_ENDPOINT = 'no such endpoint in the notes API';

/**
 * The API a notes app syncs private notes over. It is registered next to /api, so it does not inherit that plugin's
 * authentication, and it accepts no other credential than an OAuth token issued for /notes-api. Routes live under /v1;
 * the 404 handler covers the whole /notes-api prefix and, like every route here, runs after the authentication hook.
 */
export const notesApiRoutes: FastifyPluginAsync<{ db: Db; authCtx: AuthContext }> = async (app, { db, authCtx }) => {
  app.addHook('onSend', noStore);
  // onRequest, before the body is read: only a valid token gets that far.
  app.addHook('onRequest', notesAuth(authCtx));
  // Bodies are JSON only: Fastify's default text/plain parser would hand the handler a string (400) instead of a 415.
  app.removeContentTypeParser('text/plain');

  app.setNotFoundHandler((req, reply) => {
    req.log.info({ req }, 'route not found');
    return reply.code(404).send({ error: 'not_found', message: NO_ENDPOINT });
  });
  // When the web UI is served, its wildcard GET (and HEAD) route at the root would answer an unknown GET here before
  // the 404 handler, without authentication and in the root's shape; these more specific routes keep it in the API.
  app.get('/*', async () => {
    throw notFound(NO_ENDPOINT);
  });
  // The wildcard does not match the bare prefix: '/' here is both /notes-api and /notes-api/.
  app.get('/', async () => {
    throw notFound(NO_ENDPOINT);
  });

  // Every note, tombstones too, but no text: the app compares this list with its own copy and reads what differs.
  app.get('/v1/notes', async () => ({ items: await listNoteHeads(db) }));
  await app.register(noteItemRoutes, { prefix: '/v1/notes', db });
};
