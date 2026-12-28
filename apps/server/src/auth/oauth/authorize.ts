import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Db } from '../../db/client.js';
import { type AuthContext, sameOrigin, sessionFromCookie } from '../authenticate.js';
import { formOf, useFormBody } from '../form.js';
import { connectionNameProblem, suggestConnectionName } from '../names.js';
import { messagePage, sendPage } from '../pages.js';
import { isFresh } from '../sessions.js';
import { type AuthSettings, RESOURCE_SCOPES, type ResourceKind, resourceKindOf } from '../settings.js';
import { renderConsent } from './consent-page.js';
import { isS256Challenge, redirectMatches } from './crypto.js';
import { OFFLINE_ACCESS } from './metadata.js';
import {
  createConnection, createPending, findClient, findLiveConnectionByName, findPending, freeConnectionName, insertCode, isConnectionDead,
  isConnectionNameVariant, isUniqueViolation, isUuid, type OAuthClient, type Pending, PENDING_TTL_MS, revokeConnection, takePending,
} from './store.js';

/*
 * /oauth/authorize (spec §3.2–3.3, Limen §5): the only way to an OAuth token. GET checks the request, sends the owner
 * through a fresh passkey check if needed, stores the request as a single-use pending row and shows the consent page;
 * POST is the decision on that row. Every refusal before the decision is a 400 page, never a redirect: registration is
 * open, so answering to a registered redirect before anyone looked would make Tabula an open redirector.
 */

export const AUTHORIZE_PATH = '/oauth/authorize';
/** RFC 6749 §3.1: no parameter may appear twice. */
const ONCE = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'resource', 'scope', 'state'] as const;

const REFUSED = { title: 'Connection refused', text: 'This connection request cannot be completed: the app is not registered here, or the address it wants to return to is not the one it registered. Start the connection again in the app.' };
const INVALID_TITLE = 'Connection request not valid';
const INVALID_TEXT = 'This connection request asks for something this server does not offer. Start the connection again in the app; if this keeps happening, the app needs an update.';
const EXPIRED_TEXT = 'This request has expired or has already been answered. Start the connection again in the app.';
const BAD_DECISION_TEXT = 'Choose Allow or Deny. Go back and try again.';
const STALE_TEXT = 'Your passkey check is older than 5 minutes. Confirm with your passkey, then decide again.';

type Query = Record<string, unknown>;
type Checked = { client: OAuthClient; redirectUri: string; codeChallenge: string; resource: ResourceKind; scope: string; state: string | null };
type Check = { ok: true; request: Checked } | { ok: false; title: string; text: string };

/** The parameter; undefined when absent, null when repeated (Fastify turns a repeated key into an array). */
function param(query: Query, name: string): string | undefined | null {
  const value = query[name];
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

/** A loopback URI can match textually with a port no URL has (`:99999`); such a URI is no address to send anyone to. */
function parses(uri: string): boolean {
  try {
    new URL(uri);
    return true;
  } catch {
    return false;
  }
}

/** `uri` plus parameters, its own query kept byte for byte (registered redirect URIs carry no fragment). */
function withParams(uri: string, params: Record<string, string | null>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== null) query.set(key, value);
  return `${uri}${uri.includes('?') ? '&' : '?'}${query.toString()}`;
}

/**
 * The granted scope for a resource, or null when the request asks for anything else. The resource's own scope is
 * always granted (absent means just that); on top of it what the resource offers (inbox:read for /app-api) and
 * offline_access, in this order.
 */
function grantedScope(raw: string | undefined, kind: ResourceKind): string | null {
  const asked = new Set((raw ?? '').split(' ').filter(Boolean));
  const extra = RESOURCE_SCOPES[kind];
  for (const s of asked) if (s !== kind && s !== OFFLINE_ACCESS && !extra.includes(s)) return null;
  return [kind, ...extra.filter((s) => asked.has(s)), ...(asked.has(OFFLINE_ACCESS) ? [OFFLINE_ACCESS] : [])].join(' ');
}

async function check(db: Db, auth: AuthSettings, query: Query): Promise<Check> {
  const clientId = param(query, 'client_id');
  const redirectUri = param(query, 'redirect_uri');
  const client = typeof clientId === 'string' ? await findClient(db, clientId) : undefined;
  if (!client || typeof redirectUri !== 'string' || !client.redirectUris.some((r) => redirectMatches(r, redirectUri)) || !parses(redirectUri)) {
    return { ok: false, ...REFUSED };
  }
  const fail = (error: string): Check => ({ ok: false, title: INVALID_TITLE, text: `${INVALID_TEXT} (${error})` });
  if (ONCE.some((name) => param(query, name) === null)) return fail('invalid_request');
  if (param(query, 'response_type') !== 'code') return fail('unsupported_response_type');
  const codeChallenge = param(query, 'code_challenge');
  if (typeof codeChallenge !== 'string' || param(query, 'code_challenge_method') !== 'S256' || !isS256Challenge(codeChallenge)) return fail('invalid_request');
  const rawResource = param(query, 'resource');
  // RFC 8707: a missing resource means /mcp, the main resource.
  const resource = rawResource === undefined ? 'mcp' : resourceKindOf(auth, rawResource ?? '');
  if (resource === null) return fail('invalid_target');
  const scope = grantedScope(param(query, 'scope') ?? undefined, resource);
  if (scope === null) return fail('invalid_scope');
  return { ok: true, request: { client, redirectUri, codeChallenge, resource, scope, state: param(query, 'state') ?? null } };
}

/** The authorize URL of a stored request: the way back through a fresh passkey check. */
function authorizeUrl(auth: AuthSettings, p: Pending): string {
  const q = new URLSearchParams({
    response_type: 'code', client_id: p.clientId, redirect_uri: p.redirectUri, code_challenge: p.codeChallenge, code_challenge_method: 'S256',
    resource: auth.resources[p.resource], scope: p.scope,
  });
  if (p.state !== null) q.set('state', p.state);
  return `${AUTHORIZE_PATH}?${q.toString()}`;
}

class NameTaken extends Error {}

/** How the name the page shows is held: free, by a dead connection, by one in use (with or without a free variant). */
type Holding = 'free' | 'dead' | 'live' | 'full';

/** Why Allow did not go through when the name was taken, worded for the page shown next. */
function nameTakenText(name: string, holding: Holding): string {
  if (holding === 'live') return `A connection named "${name}" is in use. The field now proposes a free name; you can also type another one.`;
  if (holding === 'dead') return `A connection named "${name}" exists already, but nothing uses it any more: Allow with the box ticked replaces it, or choose another name.`;
  if (holding === 'full') return `A connection named "${name}" exists already. Choose another name.`;
  return `The name "${name}" is free again. Allow to use it.`;
}
const raceText = (name: string): string => `A connection named "${name}" was created meanwhile. Check the name below and decide again.`;
const mismatchText = (boxed: string, suggested: string): string =>
  `You ticked Replace “${boxed}” instead and changed the name too. Untick the box to use the name you typed, or put back “${suggested}” to replace “${boxed}”.`;

export async function registerAuthorize(app: FastifyInstance, ctx: AuthContext & { auth: AuthSettings }): Promise<void> {
  const { db, auth } = ctx;
  const base = (p: Pending, client: OAuthClient | undefined, now: Date) => ({
    pendingId: p.id, clientName: client?.clientName ?? null, redirectUri: p.redirectUri, resource: p.resource, scope: p.scope, now,
  });
  /**
   * The name part of the page for a proposed name (spec §2). A taken name is offered ticked only when the connection
   * holding it is dead (its app lost the tokens); one still in use, typically the same app on another machine, keeps
   * working unless the owner ticks the offer: the field gets a free variant of the name.
   */
  const nameView = async (proposed: string, now: Date) => {
    const occupant = await findLiveConnectionByName(db, proposed);
    if (!occupant) return { holding: 'free' as Holding, name: proposed, replace: false };
    const held = { id: occupant.id, name: proposed, lastUsedAt: occupant.lastUsedAt };
    if (await isConnectionDead(db, occupant.id, now)) return { holding: 'dead' as Holding, name: proposed, occupied: held, replace: true };
    const free = await freeConnectionName(db, proposed);
    // Every variant is taken: the owner types a name or ticks Replace.
    if (free === proposed) return { holding: 'full' as Holding, name: proposed, occupied: held, replace: false };
    return { holding: 'live' as Holding, name: free, occupied: { ...held, suggested: free }, replace: false };
  };
  /** The page for `name`, as a first view would show it; `error` is worded for what is shown. */
  const consent = async (p: Pending, client: OAuthClient | undefined, name: string, now: Date, error: ((holding: Holding) => string) | null) => {
    const { holding, ...v } = await nameView(name, now);
    return renderConsent({ ...base(p, client, now), ...v, error: error ? error(holding) : null });
  };
  const redirect = (reply: FastifyReply, location: string) => reply.header('cache-control', 'no-store').redirect(location, 302);
  const expired = (reply: FastifyReply) => sendPage(reply, 400, messagePage('Request expired', EXPIRED_TEXT));

  app.get(AUTHORIZE_PATH, async (req, reply) => {
    const checked = await check(db, auth, (req.query ?? {}) as Query);
    if (!checked.ok) return sendPage(reply, 400, messagePage(checked.title, checked.text));
    const now = new Date();
    const found = await sessionFromCookie(ctx, req, reply, now);
    if (!found || !isFresh(found.session, now)) {
      return redirect(reply, `/signin?next=${encodeURIComponent(req.url)}&reason=${found ? 'fresh' : 'signin'}`);
    }
    const r = checked.request;
    const pending = await createPending(db, {
      clientId: r.client.id, redirectUri: r.redirectUri, codeChallenge: r.codeChallenge, resource: r.resource, scope: r.scope, state: r.state,
      expiresAt: new Date(now.getTime() + PENDING_TTL_MS),
    });
    const proposed = suggestConnectionName(r.client.clientName, r.redirectUri);
    return sendPage(reply, 200, await consent(pending, r.client, proposed, now, null));
  });

  await app.register(async (forms) => {
    useFormBody(forms);
    forms.post(AUTHORIZE_PATH, { bodyLimit: 8 * 1024 }, async (req, reply) => {
      if (!sameOrigin(req, auth)) return sendPage(reply, 403, messagePage('Refused', 'The decision must be sent from the Tabula consent page.'));
      const now = new Date();
      const found = await sessionFromCookie(ctx, req, reply, now);
      if (!found) return sendPage(reply, 401, messagePage('Signed out', 'Sign in again, then start the connection again in the app.'));
      const form = formOf(req);
      if (!form || form.repeated) return sendPage(reply, 400, messagePage('Refused', BAD_DECISION_TEXT));
      const decision = form.get('decision');
      if (decision !== 'allow' && decision !== 'deny') return sendPage(reply, 400, messagePage('Refused', BAD_DECISION_TEXT));
      const pending = await findPending(db, form.get('pending') ?? '', now);
      if (!pending) return expired(reply);
      // Checked before the request is taken, so the owner can confirm and decide again.
      if (!isFresh(found.session, now)) {
        const href = `/signin?next=${encodeURIComponent(authorizeUrl(auth, pending))}&reason=fresh`;
        return sendPage(reply, 403, messagePage('Confirm it is you', STALE_TEXT, { href, label: 'Confirm with passkey' }));
      }
      if (decision === 'deny') {
        const taken = await takePending(db, pending.id, now);
        if (!taken) return expired(reply);
        return redirect(reply, withParams(taken.redirectUri, { error: 'access_denied', state: taken.state, iss: auth.issuer }));
      }
      const typed = (form.get('name') ?? '').trim();
      const boxed = form.get('replace') ?? '';
      const suggested = form.get('suggested') ?? '';
      // Untrusted like every field: it only ever narrows what a ticked box replaces.
      const occupant = form.get('occupant') ?? '';
      const client = await findClient(db, pending.clientId);
      // The box ticked was the offer to replace the occupant instead of taking the variant proposed for its name.
      const offered = boxed !== '' && isConnectionNameVariant(suggested, boxed);
      if (offered && typed !== '' && typed !== suggested && typed !== boxed) {
        const held = await findLiveConnectionByName(db, boxed);
        // Ticked again only for the connection the owner saw: one that took the name meanwhile was never decided about.
        const page = held
          ? renderConsent({
            ...base(pending, client, now), name: typed, occupied: { id: held.id, name: boxed, lastUsedAt: held.lastUsedAt, suggested }, replace: held.id === occupant,
            error: mismatchText(boxed, suggested),
          })
          : await consent(pending, client, typed, now, () => mismatchText(boxed, suggested));
        return sendPage(reply, 400, page);
      }
      // The offer, ticked with the proposal left as it was: the new connection takes the name and the occupant ends.
      const takeOver = offered && (await findLiveConnectionByName(db, boxed)) !== undefined;
      const name = takeOver ? boxed : typed;
      // The box names the connection it replaces; a box ticked for another name than the one sent replaces nothing.
      const replace = takeOver || boxed === name;
      const problem = connectionNameProblem(name);
      if (problem) return sendPage(reply, 400, await consent(pending, client, name, now, () => problem));
      let location: string | undefined;
      try {
        location = await db.transaction(async (tx) => {
          const taken = await takePending(tx, pending.id, now);
          if (!taken) return undefined;
          const twin = await findLiveConnectionByName(tx, name);
          // Replaced is only the connection the page showed: a twin created meanwhile (another consent page, another
          // machine) is no connection the owner decided about.
          if (twin && !(replace && isUuid(occupant) && twin.id === occupant)) throw new NameTaken();
          if (twin) await revokeConnection(tx, twin.id, now);
          const connection = await createConnection(tx, { clientId: taken.clientId, name, resource: taken.resource, scope: taken.scope, redirectUri: taken.redirectUri });
          const code = await insertCode(tx, {
            connectionId: connection.id, redirectUri: taken.redirectUri, codeChallenge: taken.codeChallenge, resource: taken.resource, scope: taken.scope, now,
          });
          return withParams(taken.redirectUri, { code, state: taken.state, iss: auth.issuer });
        });
      } catch (e) {
        // The transaction rolled back: the request is open again and the page asks for a decision on the name.
        if (e instanceof NameTaken || isUniqueViolation(e)) {
          return sendPage(reply, 400, await consent(pending, client, name, now, (holding) => (replace ? raceText(name) : nameTakenText(name, holding))));
        }
        throw e;
      }
      if (location === undefined) return expired(reply);
      return redirect(reply, location);
    });
  });
}
