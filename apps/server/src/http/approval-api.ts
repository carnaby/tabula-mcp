import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { type AuthContext, requirePerson } from '../auth/authenticate.js';
import { type AssertionFor, assertionOptions, verifyAssertion } from '../auth/passkeys/ceremony.js';
import { passkeyResponse } from '../auth/passkeys/routes.js';
import { challengeBinding } from '../auth/passkeys/store.js';
import { clientKey, FixedWindows } from '../auth/rate-limit.js';
import { approveMessage, assertApprovable, messageSummaryView, normalizeReply, requireMessage } from '../domain/messages.js';
import { parse } from './parse.js';

const MINUTE = 60_000;
/** Approval challenges per address and minute: each one is a database row until it expires. */
const MAX_OPTIONS = 30;
/** Failed signatures per address and minute, as at sign-in. */
const MAX_FAILURES = 10;

const idParams = z.object({ id: z.uuid() });
const optionsBody = z.strictObject({ expected_version: z.number().int().positive(), reply: z.string().optional() });
const approvalBody = optionsBody.extend({ response: passkeyResponse });

/** The signature approves this message at this version with this note, and nothing else. */
const approvalOf = (id: string, expectedVersion: number, note: string | null): AssertionFor => ({
  purpose: 'approve', binding: challengeBinding(['approve', id, expectedVersion, note]),
});

/**
 * The owner's approval of a request. Agents act on it without asking again, so a session is not enough, however fresh:
 * every approval takes its own passkey signature. It neither starts nor refreshes a session. Registered inside the /api
 * plugin, which authenticates and refuses another origin.
 */
export const approvalRoutes: FastifyPluginAsync<{ authCtx: AuthContext }> = async (app, { authCtx }) => {
  const { db, auth } = authCtx;
  const optionCalls = new FixedWindows(MINUTE);
  const failures = new FixedWindows(MINUTE);
  const route = { preHandler: requirePerson, bodyLimit: 128 * 1024 };

  app.post('/messages/:id/approval/options', route, async (req, reply) => {
    const now = new Date();
    if (optionCalls.add(clientKey(req), now.getTime()) > MAX_OPTIONS) {
      return reply.code(429).header('retry-after', '60').send({ error: 'too_many_requests', message: 'too many approval attempts from this address; wait a minute' });
    }
    const { id } = parse(idParams, req.params);
    const b = parse(optionsBody, req.body);
    const message = await requireMessage(db, id);
    assertApprovable(message, b.expected_version);
    return { options: await assertionOptions(db, auth, approvalOf(message.id, b.expected_version, normalizeReply(b.reply)), now) };
  });

  app.post('/messages/:id/approval', route, async (req, reply) => {
    const key = clientKey(req);
    const now = new Date();
    if (failures.count(key, now.getTime()) >= MAX_FAILURES) {
      return reply.code(429).header('retry-after', '60').send({ error: 'too_many_requests', message: 'too many failed approvals from this address; wait a minute' });
    }
    const { id } = parse(idParams, req.params);
    const b = parse(approvalBody, req.body);
    const message = await requireMessage(db, id);
    assertApprovable(message, b.expected_version);
    const note = normalizeReply(b.reply);
    const passkey = await verifyAssertion(
      db, auth, approvalOf(message.id, b.expected_version, note), b.response as unknown as AuthenticationResponseJSON, now,
    );
    if (!passkey) {
      failures.add(key, now.getTime());
      return reply.code(400).send({ error: 'passkey_rejected', message: 'the passkey was not accepted; try again' });
    }
    // The message may have changed since the check above: approveMessage checks it again under its lock.
    return messageSummaryView(await approveMessage(db, message.id, {
      expectedVersion: b.expected_version, reply: note, passkey: { name: passkey.name, credentialId: passkey.credentialId },
    }));
  });
};
