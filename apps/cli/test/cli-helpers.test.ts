import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

type Status = 'in-sync' | 'new' | 'changed' | 'newer-on-server' | 'conflict' | 'missing-locally' | 'deleted-on-server' | 'gone';
type CliModule = {
  VERSION: string;
  MAX_BYTES: number;
  matchesAny(path: string, patterns: string[]): boolean;
  isEnvFile(path: string): boolean;
  isSafeRelPath(path: string): boolean;
  classify(e: { local: string | null; base: string | null; server: string | null }): Status;
  checkText(bytes: Uint8Array): { ok: true; text: string } | { ok: false; reason: string };
  parseArgs(argv: string[]): { cmd: string | undefined; args: string[]; flags: Set<string>; values: Record<string, string> };
  MACHINE_NAME: RegExp;
  machineFromHostname(hostname: string): string;
  currentMachine(): { name: string; id: string | null };
  writeConfigFile(data: unknown, o?: { until?: number; unless?: () => boolean }): string | null;
  endLogin(meta: { revocation_endpoint?: unknown }, base: string, oauth: { refresh_token: string; client_id: string }): Promise<void>;
  newToken(): string;
  conflictText(c: { local: string; server: string; token: string; machine: string; version: number; at: string; by: string }): string;
  hasConflictMarker(text: string, token: string): boolean;
  goneItems(before: string, after: string): string[];
  backupStamp(now: Date): string;
  backupLocal(repo: { root: string; gitDir: string }, path: string, bytes: Uint8Array, now?: Date): string;
  pullFailure(error: unknown, o: { hook: boolean; deadline?: number; now?: number }): 'deadline' | 'stop' | 'skip' | 'failed';
  makeApi(
    conn: { url: string; oauth: { access_token: string; expires_at: number; refresh_token: string; client_id: string } },
    deadline?: number,
  ): (method: string, path: string) => Promise<unknown>;
};

const CLI_URL = new URL('../tabula.mjs', import.meta.url);
// A non-literal specifier keeps TypeScript from looking for type declarations of the plain .mjs file.
const cli = (await import(CLI_URL.href)) as CliModule;

describe('glob matching', () => {
  it.each([
    ['docs/**', 'docs/a.md', true],
    ['docs/**', 'docs/x/y/z.md', true],
    ['docs/**', 'docsx/a.md', false],
    ['docs/**', 'docs', false],
    ['**/docs/handoff/*.md', 'docs/handoff/s.md', true],
    ['**/docs/handoff/*.md', 'series/a/docs/handoff/s.md', true],
    ['**/docs/handoff/*.md', 'docs/handoff/x/s.md', false],
    ['docs/handoff/*.md', 'docs/handoff/.hidden.md', true],
    ['.superpowers/sdd/*/progress.md', '.superpowers/sdd/plan-1/progress.md', true],
    ['.superpowers/sdd/*/progress.md', '.superpowers/sdd/a/b/progress.md', false],
    ['series/*/docs/handoff/**', 'series/station/docs/handoff/2026-10-26.md', true],
    ['a?.md', 'ab.md', true],
    ['a?.md', 'a/.md', false],
    ['docs/(x)+.md', 'docs/(x)+.md', true],
    ['docs/(x)+.md', 'docs/xx.md', false],
    ['**', 'anything/at/all.md', true],
    ['*.md', 'docs/a.md', false],
  ])('%s matches %s: %s', (glob, path, expected) => expect(cli.matchesAny(path, [glob])).toBe(expected));
});

describe('path safety', () => {
  it.each(['.env', 'docs/.env', 'a/b/.env.local', '.env.production', '.ENV', 'docs/.Env.local', '.env.', '.env '])('%j is an env file', (p) => expect(cli.isEnvFile(p)).toBe(true));
  it.each(['.envrc', '.ENVRC', 'env.md', 'docs/my.env'])('%s is not an env file', (p) => expect(cli.isEnvFile(p)).toBe(false));
  it.each(['docs/a.md', 'docs/plány/stav s medzerou.md', 'docs/git~notes.md', 'git~x/a'])('%s is safe', (p) => expect(cli.isSafeRelPath(p)).toBe(true));
  it.each([
    '', '/etc/passwd', 'C:/x', 'a\\b', '../a', 'a/../b', 'a//b', './a', '.git/hooks/pre-commit', 'node_modules/x',
    '.GIT/hooks/x', '.git./config', '.git /x', 'Node_Modules/x', 'a/.Git/x', 'a/.. /b',
    'GIT~1/hooks/x', 'git~2/x', 'docs/Git~12./x', '.git::$INDEX_ALLOCATION/x', 'a:b/c', 'docs/a:b.md',
    `a${String.fromCharCode(0)}b`,
  ])('%j is unsafe', (p) => expect(cli.isSafeRelPath(p)).toBe(false));
});

describe('classify', () => {
  it.each([
    [{ local: 'a', base: null, server: null }, 'new'],
    [{ local: 'a', base: 'a', server: null }, 'deleted-on-server'],
    [{ local: 'b', base: 'a', server: null }, 'changed'],
    [{ local: null, base: null, server: 's' }, 'missing-locally'],
    [{ local: null, base: 's', server: 's' }, 'missing-locally'],
    [{ local: null, base: 'a', server: null }, 'gone'],
    [{ local: 's', base: null, server: 's' }, 'in-sync'],
    [{ local: 'b', base: 'a', server: 'a' }, 'changed'],
    [{ local: 'a', base: 'a', server: 's' }, 'newer-on-server'],
    [{ local: 'b', base: 'a', server: 's' }, 'conflict'],
    [{ local: 'b', base: null, server: 's' }, 'conflict'],
  ] as const)('%j → %s', (entry, expected) => expect(cli.classify(entry)).toBe(expected));
});

describe('checkText', () => {
  it('keeps a BOM and CRLF so the server hashes the same bytes', () => {
    const text = `${String.fromCharCode(0xfeff)}# A\r\nčítaj\r\n`;
    expect(cli.checkText(Buffer.from(text, 'utf8'))).toEqual({ ok: true, text });
  });

  it('refuses NUL bytes, invalid UTF-8 and more than 1 MiB', () => {
    expect(cli.checkText(Buffer.from([0x61, 0x00]))).toMatchObject({ ok: false, reason: expect.stringMatching(/^binary/) });
    expect(cli.checkText(Buffer.from([0xc3, 0x28]))).toEqual({ ok: false, reason: 'not valid UTF-8' });
    expect(cli.checkText(Buffer.alloc(cli.MAX_BYTES, 0x61))).toMatchObject({ ok: true });
    expect(cli.checkText(Buffer.alloc(cli.MAX_BYTES + 1, 0x61))).toMatchObject({
      ok: false, reason: expect.stringMatching(/^larger than 1 MiB/),
    });
  });
});

describe('command line', () => {
  it('splits the command, the arguments and the flags', () => {
    expect(cli.parseArgs(['push', '--force', 'x'])).toEqual({ cmd: 'push', args: ['x'], flags: new Set(['--force']), values: {} });
  });

  it.each([
    [['login', '--machine', 'lap', 'https://x']],
    [['login', '--machine=lap', 'https://x']],
  ])('takes the value of %j', (argv) => {
    const parsed = cli.parseArgs(argv);
    expect(parsed).toMatchObject({ cmd: 'login', args: ['https://x'], values: { machine: 'lap' } });
    expect(parsed.flags).toEqual(new Set(['--machine']));
  });

  it.each([
    [['history', 'p', '--output'], '--output needs a value'],
    [['login', '--machine', '--no-browser'], '--machine needs a value'],
    [['login', '--machine=', 'https://x'], '--machine needs a value'],
  ])('refuses %j', (argv, message) => expect(() => cli.parseArgs(argv)).toThrow(message));

  it('reports a missing value as a usage error, and a hook still exits 0', () => {
    const file = fileURLToPath(CLI_URL);
    const run = (...args: string[]) => spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', input: '' });
    expect(run('login', '--machine')).toMatchObject({ status: 1, stderr: 'tabula: --machine needs a value\n' });
    for (const cmd of ['pull', 'prompt']) {
      expect(run(cmd, '--hook', '--machine')).toMatchObject({ status: 0, stderr: 'tabula: --machine needs a value\n' });
    }
  });

  it('runs only when started directly, and answers --version and unknown commands', () => {
    const file = fileURLToPath(CLI_URL);
    expect(execFileSync(process.execPath, [file, '--version'], { encoding: 'utf8' }).trim()).toBe(cli.VERSION);
    expect(() => execFileSync(process.execPath, [file, 'bogus'], { encoding: 'utf8', stdio: 'pipe' })).toThrow(/unknown command "bogus"/);
  });
});

describe('pull failures', () => {
  const tagged = (tags: object) => Object.assign(new Error('x'), tags);

  it.each([
    // A timeout in hook mode is the deadline's even when it fires a millisecond before Date.now() reaches it.
    [tagged({ unreachable: true, timedOut: true }), true, 999, 'deadline'],
    [tagged({ unreachable: true }), true, 1000, 'deadline'],
    [new Error('EPERM'), true, 1001, 'deadline'],
    [tagged({ unreachable: true, timedOut: true }), false, 999, 'stop'],
    [tagged({ unreachable: true, timedOut: false }), true, 500, 'stop'],
    [tagged({ rejected: true }), true, 500, 'stop'],
    [tagged({ rejected: true }), false, 500, 'stop'],
    [tagged({ refusal: true }), false, 500, 'skip'],
    [new Error('EPERM'), false, 500, 'failed'],
    [new Error('EPERM'), true, 500, 'failed'],
  ] as const)('error %j in hook mode %s at %i (deadline 1000) → %s', (error, hook, now, expected) => {
    expect(cli.pullFailure(error, { hook, deadline: 1000, now })).toBe(expected);
  });

  const listen = async (s: Server | ReturnType<typeof createHttpServer>) => {
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  };

  it('makeApi tags a timeout, a refused connection and a rejected token', async () => {
    const oauth = { access_token: 't', expires_at: Date.now() + 3600_000, refresh_token: 'r', client_id: 'c' };
    const sockets = new Set<Socket>();
    const hang = createServer((s) => void sockets.add(s));
    const reject = createHttpServer((_, res) => res.writeHead(401, { 'content-type': 'application/json' }).end('{}'));
    try {
      const hangUrl = await listen(hang);
      await expect(cli.makeApi({ url: hangUrl, oauth }, Date.now() + 100)('GET', '/x'))
        .rejects.toMatchObject({ unreachable: true, timedOut: true });
      const rejectUrl = await listen(reject);
      await expect(cli.makeApi({ url: rejectUrl, oauth })('GET', '/x')).rejects.toMatchObject({ rejected: true });
      await new Promise<void>((r) => reject.close(() => r()));
      await expect(cli.makeApi({ url: rejectUrl, oauth })('GET', '/x')).rejects.toMatchObject({ unreachable: true, timedOut: false });
    } finally {
      for (const s of sockets) s.destroy();
      hang.close();
      if (reject.listening) reject.close();
    }
  });
});

describe('machine names', () => {
  it.each([
    ['DESKTOP-AB12CD', 'desktop-ab12cd'],
    ['My Laptop.local', 'my-laptop-local'],
    ['Žltý_Kôň', 'zlty-kon'],
    ['---', 'pc'],
    ['', 'pc'],
    ['CLOUD', 'pc'],
    [`${'a'.repeat(25)}-bcde`, 'a'.repeat(25)],
  ])('a name from the hostname %j is %s', (from, name) => expect(cli.machineFromHostname(from)).toBe(name));

  it('keeps a long hostname within the rule', () => {
    const name = cli.machineFromHostname('abcdefghij'.repeat(3));
    expect(name).toBe('abcdefghijabcdefghijabcdef');
    expect(name).toMatch(cli.MACHINE_NAME);
  });

  it.each(['desk', 'box-1', 'a', 'a'.repeat(26)])('accepts %s', (name) => expect(cli.MACHINE_NAME.test(name)).toBe(true));
  it.each(['a.b', 'a_b', '-a', 'a-', 'A', '', 'a'.repeat(27)])('refuses %j', (name) => expect(cli.MACHINE_NAME.test(name)).toBe(false));

  it('reads this machine from config.json and falls back to the hostname', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabula-machine-'));
    vi.stubEnv('TABULA_HOME', home);
    const saved = (config: string) => {
      writeFileSync(join(home, 'config.json'), config);
      return cli.currentMachine();
    };
    const fallback = { name: cli.machineFromHostname(hostname()), id: null };
    try {
      expect(cli.currentMachine()).toEqual(fallback);
      expect(saved('{"machine":"desk","machine_id":"0123456789abcdef"}')).toEqual({ name: 'desk', id: '0123456789abcdef' });
      expect(saved('{"machine":"desk","machine_id":"not hex"}')).toEqual({ name: 'desk', id: null });
      expect(saved('{"machine":"cloud","machine_id":"0123456789abcdef"}')).toEqual(fallback);
      expect(saved('{"machine":"A.B","machine_id":"0123456789abcdef"}')).toEqual(fallback);
      expect(saved('{"machine":7}')).toEqual(fallback);
      expect(saved('not json')).toEqual(fallback);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('login helpers', () => {
  it('writes config.json only while the precondition allows it, and leaves no temporary file', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabula-config-'));
    vi.stubEnv('TABULA_HOME', home);
    try {
      writeFileSync(join(home, 'config.json'), '{"url":"http://a"}');
      expect(cli.writeConfigFile({ url: 'http://b' }, { unless: () => true })).toBeNull();
      expect(readFileSync(join(home, 'config.json'), 'utf8')).toBe('{"url":"http://a"}');
      expect(readdirSync(home)).toEqual(['config.json']);
      expect(cli.writeConfigFile({ url: 'http://c' }, { unless: () => false })).toBe(join(home, 'config.json'));
      expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))).toEqual({ url: 'http://c' });
      expect(readdirSync(home)).toEqual(['config.json']);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('sends the previous refresh token only to a revocation endpoint on the server\'s own origin', async () => {
    const bodies: string[] = [];
    const server = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => (bodies.push(`${req.url} ${body}`), res.end()));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const oauth = { refresh_token: 'old-refresh', client_id: 'old-client' };
    try {
      await cli.endLogin({ revocation_endpoint: `${base}/oauth/revoke` }, base, oauth);
      expect(bodies).toEqual(['/oauth/revoke token=old-refresh&client_id=old-client']);
      for (const endpoint of ['http://localhost:1/oauth/revoke', `${base.replace('http:', 'https:')}/oauth/revoke`, 'not a url', undefined]) {
        await cli.endLogin({ revocation_endpoint: endpoint }, base, oauth);
      }
      await cli.endLogin({ revocation_endpoint: `${base}/oauth/revoke` }, 'http://127.0.0.2:1', oauth);
      expect(bodies).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  it('never follows a redirect with a token: revocation and the API refuse it', async () => {
    const seen: string[] = [];
    const server = createHttpServer((req, res) => {
      seen.push(req.url ?? '');
      if (req.url === '/elsewhere') return void res.end('{}');
      res.writeHead(307, { location: '/elsewhere' }).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await cli.endLogin({ revocation_endpoint: `${base}/oauth/revoke` }, base, { refresh_token: 'r', client_id: 'c' });
      const oauth = { access_token: 'a', expires_at: Date.now() + 3600_000, refresh_token: 'r', client_id: 'c' };
      await expect(cli.makeApi({ url: base, oauth })('GET', '/api/x')).rejects.toMatchObject({ unreachable: true });
      expect(seen).toEqual(['/oauth/revoke', '/api/x']);
    } finally {
      spy.mockRestore();
      server.close();
    }
  });

  it('a revocation that cannot reach the server leaves one line and no token', async () => {
    const gone = createHttpServer();
    await new Promise<void>((r) => gone.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(gone.address() as AddressInfo).port}`;
    await new Promise((r) => gone.close(r));
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => (written.push(String(chunk)), true));
    try {
      await cli.endLogin({ revocation_endpoint: `${base}/oauth/revoke` }, base, { refresh_token: 'old-refresh', client_id: 'old-client' });
    } finally {
      spy.mockRestore();
    }
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^tabula: the previous login of this computer could not be ended \(.+\); revoke it on the Security page of Tabula\n$/);
    expect(written[0]).not.toContain('old-refresh');
  });
});

describe('conflict markers', () => {
  it('sees an opening marker behind a byte-order mark at the start of the file', () => {
    const token = '0123456789abcdef';
    const text = cli.conflictText({ local: 'a', server: 'b', token, machine: 'desk', version: 2, at: '2026-12-27 10:00', by: 'x' });
    const opening = text.split('\n')[0]!;
    expect(cli.hasConflictMarker(`${String.fromCharCode(0xfeff)}${opening}\nmerged\n`, token)).toBe(true);
    expect(cli.hasConflictMarker(`merged\n${String.fromCharCode(0xfeff)}${opening}\n`, token)).toBe(false);
  });

  const token = '0123456789abcdef';

  it('makes a token of 16 hex characters, a new one each time', () => {
    expect(cli.newToken()).toMatch(/^[0-9a-f]{16}$/);
    expect(cli.newToken()).not.toBe(cli.newToken());
  });

  it('puts both versions between markers, each ending with a line break', () => {
    const at = '2026-01-02 03:04';
    const expected = `<<<<<<< tabula-conflict ${token} this computer (desk)\nmine\n=======\ntheirs\n`
      + `>>>>>>> tabula-conflict ${token} Tabula version 7, ${at} UTC, tabula-cli-lap\n`;
    const c = { token, machine: 'desk', version: 7, at, by: 'tabula-cli-lap' };
    expect(cli.conflictText({ ...c, local: 'mine', server: 'theirs' })).toBe(expected);
    expect(cli.conflictText({ ...c, local: 'mine\n', server: 'theirs\n' })).toBe(expected);
  });

  it.each([
    [`<<<<<<< tabula-conflict ${token} this computer (desk)\ntext\n`, true],
    [`text\r\n>>>>>>> tabula-conflict ${token} Tabula version 7\r\n`, true],
    [`<<<<<<< tabula-conflict fedcba9876543210 this computer (desk)\n`, false],
    [` <<<<<<< tabula-conflict ${token} this computer (desk)\n`, false],
    ['=======\n', false],
  ])('finds a marker of its own token in %j: %s', (text, expected) => expect(cli.hasConflictMarker(text, token)).toBe(expected));
});

describe('gone items', () => {
  it('lists the list items and headings that are no longer there', () => {
    expect(cli.goneItems('# A\n- x\n- y\ntext\n', '# A\n- y\n')).toEqual(['- x']);
  });

  it('compares trimmed lines, keeps the old order and lists each once', () => {
    const before = '## B\n  * one\n12. two\n- x\n- x\n- kept\nplain\n-dash\n';
    expect(cli.goneItems(before, '    - kept\r\n')).toEqual(['## B', '* one', '12. two', '- x']);
  });
});

describe('backup stamp', () => {
  it('is the UTC time down to milliseconds', () => {
    expect(cli.backupStamp(new Date('2026-01-02T03:04:05.006Z'))).toBe('20260102-030405-006');
  });
});

describe('backupLocal', () => {
  it('keeps the copy in the git directory under the stamp, adds -2 and -3 when taken, and names it from the root', () => {
    const root = mkdtempSync(join(tmpdir(), 'tabula-bk-'));
    try {
      const repo = { root, gitDir: join(root, '.git') };
      mkdirSync(repo.gitDir);
      const now = new Date('2026-01-02T03:04:05.006Z');
      const first = cli.backupLocal(repo, 'docs/handoff/a.md', Buffer.from('one'), now);
      const second = cli.backupLocal(repo, 'docs/handoff/a.md', Buffer.from('two'), now);
      const third = cli.backupLocal(repo, 'docs/handoff/a.md', Buffer.from('three'), now);
      expect([first, second, third]).toEqual([
        '.git/tabula-backup/20260102-030405-006/docs/handoff/a.md',
        '.git/tabula-backup/20260102-030405-006-2/docs/handoff/a.md',
        '.git/tabula-backup/20260102-030405-006-3/docs/handoff/a.md',
      ]);
      expect(readFileSync(join(root, ...second.split('/')), 'utf8')).toBe('two');
      // Another file in the same second goes to the first folder.
      expect(cli.backupLocal(repo, 'docs/b.md', Buffer.from('b'), now)).toBe('.git/tabula-backup/20260102-030405-006/docs/b.md');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gives an absolute path when the git directory is outside the root (a linked worktree)', () => {
    const base = mkdtempSync(join(tmpdir(), 'tabula-bkw-'));
    try {
      const repo = { root: join(base, 'wt'), gitDir: join(base, 'main', '.git', 'worktrees', 'wt') };
      mkdirSync(repo.root);
      const path = cli.backupLocal(repo, 'docs/a.md', Buffer.from('x'), new Date('2026-01-02T03:04:05.006Z'));
      expect(path).toBe(join(repo.gitDir, 'tabula-backup', '20260102-030405-006', 'docs', 'a.md'));
      expect(readFileSync(path, 'utf8')).toBe('x');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
