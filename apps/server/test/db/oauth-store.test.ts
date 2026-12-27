import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  authenticateAccessToken, countClientsWithoutConnection, createClient, createConnection, createPending, findClient, findPending,
  freeConnectionName, insertCode, isConnectionDead, issueTokenPair, listLiveConnections, renameConnection, revokeConnection, takePending,
} from '../../src/auth/oauth/store.js';
import { hashSecret } from '../../src/auth/secrets.js';
import { oauthAccessTokens, oauthCodes, oauthConnections, oauthRefreshTokens } from '../../src/db/schema.js';
import { issueTestAccessToken, useTestDb } from '../helpers.js';

const db = useTestDb();
const CB = 'https://client.example.com/cb';
const app = () => createClient(db, { clientName: 'App', redirectUris: [CB] });
const connect = async (name = 'app', resource: 'mcp' | 'api' = 'mcp') =>
  createConnection(db, { clientId: (await app()).id, name, resource, scope: resource, redirectUri: CB });
const later = (ms: number, from = new Date()) => new Date(from.getTime() + ms);

describe('OAuth store', () => {
  it('finds a client only by a well-formed, existing id', async () => {
    const c = await app();
    expect((await findClient(db, c.id))?.clientName).toBe('App');
    expect(await findClient(db, 'not-a-uuid')).toBeUndefined();
    expect(await findClient(db, '00000000-0000-4000-8000-000000000000')).toBeUndefined();
  });

  it('gives a pending request out once, and never after it expired', async () => {
    const c = await app();
    const input = { clientId: c.id, redirectUri: CB, codeChallenge: 'c'.repeat(43), resource: 'mcp' as const, scope: 'mcp', state: 's' };
    const p = await createPending(db, { ...input, expiresAt: later(60_000) });
    expect((await findPending(db, p.id, new Date()))?.id).toBe(p.id);
    expect((await takePending(db, p.id, new Date()))?.id).toBe(p.id);
    expect(await takePending(db, p.id, new Date())).toBeUndefined();
    const old = await createPending(db, { ...input, expiresAt: later(-1) });
    expect(await findPending(db, old.id, new Date())).toBeUndefined();
    expect(await takePending(db, old.id, new Date())).toBeUndefined();
    expect(await takePending(db, 'nope', new Date())).toBeUndefined();
  });

  it('accepts an access token only for the resource it was issued for', async () => {
    const conn = await connect('claude-code', 'mcp');
    const pair = await issueTokenPair(db, conn, new Date());
    expect(pair.expiresIn).toBe(3600);
    expect(await authenticateAccessToken(db, pair.accessToken, 'mcp', new Date())).toEqual({ ok: true, connectionId: conn.id, name: 'claude-code', scopes: ['mcp'] });
    expect(await authenticateAccessToken(db, pair.accessToken, 'api', new Date())).toEqual({ ok: false });
    expect(await authenticateAccessToken(db, pair.refreshToken, 'mcp', new Date())).toEqual({ ok: false });
    expect(await authenticateAccessToken(db, 'unknown', 'mcp', new Date())).toEqual({ ok: false });
  });

  it('stores the scope on the access token and reports it when the token is used', async () => {
    const conn = await createConnection(db, {
      clientId: (await app()).id, name: 'klara', resource: 'app', scope: 'app inbox:read offline_access', redirectUri: CB,
    });
    const full = await issueTokenPair(db, conn, new Date());
    expect(await authenticateAccessToken(db, full.accessToken, 'app', new Date())).toEqual({
      ok: true, connectionId: conn.id, name: 'klara', scopes: ['app', 'inbox:read', 'offline_access'],
    });
    const narrow = await issueTokenPair(db, conn, new Date(), 'app');
    expect(await authenticateAccessToken(db, narrow.accessToken, 'app', new Date())).toMatchObject({ ok: true, scopes: ['app'] });
    const [row] = await db.select().from(oauthAccessTokens).where(eq(oauthAccessTokens.hash, hashSecret(narrow.accessToken)));
    expect(row!.scope).toBe('app');
  });

  it('refuses an expired token and every token of a revoked connection', async () => {
    const conn = await connect();
    const pair = await issueTokenPair(db, conn, new Date());
    expect((await authenticateAccessToken(db, pair.accessToken, 'mcp', later(3601_000))).ok).toBe(false);
    await revokeConnection(db, conn.id, new Date());
    expect((await authenticateAccessToken(db, pair.accessToken, 'mcp', new Date())).ok).toBe(false);
  });

  it('marks the connection used at most once a minute', async () => {
    const t0 = new Date();
    const { value, connectionId } = await issueTestAccessToken(db, { resource: 'mcp' });
    const usedAt = async () => (await db.select().from(oauthConnections).where(eq(oauthConnections.id, connectionId)))[0]!.lastUsedAt;
    await authenticateAccessToken(db, value, 'mcp', t0);
    expect(await usedAt()).toEqual(t0);
    await authenticateAccessToken(db, value, 'mcp', later(30_000, t0));
    expect(await usedAt()).toEqual(t0);
    await authenticateAccessToken(db, value, 'mcp', later(61_000, t0));
    expect(await usedAt()).toEqual(later(61_000, t0));
  });

  it('revoking a connection also ends its refresh tokens and unused codes', async () => {
    const conn = await connect();
    const now = new Date();
    await issueTokenPair(db, conn, now);
    await insertCode(db, { connectionId: conn.id, redirectUri: CB, codeChallenge: 'c'.repeat(43), resource: 'mcp', scope: 'mcp', now });
    await revokeConnection(db, conn.id, now);
    await expect(revokeConnection(db, 'not-a-uuid', now)).resolves.toBeUndefined();
    const [refresh] = await db.select().from(oauthRefreshTokens).where(eq(oauthRefreshTokens.connectionId, conn.id));
    const [code] = await db.select().from(oauthCodes).where(eq(oauthCodes.connectionId, conn.id));
    expect(refresh!.expiresAt.getTime()).toBeLessThanOrEqual(now.getTime());
    expect(code!.expiresAt.getTime()).toBeLessThanOrEqual(now.getTime());
    expect(await listLiveConnections(db)).toEqual([]);
  });

  it('stores codes and tokens only as hashes', async () => {
    const conn = await connect();
    const now = new Date();
    const code = await insertCode(db, { connectionId: conn.id, redirectUri: CB, codeChallenge: 'c'.repeat(43), resource: 'mcp', scope: 'mcp', now });
    const pair = await issueTokenPair(db, conn, now);
    const dump = JSON.stringify([
      await db.select().from(oauthCodes), await db.select().from(oauthRefreshTokens), await db.select().from(oauthAccessTokens),
    ]);
    for (const secret of [code, pair.accessToken, pair.refreshToken]) expect(dump).not.toContain(secret);
  });

  it('renames a live connection and refuses a taken or invalid name', async () => {
    const a = await connect('one');
    await connect('two');
    expect((await renameConnection(db, a.id, 'uno')).name).toBe('uno');
    await expect(renameConnection(db, a.id, 'two')).rejects.toMatchObject({ code: 'conflict' });
    await expect(renameConnection(db, a.id, 'Bad Name')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(renameConnection(db, 'nope', 'x')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('calls a connection dead only when no code, refresh token or access token of it can still be used', async () => {
    const now = new Date();
    const conn = await connect('dead-or-alive');
    expect(await isConnectionDead(db, conn.id, now)).toBe(true);
    // A code not exchanged yet: the app is connecting right now.
    await insertCode(db, { connectionId: conn.id, redirectUri: CB, codeChallenge: 'c'.repeat(43), resource: 'mcp', scope: 'mcp', now });
    expect(await isConnectionDead(db, conn.id, now)).toBe(false);
    await db.update(oauthCodes).set({ expiresAt: now }).where(eq(oauthCodes.connectionId, conn.id));
    expect(await isConnectionDead(db, conn.id, now)).toBe(true);
    await issueTokenPair(db, conn, now);
    expect(await isConnectionDead(db, conn.id, now)).toBe(false);
    // Only the access token is left.
    await db.update(oauthRefreshTokens).set({ expiresAt: now }).where(eq(oauthRefreshTokens.connectionId, conn.id));
    expect(await isConnectionDead(db, conn.id, now)).toBe(false);
    await db.update(oauthAccessTokens).set({ revokedAt: now }).where(eq(oauthAccessTokens.connectionId, conn.id));
    expect(await isConnectionDead(db, conn.id, now)).toBe(true);
    // A refresh token replaced by a newer one does not count; the newer one does.
    await issueTokenPair(db, conn, now);
    await db.update(oauthAccessTokens).set({ expiresAt: now }).where(eq(oauthAccessTokens.connectionId, conn.id));
    expect(await isConnectionDead(db, conn.id, now)).toBe(false);
    await db.update(oauthRefreshTokens).set({ replacedAt: now }).where(eq(oauthRefreshTokens.connectionId, conn.id));
    expect(await isConnectionDead(db, conn.id, now)).toBe(true);
    expect(await isConnectionDead(db, 'not-a-uuid', now)).toBe(true);
  });

  it('finds the first free variant of a name, within 40 characters and without a dash before the number', async () => {
    expect(await freeConnectionName(db, 'claude-code')).toBe('claude-code-2');
    await connect('claude-code-2');
    const revoked = await connect('claude-code-3');
    await revokeConnection(db, revoked.id, new Date());
    // A revoked connection gives its name up; a live one keeps it.
    expect(await freeConnectionName(db, 'claude-code')).toBe('claude-code-3');
    // LIKE wildcards in the name match only themselves.
    await connect('axb-2');
    expect(await freeConnectionName(db, 'a_b')).toBe('a_b-2');
    const long = `${'x'.repeat(37)}-yy`;
    expect(long).toHaveLength(40);
    expect(await freeConnectionName(db, long)).toBe(`${'x'.repeat(37)}-2`);
    for (let n = 2; n <= 9; n++) await connect(`${'z'.repeat(40 - 2)}-${n}`);
    const next = await freeConnectionName(db, 'z'.repeat(40));
    expect(next).toBe(`${'z'.repeat(37)}-10`);
    expect(next).toHaveLength(40);
  });

  it('returns the name itself when every variant up to -99 is taken', async () => {
    for (let n = 2; n <= 99; n++) await connect(`busy-${n}`);
    expect(await freeConnectionName(db, 'busy')).toBe('busy');
  });

  it('counts the clients nobody approved', async () => {
    await app();
    await connect();
    expect(await countClientsWithoutConnection(db)).toBe(1);
  });
});
