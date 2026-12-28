import type { AuthenticationResponseJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { isForeignKeyViolation } from '../../domain/errors.js';
import { parse } from '../../http/parse.js';
import { type AuthContext, sameOrigin, sessionFromCookie } from '../authenticate.js';
import { sessionCookie } from '../cookie.js';
import { clientKey, FixedWindows } from '../rate-limit.js';
import { createSession, deviceLabel, markVerified, SESSION_TTL_MS, type UiSession } from '../sessions.js';
import {
  type AssertionFor, assertionOptions, loginOptions, registrationOptions, verifyAssertion, verifyLogin, verifyRegistration,
} from './ceremony.js';
import { createRegistration, findRegistration, type Registration } from './registrations.js';
import { challengeBinding, cleanPasskeyName, type Passkey } from './store.js';

const MINUTE = 60_000;
/** Spec §7: failed passkey checks and registration-link attempts, per address and minute. */
const MAX_FAILURES = 10;
const MAX_LINK_FAILURES = 10;
/** Challenges for a sign-in or for adding a passkey, per address and minute: each one is a database row until it expires. */
const MAX_ASSERTION_OPTIONS = 30;

export type LinkLookup =
  | { ok: true; registration: Registration }
  | { ok: false; reason: 'too_many_attempts' | 'link_invalid' };

/**
 * Registration links looked up by token, with the per-address limit of spec §7. Only lookups that find nothing count,
 * so the owner using a valid link is never stopped. One instance per app, shared by every route that takes a link.
 * A permission to add a passkey is found only for the live session that signed for it, which `sessionId` reads; without
 * that it is the same as an unknown link.
 */
export class RegistrationLinks {
  private readonly failures = new FixedWindows(MINUTE);

  constructor(private readonly db: Db) {}

  async find(req: FastifyRequest, token: string, now: Date, sessionId?: () => Promise<string | undefined>): Promise<LinkLookup> {
    const key = clientKey(req);
    if (this.failures.count(key, now.getTime()) >= MAX_LINK_FAILURES) return { ok: false, reason: 'too_many_attempts' };
    const registration = await findRegistration(this.db, token, now);
    if (registration && (registration.kind === 'link' || (sessionId && registration.sessionId === (await sessionId())))) {
      return { ok: true, registration };
    }
    this.failures.add(key, now.getTime());
    return { ok: false, reason: 'link_invalid' };
  }
}

/** What the browser returns from a passkey ceremony; the library checks the inside. */
export const passkeyResponse = z.looseObject({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  type: z.literal('public-key'),
  response: z.record(z.string(), z.unknown()),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
});
const LINK_INVALID = { error: 'link_invalid', message: 'this registration link is invalid, used or expired; ask for a new one' };
const LINK_ATTEMPTS = { error: 'too_many_requests', message: 'too many registration attempts; wait a minute' };

/** The signature permits this session to add one passkey, and nothing else. */
const addingIn = (session: UiSession): AssertionFor => ({ purpose: 'add', binding: challengeBinding(['add', session.id]) });

/** The JSON half of the passkey ceremonies; the pages and /auth/passkey.js call them (same origin only). */
export function registerPasskeyRoutes(app: FastifyInstance, ctx: AuthContext & { links: RegistrationLinks }): void {
  const { db, auth, links } = ctx;
  const failures = new FixedWindows(MINUTE);
  const optionCalls = new FixedWindows(MINUTE);

  const requireOrigin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!sameOrigin(req, auth)) return reply.code(403).send({ error: 'forbidden', message: 'cross-origin request refused' });
  };
  /** The registration of the link, or undefined once the refusal was sent. */
  const findLink = async (req: FastifyRequest, reply: FastifyReply, token: string, now: Date) => {
    const found = await links.find(req, token, now, async () => (await sessionFromCookie(ctx, req, reply, now))?.session.id);
    if (found.ok) return found.registration;
    if (found.reason === 'too_many_attempts') reply.code(429).header('retry-after', '60').send(LINK_ATTEMPTS);
    else reply.code(400).send(LINK_INVALID);
    return undefined;
  };

  /** A browser that has a session confirms it (fresh again); otherwise a new session starts. */
  const signIn = async (req: FastifyRequest, reply: FastifyReply, now: Date) => {
    const current = await sessionFromCookie(ctx, req, reply, now);
    if (current) return markVerified(db, current.session.id, now);
    const { token } = await createSession(db, { userAgent: req.headers['user-agent'], now });
    reply.header('Set-Cookie', sessionCookie(auth, token, SESSION_TTL_MS));
  };

  /** Answers with the options to sign, within the limit that signing in and adding a passkey share. */
  const sendOptions = async (req: FastifyRequest, reply: FastifyReply, now: Date, issue: () => Promise<PublicKeyCredentialRequestOptionsJSON>) => {
    if (optionCalls.add(clientKey(req), now.getTime()) > MAX_ASSERTION_OPTIONS) {
      return reply.code(429).header('retry-after', '60').send({ error: 'too_many_requests', message: 'too many passkey attempts from this address; wait a minute' });
    }
    return { options: await issue() };
  };
  /** Whether `verify` accepted the signature in the body, within the shared limit of failures; false once the refusal was sent. */
  const acceptSignature = async (
    req: FastifyRequest, reply: FastifyReply, now: Date, verify: (response: AuthenticationResponseJSON) => Promise<Passkey | null>,
  ): Promise<boolean> => {
    const key = clientKey(req);
    if (failures.count(key, now.getTime()) >= MAX_FAILURES) {
      reply.code(429).header('retry-after', '60').send({ error: 'too_many_requests', message: 'too many failed passkey attempts from this address; wait a minute' });
      return false;
    }
    const { response } = parse(z.object({ response: passkeyResponse }), req.body);
    if (await verify(response as unknown as AuthenticationResponseJSON)) return true;
    failures.add(key, now.getTime());
    reply.code(400).send({ error: 'passkey_rejected', message: 'the passkey was not accepted; try again' });
    return false;
  };
  const signInAgain = (reply: FastifyReply) => reply.code(401).send({ error: 'unauthorized', message: 'sign in again' });
  /** The live session of the cookie, however old its passkey check is; undefined once the refusal was sent. */
  const requireSession = async (req: FastifyRequest, reply: FastifyReply, now: Date) => {
    const found = await sessionFromCookie(ctx, req, reply, now);
    if (!found) signInAgain(reply);
    return found?.session;
  };

  app.post('/auth/passkey/login/options', { onRequest: requireOrigin }, (req, reply) => {
    const now = new Date();
    return sendOptions(req, reply, now, () => loginOptions(db, auth, now));
  });

  app.post('/auth/passkey/login/verify', { onRequest: requireOrigin, bodyLimit: 16 * 1024 }, async (req, reply) => {
    const now = new Date();
    if (!(await acceptSignature(req, reply, now, (response) => verifyLogin(db, auth, response, now)))) return reply;
    await signIn(req, reply, now);
    return { ok: true };
  });

  // Adding a passkey: a session is not enough, however fresh, or a script in the signed-in page could register a key of
  // its own. The signature gives this session a single-use permission to register one; it does not refresh the session.
  app.post('/auth/passkey/add/options', { onRequest: requireOrigin }, async (req, reply) => {
    const now = new Date();
    const session = await requireSession(req, reply, now);
    if (!session) return reply;
    return sendOptions(req, reply, now, () => assertionOptions(db, auth, addingIn(session), now));
  });

  app.post('/auth/passkey/add/verify', { onRequest: requireOrigin, bodyLimit: 16 * 1024 }, async (req, reply) => {
    const now = new Date();
    const session = await requireSession(req, reply, now);
    if (!session) return reply;
    if (!(await acceptSignature(req, reply, now, (response) => verifyAssertion(db, auth, addingIn(session), response, now)))) return reply;
    try {
      return { token: await createRegistration(db, 'add', now, session.id) };
    } catch (e) {
      // The session, the only row the permission refers to, was signed out since the check above.
      if (isForeignKeyViolation(e)) return signInAgain(reply);
      throw e;
    }
  });

  app.post('/auth/passkey/register/options', { onRequest: requireOrigin }, async (req, reply) => {
    const { token } = parse(z.object({ token: z.string().max(100) }), req.body);
    const now = new Date();
    const reg = await findLink(req, reply, token, now);
    if (!reg) return reply;
    return { options: await registrationOptions(db, auth, reg.id, now) };
  });

  app.post('/auth/passkey/register/verify', { onRequest: requireOrigin, bodyLimit: 64 * 1024 }, async (req, reply) => {
    const body = parse(z.object({ token: z.string().max(100), name: z.string().max(200), response: passkeyResponse }), req.body);
    // The name is checked first, so a bad name does not use up the link.
    const name = cleanPasskeyName(body.name, deviceLabel(req.headers['user-agent'] ?? ''));
    const now = new Date();
    const reg = await findLink(req, reply, body.token, now);
    if (!reg) return reply;
    const passkey = await verifyRegistration(db, auth, { registrationId: reg.id, response: body.response as unknown as RegistrationResponseJSON, name }, now);
    if (!passkey) return reply.code(400).send({ error: 'passkey_rejected', message: 'the passkey could not be registered; try again' });
    // An added passkey confirms the session that asked for it and never starts one, even if it was signed out just now.
    if (reg.sessionId !== null) await markVerified(db, reg.sessionId, now);
    else await signIn(req, reply, now);
    return { ok: true };
  });
}
