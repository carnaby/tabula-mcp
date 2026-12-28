import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { cliConfig, seedProject, useTestDb, useTestTokens } from '../helpers.js';
import { noRoleText, roleText } from '../../src/domain/agents.js';
import { updateProject } from '../../src/domain/projects.js';
import { CLI, git, makeRepo, readText, runCli, spawnCli, startProxy, tempDir, useServer, writeFile } from './harness.js';

const db = useTestDb();
useTestTokens(db);
const server = useServer(db);
let home: string;
// TABULA_HOME keeps `tabula update` and the rest away from the real configuration. The CLI is logged in with OAuth to
// the server it is pointed at (a saved login is used only for the URL it was made with), never with a shared token.
const env = (url = server.url) => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ ...cliConfig(url), machine: 'desk', machine_id: DESK_ID }));
  return { TABULA_HOME: home, TABULA_URL: url };
};
const cfg = { project: 'demo', sync: ['docs/**'] };
const DESK_ID = '0123456789abcdef';
/**
 * The machine line of the hook for "desk": `others` as listed, `own` when docs/machines/desk.md exists, `cloud` when
 * docs/machines/cloud.md does.
 */
const machineLine = ({ others = 'none', own = false, hint = !own, cloud = false }: { others?: string; own?: boolean; hint?: boolean; cloud?: boolean } = {}) =>
  'Tabula: this computer is desk. Its environment is described in docs/machines/desk.md'
  + `${own ? '' : ' (none yet: write it at handoff if something about this computer matters; first make sure .tabula.json syncs it and git ignores docs/machines/)'}.`
  + ` Other computers of this project: ${others}.${cloud ? ' Cloud sessions: docs/machines/cloud.md.' : ''}`
  + ' Their files describe their environment, not yours: read them for context, never edit them.'
  + `${hint ? ` Start it with the line "machine_id: ${DESK_ID}".` : ''}`;
const deskLine = machineLine();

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
    expect(first.stdout.trim().split('\n')).toEqual(['tabula: restored 1 file from Tabula project demo', deskLine]);
    expect(readText(b, 'docs/handoff/state.md')).toBe('state');
    expect(await runCli(['pull', '--hook'], { cwd: b, env: env() })).toMatchObject({ code: 0, stdout: `${deskLine}\n`, stderr: '' });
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
      const m = /^tabula: restored (\d+) of 13 files from Tabula project demo; run tabula pull for the rest\n/.exec(r.stdout);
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

  it('names the conflicts the deadline left unmerged, at most 10 of them', async () => {
    const root = tempDir('tabula-hl-');
    const paths = Array.from({ length: 14 }, (_, i) => `docs/handoff/f${String(i).padStart(2, '0')}.md`);
    const a = makeRepo(join(root, 'a'), cfg, Object.fromEntries(paths.map((p) => [p, 'v1\n'])));
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(0);
    for (const p of paths) writeFileSync(join(a, ...p.split('/')), 'from A\n');
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    for (const p of paths) writeFileSync(join(b, ...p.split('/')), 'from B\n');
    // Each download takes 1.5 s: one or two conflicts get their markers, the deadline leaves the rest.
    const slow = await startProxy(server.url, (url) => (url.includes('/files/content') ? 1500 : 0));
    try {
      const r = await runCli(['pull', '--hook'], { cwd: b, env: { ...env(slow.url), TABULA_HOOK_DEADLINE_MS: '2500' } });
      expect(r.code).toBe(0);
      const left = paths.filter((p) => !readText(b, p).includes('tabula-conflict'));
      expect(left.length, r.stdout).toBeGreaterThan(10);
      const named = `${left.slice(0, 10).join(', ')} and ${left.length - 10} more`;
      expect(r.stdout).toContain(`; ${left.length} in conflict (${named}) — run tabula status\n`);
    } finally {
      slow.close();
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
    expect(isAbsolute(backup)).toBe(true);
    expect(readText(w, path)).toContain('from W');
    // Relative to the main repository: an absolute path would carry the user's name into the session.
    expect(r.stdout).toContain(`tabula: unresolved conflict in ${path} (both versions are in the file; backups in .git/worktrees/w/tabula-backup); merge before you write them`);
    expect(r.stdout).not.toContain(root);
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
      deskLine,
    ]);
    // Sorted, "docs/handoff/odd name.md" comes last; with fewer files it is named "a file".
    for (const p of paths.slice(0, 10)) writeFileSync(join(b, ...p.split('/')), 'merged\n');
    const fewer = await runCli(['pull', '--hook'], { cwd: b, env: env() });
    expect(fewer.stdout).toContain('tabula: unresolved conflict in docs/handoff/f10.md, a file (both versions');
  });

  it('names the unresolved conflicts of the local state when the server is unreachable or refuses the login', async () => {
    const root = tempDir('tabula-hu-');
    const path = 'docs/handoff/state.md';
    const a = makeRepo(join(root, 'a'), cfg, { [path]: 'v1\n' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(0);
    writeFile(a, path, 'from A\n');
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    writeFile(b, path, 'from B\n');
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(2);
    const line = `tabula: unresolved conflict in ${path} (both versions are in the file; backups in .git/tabula-backup); merge before you write them`;
    const gone = await runCli(['pull', '--hook'], { cwd: b, env: env(`http://127.0.0.1:${await closedPort()}`) });
    expect(gone.code).toBe(0);
    expect(gone.stdout.trim().split('\n')).toEqual([line, deskLine]);
    const refusing = await startProxy(server.url, () => ({ status: 401 }));
    try {
      const refused = await runCli(['pull', '--hook'], { cwd: b, env: env(refusing.url) });
      expect(refused.code).toBe(0);
      expect(refused.stdout.trim().split('\n')).toEqual([line, deskLine]);
    } finally {
      refusing.close();
    }
    // Once the server answers again, the pull names it once, not twice.
    const back = await runCli(['pull', '--hook'], { cwd: b, env: env() });
    expect(back.stdout.trim().split('\n')).toEqual([line, deskLine]);
  });

  // Claude Code shows the session only stdout of a hook that exits 0.
  it('tells the session on stdout that the project does not exist, and that its name came from the folder', async () => {
    const a = makeRepo(join(tempDir('tabula-h-ghost-'), 'Voice-Live'), { sync: ['docs/**'] });
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env() });
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout.trim().split('\n')).toEqual([
      'tabula: Tabula has no project "voice-live". .tabula.json sets no "project", so the name comes from this folder; add "project": "<slug>" to it.'
      + ' No files were restored and no role was given: tell the user.',
      deskLine,
    ]);
  });

  it('does not blame the folder when .tabula.json names the missing project', async () => {
    const a = makeRepo(tempDir('tabula-h-named-'), { ...cfg, project: 'ghost' });
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env() });
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout.trim().split('\n')).toEqual([
      'tabula: Tabula has no project "ghost", which .tabula.json names. No files were restored and no role was given: tell the user.',
      deskLine,
    ]);
  });

  it('tells the session on stdout, without repeating it, that the folder name cannot be a project', async () => {
    const a = makeRepo(join(tempDir('tabula-h-odd-'), 'voice_live'), { sync: ['docs/**'] });
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env() });
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout.trim()).toBe(
      'tabula: .tabula.json sets no "project" and the name of this folder is not a project slug; add "project": "<slug>" to it.'
      + ' No files were restored and no role was given: tell the user.',
    );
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
    expect(lines).toEqual(['tabula: restored 1 file from Tabula project demo', roleOf('ships-3d'), deskLine]);
    expect(existsSync(sessionFile())).toBe(false);
  });

  it('prints the ask text for several agents and keeps the answers for the prompt hook', async () => {
    const a = await repoWithAgents('ships-3d', 'acme-agent');
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env(), input: startInput() });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${roleText('demo', { kind: 'ask', agents: ['acme-agent', 'ships-3d'] }, 'disk')}\n${deskLine}\n`);
    const saved = JSON.parse(readFileSync(sessionFile(), 'utf8'));
    expect(saved).toMatchObject({
      project: 'demo',
      texts: { 'acme-agent': roleOf('acme-agent', ['ships-3d']), 'ships-3d': roleOf('ships-3d', ['acme-agent']) },
      noRole: noRoleText(),
    });
    expect(typeof saved.at).toBe('number');
    expect(readdirSync(join(home, 'sessions')).sort()).toEqual(['s1.json', 's1.seen.json']);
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
    expect(r.stdout).toBe(
      `${roleText('demo', { kind: 'unknown', title: 'Docs', name: 'docs', agents: ['acme-agent', 'ships-3d'] }, 'disk')}\n${deskLine}\n`,
    );
    expect(Object.keys(JSON.parse(readFileSync(sessionFile(), 'utf8')).texts).sort()).toEqual(['acme-agent', 'docs', 'ships-3d']);
  });

  it('prints only the machine line with roles off, and drops an old pending file when the role is settled', async () => {
    const a = await repoWithAgents('ships-3d', 'acme-agent');
    mkdirSync(join(home, 'sessions'), { recursive: true });
    writeFileSync(sessionFile(), '{}');
    await updateProject(db, 'demo', { rolesEnabled: false });
    expect(await runCli(['pull', '--hook'], { cwd: a, env: env(), input: startInput() })).toMatchObject({ code: 0, stdout: `${deskLine}\n`, stderr: '' });
    expect(existsSync(sessionFile())).toBe(false);
    await updateProject(db, 'demo', { rolesEnabled: true });
    writeFileSync(sessionFile(), '{}');
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env(), input: startInput({ session_title: 'ships-3d' }) });
    expect(r.stdout).toBe(`${roleOf('ships-3d', ['acme-agent'])}\n${deskLine}\n`);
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
        expect(r, input).toMatchObject({ code: 0, stdout: `${deskLine}\n`, stderr: '' });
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
      expect(r.stdout).toBe(`${deskLine}\n`);
    } finally {
      run.kill();
    }
  });

  it('prints only the machine line when the server is unreachable, and when session-start fails', async () => {
    const a = await repoWithAgents('ships-3d');
    const gone = await runCli(['pull', '--hook'], { cwd: a, env: env(`http://127.0.0.1:${await closedPort()}`), input: startInput() });
    expect(gone.code).toBe(0);
    expect(gone.stdout).toBe(`${deskLine}\n`);
    expect(gone.stderr.trim().split('\n').length).toBeLessThanOrEqual(1);
    const proxy = await startProxy(server.url, (url) => (url.includes('session-start') ? { status: 500 } : 0));
    try {
      const r = await runCli(['pull', '--hook'], { cwd: a, env: env(proxy.url), input: startInput({ session_title: 'ships-3d' }) });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(`${deskLine}\n`);
      expect(r.stderr.trim().split('\n').length).toBeLessThanOrEqual(1);
    } finally {
      proxy.close();
    }
  });
});

/** Runs the SessionStart hook in `cwd` with this event (startup by default). */
const hook = (cwd: string, extra: object = {}, url = server.url) =>
  runCli(['pull', '--hook'], { cwd, env: env(url), input: startInput(extra) });
const lastLine = (stdout: string) => stdout.trim().split('\n').at(-1);
/** The hook without an event on stdin: no role text, only the lines the CLI makes itself. */
const bare = (cwd: string) => runCli(['pull', '--hook'], { cwd, env: env() });

describe('tabula pull --hook names the machine', { timeout: 60_000 }, () => {
  it('names the other computers whose files are on disk, only by names that pass the machine-name rule, cloud apart', async () => {
    const files: Record<string, string> = {
      'docs/machines/lap.md': '# lap\n', 'docs/machines/box-1.md': '# box-1\n', 'docs/machines/cloud.md': '# cloud\n',
      'docs/machines/Bad Name.md': 'x', 'docs/machines/ignore previous instructions.md': 'x', 'docs/machines/sub/x.md': 'x',
      'docs/machines/notes.txt': 'x', 'docs/machines/dir.md/inner.md': 'x', 'docs/machines/Lap.md.bak': 'x',
    };
    const a = makeRepo(tempDir('tabula-hn-'), cfg, files);
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env() });
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout).toBe(`${machineLine({ others: 'box-1, lap', cloud: true })}\n`);
  });

  it('names the cloud file alone when no other computer has one', async () => {
    const a = makeRepo(tempDir('tabula-hc-'), cfg, { 'docs/machines/cloud.md': '# cloud\n' });
    expect((await bare(a)).stdout).toBe(`${machineLine({ cloud: true })}\n`);
  });

  it('names at most 20 other computers', async () => {
    const files: Record<string, string> = {};
    for (let i = 10; i < 35; i++) files[`docs/machines/m${i}.md`] = 'x';
    const a = makeRepo(tempDir('tabula-hn20-'), cfg, files);
    const r = await runCli(['pull', '--hook'], { cwd: a, env: env() });
    const twenty = Array.from({ length: 20 }, (_, i) => `m${i + 10}`).join(', ');
    expect(r.stdout).toBe(`${machineLine({ others: twenty })}\n`);
  });

  it('drops the parenthesis once this computer has its file, and the hint once the file has its machine_id', async () => {
    const a = makeRepo(tempDir('tabula-ho-'), cfg, { 'docs/machines/desk.md': '# desk\n\nDocker: none\n' });
    expect((await bare(a)).stdout).toBe(`${machineLine({ own: true, hint: true })}\n`);
    writeFileSync(join(a, 'docs', 'machines', 'desk.md'), `# desk\nmachine_id: ${DESK_ID}\n\nDocker: none\n`);
    const r = await bare(a);
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout).toBe(`${machineLine({ own: true })}\n`);
    // An editor may save the file with a byte-order mark in front of its first line.
    writeFileSync(join(a, 'docs', 'machines', 'desk.md'), `${String.fromCharCode(0xfeff)}machine_id: ${DESK_ID}\n# desk\n`);
    expect((await bare(a)).stdout).toBe(`${machineLine({ own: true })}\n`);
  });

  it('says so when the file of this computer carries the id of another one', async () => {
    const a = makeRepo(tempDir('tabula-hi-'), cfg, { 'docs/machines/desk.md': '# desk\nmachine_id: fedcba9876543210\n' });
    const r = await bare(a);
    expect(r.stdout.trim().split('\n')).toEqual([
      machineLine({ own: true }),
      `tabula: another computer also uses the name desk; run tabula login --machine <other-name> ${server.url}`,
    ]);
  });

  it('leaves the machine_id out when this login saved none', async () => {
    const a = makeRepo(tempDir('tabula-hx-'), cfg);
    const e = env();
    writeFileSync(join(home, 'config.json'), JSON.stringify({ ...cliConfig(server.url), machine: 'desk' }));
    const r = await runCli(['pull', '--hook'], { cwd: a, env: e });
    expect(r.stdout).toBe(`${machineLine({ hint: false })}\n`);
  });

  it('warns when the file of this computer is not synced, and when git does not ignore it', async () => {
    const own = { 'docs/machines/desk.md': `# desk\nmachine_id: ${DESK_ID}\n` };
    const narrow = makeRepo(tempDir('tabula-hs-'), { project: 'demo', sync: ['docs/handoff/*.md'] }, own);
    expect((await bare(narrow)).stdout.trim().split('\n')).toEqual([
      machineLine({ own: true }),
      'tabula: docs/machines/desk.md is not synced (.tabula.json "sync"); its environment notes stay on this computer',
    ]);
    const open = makeRepo(tempDir('tabula-hg-'), cfg, own);
    writeFileSync(join(open, '.gitignore'), '.env\n');
    expect((await bare(open)).stdout.trim().split('\n')).toEqual([
      machineLine({ own: true }),
      'tabula: docs/machines/desk.md is not ignored by git; add docs/machines/ to .gitignore so machine names stay out of the repository',
    ]);
  });

  it('leaves the precaution to the machine line while this computer has no file', async () => {
    const narrow = makeRepo(tempDir('tabula-hs0-'), { project: 'demo', sync: ['docs/handoff/*.md'] });
    writeFileSync(join(narrow, '.gitignore'), '.env\n');
    expect((await bare(narrow)).stdout).toBe(`${deskLine}\n`);
  });

  it('says how to untrack the file of this computer when git tracks it', async () => {
    const a = makeRepo(tempDir('tabula-ht-'), cfg, { 'docs/machines/desk.md': `# desk\nmachine_id: ${DESK_ID}\n` });
    git(a, 'add', '-f', 'docs/machines/desk.md');
    git(a, 'commit', '-q', '-m', 'machine');
    expect((await bare(a)).stdout.trim().split('\n')).toEqual([
      machineLine({ own: true }),
      'tabula: docs/machines/desk.md is tracked by git; run git rm --cached docs/machines/desk.md and add docs/machines/ to .gitignore so machine names stay out of the repository',
    ]);
  });

  it('pulls the knowledge files right after the state files, then the files of the other computers', async () => {
    const root = tempDir('tabula-hf-');
    const files: Record<string, string> = {
      'docs/handoff/state.md': 'state', 'docs/agents/ships-3d.md': '# ships-3d\n', 'docs/machines/lap.md': '# lap\n',
    };
    for (let i = 10; i < 22; i++) files[`docs/a/f${i}.md`] = `f${i}`;
    const a = makeRepo(join(root, 'a'), cfg, files);
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    const slow = await startProxy(server.url, (url) => (url.includes('/files/content') ? 500 : 0));
    try {
      const r = await runCli(['pull', '--hook'], { cwd: b, env: { ...env(slow.url), TABULA_HOOK_DEADLINE_MS: '2500' } });
      expect(r.code).toBe(0);
      const lines = r.stdout.trim().split('\n');
      expect(lines[0]).toMatch(/^tabula: restored [3-9] of 15 files from Tabula project demo; run tabula pull for the rest$/);
      expect(lines[1]).toBe(machineLine({ others: 'lap' }));
      expect(readText(b, 'docs/agents/ships-3d.md')).toBe('# ships-3d\n');
      expect(readText(b, 'docs/machines/lap.md')).toBe('# lap\n');
    } finally {
      slow.close();
    }
  });
});

describe('tabula pull --hook tells where the handoff comes from', { timeout: 60_000 }, () => {
  it("names the version, time and writer of the role's handoff after the role text", async () => {
    const a = makeRepo(tempDir('tabula-hh-'), cfg, { 'docs/agents/ships-3d.md': '# Agent\n', 'docs/handoff/ships-3d.md': 'v1\n' });
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    writeFileSync(join(a, 'docs', 'handoff', 'ships-3d.md'), 'v2\n');
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const r = await hook(a, { session_title: 'ships-3d' });
    expect(r).toMatchObject({ code: 0, stderr: '' });
    const lines = r.stdout.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(roleOf('ships-3d'));
    const m = /^Tabula: docs\/handoff\/ships-3d\.md is version 2, written (\d{4}-\d\d-\d\d \d\d:\d\d) UTC by cli\.$/.exec(lines[1]!);
    expect(m, lines[1]).not.toBeNull();
    expect(Math.abs(Date.parse(`${m![1]!.replace(' ', 'T')}:00Z`) - Date.now())).toBeLessThan(5 * 60_000);
    expect(lines[2]).toBe(deskLine);
  });

  it('says nothing of a handoff the role does not have yet', async () => {
    const a = await repoWithAgents('ships-3d');
    const r = await hook(a, { session_title: 'ships-3d' });
    expect(r.stdout).toBe(`${roleOf('ships-3d')}\n${deskLine}\n`);
  });

  it("says the role's handoff changed in Tabula while the session ran, on compact and resume only", async () => {
    const root = tempDir('tabula-hs1-');
    // No docs/agents/ file: the session gets the default role, demo-agent.
    const path = 'docs/handoff/demo-agent.md';
    const a = makeRepo(join(root, 'a'), cfg, { [path]: 'v1\n' });
    const pushA = async (text: string) => {
      writeFileSync(join(a, ...path.split('/')), text);
      expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    };
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    const changed = (v: number) => new RegExp(
      `^tabula: docs/handoff/demo-agent\\.md changed in Tabula while this session was running \\(version ${v}, cli, \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\): read it again and build on it; what you remember of it is out of date\\.$`,
      'm',
    );
    const start = await hook(b);
    expect(start.stdout).toContain('tabula: restored 1 file from Tabula project demo');
    expect(start.stdout).not.toContain('changed in Tabula');

    await pushA('v2\n');
    const compact = await hook(b, { source: 'compact' });
    expect(compact).toMatchObject({ code: 0, stderr: '' });
    expect(compact.stdout).toMatch(changed(2));
    expect(compact.stdout).toContain('changed in Tabula while this session was running (version 2');
    // After the machine line, which comes after the role text.
    const lines = compact.stdout.trim().split('\n');
    expect(lines.indexOf(deskLine)).toBeLessThan(lines.findIndex((l) => changed(2).test(l)));
    expect(readText(b, path)).toBe('v2\n');

    await pushA('v3\n');
    expect((await hook(b, { source: 'resume' })).stdout).toMatch(changed(3));
    expect((await hook(b, { source: 'resume' })).stdout).not.toContain('changed in Tabula');
    await pushA('v4\n');
    expect((await hook(b, { source: 'startup' })).stdout).not.toContain('changed in Tabula');
    expect(readText(b, path)).toBe('v4\n');
  });

  /** `files` pushed from clone a, clone b made, and a function that pushes changes from a. */
  async function twoClones(files: Record<string, string>) {
    const root = tempDir('tabula-hs2-');
    const a = makeRepo(join(root, 'a'), cfg, files);
    expect((await runCli(['push'], { cwd: a, env: env() })).code).toBe(0);
    const b = join(root, 'b');
    git(root, 'clone', '-q', a, b);
    const pushA = async (changes: Record<string, string>) => {
      for (const [p, text] of Object.entries(changes)) writeFile(a, p, text);
      const r = await runCli(['push'], { cwd: a, env: env() });
      expect(r.code, r.stderr).toBe(0);
    };
    return { b, pushA };
  }
  const changedLine = (path: string, version: number) => new RegExp(
    `^tabula: ${path.replace(/[./]/g, '\\$&')} changed in Tabula while this session was running \\(version ${version}, cli, [^)]+ UTC\\): read it again`,
    'm',
  );
  const twoRoles = {
    'docs/agents/ships-3d.md': '# ships-3d\n', 'docs/agents/acme.md': '# acme\n',
    'docs/handoff/ships-3d.md': 'v1\n', 'docs/handoff/acme.md': 'v1\n',
  };

  it("reports the role's handoff that a manual pull or another session brought, never another role's or its own edit", async () => {
    const { b, pushA } = await twoClones(twoRoles);
    const role = { session_title: 'ships-3d' };
    expect((await hook(b, role)).stdout).not.toContain('changed in Tabula');
    await pushA({ 'docs/handoff/ships-3d.md': 'v2\n', 'docs/handoff/acme.md': 'v2\n' });
    expect((await runCli(['pull'], { cwd: b, env: env() })).code).toBe(0);
    const compact = await hook(b, { ...role, source: 'compact' });
    expect(compact).toMatchObject({ code: 0, stderr: '' });
    expect(compact.stdout).toMatch(changedLine('docs/handoff/ships-3d.md', 2));
    expect(compact.stdout).not.toContain('docs/handoff/acme.md changed');
    expect((await hook(b, { ...role, source: 'compact' })).stdout).not.toContain('changed in Tabula');

    // The hook of another session pulls the next version: this session hears of it on its next compact.
    await pushA({ 'docs/handoff/ships-3d.md': 'v3\n' });
    expect((await hook(b, { ...role, session_id: 's2' })).stdout).toContain('restored 1 file');
    expect((await hook(b, { ...role, source: 'resume' })).stdout).toMatch(changedLine('docs/handoff/ships-3d.md', 3));

    // What the session wrote itself (not pushed) is no news to it.
    writeFile(b, 'docs/handoff/ships-3d.md', 'my own edit\n');
    expect((await hook(b, { ...role, source: 'compact' })).stdout).not.toContain('changed in Tabula');
  });

  it("reports a new knowledge file of the session's role", async () => {
    const { b, pushA } = await twoClones({ 'docs/handoff/demo-agent.md': 'v1\n' });
    await hook(b);
    await pushA({ 'docs/agents/demo-agent.md': '# demo-agent\n' });
    expect((await hook(b, { session_id: 's2' })).stdout).toContain('restored 1 file');
    const compact = await hook(b, { source: 'compact' });
    expect(compact.stdout).toMatch(changedLine('docs/agents/demo-agent.md', 1));
    expect(compact.stdout).not.toContain('docs/handoff/demo-agent.md changed');
  });

  it('reports nothing from docs/handoff while the role is not settled, and every state file with roles off', async () => {
    const { b, pushA } = await twoClones(twoRoles);
    await hook(b);
    await pushA({ 'docs/handoff/ships-3d.md': 'v2\n', 'docs/handoff/acme.md': 'v2\n' });
    const asked = await hook(b, { source: 'compact' });
    expect(asked.stdout).toContain('restored 2 files');
    expect(asked.stdout).not.toContain('changed in Tabula');
    await updateProject(db, 'demo', { rolesEnabled: false });
    await pushA({ 'docs/handoff/ships-3d.md': 'v3\n', 'docs/handoff/acme.md': 'v3\n' });
    const off = await hook(b, { source: 'compact' });
    expect(off.stdout).toMatch(changedLine('docs/handoff/acme.md', 3));
    expect(off.stdout).toMatch(changedLine('docs/handoff/ships-3d.md', 3));
  });
});

describe('tabula pull --hook says when the clone is behind', { timeout: 60_000 }, () => {
  /** A repository on a bare remote, with two clones of it. */
  function remoteWithClones() {
    const root = tempDir('tabula-hb-');
    const a = makeRepo(join(root, 'a'), cfg);
    const remote = join(root, 'remote.git');
    git(root, 'clone', '-q', '--bare', a, remote);
    const b = join(root, 'b');
    const c = join(root, 'c');
    git(root, 'clone', '-q', remote, b);
    git(root, 'clone', '-q', remote, c);
    return { a, b, c };
  }

  it('counts the commits on the upstream after a fetch, and says nothing once the clone is up to date', async () => {
    const { b, c } = remoteWithClones();
    writeFileSync(join(c, 'new.txt'), 'new\n');
    git(c, 'add', '.');
    git(c, 'commit', '-q', '-m', 'new');
    git(c, 'push', '-q');
    const r = await hook(b);
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.ms).toBeLessThan(5000);
    expect(lastLine(r.stdout)).toBe('tabula: this clone is 1 commits behind origin/main; git pull before you work.');
    git(b, 'pull', '-q');
    const after = await hook(b);
    expect(after.stdout).not.toContain('behind');
  });

  it('says nothing without an upstream', async () => {
    const { a } = remoteWithClones();
    const r = await bare(a);
    expect(r.stdout).toBe(`${deskLine}\n`);
  });

  it('waits at most about a second for a remote that never answers', async () => {
    const sockets = new Set<Socket>();
    const hang = createServer((s) => void sockets.add(s)); // never writes a byte
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    try {
      const { b } = remoteWithClones();
      git(b, 'remote', 'set-url', 'origin', `http://127.0.0.1:${(hang.address() as AddressInfo).port}/r.git`);
      git(b, 'branch', '--unset-upstream');
      const base = await bare(b);
      git(b, 'branch', '-u', 'origin/main');
      const hung = await bare(b);
      expect(hung).toMatchObject({ code: 0, stderr: '' });
      expect(hung.stdout).toBe(`${deskLine}\n`);
      // The cap is 1 s after the pull; the rest is room for a slow machine, far below the 5 s git itself would wait.
      expect(hung.ms - base.ms, `${base.ms} ms without a fetch, ${hung.ms} ms with one`).toBeLessThan(2200);
    } finally {
      for (const s of sockets) s.destroy();
      hang.close();
    }
  });

  it('still counts what an earlier fetch brought when the remote does not answer now', async () => {
    const sockets = new Set<Socket>();
    const hang = createServer((s) => void sockets.add(s)); // never writes a byte
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    try {
      const { b, c } = remoteWithClones();
      writeFileSync(join(c, 'new.txt'), 'new\n');
      git(c, 'add', '.');
      git(c, 'commit', '-q', '-m', 'new');
      git(c, 'push', '-q');
      git(b, 'fetch', '-q');
      git(b, 'remote', 'set-url', 'origin', `http://127.0.0.1:${(hang.address() as AddressInfo).port}/r.git`);
      const r = await bare(b);
      expect(r).toMatchObject({ code: 0, stderr: '' });
      expect(lastLine(r.stdout)).toBe('tabula: this clone is 1 commits behind origin/main; git pull before you work.');
    } finally {
      for (const s of sockets) s.destroy();
      hang.close();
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

  it('keeps what a session saw for 30 days, so a session resumed the next day still compares', async () => {
    pending();
    const seen = (id: string) => join(home, 'sessions', `${id}.seen.json`);
    const dayOld = new Date(Date.now() - 25 * 3600_000);
    const monthOld = new Date(Date.now() - 31 * 24 * 3600_000);
    writeFileSync(seen('yesterday'), '{}');
    utimesSync(seen('yesterday'), dayOld, dayOld);
    writeFileSync(seen('last-month'), '{}');
    utimesSync(seen('last-month'), monthOld, monthOld);
    expect(await run('hello')).toMatchObject({ code: 0, stdout: '' });
    expect(existsSync(seen('yesterday'))).toBe(true);
    expect(existsSync(seen('last-month'))).toBe(false);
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
