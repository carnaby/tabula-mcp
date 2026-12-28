import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { projectFileRevisions, projectFiles } from '../../src/db/schema.js';
import { agentWriteFile } from '../../src/agent/operations.js';
import { getFile, listFiles, putFile } from '../../src/domain/files.js';
import { getSyncConfig } from '../../src/domain/sync-config.js';
import { cliConfig, seedProject, TEST_TOKEN, useTestDb, useTestTokens } from '../helpers.js';
import { CLI, git, makeRepo, readText, runCli, startProxy, tempDir, useServer, writeFile } from './harness.js';

type Conflict = { local: string; server: string; token: string; machine: string; version: number; at: string; by: string };
const { conflictText, machineFromHostname } = (await import(pathToFileURL(CLI).href)) as {
  conflictText(c: Conflict): string;
  machineFromHostname(host: string): string;
};

const db = useTestDb();
useTestTokens(db);
const server = useServer(db);
let home: string;
// Logged in with OAuth to the server the CLI is pointed at: a saved login is used only for the URL it was made with.
const env = (url = server.url) => {
  writeFile(home, 'config.json', JSON.stringify(cliConfig(url)));
  return { TABULA_HOME: home, TABULA_URL: url };
};
// Not logged in: no saved login (an earlier env() wrote one) and nothing in the environment.
const noCreds = () => {
  rmSync(join(home, 'config.json'), { force: true });
  return { TABULA_HOME: home, TABULA_URL: undefined };
};
const cfg = { project: 'demo', sync: ['docs/**'], state: ['docs/handoff/*.md'] };
const serverPaths = async (project = 'demo') => (await listFiles(db, project)).map((f) => f.path);

beforeEach(async () => {
  await seedProject(db, 'demo');
  home = tempDir('tabula-home-');
});

describe('tabula push and pull', { timeout: 60_000 }, () => {
  it('restores pushed files byte for byte in a fresh clone (BOM, CRLF, spaces, diacritics, run from a subfolder)', async () => {
    const root = tempDir('tabula-a-');
    const a = makeRepo(join(root, 'a'), cfg, {
      'docs/handoff/state.md': '# State\nNext: CLI\n',
      'docs/plány/stav s medzerou.md': Buffer.from(`${String.fromCharCode(0xfeff)}# Plán\r\nčítaj\r\n`, 'utf8'),
    });
    const push = await runCli(['push'], { cwd: join(a, 'docs'), env: env() });
    expect(push.code, push.stderr).toBe(0);
    expect(await serverPaths()).toEqual(['docs/handoff/state.md', 'docs/plány/stav s medzerou.md']);
    expect((await listFiles(db, 'demo')).find((f) => f.path === 'docs/handoff/state.md')?.isState).toBe(true);
    expect((await runCli(['status'], { cwd: a, env: env() })).stdout).toMatch(/everything in sync \(2 files\)/);

    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    const pull = await runCli(['pull'], { cwd: b, env: env() });
    expect(pull.code, pull.stderr).toBe(0);
    for (const p of ['docs/handoff/state.md', 'docs/plány/stav s medzerou.md']) {
      expect(readFileSync(join(b, ...p.split('/')))).toEqual(readFileSync(join(a, ...p.split('/'))));
    }
    expect((await runCli(['status'], { cwd: b, env: env() })).stdout).toMatch(/everything in sync/);
  });

  it('never uploads tracked files, even when a sync pattern matches them', async () => {
    const a = makeRepo(tempDir('tabula-t-'), { project: 'demo', sync: ['notes/**'] }, {
      'notes/tracked.md': 'tracked', 'notes/untracked.md': 'untracked',
    });
    git(a, 'add', 'notes/tracked.md');
    git(a, 'commit', '-q', '-m', 'track one');
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    expect(await serverPaths()).toEqual(['notes/untracked.md']);
  });

  it('updates unchanged copies, reports conflicts with exit code 2, and --force resolves them', async () => {
    const root = tempDir('tabula-c-');
    const a = makeRepo(join(root, 'a'), cfg, { 'docs/plan.md': 'v1\n' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(0);

    writeFile(a, 'docs/plan.md', 'v2\n');
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(0);
    expect(readText(b, 'docs/plan.md')).toBe('v2\n');

    writeFile(a, 'docs/plan.md', 'from A\n');
    writeFile(b, 'docs/plan.md', 'from B\n');
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const pushB = await runCli(['push'], { cwd: b, env: env() });
    expect(pushB.code).toBe(2);
    expect(pushB.stderr).toMatch(/conflict docs\/plan\.md/);
    expect((await getFile(db, 'demo', 'docs/plan.md')).content).toBe('from A\n');
    // pull puts both versions in the file; push refuses it until they are merged by hand.
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(2);
    expect(readText(b, 'docs/plan.md')).toMatch(/^<<<<<<< tabula-conflict [0-9a-f]{16} [^]*from B\n=======\nfrom A\n>>>>>>> /);
    expect((await runCli(['status'], { cwd: b, env: env() })).code).toBe(2);
    expect((await runCli(['push', '--force'], { cwd: b, env: env() })).code).toBe(2);
    expect((await getFile(db, 'demo', 'docs/plan.md')).content).toBe('from A\n');

    writeFile(b, 'docs/plan.md', 'from B\n');
    expect((await runCli(['push'], { cwd: b, env: env() })).code).toBe(0);
    expect((await getFile(db, 'demo', 'docs/plan.md')).content).toBe('from B\n');

    writeFile(a, 'docs/plan.md', 'A again\n');
    expect((await runCli(['pull'], { cwd: a, env: env() })).code).toBe(2);
    expect((await runCli(['pull', '--force'], { cwd: a, env: env() })).code).toBe(0);
    expect(readText(a, 'docs/plan.md')).toBe('from B\n');
  });

  it('skips binary, oversized and non-UTF-8 files and refuses .env files, with warnings', async () => {
    const a = makeRepo(tempDir('tabula-s-'), { project: 'demo', sync: ['docs/**', '.env', 'config/**'] }, {
      'docs/ok.md': 'fine',
      'docs/image.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      'docs/huge.md': 'x'.repeat(1_048_577),
      'docs/latin1.md': Buffer.from([0x63, 0x61, 0x66, 0xe9]),
      '.env': 'TOKEN=secret',
      'config/.env.local': 'TOKEN=secret',
    });
    const r = await runCli(['push'], { cwd: a, env: env() });
    expect(r.code).toBe(0);
    expect(await serverPaths()).toEqual(['docs/ok.md']);
    expect(r.stderr).toMatch(/skip docs\/image\.png: binary/);
    expect(r.stderr).toMatch(/skip docs\/huge\.md: larger than 1 MiB/);
    expect(r.stderr).toMatch(/skip docs\/latin1\.md: not valid UTF-8/);
    expect(r.stderr).toMatch(/skip \.env: \.env files are never synced/);
    expect(r.stderr).toMatch(/skip config\/\.env\.local: \.env files are never synced/);
  });

  it('skips local paths Tabula would refuse (control characters, over 512 characters) with a warning, not a failure', async () => {
    const long = `docs/${'a'.repeat(254)}/${'b'.repeat(251)}.md`;
    const tab = `docs/tab${String.fromCharCode(9)}name.md`;
    const files: Record<string, string> = { 'docs/ok.md': 'fine', [long]: 'long' };
    if (process.platform !== 'win32') files[tab] = 'tab'; // Windows file names cannot hold control characters
    const a = makeRepo(tempDir('tabula-o-'), cfg, files);
    git(a, 'config', 'core.longpaths', 'true'); // Git for Windows lists paths over 260 characters only with this
    const r = await runCli(['push'], { cwd: a, env: env() });
    expect(r.code, r.stderr).toBe(0);
    expect(await serverPaths()).toEqual(['docs/ok.md']);
    const reason = 'path not accepted by Tabula (control characters or over 512 characters)';
    expect(r.stderr).toContain(`skip ${long}: ${reason}`);
    if (process.platform !== 'win32') expect(r.stderr).toContain(`skip ${tab}: ${reason}`);
  });

  it('never writes a server path that is unsafe on disk (.GIT/hooks, the 8.3 name GIT~1, control characters)', async () => {
    // "**" matches every path, so the safety check (not the sync filter) is what keeps these off the disk.
    const a = makeRepo(tempDir('tabula-u-'), { project: 'demo', sync: ['**'] });
    const hook = '.GIT/hooks/post-checkout';
    const shortName = 'GIT~1/hooks/post-checkout'; // on Windows, the 8.3 short name of .git
    const tab = `docs/tab${String.fromCharCode(9)}name.md`;
    const script = '#!/bin/sh\necho owned\n';
    // The server refuses such paths itself, so they can only come from a damaged or older database.
    const put = await fetch(`${server.url}/api/projects/demo/files`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ path: hook, content: script, base_sha256: null }),
    });
    expect(put.status).toBe(400);
    const putShort = await fetch(`${server.url}/api/projects/demo/files`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ path: shortName, content: script, base_sha256: null }),
    });
    expect(putShort.status).toBe(400);
    const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
    await db.insert(projectFiles).values([hook, shortName, tab].map((path) => ({
      projectId: 'demo', path, content: script, sha256: sha(script), size: Buffer.byteLength(script), updatedBy: 'test',
    })));
    await putFile(db, 'demo', { path: 'docs/ok.md', content: 'ok', baseSha256: null }, 'test');

    const pull = await runCli(['pull'], { cwd: a, env: env() });
    expect(pull.code, pull.stderr).toBe(0);
    expect(pull.stderr).toContain(`skip ${hook}: unsafe path on the server, ignored`);
    expect(pull.stderr).toContain(`skip ${shortName}: unsafe path on the server, ignored`);
    expect(pull.stderr).toContain(`skip ${tab}: unsafe path on the server, ignored`);
    expect(readText(a, 'docs/ok.md')).toBe('ok');
    expect(existsSync(join(a, '.git', 'hooks', 'post-checkout'))).toBe(false);
    expect(existsSync(join(a, '.GIT', 'hooks', 'post-checkout'))).toBe(false);
    expect(existsSync(join(a, 'GIT~1', 'hooks', 'post-checkout'))).toBe(false);
    expect(existsSync(join(a, ...tab.split('/')))).toBe(false);
  });

  it('refuses to write through a directory link into .git or out of the repository', async () => {
    const root = tempDir('tabula-j-');
    const a = makeRepo(join(root, 'a'), cfg, { 'docs/keep.md': 'keep' });
    const outside = join(root, 'outside');
    mkdirSync(outside);
    // Junctions need no privileges on Windows; elsewhere the type is ignored and a directory symlink is made.
    symlinkSync(join(a, '.git'), join(a, 'docs', 'gitlink'), 'junction');
    symlinkSync(outside, join(a, 'docs', 'outlink'), 'junction');
    for (const path of ['docs/gitlink/hooks/post-checkout', 'docs/outlink/x.md', 'docs/ok.md']) {
      await putFile(db, 'demo', { path, content: '#!/bin/sh\n', baseSha256: null }, 'test');
    }
    const pull = await runCli(['pull'], { cwd: a, env: env() });
    expect(pull.code, pull.stderr).toBe(0);
    expect(pull.stderr).toMatch(/skip docs\/gitlink\/hooks\/post-checkout: .*inside the git directory/);
    expect(pull.stderr).toMatch(/skip docs\/outlink\/x\.md: .*outside the repository/);
    expect(readText(a, 'docs/ok.md')).toBe('#!/bin/sh\n');
    expect(existsSync(join(a, '.git', 'hooks', 'post-checkout'))).toBe(false);
    expect(existsSync(join(outside, 'x.md'))).toBe(false);
  });

  it('pulls only server files that match this clone\'s sync patterns', async () => {
    const a = makeRepo(tempDir('tabula-m-'), cfg);
    await putFile(db, 'demo', { path: '.vscode/tasks.json', content: '{"tasks":[]}', baseSha256: null }, 'test');
    await putFile(db, 'demo', { path: 'docs/ok.md', content: 'ok', baseSha256: null }, 'test');
    const pull = await runCli(['pull'], { cwd: a, env: env() });
    expect(pull.code, pull.stderr).toBe(0);
    expect(readText(a, 'docs/ok.md')).toBe('ok');
    expect(existsSync(join(a, '.vscode', 'tasks.json'))).toBe(false);
    expect(pull.stderr).not.toMatch(/tasks\.json/);
    const st = await runCli(['status'], { cwd: a, env: env() });
    expect(st.stdout).toMatch(/not matched\s+\.vscode\/tasks\.json \(on server, not matched by sync\)/);
  });

  it('status names the machine: the one saved at login, else one made of the hostname', async () => {
    const a = makeRepo(tempDir('tabula-n-'), cfg);
    const firstLine = async (machine?: unknown) => {
      writeFile(home, 'config.json', JSON.stringify({ ...cliConfig(server.url), ...(machine !== undefined && { machine }) }));
      const st = await runCli(['status'], { cwd: a, env: { TABULA_HOME: home, TABULA_URL: server.url } });
      expect(st.code, st.stderr).toBe(0);
      return st.stdout.split('\n')[0];
    };
    expect(await firstLine('box-1')).toBe(`Tabula project demo at ${server.url}, machine box-1`);
    // A login from 2.1 has no name, and a name edited by hand that breaks the rule counts as none.
    const fromHost = `Tabula project demo at ${server.url}, machine ${machineFromHostname(hostname())}`;
    expect(await firstLine()).toBe(fromHost);
    expect(await firstLine('cloud')).toBe(fromHost);
    expect(await firstLine('Not A Name')).toBe(fromHost);
  });

  it('gives each worktree its own project (the folder name) and its own sync state', async () => {
    await seedProject(db, 'core');
    await seedProject(db, 'core-station');
    const root = tempDir('tabula-w-');
    const core = makeRepo(join(root, 'core'), { sync: ['docs/**'] }, { 'docs/handoff/state.md': 'core state' });
    const station = join(root, 'core-station');
    git(core, 'worktree', 'add', '-q', '-b', 'station', station);
    writeFile(station, 'docs/handoff/state.md', 'station state');
    expect((await runCli(['push'], { cwd: core, env: env() })).code).toBe(0);
    expect((await runCli(['push'], { cwd: station, env: env() })).code).toBe(0);
    expect((await getFile(db, 'core', 'docs/handoff/state.md')).content).toBe('core state');
    expect((await getFile(db, 'core-station', 'docs/handoff/state.md')).content).toBe('station state');
    expect((await listFiles(db, 'core'))[0]!.isState).toBe(true); // default state patterns
    const mainState = JSON.parse(readFileSync(join(core, '.git', 'tabula-sync.json'), 'utf8'));
    const wtState = JSON.parse(readFileSync(join(core, '.git', 'worktrees', 'core-station', 'tabula-sync.json'), 'utf8'));
    expect([mainState.project, wtState.project]).toEqual(['core', 'core-station']);
    expect(git(core, 'status', '--porcelain')).toBe('');
  });
});

describe('tabula pull and push: failures, case collisions and what --force leaves alone', { timeout: 60_000 }, () => {
  it('keeps pulling when one file cannot be written, exits 1 and leaves no temporary file in .git', async () => {
    const a = makeRepo(tempDir('tabula-f-'), cfg);
    for (const path of ['docs/a.md', 'docs/blocked.md', 'docs/z.md']) {
      await putFile(db, 'demo', { path, content: `${path}\n`, baseSha256: null }, 'test');
    }
    mkdirSync(join(a, 'docs', 'blocked.md', 'inner'), { recursive: true }); // a folder where the server has a file
    const pull = await runCli(['pull'], { cwd: a, env: env() });
    expect(pull.code).toBe(1);
    expect(pull.stderr).toMatch(/^failed docs\/blocked\.md: a folder of that name is in the way$/m);
    expect(pull.stderr).not.toMatch(/unexpected error/);
    expect(pull.stdout).toMatch(/2 pulled, 0 conflicts, 1 failed/);
    expect(readText(a, 'docs/a.md')).toBe('docs/a.md\n');
    expect(readText(a, 'docs/z.md')).toBe('docs/z.md\n');
    expect(readdirSync(join(a, '.git')).filter((n) => n.startsWith('tabula-pull-'))).toEqual([]);
    const saved = JSON.parse(readFileSync(join(a, '.git', 'tabula-sync.json'), 'utf8'));
    expect(Object.keys(saved.files).sort()).toEqual(['docs/a.md', 'docs/z.md']);
  });

  it('stops after the first download when the server goes away, instead of waiting once per file', async () => {
    const a = makeRepo(tempDir('tabula-g-'), cfg);
    for (const path of ['docs/a.md', 'docs/b.md', 'docs/c.md']) {
      await putFile(db, 'demo', { path, content: path, baseSha256: null }, 'test');
    }
    const gone = await startProxy(server.url, (url) => (url.includes('/files/content') ? 'drop' : 0));
    try {
      const pull = await runCli(['pull'], { cwd: a, env: env(gone.url) });
      expect(pull.code).toBe(1);
      expect(pull.stderr).toMatch(/^failed docs\/a\.md: cannot reach .*; stopped, 3 files not pulled$/m);
      expect(pull.stderr).not.toMatch(/docs\/b\.md/);
      expect(pull.stdout).toMatch(/0 pulled, 0 conflicts, 3 failed/);
    } finally {
      gone.close();
    }
  });

  it('stops with one line when the token is rejected part way through a pull', async () => {
    const a = makeRepo(tempDir('tabula-q-'), cfg);
    for (const path of ['docs/a.md', 'docs/b.md', 'docs/c.md']) {
      await putFile(db, 'demo', { path, content: path, baseSha256: null }, 'test');
    }
    const revoked = await startProxy(server.url, (url) => (url.includes('/files/content') ? { status: 401 } : 0));
    try {
      const pull = await runCli(['pull'], { cwd: a, env: env(revoked.url) });
      expect(pull.code).toBe(1);
      expect(pull.stderr.trim().split('\n')).toEqual([
        'failed docs/a.md: the Tabula login expired or was revoked; run tabula login <url> again; stopped, 3 files not pulled',
      ]);
      expect(pull.stdout).toMatch(/0 pulled, 0 conflicts, 3 failed/);
    } finally {
      revoked.close();
    }
  });

  it('skips paths that differ only in letter case, on the server or against a local file, in pull and push', async () => {
    const a = makeRepo(tempDir('tabula-k-'), cfg, { 'docs/Notes.md': 'local notes\n' });
    for (const path of ['docs/Plan.md', 'docs/plan.md', 'docs/notes.md', 'docs/ok.md']) {
      await putFile(db, 'demo', { path, content: `server ${path}\n`, baseSha256: null }, 'test');
    }
    for (const args of [['pull'], ['pull', '--force']]) {
      const pull = await runCli(args, { cwd: a, env: env() });
      expect(pull.code, pull.stderr).toBe(0);
      expect(pull.stderr).toMatch(/^skip docs\/Plan\.md: differs only in letter case from docs\/plan\.md/m);
      expect(pull.stderr).toMatch(/^skip docs\/plan\.md: differs only in letter case from docs\/Plan\.md/m);
      expect(pull.stderr).toMatch(/^skip docs\/notes\.md: differs only in letter case from docs\/Notes\.md/m);
    }
    expect(readText(a, 'docs/ok.md')).toBe('server docs/ok.md\n');
    expect(readText(a, 'docs/Notes.md')).toBe('local notes\n');
    expect(readdirSync(join(a, 'docs')).sort()).toEqual(['Notes.md', 'ok.md']);

    const push = await runCli(['push', '--force'], { cwd: a, env: env() });
    expect(push.code, push.stderr).toBe(0);
    expect(push.stderr).toMatch(/^skip docs\/Notes\.md: differs only in letter case from docs\/notes\.md/m);
    expect(push.stderr).toMatch(/^skip docs\/notes\.md: differs only in letter case from docs\/Notes\.md/m);
    expect((await serverPaths()).sort()).toEqual(['docs/Plan.md', 'docs/notes.md', 'docs/ok.md', 'docs/plan.md']);
    expect((await getFile(db, 'demo', 'docs/notes.md')).content).toBe('server docs/notes.md\n');
  });

  it('warns before uploading more than 100 new files, and still uploads them', async () => {
    const files = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`docs/many/f${i}.md`, `f${i}`]));
    const a = makeRepo(tempDir('tabula-b-'), cfg, files);
    const push = await runCli(['push'], { cwd: a, env: env() });
    expect(push.code, push.stderr).toBe(0);
    expect(push.stderr).toMatch(/^warning: about to upload 101 new files to Tabula project demo/m);
    expect(await serverPaths()).toHaveLength(101);
    writeFile(a, 'docs/many/f101.md', 'one more');
    const again = await runCli(['push'], { cwd: a, env: env() });
    expect(again.code).toBe(0);
    expect(again.stderr).not.toMatch(/about to upload/);
  });

  it('--force overwrites only conflicts, and deletions on either side never propagate', async () => {
    const root = tempDir('tabula-d-');
    const a = makeRepo(join(root, 'a'), cfg, { 'docs/plan.md': 'v1\n', 'docs/notes.md': 'n1\n' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(0);

    // Newer on the server: push --force must not replace it with this clone's older copy.
    writeFile(a, 'docs/plan.md', 'v2\n');
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const forcedPush = await runCli(['push', '--force'], { cwd: b, env: env() });
    expect(forcedPush.code, forcedPush.stderr).toBe(0);
    expect((await getFile(db, 'demo', 'docs/plan.md')).content).toBe('v2\n');
    expect(readText(b, 'docs/plan.md')).toBe('v1\n');

    // A local edit of a file the server has not changed: pull --force keeps it (and still takes plan.md v2).
    writeFile(b, 'docs/notes.md', 'n2 local\n');
    const forcedPull = await runCli(['pull', '--force'], { cwd: b, env: env() });
    expect(forcedPull.code, forcedPull.stderr).toBe(0);
    expect(readText(b, 'docs/notes.md')).toBe('n2 local\n');
    expect(readText(b, 'docs/plan.md')).toBe('v2\n');

    // Deleted on the server: pull keeps the local file.
    expect((await runCli(['rm', 'docs/plan.md'], { cwd: a, env: env() })).code).toBe(0);
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(0);
    expect(readText(b, 'docs/plan.md')).toBe('v2\n');

    // Deleted locally: push keeps the server copy.
    rmSync(join(a, 'docs', 'notes.md'));
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    expect((await getFile(db, 'demo', 'docs/notes.md')).content).toBe('n1\n');
  });
});

describe('tabula and the agents that write over MCP', { timeout: 60_000 }, () => {
  const agent = { db, agentLabel: 'claude-ai' };

  it('sends the sync and state patterns on every push, the default state included', async () => {
    const a = makeRepo(tempDir('tabula-s-'), cfg, { 'docs/a.md': 'a' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    expect(await getSyncConfig(db, 'demo')).toMatchObject({ sync: cfg.sync, state: cfg.state });
    writeFile(a, '.tabula.json', JSON.stringify({ project: 'demo', sync: ['docs/**', 'notes/*.md'] }));
    const again = await runCli(['push'], { cwd: a, env: env() });
    expect(again.code, again.stderr).toBe(0);
    expect(await getSyncConfig(db, 'demo')).toMatchObject({
      sync: ['docs/**', 'notes/*.md'], state: ['docs/handoff/*.md', '**/docs/handoff/*.md'],
    });
  });

  it('still pushes to an older server without the sync-config endpoint, with a warning', async () => {
    const a = makeRepo(tempDir('tabula-o-'), cfg, { 'docs/a.md': 'a' });
    const old = await startProxy(server.url, (url) => (url.includes('/sync-config') ? { status: 404 } : 0));
    try {
      const push = await runCli(['push'], { cwd: a, env: env(old.url) });
      expect(push.code, push.stderr).toBe(0);
      expect(push.stderr).toMatch(/^warning: .*sync patterns.*HTTP 404/m);
      expect(push.stdout).toMatch(/1 pushed, 0 conflicts/);
      expect(await serverPaths()).toEqual(['docs/a.md']);
    } finally {
      old.close();
    }
  });

  it('pulls files written with write_file, and reports a conflict when the local copy changed too', async () => {
    const a = makeRepo(tempDir('tabula-m-'), cfg, { 'docs/plan.md': 'v1\n' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const v1 = await getFile(db, 'demo', 'docs/plan.md');

    const v2 = await agentWriteFile(agent, { project: 'demo', path: 'docs/plan.md', content: 'v2 from the cloud\n', base_sha256: v1.sha256 });
    await agentWriteFile(agent, { project: 'demo', path: 'docs/handoff/state.md', content: 'Next: cloud\n' });
    const pull = await runCli(['pull'], { cwd: a, env: env() });
    expect(pull.code, pull.stderr).toBe(0);
    expect(readText(a, 'docs/plan.md')).toBe('v2 from the cloud\n');
    expect(readText(a, 'docs/handoff/state.md')).toBe('Next: cloud\n');
    expect((await runCli(['status'], { cwd: a, env: env() })).stdout).toMatch(/everything in sync \(2 files\)/);

    writeFile(a, 'docs/plan.md', 'v3 local\n');
    await agentWriteFile(agent, { project: 'demo', path: 'docs/plan.md', content: 'v3 cloud\n', base_sha256: v2.sha256 });
    const conflicted = await runCli(['pull'], { cwd: a, env: env() });
    expect(conflicted.code).toBe(2);
    expect(conflicted.stderr).toMatch(/conflict docs\/plan\.md/);
    expect(readText(a, 'docs/plan.md')).toMatch(/^<<<<<<< tabula-conflict [^]*v3 local\n=======\nv3 cloud\n>>>>>>> /);
    const push = await runCli(['push'], { cwd: a, env: env() });
    expect(push.code).toBe(2);
    expect((await getFile(db, 'demo', 'docs/plan.md')).content).toBe('v3 cloud\n');
  });
});

describe('tabula login, status, rm and errors', { timeout: 60_000 }, () => {
  it('shows the status, deletes on the server with rm (path relative to the current folder) and keeps the local file', async () => {
    const a = makeRepo(tempDir('tabula-r-'), cfg, { 'docs/a.md': 'a', 'docs/b.md': 'b', 'docs/plány/a b.md': 'ab' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    writeFile(a, 'docs/b.md', 'b2');
    writeFile(a, 'docs/c.md', 'c');
    const st = await runCli(['status'], { cwd: a, env: env() });
    expect(st.code).toBe(0);
    expect(st.stdout).toMatch(/changed locally\s+docs\/b\.md/);
    expect(st.stdout).toMatch(/new\s+docs\/c\.md/);
    const rm = await runCli(['rm', 'a.md'], { cwd: join(a, 'docs'), env: env() });
    expect(rm.code, rm.stderr).toBe(0);
    expect(await serverPaths()).toEqual(['docs/b.md', 'docs/plány/a b.md']);
    // A space and a diacritic must survive the query encoding of DELETE.
    const rmSpaced = await runCli(['rm', 'plány/a b.md'], { cwd: join(a, 'docs'), env: env() });
    expect(rmSpaced.code, rmSpaced.stderr).toBe(0);
    expect(await serverPaths()).toEqual(['docs/b.md']);
    expect(existsSync(join(a, 'docs', 'a.md'))).toBe(true);
    expect((await runCli(['status'], { cwd: a, env: env() })).stdout).toMatch(/deleted on server\s+docs\/a\.md/);
    expect((await runCli(['rm', 'docs/nope.md'], { cwd: a, env: env() })).code).toBe(1);
  });

  it('deletes every path given to rm, reports the missing ones and deletes nothing when a path is outside the repository', async () => {
    const a = makeRepo(tempDir('tabula-rm-'), cfg, { 'docs/a.md': 'a', 'docs/b.md': 'b', 'docs/c.md': 'c' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);

    const outside = await runCli(['rm', 'docs/a.md', '../elsewhere.md'], { cwd: a, env: env() });
    expect(outside.code).toBe(1);
    expect(outside.stderr).toMatch(/\.\.\/elsewhere\.md is not a file inside the repository/);
    expect(await serverPaths()).toEqual(['docs/a.md', 'docs/b.md', 'docs/c.md']);

    const rm = await runCli(['rm', 'docs/a.md', 'docs/nope.md', 'docs/b.md'], { cwd: a, env: env() });
    expect(rm.code).toBe(1);
    expect(rm.stdout).toMatch(/deleted docs\/a\.md/);
    expect(rm.stdout).toMatch(/deleted docs\/b\.md/);
    expect(rm.stderr).toMatch(/docs\/nope\.md is not in Tabula project demo/);
    expect(await serverPaths()).toEqual(['docs/c.md']);
  });

  it('fails with exit 1 outside a repository, without .tabula.json, without credentials or with an unknown option', async () => {
    const plain = tempDir('tabula-p-');
    const outside = await runCli(['push'], { cwd: plain, env: { ...env(), GIT_CEILING_DIRECTORIES: dirname(plain) } });
    expect(outside.code).toBe(1);
    expect(outside.stderr).toMatch(/not inside a git repository/);
    const bare = tempDir('tabula-n-');
    git(bare, 'init', '-q');
    const noConfig = await runCli(['status'], { cwd: bare, env: env() });
    expect(noConfig.code).toBe(1);
    expect(noConfig.stderr).toMatch(/no \.tabula\.json/);
    const a = makeRepo(tempDir('tabula-x-'), cfg);
    const anonymous = await runCli(['status'], { cwd: a, env: noCreds() });
    expect(anonymous.code).toBe(1);
    expect(anonymous.stderr).toMatch(/tabula login/);
    expect((await runCli(['push', '--forse'], { cwd: a, env: env() })).code).toBe(1);
  });
});

describe('conflicts keep both versions', { timeout: 60_000 }, () => {
  // This computer's name, as tabula login saves it: the first marker names it.
  const envDesk = () => {
    writeFile(home, 'config.json', JSON.stringify({ ...cliConfig(server.url), machine: 'desk' }));
    return { TABULA_HOME: home, TABULA_URL: server.url };
  };
  type SyncState = { version: number; files: Record<string, string>; unresolved: Record<string, { token: string; serverSha: string; backup: string; at: string }> };
  const syncState = (dir: string): SyncState => JSON.parse(readFileSync(join(dir, '.git', 'tabula-sync.json'), 'utf8'));
  const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
  const minute = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');
  const OPEN = /^<<<<<<< tabula-conflict [0-9a-f]{16} /m;
  const CLOSE = /^>>>>>>> tabula-conflict [0-9a-f]{16} /m;

  /** A pushed docs/plan.md ("v1"), clone b in sync, then "from A" pushed by a and `local` written in b. */
  async function diverged(local: string | Buffer = 'from B\n', path = 'docs/plan.md') {
    const root = tempDir('tabula-cf-');
    const a = makeRepo(join(root, 'a'), cfg, { [path]: 'v1\n' });
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    expect((await runCli(['pull'], { cwd: b, env: envDesk() })).code).toBe(0);
    writeFile(a, path, 'from A\n');
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    writeFile(b, path, local);
    return { a, b };
  }

  it('known behaviour: a copy rewritten from what was read before the last pull is pushed without a conflict', async () => {
    // The session read v1, a pull (the hook on resume) brought v2, and the agent writes its version built on v1: the
    // CLI sees a plain local change. The hook's notice about state changed during the session (a later task) is the
    // answer to this, not the sync state.
    const root = tempDir('tabula-s1-');
    const a = makeRepo(join(root, 'a'), cfg, { 'docs/handoff/state.md': '- one\n' });
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    expect((await runCli(['pull'], { cwd: b, env: envDesk() })).code).toBe(0);
    const read = readText(b, 'docs/handoff/state.md');
    writeFile(a, 'docs/handoff/state.md', '- one\n- two from A\n');
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    expect((await runCli(['pull'], { cwd: b, env: envDesk() })).code).toBe(0);
    writeFile(b, 'docs/handoff/state.md', `${read}- three from B\n`);
    const push = await runCli(['push'], { cwd: b, env: envDesk() });
    expect(push.code, push.stderr).toBe(0);
    expect((await getFile(db, 'demo', 'docs/handoff/state.md')).content).toBe('- one\n- three from B\n');
  });

  it('reads a version 1 sync state and keeps its bases: a newer server copy is pulled, no conflict', async () => {
    const root = tempDir('tabula-v1-');
    const a = makeRepo(join(root, 'a'), cfg, { 'docs/plan.md': 'v1\n' });
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    writeFile(b, 'docs/plan.md', 'v1\n');
    // As tabula 2.1 wrote it.
    writeFile(b, '.git/tabula-sync.json', `${JSON.stringify({ version: 1, project: 'demo', files: { 'docs/plan.md': sha('v1\n') } }, null, 2)}\n`);
    writeFile(a, 'docs/plan.md', 'v2\n');
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    const pull = await runCli(['pull'], { cwd: b, env: envDesk() });
    expect(pull.code, pull.stderr).toBe(0);
    expect(pull.stdout).toMatch(/1 pulled, 0 conflicts/);
    expect(readText(b, 'docs/plan.md')).toBe('v2\n');
    expect(syncState(b)).toMatchObject({ version: 2, files: { 'docs/plan.md': sha('v2\n') }, unresolved: {} });
  });

  it('pull writes both versions between markers, backs up the local copy, and keeps reporting it until merged', async () => {
    const { b } = await diverged();
    const pull = await runCli(['pull'], { cwd: b, env: envDesk() });
    expect(pull.code).toBe(2);
    const state = syncState(b);
    expect(state.version).toBe(2);
    const u = state.unresolved['docs/plan.md']!;
    expect(u.token).toMatch(/^[0-9a-f]{16}$/);
    const f = await getFile(db, 'demo', 'docs/plan.md');
    const expected = conflictText({
      local: 'from B\n', server: 'from A\n', token: u.token, machine: 'desk', version: f.version, at: minute(f.updatedAt), by: f.updatedBy,
    });
    expect(readText(b, 'docs/plan.md')).toBe(expected);
    expect(u.backup).toMatch(/^\.git\/tabula-backup\/\d{8}-\d{6}-\d{3}\/docs\/plan\.md$/);
    expect(readText(b, u.backup)).toBe('from B\n');
    expect(u.serverSha).toBe(sha('from A\n'));
    expect(state.files['docs/plan.md']).toBe(sha('from A\n'));
    expect(pull.stderr).toContain(
      `conflict docs/plan.md: both versions are now in the file between tabula-conflict markers (your copy is backed up in ${u.backup}); merge them, then tabula push`,
    );
    expect(pull.stdout).toMatch(/1 conflicts/);

    const again = await runCli(['pull'], { cwd: b, env: envDesk() });
    expect(again.code).toBe(2);
    expect(again.stderr).toMatch(/^unresolved docs\/plan\.md: /m);
    expect(readText(b, 'docs/plan.md')).toBe(expected);
    expect(syncState(b).unresolved['docs/plan.md']).toEqual(u);

    const st = await runCli(['status'], { cwd: b, env: envDesk() });
    expect(st.code).toBe(2);
    expect(st.stdout).toMatch(/^ {2}unresolved\s+docs\/plan\.md$/m);
  });

  it('push refuses a file with both markers or only one of them left, even with --force', async () => {
    const { b } = await diverged();
    expect((await runCli(['pull'], { cwd: b, env: envDesk() })).code).toBe(2);
    const refusal = 'unresolved docs/plan.md: merge the two versions between the tabula-conflict markers, then push';
    for (const args of [['push'], ['push', '--force']]) {
      const r = await runCli(args, { cwd: b, env: envDesk() });
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr).toContain(refusal);
    }
    // Only the closing marker left.
    writeFile(b, 'docs/plan.md', readText(b, 'docs/plan.md').replace(OPEN, 'kept: '));
    expect(readText(b, 'docs/plan.md')).not.toMatch(OPEN);
    expect(readText(b, 'docs/plan.md')).toMatch(CLOSE);
    const r = await runCli(['push', '--force'], { cwd: b, env: envDesk() });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(refusal);
    expect((await getFile(db, 'demo', 'docs/plan.md')).content).toBe('from A\n');
  });

  it('pushes the file once merged by hand and forgets the conflict', async () => {
    const { b } = await diverged();
    expect((await runCli(['pull'], { cwd: b, env: envDesk() })).code).toBe(2);
    writeFile(b, 'docs/plan.md', 'from A and B\n');
    const push = await runCli(['push'], { cwd: b, env: envDesk() });
    expect(push.code, push.stderr).toBe(0);
    expect((await getFile(db, 'demo', 'docs/plan.md')).content).toBe('from A and B\n');
    expect(syncState(b).unresolved).toEqual({});
    expect((await runCli(['status'], { cwd: b, env: envDesk() })).stdout).toMatch(/everything in sync/);
  });

  it('pushes a document that quotes markers of another token', async () => {
    const a = makeRepo(tempDir('tabula-cq-'), cfg, {
      'docs/notes.md': '# How a conflict looks\n<<<<<<< tabula-conflict <token> this computer (desk)\nmine\n=======\ntheirs\n>>>>>>> tabula-conflict <token> Tabula version 3, 2026-12-27 10:00 UTC, claude-ai\n',
    });
    const push = await runCli(['push'], { cwd: a, env: envDesk() });
    expect(push.code, push.stderr).toBe(0);
    expect((await getFile(db, 'demo', 'docs/notes.md')).content).toContain('<<<<<<< tabula-conflict <token>');
  });

  it('the server refuses markers this clone does not know about', async () => {
    // A valid token, but no conflict recorded here (a file copied from another clone): the CLI sends it.
    const a = makeRepo(tempDir('tabula-cm-'), cfg, {
      'docs/plan.md': 'mine\n>>>>>>> tabula-conflict 0123456789abcdef Tabula version 2, 2026-12-27 10:00 UTC, claude-ai\n',
    });
    const push = await runCli(['push'], { cwd: a, env: envDesk() });
    expect(push.code, push.stdout).toBe(1);
    expect(push.stderr).toContain('unresolved Tabula conflict markers');
    expect(await listFiles(db, 'demo')).toEqual([]);
  });

  it('pull --force backs up the file with the markers and takes the server version', async () => {
    const { b } = await diverged();
    expect((await runCli(['pull'], { cwd: b, env: envDesk() })).code).toBe(2);
    const marked = readText(b, 'docs/plan.md');
    const first = syncState(b).unresolved['docs/plan.md']!.backup;
    const pull = await runCli(['pull', '--force'], { cwd: b, env: envDesk() });
    expect(pull.code, pull.stderr).toBe(0);
    expect(readText(b, 'docs/plan.md')).toBe('from A\n');
    const m = /^pulled docs\/plan\.md \(your copy is backed up in (\S+)\)$/m.exec(pull.stdout);
    expect(m, pull.stdout).not.toBeNull();
    expect(m![1]).not.toBe(first);
    expect(readText(b, m![1]!)).toBe(marked);
    expect(syncState(b).unresolved).toEqual({});
    expect((await runCli(['status'], { cwd: b, env: envDesk() })).stdout).toMatch(/everything in sync/);
  });

  it('pull --force on a plain conflict backs up the local copy too', async () => {
    const { b } = await diverged();
    const pull = await runCli(['pull', '--force'], { cwd: b, env: envDesk() });
    expect(pull.code, pull.stderr).toBe(0);
    const m = /^pulled docs\/plan\.md \(your copy is backed up in (\S+)\)$/m.exec(pull.stdout);
    expect(m, pull.stdout).not.toBeNull();
    expect(readText(b, m![1]!)).toBe('from B\n');
    expect(readText(b, 'docs/plan.md')).toBe('from A\n');
  });

  it('leaves a local copy that is not UTF-8 or holds NUL bytes alone and says why', async () => {
    for (const [path, bytes, reason] of [
      ['docs/latin.md', Buffer.from([0xff, 0xfe, 0x41]), 'not valid UTF-8'],
      ['docs/nul.md', Buffer.from([0x41, 0x00, 0x42]), 'binary (contains NUL bytes)'],
    ] as const) {
      const { b } = await diverged(bytes, path);
      const pull = await runCli(['pull'], { cwd: b, env: envDesk() });
      expect(pull.code).toBe(2);
      expect(pull.stderr).toContain(`conflict ${path}: not merged automatically (${reason}); `);
      expect(readFileSync(join(b, ...path.split('/')))).toEqual(bytes);
      expect(syncState(b).unresolved).toEqual({});
      expect(existsSync(join(b, '.git', 'tabula-backup'))).toBe(false);
    }
  });

  it('a merged file that conflicts again gets new markers with the newest server version, never gets stuck', async () => {
    const { a, b } = await diverged();
    expect((await runCli(['pull'], { cwd: b, env: envDesk() })).code).toBe(2);
    const oldToken = syncState(b).unresolved['docs/plan.md']!.token;
    writeFile(a, 'docs/plan.md', 'A2\n');
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    writeFile(b, 'docs/plan.md', 'merged\n');
    const push = await runCli(['push'], { cwd: b, env: envDesk() });
    expect(push.code).toBe(2);
    expect(push.stderr).toContain('conflict docs/plan.md: changed here and on the server — run tabula pull: both versions will be put in the file');
    const pull = await runCli(['pull'], { cwd: b, env: envDesk() });
    expect(pull.code).toBe(2);
    const u = syncState(b).unresolved['docs/plan.md']!;
    expect(u.token).not.toBe(oldToken);
    const f = await getFile(db, 'demo', 'docs/plan.md');
    expect(f.version).toBe(3);
    expect(readText(b, 'docs/plan.md')).toBe(conflictText({
      local: 'merged\n', server: 'A2\n', token: u.token, machine: 'desk', version: 3, at: minute(f.updatedAt), by: f.updatedBy,
    }));
  });

  it('status, push, pull and the hook name an unresolved file that grew over 1 MiB, and pull keeps it on record', async () => {
    const { b } = await diverged();
    expect((await runCli(['pull'], { cwd: b, env: envDesk() })).code).toBe(2);
    writeFile(b, 'docs/plan.md', 'x'.repeat(1_048_577));
    const pull = await runCli(['pull'], { cwd: b, env: envDesk() });
    expect(pull.code).toBe(2);
    expect(pull.stderr).toMatch(/^unresolved docs\/plan\.md \(larger than 1 MiB\)$/m);
    expect(Object.keys(syncState(b).unresolved)).toEqual(['docs/plan.md']);
    const hook = await runCli(['pull', '--hook'], { cwd: b, env: envDesk() });
    expect(hook.stdout).toContain('tabula: unresolved conflict in docs/plan.md (merged, but larger than 1 MiB); shorten it, then tabula push\n');
    const st = await runCli(['status'], { cwd: b, env: envDesk() });
    expect(st.code).toBe(2);
    expect(st.stdout).toMatch(/^ {2}unresolved\s+docs\/plan\.md \(larger than 1 MiB\)$/m);
    const push = await runCli(['push'], { cwd: b, env: envDesk() });
    expect(push.code).toBe(2);
    expect(push.stderr).toMatch(/^unresolved docs\/plan\.md \(larger than 1 MiB\)/m);
    expect((await getFile(db, 'demo', 'docs/plan.md')).content).toBe('from A\n');
  });

  it('push of a state file lists the items gone since the server version; other files list nothing', async () => {
    const items = Array.from({ length: 25 }, (_, i) => `- item ${i}`);
    const long = `- ${'l'.repeat(200)}`;
    const a = makeRepo(tempDir('tabula-cg-'), cfg, {
      'docs/handoff/state.md': '# State\n- keep\n- drop me\n',
      'docs/plan.md': '- keep\n- drop me\n',
    });
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    writeFile(a, 'docs/handoff/state.md', '# State\n- keep\n- new\n');
    writeFile(a, 'docs/plan.md', '- keep\n');
    const push = await runCli(['push'], { cwd: a, env: envDesk() });
    expect(push.code, push.stderr).toBe(0);
    expect(push.stdout).toContain('pushed docs/handoff/state.md\n  gone since v1 (1):\n  - drop me\n');
    expect(push.stdout).not.toMatch(/gone since[^]*gone since/);

    writeFile(a, 'docs/handoff/state.md', `# State\n- keep\n${items.join('\n')}\n${long}\n`);
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    writeFile(a, 'docs/handoff/state.md', '# State\n- keep\n');
    const many = await runCli(['push'], { cwd: a, env: envDesk() });
    expect(many.code, many.stderr).toBe(0);
    const lines = many.stdout.split('\n');
    const at = lines.indexOf('  gone since v3 (26):');
    expect(at, many.stdout).toBeGreaterThan(0);
    expect(lines.slice(at + 1, at + 21)).toEqual(items.slice(0, 20).map((i) => `  ${i}`));
    expect(lines[at + 21]).toBe('  … and 6 more (tabula history docs/handoff/state.md 3)');
  });

  it('push of a knowledge file lists the items gone since the server version too', async () => {
    const path = 'docs/agents/ships-3d.md';
    const a = makeRepo(tempDir('tabula-ck-'), cfg, { [path]: '# ships-3d\n- rule one\n- rule two\n' });
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    writeFile(a, path, '# ships-3d\n- rule one\n');
    const push = await runCli(['push'], { cwd: a, env: envDesk() });
    expect(push.code, push.stderr).toBe(0);
    expect(push.stdout).toContain(`pushed ${path}\n  gone since v1 (1):\n  - rule two\n`);
  });

  it('trims a long gone item to 120 characters', async () => {
    const long = `- ${'l'.repeat(200)}`;
    const a = makeRepo(tempDir('tabula-cl-'), cfg, { 'docs/handoff/state.md': `${long}\n` });
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    writeFile(a, 'docs/handoff/state.md', '- other\n');
    const push = await runCli(['push'], { cwd: a, env: envDesk() });
    expect(push.code, push.stderr).toBe(0);
    const line = push.stdout.split('\n').find((l) => l.startsWith('  - l'))!;
    expect([...line.slice(2)]).toHaveLength(120);
    expect(line.endsWith('…')).toBe(true);
  });

  it('push --force names the server version kept in the history; the conflict hint never suggests --force', async () => {
    const root = tempDir('tabula-cfh-');
    const a = makeRepo(join(root, 'a'), cfg, { 'docs/plan.md': 'v1\n' });
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    writeFile(b, 'docs/plan.md', 'mine\n'); // never pulled: a conflict with version 1
    const push = await runCli(['push'], { cwd: b, env: envDesk() });
    expect(push.code).toBe(2);
    expect(push.stderr).toContain('conflict docs/plan.md: changed here and on the server — run tabula pull: both versions will be put in the file');
    expect(push.stderr).not.toContain('--force');
    const forced = await runCli(['push', '--force'], { cwd: b, env: envDesk() });
    expect(forced.code, forced.stderr).toBe(0);
    const replaced = (await listFiles(db, 'demo'))[0]!;
    expect(replaced.version).toBe(2);
    expect(forced.stdout).toMatch(/the server's version 1 \(\S+\) is kept in the history: tabula history docs\/plan\.md 1/);
  });

  it('push says when it recreates a file deleted on the server', async () => {
    const a = makeRepo(tempDir('tabula-cr-'), cfg, { 'docs/plan.md': 'v1\n' });
    expect((await runCli(['push'], { cwd: a, env: envDesk() })).code).toBe(0);
    expect((await runCli(['rm', 'docs/plan.md'], { cwd: a, env: envDesk() })).code).toBe(0);
    writeFile(a, 'docs/plan.md', 'v2\n');
    const push = await runCli(['push'], { cwd: a, env: envDesk() });
    expect(push.code, push.stderr).toBe(0);
    expect(push.stdout).toContain('recreated docs/plan.md, which was deleted on the server');
    expect((await getFile(db, 'demo', 'docs/plan.md')).content).toBe('v2\n');
  });
});

describe('tabula history', { timeout: 60_000 }, () => {
  const BOM = String.fromCharCode(0xfeff);
  const v1 = `${BOM}# Plan\r\nčítaj\r\nno newline at the end`;
  const PATH = 'docs/plán.md';
  /** A repository that pushed three versions of PATH. */
  async function pushed() {
    const a = makeRepo(tempDir('tabula-hi-'), cfg);
    for (const content of [v1, 'v2\n', 'v3\n'.repeat(1000)]) {
      writeFile(a, PATH, content);
      const push = await runCli(['push'], { cwd: a, env: env() });
      expect(push.code, push.stderr).toBe(0);
    }
    return a;
  }
  const history = (cwd: string, ...args: string[]) => runCli(['history', ...args], { cwd, env: env() });
  const two = (n: number) => String(n).padStart(2, '0');
  const local = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;

  it('lists the current and the kept versions, newest first, in local time, and deletes nothing', async () => {
    const a = await pushed();
    const r = await history(join(a, 'docs'), 'plán.md');
    expect(r.code, r.stderr).toBe(0);
    const lines = r.stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(`${PATH} in Tabula project demo`);
    expect(lines[1]).toMatch(/^ {2}v3 {2}\d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}\S+ +2\.9 KB {2}current$/);
    expect(lines[2]).toMatch(/^ {2}v2 {2}\d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}\S+ +3 B$/);
    expect(lines[3]).toMatch(new RegExp(`^ {2}v1 {2}\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} {2}\\S+ +${Buffer.byteLength(v1)} B$`));
    expect(lines[1]).toContain(local((await getFile(db, 'demo', PATH)).updatedAt));
    // The command deletes nothing: the file is still on the server.
    expect(await serverPaths()).toEqual([PATH]);
    expect((await getFile(db, 'demo', PATH)).deletedAt).toBeNull();
  });

  it('prints one version exactly, byte for byte, with no header', async () => {
    const a = await pushed();
    for (const version of ['1', 'v1']) {
      const r = await history(a, PATH, version);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe(v1);
    }
    expect((await history(a, PATH, 'v3')).stdout).toBe('v3\n'.repeat(1000));
  });

  it('writes the exact bytes with --output: outside the repository, to an unsynced file and back to the path itself', async () => {
    const a = await pushed();
    const outside = join(tempDir('tabula-out-'), 'old.md');
    for (const [args, file] of [
      [['--output', outside], outside],
      [['--output=old.md'], join(a, 'old.md')],
      [['--output', PATH], join(a, ...PATH.split('/'))],
    ] as const) {
      const r = await history(a, PATH, '1', ...args);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe('');
      expect(readFileSync(file)).toEqual(Buffer.from(v1, 'utf8'));
    }
    // Restoring a version is --output to the path, then push.
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    expect((await getFile(db, 'demo', PATH)).content).toBe(v1);
    expect(readdirSync(join(a, '.git')).filter((n) => n.startsWith('tabula-pull-'))).toEqual([]);
  });

  it('backs up unpushed local work before --output restores a version over it', async () => {
    const a = await pushed();
    symlinkSync(join(a, 'docs'), join(a, 'alias'), 'junction');
    const targets = [PATH, 'alias/plán.md'];
    if (process.platform === 'win32') targets.push('DOCS/Plán.md');
    for (const target of targets) {
      const edit = `unpushed edit before ${target}\r\n`;
      writeFile(a, PATH, edit);
      const r = await history(a, PATH, '1', '--output', target);
      expect(r.code, r.stderr).toBe(0);
      expect(readFileSync(join(a, ...PATH.split('/')))).toEqual(Buffer.from(v1, 'utf8'));
      const backup = /^your copy is backed up in (.+)$/m.exec(r.stderr)?.[1];
      expect(backup, target).toMatch(/^\.git\/tabula-backup\//);
      expect(readText(a, backup!)).toBe(edit);
    }
    // Nothing to lose: the same bytes, or no local file.
    expect((await history(a, PATH, '1', '--output', PATH)).stderr).toBe('');
    rmSync(join(a, ...PATH.split('/')));
    expect((await history(a, PATH, '1', '--output', PATH)).stderr).toBe('');
    expect(readText(a, PATH)).toBe(v1);
  });

  it('refuses --output onto another synced file, however the target is spelled', async () => {
    const a = await pushed();
    writeFile(a, 'docs/other.md', 'keep me\n');
    await putFile(db, 'demo', { path: 'docs/only-on-server.md', content: 'x', baseSha256: null }, 'test');
    symlinkSync(join(a, 'docs'), join(a, 'alias'), 'junction');
    const targets = ['docs/other.md', 'docs/only-on-server.md', 'docs/brand-new.md', 'alias/other.md'];
    if (process.platform === 'win32') targets.push('DOCS/Other.md');
    for (const target of targets) {
      const r = await history(a, PATH, '1', '--output', target);
      expect(r.code, target).toBe(1);
      expect(r.stderr, target).toMatch(/--output .* is another synced file/);
    }
    expect(readText(a, 'docs/other.md')).toBe('keep me\n');
    expect(existsSync(join(a, 'docs', 'only-on-server.md'))).toBe(false);
    expect(existsSync(join(a, 'docs', 'brand-new.md'))).toBe(false);
  });

  it('refuses --output onto a file git tracks, inside "sync" or not', async () => {
    const a = await pushed();
    writeFile(a, 'docs/tracked.md', 'tracked\n');
    git(a, 'add', '-f', 'docs/tracked.md');
    git(a, 'commit', '-q', '-m', 'tracked');
    const targets = ['.gitignore', 'docs/tracked.md'];
    if (process.platform === 'win32') targets.push('.GITIGNORE', 'DOCS/Tracked.md');
    for (const target of targets) {
      const r = await history(a, PATH, '1', '--output', target);
      expect(r.code, target).toBe(1);
      expect(r.stderr, target).toContain(`${target} is tracked by git; write the version somewhere else`);
    }
    expect(readText(a, '.gitignore')).toBe('docs/\n.env\n');
    expect(readText(a, 'docs/tracked.md')).toBe('tracked\n');
    // Compared without letter case, like the scan: also when the tracked file is not on disk to show its spelling.
    writeFile(a, 'docs/Gone.md', 'tracked\n');
    git(a, 'add', '-f', 'docs/Gone.md');
    git(a, 'commit', '-q', '-m', 'gone');
    rmSync(join(a, 'docs', 'Gone.md'));
    const folded = await history(a, PATH, '1', '--output', 'docs/gone.md');
    expect(folded.code).toBe(1);
    expect(folded.stderr).toContain('docs/gone.md is tracked by git; write the version somewhere else');
    expect(existsSync(join(a, 'docs', 'gone.md'))).toBe(false);
  });

  it('shows a deleted file as deleted and still prints its versions', async () => {
    const a = await pushed();
    expect((await runCli(['rm', PATH], { cwd: a, env: env() })).code).toBe(0);
    const r = await history(a, PATH);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^ {2}v3 .* KB {2}deleted$/m);
    expect((await history(a, PATH, '2')).stdout).toBe('v2\n');
  });

  it('fails with exit 1 for a version that is not kept, a missing file or project, and a wrong command line', async () => {
    const a = await pushed();
    for (const version of ['4', '0', 'v99999999999999999999']) {
      const r = await history(a, PATH, version);
      expect(r.code, version).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain(`version ${version.replace(/^v/, '')} of ${PATH} is not kept`);
    }
    await db.delete(projectFileRevisions);
    const pruned = await history(a, PATH, '1');
    expect(pruned.code).toBe(1);
    expect(pruned.stderr).toContain(`version 1 of ${PATH} is not kept`);
    const missing = await history(a, 'docs/nope.md');
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('docs/nope.md is not in Tabula project demo');
    for (const args of [[], [PATH, 'two'], [PATH, '1', 'extra'], [PATH, '--output', 'x.md'], ['../elsewhere.md']]) {
      expect((await history(a, ...args)).code, args.join(' ')).toBe(1);
    }
    writeFile(a, '.tabula.json', JSON.stringify({ ...cfg, project: 'ghost' }));
    const ghost = await history(a, PATH);
    expect(ghost.code).toBe(1);
    expect(ghost.stderr).toMatch(/Tabula has no project "ghost"/);
    expect(ghost.stderr).not.toContain('folder');
  });

  it('says that the name of a missing project came from the folder', async () => {
    const a = makeRepo(join(tempDir('tabula-ghost-'), 'voice-live'), { sync: ['docs/**'] });
    const r = await runCli(['status'], { cwd: a, env: env() });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Tabula has no project "voice-live"');
    expect(r.stderr).toContain('.tabula.json sets no "project", so the name comes from this folder');
  });
});
