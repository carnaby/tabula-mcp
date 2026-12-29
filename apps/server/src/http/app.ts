import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import type { AuthContext } from '../auth/authenticate.js';
import { registerOAuth } from '../auth/oauth/routes.js';
import { registerAuthPages } from '../auth/pages-routes.js';
import { RegistrationLinks, registerPasskeyRoutes } from '../auth/passkeys/routes.js';
import { authSettings } from '../auth/settings.js';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { DomainError, isNulRefusal, loggableError, NUL_REFUSED } from '../domain/errors.js';
import { registerMcpRoutes } from '../mcp/routes.js';
import { apiRoutes } from './api.js';
import { appApiRoutes } from './app-api.js';
import { registerCliRoutes } from './cli.js';
import { inboxApiRoutes } from './inbox-api.js';
import { notesApiRoutes } from './notes-api.js';
import { mediaSigningKey } from '../media/key.js';
import { MediaStore } from '../media/store.js';
import { registerMediaRoute } from './reports-api.js';

const NOTE_PATHS = /\/(notes-api|api\/+private-notes)/i;
/** A path still encoded after this many rounds of decoding is nobody's honest request. */
const DECODE_ROUNDS = 3;

/** The path with its "." and ".." segments resolved; ".." at the root stays there. */
function resolveDots(path: string): string {
  const out: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') out.splice(Math.max(1, out.length - 1));
    else if (segment !== '.') out.push(segment);
  }
  return out.join('/');
}

/**
 * Hides everything after /notes-api and /api/private-notes: agents may read logs, and an id or a search word there
 * belongs to a private note. The router decodes a path before matching it, so the prefix is looked for in the decoded
 * path too, anywhere in it (an absolute-form target), as it is written and with its dot segments resolved; a path
 * encoded so many times over that the prefix cannot be ruled out is hidden whole, and so is an absolute-form target
 * whose query comes before any path. A query of any other path may name the prefix, as an OAuth resource does.
 */
function maskNotePaths(url: string): string {
  const target = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  if (target !== url && /^[?#]/.test(target)) return '/***';
  let path = target.split(/[?#]/, 1)[0]!;
  for (let round = 0; ; round++) {
    for (const written of [path, resolveDots(path)]) {
      const found = NOTE_PATHS.exec(written);
      if (found) return `${written.slice(0, found.index)}${/^\/n/i.test(found[0]) ? '/notes-api' : '/api/private-notes'}/***`;
    }
    // ASCII only, which both prefixes are: unlike decodeURIComponent it never fails on the rest of the path.
    const decoded = path.replace(/%[0-7][0-9a-f]/gi, (code) => String.fromCharCode(parseInt(code.slice(1), 16)));
    if (decoded === path) return url;
    if (round === DECODE_ROUNDS) return '/***';
    path = decoded;
  }
}

// An old connector secret in the /mcp/<secret> path (old claude.ai connectors may still call it), a passkey
// registration link, the signature of /media links (valid for hours) and an Inbox token put in a URL by mistake must
// never reach the logs. The connector path is masked at the start of the URL in any case (/MCP/…, //mcp/…); the
// registration link anywhere in the URL and in any case, so a mistyped variant (/PASSKEY/register/…, //passkey/…, an
// absolute-form target) that ends in the not-found log is masked too.
const maskUrl = (url: string) =>
  maskNotePaths(url)
    .replace(/^\/+mcp\/[^/?#]+/i, '/mcp/***')
    .replace(/\/+passkey\/register\/[^/?#]+/gi, '/passkey/register/***')
    .replace(/([?&]sig=)[^&#]*/g, '$1***')
    .replace(/tabula_inbox_[A-Za-z0-9_-]+/g, 'tabula_inbox_***');

export async function buildApp(deps: {
  config: Config;
  db: Db;
  /** Where report attachments live; built from config.media when omitted. */
  store?: MediaStore;
  /** Tests only: where to write logs (default stdout). */
  logStream?: { write(msg: string): void };
}): Promise<FastifyInstance> {
  const store = deps.store ?? new MediaStore(deps.config.media.dir, deps.config.media.maxBytes);
  const mediaKey = await mediaSigningKey(deps.db);
  const auth = authSettings(deps.config);
  const authCtx: AuthContext = { db: deps.db, config: deps.config, auth };
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      ...(deps.logStream ? { stream: deps.logStream } : {}),
      serializers: {
        req: (req) => ({ method: req.method, url: maskUrl(req.url) }),
      },
    },
  });
  app.decorateRequest('principal', null);

  // Fastify's default 404 handler logs "Route <METHOD>:<raw url> not found" (which would include an old connector secret) and echoes the URL in the body.
  app.setNotFoundHandler((req, reply) => {
    req.log.info({ req }, 'route not found');
    return reply.code(404).send({ error: 'not found' });
  });

  app.setErrorHandler<FastifyError>((err, _req, reply) => {
    if (err instanceof DomainError) {
      // The client gets a short message; what caused it (paths, ffmpeg output) goes to the log.
      if (err.cause) app.log[err.status >= 500 ? 'error' : 'warn']({ err: loggableError(err.cause) }, err.message);
      return reply.code(err.status).send({ error: err.code, message: err.message });
    }
    if (isNulRefusal(err)) {
      app.log.warn({ err: loggableError(err) }, NUL_REFUSED);
      return reply.code(400).send({ error: 'bad_request', message: NUL_REFUSED });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) {
      // Never the query values (transcripts, file contents) that database errors carry.
      app.log.error(loggableError(err) as Error);
      return reply.code(status).send({ error: 'internal', message: 'internal error' });
    }
    return reply.code(status).send({ error: 'bad_request', message: err.message });
  });

  app.get('/healthz', async () => ({ ok: true }));
  registerCliRoutes(app);
  registerMcpRoutes(app, { ...deps, store, mediaKey, authCtx });
  registerMediaRoute(app, { db: deps.db, config: deps.config, store, mediaKey });
  // One budget of failed registration-link lookups per address, shared by every route that takes a link.
  const links = new RegistrationLinks(deps.db);
  registerPasskeyRoutes(app, { ...authCtx, links });
  await registerAuthPages(app, { ...authCtx, links });
  await registerOAuth(app, authCtx);
  await app.register(apiRoutes, { prefix: '/api', db: deps.db, config: deps.config, store, mediaKey, authCtx });
  await app.register(inboxApiRoutes, { prefix: '/inbox-api/v1', db: deps.db });
  await app.register(appApiRoutes, { prefix: '/app-api', db: deps.db, config: deps.config, store, authCtx });
  await app.register(notesApiRoutes, { prefix: '/notes-api', db: deps.db, authCtx });

  if (deps.config.webDist !== null) {
    const webRoot = resolve(deps.config.webDist);
    if (existsSync(webRoot)) await app.register(fastifyStatic, { root: webRoot, index: 'index.html' });
    else app.log.warn({ webRoot }, 'web build not found; UI is not served');
  }

  return app;
}
