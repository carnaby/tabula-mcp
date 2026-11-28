import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll } from 'vitest';
import type { Config } from '../../src/config.js';
import type { Db } from '../../src/db/client.js';
import { buildApp } from '../../src/http/app.js';
import { testConfig } from '../helpers.js';

export const CLI = fileURLToPath(new URL('../../../cli/tabula.mjs', import.meta.url));

/** A real Tabula server on an ephemeral port, for the CLI to talk to. */
export function useServer(db: Db, config: Config = testConfig()): { url: string } {
  const server = { url: '' };
  let app: FastifyInstance | undefined;
  beforeAll(async () => {
    app = await buildApp({ config, db });
    await app.listen({ port: 0, host: '127.0.0.1' });
    server.url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  afterAll(() => app?.close());
  return server;
}

export type RunResult = { code: number; stdout: string; stderr: string; ms: number };

/** Async on purpose: spawnSync would block the event loop, and the server under test runs in this process. */
export function runCli(
  args: string[],
  opts: { cwd: string; env?: Record<string, string | undefined>; input?: string; cli?: string },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const env: Record<string, string | undefined> = { ...process.env, ...opts.env };
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
    const child = spawn(process.execPath, [opts.cli ?? CLI, ...args], { cwd: opts.cwd, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end(opts.input ?? '');
  });
}

/** The CLI running in the background, for commands that wait for something (tabula login waits for the browser). */
export function spawnCli(args: string[], opts: { cwd: string; env?: Record<string, string | undefined>; keepStdin?: boolean }) {
  const env: Record<string, string | undefined> = { ...process.env, ...opts.env };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const started = Date.now();
  const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd, env, windowsHide: true });
  let stdout = '';
  let stderr = '';
  let closed = false;
  const waiters: Array<{ re: RegExp; resolve: (m: RegExpExecArray) => void; reject: (e: Error) => void }> = [];
  const check = () => {
    for (const w of [...waiters]) {
      const m = w.re.exec(stderr);
      if (m) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      } else if (closed) {
        waiters.splice(waiters.indexOf(w), 1);
        w.reject(new Error(`the CLI exited without printing ${w.re}; stderr: ${stderr}`));
      }
    }
  };
  child.stdout.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', (d: string) => {
    stderr += d;
    check();
  });
  const done = new Promise<RunResult>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      closed = true;
      check();
      resolve({ code: code ?? -1, stdout, stderr, ms: Date.now() - started });
    });
  });
  if (!opts.keepStdin) child.stdin.end(); // keepStdin: a stdin that never closes, as a hook runner might leave it
  return {
    done,
    waitFor: (re: RegExp) => new Promise<RegExpExecArray>((resolve, reject) => {
      waiters.push({ re, resolve, reject });
      check();
    }),
    kill: () => void child.kill(),
  };
}

export const tempDir = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], {
    cwd, encoding: 'utf8',
  });
}

export function writeFile(root: string, path: string, content: string | Buffer): void {
  const abs = join(root, ...path.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

export const readText = (root: string, path: string): string => readFileSync(join(root, ...path.split('/')), 'utf8');

/** A committed repository with .tabula.json and a .gitignore that hides docs/ and .env; `files` are left untracked. */
export function makeRepo(dir: string, tabulaJson: object, files: Record<string, string | Buffer> = {}): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.gitignore'), 'docs/\n.env\n');
  writeFileSync(join(dir, '.tabula.json'), JSON.stringify(tabulaJson));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  for (const [path, content] of Object.entries(files)) writeFile(dir, path, content);
  return dir;
}

/**
 * A proxy in front of the test server for the CLI's requests (bodies included). `behave` returns how many ms to hold a
 * request back, 'drop' to close the connection without an answer, or { status } to answer that status itself.
 */
export async function startProxy(
  target: string,
  behave: (url: string) => number | 'drop' | { status: number; body?: string },
): Promise<{ url: string; close: () => void }> {
  const proxy = createServer((req, res) => {
    void (async () => {
      const d = behave(req.url ?? '');
      if (d === 'drop') return void res.destroy();
      if (typeof d === 'object') return void res.writeHead(d.status, { 'content-type': 'application/json' }).end(d.body ?? '{}');
      if (d > 0) await new Promise((r) => setTimeout(r, d));
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const headers: Record<string, string> = { authorization: String(req.headers.authorization) };
        if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const r = await fetch(target + req.url, { method: req.method, headers, body });
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
        res.end(Buffer.from(await r.arrayBuffer()));
      } catch {
        res.destroy();
      }
    })();
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    close: () => {
      proxy.closeAllConnections();
      proxy.close();
    },
  };
}
