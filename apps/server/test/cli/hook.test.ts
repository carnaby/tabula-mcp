import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { cliConfig, seedProject, useTestDb, useTestTokens } from '../helpers.js';
import { noRoleText, roleText } from '../../src/domain/agents.js';
import { updateProject } from '../../src/domain/projects.js';
import { CLI, git, makeRepo, readText, runCli, spawnCli, startProxy, tempDir, useServer } from './harness.js';

const db = useTestDb();
useTestTokens(db);
const server = useServer(db);
let home: string;
// TABULA_HOME keeps `tabula update` and the rest away from the real configuration. The CLI is logged in with OAuth to
// the server it is pointed at (a saved login is used only for the URL it was made with), never with a shared token.
const env = (url = server.url) => {
  writeFileSync(join(home, 'config.json'), JSON.stringify(cliConfig(url)));
  return { TABULA_HOME: home, TABULA_URL: url };
};
const cfg = { project: 'demo', sync: ['docs/**'] };

beforeEach(async () => {
  await seedProject(db, 'demo');
  home = tempDir('tabula-home-');
});

async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe('tabula pull --hook', { timeout: 60_000 }, () => {
  it('exits 0 silently without credentials, without .tabula.json and outside a repository', async () => {
    const a = makeRepo(tempDir('tabula-h-'), cfg);
    const quiet = { code: 0, stdout: '', stderr: '' };
    expect(await runCli(['pull', '--hook'], { cwd: a, env: { TABULA_HOME: home, TABULA_URL: undefined } }))
      .toMatchObject(quiet);
    const bare = tempDir('tabula-h2-');
    git(bare, 'init', '-q');
    expect(await runCli(['pull', '--hook'], { cwd: bare, env: env() })).toMatchObject(quiet);
    const plain = tempDir('tabula-h3-');
    expect(await runCli(['pull', '--hook'], { cwd: plain, env: { ...env(), GIT_CEILING_DIRECTORIES: dirname(plain) } }))
      .toMatchObject(quiet);
  });

  it('restores missing files with one line on stdout, and says nothing when there is nothing to do', async () => {
    const root = tempDir('tabula-h4-');
    const a = makeRepo(join(root, 'a'), cfg, { 'docs/handoff/state.md': 'state' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    const first = await runCli(['pull', '--hook'], { cwd: b, env: env() });
    expect(first.code).toBe(0);
    expect(first.stdout.trim().split('\n')).toEqual(['tabula: restored 1 file from Tabula project demo']);
    expect(readText(b, 'docs/handoff/state.md')).toBe('state');
    expect(await runCli(['pull', '--hook'], { cwd: b, env: env() })).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });

  it('exits 0 within 5 s with one stderr line when the server is unreachable', async () => {
    const a = makeRepo(tempDir('tabula-h5-'), cfg);
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env(`http://127.0.0.1:${await closedPort()}`) });
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(5000);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toMatch(/^tabula: cannot reach/);
  });

  it('exits 0 within 5 s when the server accepts the connection but never answers', async () => {
    const sockets = new Set<Socket>();
    const hang = createServer((s) => void sockets.add(s)); // never writes a byte
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    try {
      const a = makeRepo(tempDir('tabula-h6-'), cfg);
      const url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`;
      const r = await runCli(['pull', '--hook'], { cwd: a, env: env(url) });
      expect(r.code).toBe(0);
      expect(r.ms).toBeLessThan(5000);
      expect(r.stderr.trim().split('\n')).toHaveLength(1);
      expect(r.stderr).toMatch(/^tabula: /);
    } finally {
      for (const s of sockets) s.destroy();
      hang.close();
    }
  });

  it('stops at the deadline with state files first, keeps what it restored and says how many are missing', async () => {
    const root = tempDir('tabula-h8-');
    const files: Record<string, string> = { 'docs/handoff/state.md': 'state' };
    // These sort before docs/handoff/, so only the state-first order gets the state file in before the deadline.
    for (let i = 10; i < 22; i++) files[`docs/a/f${i}.md`] = `f${i}`;
    const a = makeRepo(join(root, 'a'), cfg, files);
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    // A proxy that answers every file download slowly, so the hook runs out of time part way.
    const slow = await startProxy(server.url, (url) => (url.includes('/files/content') ? 500 : 0));
    try {
      const r = await runCli(['pull', '--hook'], { cwd: b, env: { ...env(slow.url), TABULA_HOOK_DEADLINE_MS: '2500' } });
      expect(r.code).toBe(0);
      expect(r.stderr).toBe('');
      const m = /^tabula: restored (\d+) of 13 files from Tabula project demo; run tabula pull for the rest$/.exec(r.stdout.trim());
      expect(m, r.stdout).not.toBeNull();
      const restored = Number(m![1]);
      expect(restored).toBeGreaterThanOrEqual(1);
      expect(restored).toBeLessThan(13);
      expect(readText(b, 'docs/handoff/state.md')).toBe('state');
      const saved = JSON.parse(readFileSync(join(b, '.git', 'tabula-sync.json'), 'utf8'));
      expect(Object.keys(saved.files)).toHaveLength(restored);
      expect(saved.files).toHaveProperty(['docs/handoff/state.md']);
      const rest = await runCli(['pull'], { cwd: b, env: env() });
      expect(rest.code, rest.stderr).toBe(0);
      expect(rest.stdout).toContain(`${13 - restored} pulled, 0 conflicts`);
    } finally {
      slow.close();
    }
  });

  it('keeps every file it puts markers in on record, even when the deadline cuts it off, and names them on every run', async () => {
    const root = tempDir('tabula-hc-');
    const paths = ['docs/handoff/one.md', 'docs/handoff/two.md'];
    const a = makeRepo(join(root, 'a'), cfg, Object.fromEntries(paths.map((p) => [p, `${p} v1\n`])));
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(0);
    for (const p of paths) writeFileSync(join(a, ...p.split('/')), `${p} from A\n`);
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    for (const p of paths) writeFileSync(join(b, ...p.split('/')), `${p} from B\n`);
    const unresolved = () => JSON.parse(readFileSync(join(b, '.git', 'tabula-sync.json'), 'utf8')).unresolved ?? {};
    const marked = () => paths.filter((p) => readText(b, p).includes('tabula-conflict'));

    // Each download takes 1.5 s: the first conflict is merged, the second one runs into the deadline.
    const slow = await startProxy(server.url, (url) => (url.includes('/files/content') ? 1500 : 0));
    try {
      const r = await runCli(['pull', '--hook'], { cwd: b, env: { ...env(slow.url), TABULA_HOOK_DEADLINE_MS: '2500' } });
      expect(r.code).toBe(0);
      expect(marked().length, r.stdout).toBeGreaterThanOrEqual(1);
      expect(Object.keys(unresolved()).sort()).toEqual(marked());
      expect(r.stdout).toContain(`tabula: unresolved conflict in ${marked().join(', ')} (both versions are in the file; backups in .git/tabula-backup); merge before you write them`);
    } finally {
      slow.close();
    }

    const line = `tabula: unresolved conflict in ${paths.join(', ')} (both versions are in the file; backups in .git/tabula-backup); merge before you write them`;
    for (let run = 0; run < 2; run++) {
      const r = await runCli(['pull', '--hook'], { cwd: b, env: env() });
      expect(r.code).toBe(0);
      expect(r.stdout.trim().split('\n')).toContain(line);
      expect(marked()).toEqual(paths);
      expect(Object.keys(unresolved()).sort()).toEqual(paths);
    }
  });

  it('names the real backup folder of a linked worktree', async () => {
    const root = tempDir('tabula-hw-');
    const path = 'docs/handoff/state.md';
    const a = makeRepo(join(root, 'a'), cfg, { [path]: 'v1\n' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    const w = join(root, 'w');
    git(b, 'worktree', 'add', '-q', '-b', 'side', w);
    expect((await runCli(['pull'], { cwd: w, env: env() })).code).toBe(0);
    writeFileSync(join(a, ...path.split('/')), 'from A\n');
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    writeFileSync(join(w, ...path.split('/')), 'from W\n');
    const r = await runCli(['pull', '--hook'], { cwd: w, env: env() });
    expect(r.code).toBe(0);
    const { backup } = JSON.parse(readFileSync(join(b, '.git', 'worktrees', 'w', 'tabula-sync.json'), 'utf8')).unresolved[path];
    const folder = backup.slice(0, backup.indexOf('tabula-backup') + 'tabula-backup'.length);
    expect(isAbsolute(folder)).toBe(true);
    expect(readText(w, path)).toContain('from W');
    expect(r.stdout).toContain(`tabula: unresolved conflict in ${path} (both versions are in the file; backups in ${folder}); merge before you write them`);
  });

  it('names at most 10 unresolved files, and a path with odd characters only as "a file"', async () => {
    const root = tempDir('tabula-hm-');
    const paths = [...Array.from({ length: 11 }, (_, i) => `docs/handoff/f${String(i).padStart(2, '0')}.md`), 'docs/handoff/odd name.md'];
    const a = makeRepo(join(root, 'a'), cfg, Object.fromEntries(paths.map((p) => [p, 'v1\n'])));
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(0);
    for (const p of paths) writeFileSync(join(a, ...p.split('/')), 'from A\n');
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    for (const p of paths) writeFileSync(join(b, ...p.split('/')), 'from B\n');
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(2);
    const r = await runCli(['pull', '--hook'], { cwd: b, env: env() });
    expect(r.code).toBe(0);
    const first10 = paths.slice(0, 10).join(', ');
    expect(r.stdout.trim().split('\n')).toEqual([
      `tabula: unresolved conflict in ${first10} and 2 more (both versions are in the file; backups in .git/tabula-backup); merge before you write them`,
    ]);
    // Sorted, "docs/handoff/odd name.md" comes last; with fewer files it is named "a file".
    for (const p of paths.slice(0, 10)) writeFileSync(join(b, ...p.split('/')), 'merged\n');
    const fewer = await runCli(['pull', '--hook'], { cwd: b, env: env() });
    expect(fewer.stdout).toContain('tabula: unresolved conflict in docs/handoff/f10.md, a file (both versions');
  });

  it('exits 0 with one stderr line on a broken .tabula.json', async () => {
    const a = makeRepo(tempDir('tabula-h7-'), cfg);
    writeFileSync(join(a, '.tabula.json'), '{ not json');
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env() });
    expect(r.code).toBe(0);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toMatch(/\.tabula\.json is not valid JSON/);
  });
});

const startInput = (extra: object = {}) => JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', ...extra });
const promptInput = (prompt: unknown, extra: object = {}) =>
  JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt, ...extra });
const sessionFile = (id = 's1') => join(home, 'sessions', `${id}.json`);
const roleOf = (name: string, others: string[] = []) => roleText('demo', { kind: 'role', name, others }, 'disk');

/** A repository whose project already has these agents on the server (their files pushed). */
async function repoWithAgents(...agents: string[]): Promise<string> {
  const files: Record<string, string> = {};
  for (const a of agents) files[`docs/agents/${a}.md`] = `# Agent: ${a}\n`;
  const dir = makeRepo(tempDir('tabula-r-'), cfg, files);
  const pushed = await runCli(['push'], { cwd: dir, env: env() });
  expect(pushed.code, pushed.stderr).toBe(0);
  return dir;
}

describe('tabula pull --hook names the role', { timeout: 60_000 }, () => {
  it('prints the role text after the restore line when the session title names an agent', async () => {
    const a = await repoWithAgents('ships-3d');
    const b = join(tempDir('tabula-rb-'), 'b');
    git(dirname(b), 'clone', '-q', a, b);
    const r = await runCli(['pull', '--hook'], { cwd: b, env: env(), input: startInput({ session_title: 'ships-3d' }) });
    expect(r.code, r.stderr).toBe(0);
    const lines = r.stdout.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^tabula: restored 1 file from Tabula project demo$/);
    expect(lines[1]).toBe(roleOf('ships-3d'));
    expect(existsSync(sessionFile())).toBe(false);
  });

  it('prints the ask text for several agents and keeps the answers for the prompt hook', async () => {
    const a = await repoWithAgents('ships-3d', 'acme-agent');
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env(), input: startInput() });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(roleText('demo', { kind: 'ask', agents: ['acme-agent', 'ships-3d'] }, 'disk'));
    const saved = JSON.parse(readFileSync(sessionFile(), 'utf8'));
    expect(saved).toMatchObject({
      project: 'demo',
      texts: { 'acme-agent': roleOf('acme-agent', ['ships-3d']), 'ships-3d': roleOf('ships-3d', ['acme-agent']) },
      noRole: noRoleText(),
    });
    expect(typeof saved.at).toBe('number');
    expect(readdirSync(join(home, 'sessions'))).toEqual(['s1.json']);
  });

  it('keeps no answers for an unsafe session id', async () => {
    const a = await repoWithAgents('ships-3d', 'acme-agent');
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env(), input: startInput({ session_id: '../evil' }) });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('Tabula: project demo has the agents');
    expect(existsSync(join(home, 'sessions'))).toBe(false);
    expect(existsSync(join(home, 'evil.json'))).toBe(false);
  });

  it('sends the trimmed session title and offers a new agent for an unknown one', async () => {
    const a = await repoWithAgents('ships-3d', 'acme-agent');
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env(), input: startInput({ session_title: '  Docs  ' }) });
    expect(r.stdout.trim()).toBe(
      roleText('demo', { kind: 'unknown', title: 'Docs', name: 'docs', agents: ['acme-agent', 'ships-3d'] }, 'disk'),
    );
    expect(Object.keys(JSON.parse(readFileSync(sessionFile(), 'utf8')).texts).sort()).toEqual(['acme-agent', 'docs', 'ships-3d']);
  });

  it('prints nothing extra with roles off, and drops an old pending file when the role is settled', async () => {
    const a = await repoWithAgents('ships-3d', 'acme-agent');
    mkdirSync(join(home, 'sessions'), { recursive: true });
    writeFileSync(sessionFile(), '{}');
    await updateProject(db, 'demo', { rolesEnabled: false });
    expect(await runCli(['pull', '--hook'], { cwd: a, env: env(), input: startInput() })).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(existsSync(sessionFile())).toBe(false);
    await updateProject(db, 'demo', { rolesEnabled: true });
    writeFileSync(sessionFile(), '{}');
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env(), input: startInput({ session_title: 'ships-3d' }) });
    expect(r.stdout.trim()).toBe(roleOf('ships-3d', ['acme-agent']));
    expect(existsSync(sessionFile())).toBe(false);
  });

  it('does not ask the server about roles when stdin is empty or not a JSON object', async () => {
    const a = await repoWithAgents('ships-3d');
    const urls: string[] = [];
    const proxy = await startProxy(server.url, (url) => {
      urls.push(url);
      return 0;
    });
    try {
      for (const input of ['', 'not json', '[1]', '"s"', 'null']) {
        const r = await runCli(['pull', '--hook'], { cwd: a, env: env(proxy.url), input });
        expect(r, input).toMatchObject({ code: 0, stdout: '', stderr: '' });
      }
      expect(urls.length).toBeGreaterThan(0);
      expect(urls.filter((u) => u.includes('session-start'))).toEqual([]);
    } finally {
      proxy.close();
    }
  });

  it('exits 0 within 5 s when stdin never closes', async () => {
    const a = await repoWithAgents('ships-3d');
    const run = spawnCli(['pull', '--hook'], { cwd: a, env: { ...env(), TABULA_HOOK_DEADLINE_MS: '2500' }, keepStdin: true });
    try {
      const r = await run.done;
      expect(r.code).toBe(0);
      expect(r.ms).toBeLessThan(5000);
      expect(r.stdout).toBe('');
    } finally {
      run.kill();
    }
  });

  it('exits 0 without role text when the server is unreachable, and when session-start fails', async () => {
    const a = await repoWithAgents('ships-3d');
    const gone = await runCli(['pull', '--hook'], { cwd: a, env: env(`http://127.0.0.1:${await closedPort()}`), input: startInput() });
    expect(gone.code).toBe(0);
    expect(gone.stdout).not.toContain('Tabula:');
    expect(gone.stderr.trim().split('\n').length).toBeLessThanOrEqual(1);
    const proxy = await startProxy(server.url, (url) => (url.includes('session-start') ? { status: 500 } : 0));
    try {
      const r = await runCli(['pull', '--hook'], { cwd: a, env: env(proxy.url), input: startInput({ session_title: 'ships-3d' }) });
      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain('Tabula:');
      expect(r.stderr.trim().split('\n').length).toBeLessThanOrEqual(1);
    } finally {
      proxy.close();
    }
  });
});

describe('tabula prompt --hook', { timeout: 60_000 }, () => {
  const pending = () => {
    mkdirSync(join(home, 'sessions'), { recursive: true });
    writeFileSync(sessionFile(), JSON.stringify({
      project: 'demo', texts: { 'ships-3d': 'ROLE ships-3d', docs: 'ROLE docs' }, noRole: 'NO ROLE', at: Date.now(),
    }));
  };
  const answer = (o: object) => `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', ...o } })}\n`;
  const run = (prompt: string, input = promptInput(prompt)) =>
    runCli(['prompt', '--hook'], { cwd: tempDir('tabula-p-'), env: env(), input });

  it('renames the session to the agent the user names and adds its role text', async () => {
    pending();
    const r = await run(' Ships-3D. ');
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout).toBe(answer({ sessionTitle: 'ships-3d', additionalContext: 'ROLE ships-3d' }));
    expect(existsSync(sessionFile())).toBe(false);
  });

  it.each(['none', 'None!', 'žiadna', 'Ziadna.', 'no role', 'bez role'])('"%s" means no role: the no-role text, no new title', async (prompt) => {
    pending();
    const r = await run(prompt);
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout).toBe(answer({ additionalContext: 'NO ROLE' }));
    expect(existsSync(sessionFile())).toBe(false);
  });

  it('says nothing and keeps the file for another session, an unsafe session id and input that is no prompt', async () => {
    pending();
    expect(await run('docs', promptInput('docs', { session_id: 'other' }))).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(await run('docs', promptInput('docs', { session_id: '../s1' }))).toMatchObject({ code: 0, stdout: '' });
    expect(await run('docs', 'not json')).toMatchObject({ code: 0, stdout: '' });
    expect(await run('docs', promptInput(5))).toMatchObject({ code: 0, stdout: '' });
    expect(JSON.parse(readFileSync(sessionFile(), 'utf8')).misses).toBeUndefined();
  });

  it('says nothing for any other prompt and keeps the question for one more prompt', async () => {
    for (const p of ['fix the bug', 'ships-3d please', 'none of them', 'ships-3d..', '']) {
      pending();
      expect(await run(p), p).toMatchObject({ code: 0, stdout: '', stderr: '' });
      expect(JSON.parse(readFileSync(sessionFile(), 'utf8')).misses, p).toBe(1);
    }
  });

  it('answers on the second prompt, but drops the question after two prompts that are no answer', async () => {
    pending();
    expect(await run('fix the bug')).toMatchObject({ code: 0, stdout: '' });
    const r = await run('ships-3d');
    expect(r.stdout).toBe(answer({ sessionTitle: 'ships-3d', additionalContext: 'ROLE ships-3d' }));
    expect(existsSync(sessionFile())).toBe(false);

    pending();
    expect(await run('fix the bug')).toMatchObject({ code: 0, stdout: '' });
    expect(await run('and another thing')).toMatchObject({ code: 0, stdout: '' });
    expect(existsSync(sessionFile())).toBe(false);
    expect(await run('none')).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });

  it('says nothing without a pending file, with a damaged one, and for names of Object.prototype', async () => {
    expect(await run('docs')).toMatchObject({ code: 0, stdout: '', stderr: '' });
    mkdirSync(join(home, 'sessions'), { recursive: true });
    writeFileSync(sessionFile(), '{ broken');
    expect(await run('docs')).toMatchObject({ code: 0, stdout: '' });
    pending();
    expect(await run('constructor')).toMatchObject({ code: 0, stdout: '' });
    expect(await run('__proto__')).toMatchObject({ code: 0, stdout: '' });
  });

  it('deletes pending files older than 24 hours on every run', async () => {
    pending();
    const old = new Date(Date.now() - 25 * 3600_000);
    writeFileSync(sessionFile('stale'), '{}');
    utimesSync(sessionFile('stale'), old, old);
    expect(await run('hello')).toMatchObject({ code: 0, stdout: '' });
    expect(existsSync(sessionFile('stale'))).toBe(false);
    expect(existsSync(sessionFile())).toBe(true);
  });

  it('makes no network call', async () => {
    pending();
    const urls: string[] = [];
    const proxy = await startProxy(server.url, (url) => {
      urls.push(url);
      return 0;
    });
    try {
      const r = await runCli(['prompt', '--hook'], { cwd: tempDir('tabula-p-'), env: env(proxy.url), input: promptInput('docs') });
      expect(r.stdout).toBe(answer({ sessionTitle: 'docs', additionalContext: 'ROLE docs' }));
      expect(urls).toEqual([]);
    } finally {
      proxy.close();
    }
  });
});

describe('tabula install, update and the version check', { timeout: 60_000 }, () => {
  it('install copies the CLI into TABULA_HOME, writes the shims and prints the hook for this machine', async () => {
    const r = await runCli(['install'], { cwd: tempDir('tabula-i-'), env: { TABULA_HOME: home } });
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(join(home, 'tabula.mjs'), 'utf8')).toBe(readFileSync(CLI, 'utf8'));
    expect(readFileSync(join(home, 'bin', 'tabula'), 'utf8')).toMatch(/^#!\/bin\/sh\nexec node ".*tabula\.mjs" "\$@"\n$/);
    expect(readFileSync(join(home, 'bin', 'tabula.cmd'), 'utf8')).toContain('tabula.mjs" %*');
    const hook = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
    expect(hook.hooks.SessionStart[0].hooks[0]).toMatchObject({
      type: 'command', command: expect.stringMatching(/^node ".*\/tabula\.mjs" pull --hook$/), timeout: 10,
    });
    expect(hook.hooks.UserPromptSubmit[0].hooks[0]).toEqual({
      type: 'command', command: expect.stringMatching(/^node ".*\/tabula\.mjs" prompt --hook$/), timeout: 5,
    });
    expect(Object.keys(hook.hooks)).toEqual(['SessionStart', 'UserPromptSubmit']);
  });

  it('warns when the server offers another version, and update replaces the file with the served one', async () => {
    mkdirSync(home, { recursive: true });
    const copy = join(home, 'tabula.mjs');
    writeFileSync(copy, readFileSync(CLI, 'utf8').replace(/^export const VERSION = '[^']+';(?=\r?$)/m, "export const VERSION = '0.0.1';"));
    const a = makeRepo(tempDir('tabula-u-'), cfg);
    const st = await runCli(['status'], { cwd: a, env: env(), cli: copy });
    expect(st.code).toBe(0);
    expect(st.stderr).toMatch(/the server offers tabula \S+ \(you have 0\.0\.1\); run tabula update/);
    const up = await runCli(['update'], { cwd: a, env: env(), cli: copy });
    expect(up.code, up.stderr).toBe(0);
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(CLI, 'utf8'));
    expect((await runCli(['status'], { cwd: a, env: env(), cli: copy })).stderr).toBe('');
  });
});
