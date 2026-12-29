import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { createRegistration } from '../src/auth/passkeys/registrations.js';
import type { Db } from '../src/db/client.js';
import { TEST_PUBLIC_URL } from './helpers.js';
import { SoftAuthenticator } from './soft-authenticator.js';

/** A passkey registered through a registration link, as the owner does it, and the session that registration started. */
export async function registerPasskey(app: FastifyInstance, db: Db, name = 'Laptop'): Promise<{ key: SoftAuthenticator; cookie: string }> {
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers: { origin: TEST_PUBLIC_URL } });
  const token = await createRegistration(db, 'link', new Date());
  const key = new SoftAuthenticator(TEST_PUBLIC_URL);
  const { options } = (await post('/auth/passkey/register/options', { token })).json();
  const res = await post('/auth/passkey/register/verify', { token, name, response: key.register(options) });
  expect(res.statusCode).toBe(200);
  return { key, cookie: String(res.headers['set-cookie']).split(';')[0]! };
}
