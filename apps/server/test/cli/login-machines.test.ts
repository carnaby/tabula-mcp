import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { oauthClients, oauthConnections, oauthRefreshTokens } from '../../src/db/schema.js';
import { useTestDb } from '../helpers.js';
import { type RunResult, runCli, tempDir } from './harness.js';
import { configOf, env, rewrite, useLoginServer } from './login-flow.js';

const db = useTestDb();
// Its own server: every login registers a client and one server takes at most ten (see useLoginServer). Eight here.
const { server, login, setup } = useLoginServer(db);

/** Live connections whose name starts with `prefix` (the consent page may add "-2" to a name that is taken). */
const live = async (prefix: string) =>
  (await db.select().from(oauthConnections)).filter((c) => c.revokedAt === null && (c.name === prefix || c.name.startsWith(`${prefix}-`)));

/** Sessions of this database that wait for a row lock. */
async function lockWaiters(): Promise<number> {
  const [row] = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
  );
  return row!.n;
}

describe('tabula login names the machine', { timeout: 90_000 }, () => {
  it('connects as tabula-cli-<machine>, saves the name and an id, and a new login ends the previous one of this computer', async () => {
    const { home, repo } = await setup();
    const first = await login(home, repo, 'allow', ['--machine', 'lap']);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain('machine lap (change it with tabula login --machine <name> <url>)');
    const saved = configOf(home);
    expect(saved).toMatchObject({ url: server.url, machine: 'lap', machine_id: expect.stringMatching(/^[0-9a-f]{16}$/) });
    const [lap] = await live('tabula-cli-lap');
    expect(lap).toMatchObject({ name: 'tabula-cli-lap', resource: 'api' });

    // The same machine again: once the new login is saved, only it lives; the id stays.
    const again = await login(home, repo, 'allow', ['--machine', 'lap']);
    expect(again.code, again.stderr).toBe(0);
    const now = await live('tabula-cli-lap');
    expect(now).toHaveLength(1);
    expect(now[0]!.id).not.toBe(lap!.id);
    expect(configOf(home).machine_id).toBe(saved.machine_id);
    expect(configOf(home).oauth.refresh_token).not.toBe(saved.oauth.refresh_token);

    // Another name for this computer: a new id, and the CLI itself ends the login under the old name.
    const renamed = await login(home, repo, 'allow', ['--machine', 'box-1']);
    expect(renamed.code, renamed.stderr).toBe(0);
    expect(configOf(home)).toMatchObject({ machine: 'box-1', machine_id: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(configOf(home).machine_id).not.toBe(saved.machine_id);
    expect(await live('tabula-cli-lap')).toHaveLength(0);
    expect(await live('tabula-cli-box-1')).toHaveLength(1);
    const status = await runCli(['status'], { cwd: repo, env: env(home) });
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout.split('\n')[0]).toBe(`Tabula project demo at ${server.url}, machine box-1`);
  });

  it('a login denied in the browser keeps the previous login alive and config.json as it was', async () => {
    const { home, repo } = await setup();
    expect((await login(home, repo, 'allow', ['--machine', 'lap'])).code).toBe(0);
    const before = configOf(home);
    const denied = await login(home, repo, 'deny', ['--machine', 'lap']);
    expect(denied.code).toBe(1);
    expect(denied.stderr).toMatch(/denied/);
    expect(configOf(home)).toEqual(before);
    expect(await live('tabula-cli-lap')).toHaveLength(1);
    const status = await runCli(['status'], { cwd: repo, env: env(home) });
    expect(status.code, status.stderr).toBe(0);
  });

  it('never sends the previous login to be ended when it was made with another server', async () => {
    const { home, repo } = await setup();
    expect((await login(home, repo, 'allow', ['--machine', 'lap'])).code).toBe(0);
    rewrite(home, (c) => ({ ...c, url: 'http://127.0.0.1:9' }));
    const r = await login(home, repo, 'allow', ['--machine', 'box-1']);
    expect(r.code, r.stderr).toBe(0);
    expect(await live('tabula-cli-lap')).toHaveLength(1);
    expect(await live('tabula-cli-box-1')).toHaveLength(1);
  });

  it('refuses a machine name that breaks the rule or is reserved, before anything is sent', async () => {
    const home = tempDir('tabula-login-');
    for (const name of ['cloud', 'A.B', '-lap', 'a'.repeat(27)]) {
      const r = await runCli(['login', server.url, '--machine', name], { cwd: home, env: env(home) });
      expect(r.code, name).toBe(1);
      expect(r.stderr, name).toMatch(/--machine takes/);
    }
    const eq = await runCli(['login', server.url, '--machine=cloud'], { cwd: home, env: env(home) });
    expect(eq.code).toBe(1);
    expect(eq.stderr).toMatch(/--machine takes/);
    // No client was registered and no connection made.
    expect(await db.select().from(oauthClients)).toHaveLength(0);
    expect(await db.select().from(oauthConnections)).toHaveLength(0);
    const other = await runCli(['status', '--machine', 'lap'], { cwd: home, env: env(home) });
    expect(other.code).toBe(1);
    expect(other.stderr).toMatch(/does not take --machine/);
  });
});

describe('a renewal racing a new login', { timeout: 60_000 }, () => {
  it('never overwrites a login saved while the renewal was under way', async () => {
    const { home, repo } = await setup();
    expect((await login(home, repo)).code).toBe(0);
    rewrite(home, (c) => ({ ...c, oauth: { ...c.oauth, expires_at: 0 } }));
    // The renewal waits on its refresh token row; meanwhile another login replaces config.json.
    let run: Promise<RunResult> | undefined;
    const newer = { client_id: 'newer-client', refresh_token: 'newer-refresh', access_token: 'newer-access', expires_at: Date.now() + 3600_000 };
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT hash FROM oauth_refresh_tokens FOR UPDATE`);
      run = runCli(['status'], { cwd: repo, env: env(home) });
      const giveUp = Date.now() + 20_000;
      while ((await lockWaiters()) < 1) {
        if (Date.now() > giveUp) throw new Error('the refresh never waited on the refresh token row');
        await new Promise((r) => setTimeout(r, 50));
      }
      rewrite(home, (c) => ({ ...c, oauth: newer }));
    });
    const status = await run!;
    expect(status.code, status.stderr).toBe(0);
    // The renewal went through on the server, but config.json keeps the newer login.
    expect((await db.select().from(oauthRefreshTokens)).filter((t) => t.replacedAt !== null)).toHaveLength(1);
    expect(configOf(home).oauth).toEqual(newer);
  });
});
