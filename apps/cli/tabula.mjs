#!/usr/bin/env node
// tabula: keeps a repository's untracked files (handoff state, private specs and plans) in a Tabula server.
// One dependency-free ES module for Node >= 22; the Tabula server serves it at GET /cli/tabula.mjs.
// The server also imports this file for its glob matcher (src/domain/glob.ts): importing it must stay free of side
// effects beyond defining functions and constants.
// Exit codes: 0 OK, 1 error, 2 finished with conflicts.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = '2.2.1';
/** 1 MiB, the server's limit for one file. */
export const MAX_BYTES = 1048576;
export const DEFAULT_STATE = ['docs/handoff/*.md', '**/docs/handoff/*.md'];

// ------------------------------------------------------------------ pure helpers (unit-tested)

/** "**" never spans a line break, as in the regex translation this matcher replaced. */
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/**
 * One path segment against one pattern segment: "*" is any run of characters, "?" is one, the rest is literal.
 * Two pointers that go back only to the last "*": O(pattern × segment), never exponential.
 */
function segmentMatch(pattern, text) {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] !== '*' && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

/**
 * Glob over POSIX paths: a "**" segment spans directories (zero or more in the middle, one or more at the end), "*"
 * stays within one segment, "?" is one character. Matched segment by segment with dynamic programming, so the time
 * is bounded by pattern length × path length whatever the pattern (the server matches paths that agents choose).
 */
export function globMatch(glob, path) {
  const pat = glob.split('/');
  const segs = path.split('/');
  const n = segs.length;
  const plain = segs.map((s) => !LINE_BREAK.test(s));
  // next[j]: pattern segments after the current one match path segments j..n-1.
  let next = new Uint8Array(n + 1);
  next[n] = 1;
  for (let i = pat.length - 1; i >= 0; i--) {
    const row = new Uint8Array(n + 1);
    if (pat[i] === '**' && i === pat.length - 1) {
      for (let j = n - 1; j >= 0; j--) row[j] = plain[j] && (j === n - 1 || row[j + 1]) ? 1 : 0;
    } else if (pat[i] === '**') {
      row[n] = next[n];
      for (let j = n - 1; j >= 0; j--) row[j] = next[j] || (plain[j] && row[j + 1]) ? 1 : 0;
    } else {
      for (let j = 0; j < n; j++) row[j] = next[j + 1] && segmentMatch(pat[i], segs[j]) ? 1 : 0;
    }
    next = row;
  }
  return next[0] === 1;
}

export function matchesAny(path, patterns) {
  return patterns.some((p) => globMatch(p, path));
}

/**
 * .env and .env.* in any folder are never uploaded, whatever the patterns say. Case-insensitive and without trailing
 * dots and spaces, like the server (".ENV" and ".env " are the same file on Windows); .envrc stays allowed.
 */
export function isEnvFile(path) {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase().replace(/[. ]+$/, '');
  return name === '.env' || name.startsWith('.env.');
}

const BLOCKED_SEGMENTS = new Set(['', '.', '..', '.git', 'node_modules']);

/**
 * A relative POSIX path that stays inside the repository and outside .git and node_modules.
 * Segments are compared the way the server does (src/domain/files.ts): case-insensitive and without trailing
 * dots and spaces, because on Windows and macOS ".GIT", ".git." and ".git " resolve into the real .git. Windows
 * 8.3 short names ("GIT~1") and NTFS stream syntax (".git::$INDEX_ALLOCATION", any ":") can reach it as well.
 */
export function isSafeRelPath(path) {
  if (typeof path !== 'string' || !path || path.includes('\\') || path.includes(String.fromCharCode(0))) return false;
  if (path.startsWith('/') || path.includes(':')) return false;
  return !path.split('/').some((segment) => {
    const s = segment.toLowerCase().replace(/[. ]+$/, '');
    return BLOCKED_SEGMENTS.has(s) || /^git~\d+$/.test(s);
  });
}

/**
 * Where one path stands. local = hash of the file on disk, base = hash this clone last synced,
 * server = hash on the server (null = missing or deleted there).
 */
export function classify({ local, base, server }) {
  if (local === null) return server === null ? 'gone' : 'missing-locally';
  if (server === null) {
    if (base === null) return 'new';
    return local === base ? 'deleted-on-server' : 'changed';
  }
  if (local === server) return 'in-sync';
  if (base === server) return 'changed';
  if (base === local) return 'newer-on-server';
  return 'conflict';
}

/** UTF-8 text without NUL bytes, of any size (a file with conflict markers may grow past the server's limit). */
function decodeText(bytes) {
  if (bytes.includes(0)) return { ok: false, reason: 'binary (contains NUL bytes)' };
  try {
    // ignoreBOM keeps a byte-order mark in the text, so the server hashes exactly the bytes of the file.
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { ok: false, reason: 'not valid UTF-8' };
  }
}

/** Only UTF-8 text up to 1 MiB without NUL bytes is synced. */
export function checkText(bytes) {
  if (bytes.length > MAX_BYTES) return { ok: false, reason: `larger than 1 MiB (${bytes.length} bytes)` };
  return decodeText(bytes);
}

/** Options that take a value, as `--name value` or `--name=value`. */
const VALUE_FLAGS = ['--machine', '--output'];

export function parseArgs(argv) {
  const flags = new Set();
  const values = {};
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const name = eq < 0 ? a : a.slice(0, eq);
    if (VALUE_FLAGS.includes(name)) {
      let value = a.slice(eq + 1);
      if (eq < 0) value = argv[i + 1]?.startsWith('--') ? undefined : argv[++i];
      if (!value) throw new CliError(`${name} needs a value`);
      flags.add(name);
      values[name.slice(2)] = value;
    } else if (a.startsWith('--')) flags.add(a);
    else args.push(a);
  }
  return { cmd: args.shift(), args, flags, values };
}

/**
 * The name of one computer: up to 26 characters, so that "tabula-cli-<name>-NN" fits a connection name. Only the CLI
 * checks it; the server suggests the connection name from the client name the CLI registers ("tabula CLI (<name>)").
 */
export const MACHINE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,24}[a-z0-9])?$/;

/** The name of the environment without a disk of its own, never a computer's. */
const CLOUD_MACHINE = 'cloud';

const isMachineName = (name) => typeof name === 'string' && MACHINE_NAME.test(name) && name !== CLOUD_MACHINE;

/** A machine name made of the hostname; "pc" when nothing usable is left of it. */
export function machineFromHostname(host) {
  const slug = host
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, 26)
    .replace(/-$/, '');
  return isMachineName(slug) ? slug : 'pc';
}

/** 16 hex characters that tell the markers of one conflict from any other text. */
export const newToken = () => randomBytes(8).toString('hex');

const CONFLICT_OPEN = '<<<<<<< tabula-conflict';
const CONFLICT_CLOSE = '>>>>>>> tabula-conflict';
const endLine = (text) => (text.endsWith('\n') ? text : `${text}\n`);

/** Both versions of a file in conflict, between markers; `at` is "YYYY-MM-DD HH:MM" in UTC. */
export function conflictText({ local, server, token, machine, version, at, by }) {
  return `${CONFLICT_OPEN} ${token} this computer (${machine})\n${endLine(local)}=======\n${endLine(server)}`
    + `${CONFLICT_CLOSE} ${token} Tabula version ${version}, ${at} UTC, ${by}\n`;
}

/** Whether either marker of this conflict is still in the text: one of the two is enough. */
export function hasConflictMarker(text, token) {
  // An editor may save the merged file with a byte-order mark in front of the first marker.
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  return text.slice(start).split('\n').some((line) => line.startsWith(`${CONFLICT_OPEN} ${token} `) || line.startsWith(`${CONFLICT_CLOSE} ${token} `));
}

/** List items and headings, the lines whose loss is worth reporting. */
const ITEM = /^(?:- |\* |\d+\. |#)/;

/** The items of `before` that `after` no longer has, trimmed, in their old order, each once. */
export function goneItems(before, after) {
  const items = (text) => text.split('\n').map((line) => line.trim()).filter((line) => ITEM.test(line));
  const kept = new Set(items(after));
  return [...new Set(items(before))].filter((item) => !kept.has(item));
}

/** "YYYYMMDD-HHMMSS-mmm" in UTC, the folder name of one backup. */
export function backupStamp(now) {
  return now.toISOString().replace(/[-:Z]/g, '').replace(/[T.]/g, '-');
}

/** "0:05", "2:41", "1:02:03" (the server and the UI write times the same way; the server imports this). */
export function formatClock(ms) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// ------------------------------------------------------------------ configuration and repository

export const tabulaHome = () => process.env.TABULA_HOME || join(homedir(), '.tabula');

const configFile = () => join(tabulaHome(), 'config.json');

/** ~/.tabula/config.json as an object; {} when it does not exist. */
function readConfigFile() {
  const file = configFile();
  if (!existsSync(file)) return {};
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new CliError(`${file} is not valid JSON; run tabula login <url> again`);
  }
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

/** config.json as the starting point of a rewrite: {} when it is missing or not valid JSON (the rewrite replaces it). */
function readConfigOrEmpty() {
  try {
    return readConfigFile();
  } catch {
    return {};
  }
}

/**
 * This computer's name and id, as saved at login. Without a usable name (a login made before names) the name comes
 * from the hostname and there is no id.
 */
export function currentMachine() {
  const { machine, machine_id: id } = readConfigOrEmpty();
  if (!isMachineName(machine)) return { name: machineFromHostname(hostname()), id: null };
  return { name: machine, id: isMachineId(id) ? id : null };
}

/** A machine id: 16 random hex characters, made when a login first saves the machine's name. */
const isMachineId = (id) => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id);

const RENAME_PAUSE_MS = 50;
/** Blocks this thread for `ms` (a sync pause between attempts, without busy waiting). */
const pauseSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Replace config.json. It holds tokens: a fresh file created with 0600 and renamed over the old one is never readable
 * by others, not even for a moment when an older config.json had wider permissions (writeFileSync's mode applies only
 * to new files), and a reader in another tabula process sees the old file or the new one, never half of one. Windows
 * ignores the mode (the user profile folder is private already) and can refuse a rename for a moment while another
 * process reads the file: the rename is tried again, because a rotated refresh token that is not saved is lost.
 * `unless`: checked right before every rename; when it returns true nothing is written and the result is null.
 */
export function writeConfigFile(data, { until, unless } = {}) {
  mkdirSync(tabulaHome(), { recursive: true, mode: 0o700 });
  const file = configFile();
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  for (let attempt = 1; ; attempt++) {
    if (unless?.()) {
      rmSync(tmp, { force: true });
      return null;
    }
    try {
      renameSync(tmp, file);
      return file;
    } catch (e) {
      // `until`: the hook's hard exit. pauseSync blocks the timer that enforces it, so the retries never go past it.
      const retry = attempt < 20 && ['EPERM', 'EACCES', 'EBUSY'].includes(e.code) && (until === undefined || Date.now() + RENAME_PAUSE_MS < until);
      if (!retry) {
        rmSync(tmp, { force: true });
        throw e;
      }
      pauseSync(RENAME_PAUSE_MS);
    }
  }
}

/** An OAuth login as tabula login saves it: the client and its refresh token at least. */
const isOAuthLogin = (o) =>
  Boolean(o) && typeof o === 'object' && typeof o.client_id === 'string' && typeof o.refresh_token === 'string' && o.refresh_token !== '';

/**
 * Server URL and this computer's OAuth login (tabula login). TABULA_URL overrides the saved URL; the saved login is used
 * only for the server it was made with, so a TABULA_URL naming another server never receives it. Missing values are
 * '' / null.
 */
function readConnection() {
  const saved = readConfigFile();
  const url = String(process.env.TABULA_URL || saved.url || '').replace(/\/+$/, '');
  const savedUrl = String(saved.url || '').replace(/\/+$/, '');
  const oauth = url === savedUrl && isOAuthLogin(saved.oauth) ? saved.oauth : null;
  return { url, oauth };
}

function requireConnection(conn) {
  if (!conn.url || !conn.oauth) throw new CliError('not logged in: run tabula login <url>');
  return conn;
}

/** In hook mode git calls share the hook's deadline. */
const gitTimeout = (repo) => (repo.deadline ? Math.max(1, repo.deadline - Date.now()) : 60000);

function git(cwd, args, timeout) {
  const r = spawnSync('git', args, { cwd, timeout, maxBuffer: 512 * 1024 * 1024, windowsHide: true });
  if (r.error) throw new CliError(`git ${args[0]}: ${r.error.code === 'ETIMEDOUT' ? 'timed out' : r.error.message}`);
  if (r.status !== 0) throw new CliError(`git ${args.join(' ')}: ${r.stderr.toString('utf8').trim()}`);
  return r.stdout.toString('utf8');
}

const nulList = (s) => s.split(String.fromCharCode(0)).filter(Boolean);

/** The repository around the current folder and its .tabula.json; null outside a git repository. */
function loadRepo(timeout) {
  const args = ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'];
  const r = spawnSync('git', args, { timeout, windowsHide: true });
  if (r.error || r.status !== 0) return null;
  const [top, gitDir, common] = r.stdout.toString('utf8').trim().split(/\r?\n/);
  const root = realpathSync(top);
  // --git-common-dir may be relative to the current folder; in a linked worktree it is the main repository's .git.
  const commonDir = resolve(common);
  const file = join(root, '.tabula.json');
  if (!existsSync(file)) return { root, gitDir, commonDir, config: null };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new CliError(`.tabula.json is not valid JSON: ${e.message}`);
  }
  const list = (key) => {
    const v = raw[key];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || !v.every((p) => typeof p === 'string' && p)) {
      throw new CliError(`.tabula.json: "${key}" must be a list of glob patterns`);
    }
    return v;
  };
  const sync = list('sync');
  if (!sync?.length) throw new CliError('.tabula.json needs a non-empty "sync" list of glob patterns');
  const fromFolder = raw.project === undefined || raw.project === null;
  const project = fromFolder ? basename(root).toLowerCase() : raw.project;
  if (typeof project !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(project)) {
    // The session gets the reason without the name: it is no slug, so it can be any text.
    throw new ProjectError(`"${project}" is not a Tabula project slug; set "project" in .tabula.json`, fromFolder
      ? '.tabula.json sets no "project" and the name of this folder is not a project slug; add "project": "<slug>" to it.'
      : '"project" in .tabula.json is not a project slug.');
  }
  return { root, gitDir, commonDir, config: { project, fromFolder, sync, state: list('state') ?? DEFAULT_STATE } };
}

function openRepo() {
  const repo = loadRepo(60000);
  if (!repo) throw new CliError('not inside a git repository');
  if (!repo.config) throw new CliError(`no .tabula.json in ${repo.root}; the project's Setup tab in Tabula suggests one`);
  return repo;
}

const TOKEN = /^[0-9a-f]{16}$/;

/** The conflicts recorded in a sync state, without entries this command could not have written. */
function readUnresolved(value) {
  const unresolved = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return unresolved;
  for (const [path, u] of Object.entries(value)) {
    if (isSafeRelPath(path) && u && typeof u === 'object' && typeof u.token === 'string' && TOKEN.test(u.token)) {
      unresolved[path] = { token: u.token, serverSha: u.serverSha ?? null, backup: u.backup ?? null, at: u.at ?? null };
    }
  }
  return unresolved;
}

/**
 * Base hashes of this clone (per worktree), kept in the git directory so they are never committed, and the conflicts
 * whose two versions pull put in a file and nobody has merged yet (version 2; version 1 had no conflicts).
 */
function loadSyncState(repo) {
  const file = join(repo.gitDir, 'tabula-sync.json');
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'));
    if (s.project === repo.config.project && s.files && typeof s.files === 'object') {
      return { file, files: s.files, unresolved: readUnresolved(s.unresolved) };
    }
  } catch {
    // first run, or unreadable: start without bases
  }
  return { file, files: {}, unresolved: Object.create(null) };
}

/** Through a temporary file and a rename: the hook's hard exit must never leave half a sync state. */
function saveSyncState(repo, state) {
  const data = { version: 2, project: repo.config.project, files: state.files, unresolved: state.unresolved };
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const tmp = `${state.file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
  } catch (e) {
    rmSync(tmp, { force: true }); // a full disk: the old state stays as it was
    throw e;
  }
  try {
    renameSync(tmp, state.file);
  } catch (e) {
    rmSync(tmp, { force: true });
    // Only a rename Windows refuses for a moment (another process reads the file) is written in place.
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
    writeFileSync(state.file, text);
  }
}

/** A path inside the git directory as this command prints it: from the repository root, or absolute in a linked worktree. */
function gitDirPath(repo, abs) {
  const rel = relative(repo.root, abs);
  return rel.startsWith('..') || isAbsolute(rel) ? abs : rel.split(sep).join('/');
}

const backupRoot = (repo) => join(repo.gitDir, 'tabula-backup');

/**
 * Keeps `bytes`, the local copy of `path` about to be replaced, in <git-dir>/tabula-backup/<stamp>/<path>: outside the
 * working tree, so it is never synced or committed. A folder already holding that path gets a -2, -3… suffix. Returns
 * the backup's path from the repository root (POSIX), or its absolute path when the git directory lies outside the
 * root (a linked worktree).
 */
export function backupLocal(repo, path, bytes, now = new Date()) {
  const stamp = backupStamp(now);
  const parts = path.split('/');
  let abs;
  for (let n = 1; ; n++) {
    abs = join(backupRoot(repo), n === 1 ? stamp : `${stamp}-${n}`, ...parts);
    if (!existsSync(abs)) break;
  }
  try {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes, { flag: 'wx' });
  } catch (e) {
    throw new CliError(`backing up ${path}: ${describeFsError(e, abs)}`);
  }
  return gitDirPath(repo, abs);
}

/**
 * The recorded conflicts that still block a push, and why: 'markers' (a marker line of its token is left) or 'large'
 * (merged, but over 1 MiB). Merged ones and files that are gone are not in it.
 */
function unresolvedNow(repo, state) {
  const now = new Map();
  for (const [path, u] of Object.entries(state.unresolved)) {
    const bytes = readLocal(repo.root, path);
    if (!bytes) continue;
    if (hasConflictMarker(bytes.toString('utf8'), u.token)) now.set(path, 'markers');
    else if (bytes.length > MAX_BYTES) now.set(path, 'large');
  }
  return now;
}

/** A path as the hook may print it; anything else is "a file" (the hook's lines go into the agent's context). */
const hookPath = (path) => (/^[A-Za-z0-9._/-]+$/.test(path) ? path : 'a file');
/** At most 10 paths as the hook prints them, then how many more. */
const hookList = (paths) => `${paths.slice(0, 10).map(hookPath).join(', ')}${paths.length > 10 ? ` and ${paths.length - 10} more` : ''}`;
/** A folder as the hook may print it: relative, POSIX, no odd characters; anything else is named in words. */
const hookFolder = (path) => (typeof path === 'string' && /^[A-Za-z0-9._/-]+$/.test(path) && !path.startsWith('/') ? path : 'the git directory (tabula-backup)');

/**
 * The backup folder as the hook prints it: from the repository root, or in a linked worktree from the main
 * repository's folder (.git/worktrees/<name>/tabula-backup). Never absolute: that would carry the user's folders into
 * the session. null when neither applies.
 */
function hookBackupFolder(repo) {
  const shown = gitDirPath(repo, backupRoot(repo));
  if (!isAbsolute(shown)) return shown;
  const fromMain = relative(dirname(repo.commonDir ?? repo.gitDir), backupRoot(repo));
  return fromMain.startsWith('..') || isAbsolute(fromMain) ? null : fromMain.split(sep).join('/');
}

/** The hook's lines for recorded conflicts nobody has merged yet; `open` maps each path to 'markers' or 'large'. */
function unresolvedLines(repo, open) {
  const of = (why) => [...open].filter(([, w]) => w === why).map(([path]) => path).sort();
  const [marked, large] = [of('markers'), of('large')];
  return [
    ...(marked.length ? [`tabula: unresolved conflict in ${hookList(marked)} (both versions are in the file; backups in ${hookFolder(hookBackupFolder(repo))}); merge before you write them`] : []),
    ...(large.length ? [`tabula: unresolved conflict in ${hookList(large)} (merged, but larger than 1 MiB); shorten it, then tabula push`] : []),
  ];
}

function readLocal(root, path) {
  try {
    return readFileSync(join(root, ...path.split('/')));
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EISDIR' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

/** fs.realpathSync.native, compared case-insensitively on Windows; it also expands 8.3 short names such as GIT~1. */
function realKey(p) {
  const real = realpathSync.native(p);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

const isWithin = (p, dir) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * The lexical check cannot see links, junctions or short names: resolve the deepest folder that already exists and
 * require it to be inside the repository and outside its git directories.
 */
function checkRealLocation(repo, dir, path) {
  let existing = dir;
  while (!existsSync(existing)) existing = dirname(existing);
  const real = realKey(existing);
  if (!isWithin(real, realKey(repo.root))) throw refusal(`refusing to write outside the repository: ${path}`);
  for (const gitDir of [repo.gitDir, repo.commonDir ?? repo.gitDir]) {
    if (isWithin(real, realKey(gitDir))) throw refusal(`refusing to write inside the git directory: ${path}`);
  }
}

/** A file-system error as one readable line; `abs` is the file that was being written. */
function describeFsError(e, abs) {
  let folder = false;
  try {
    folder = statSync(abs).isDirectory();
  } catch {
    // nothing there
  }
  if (folder) return 'a folder of that name is in the way';
  const why = {
    ENOTDIR: 'a file is in the way of one of its folders',
    EEXIST: 'a file is in the way of one of its folders',
    EPERM: 'the file is locked or read-only (open in another program?)',
    EBUSY: 'the file is locked by another program',
    EACCES: 'permission denied',
    ENOSPC: 'the disk is full',
  }[e?.code];
  return why ? `${why} (${e.code})` : String(e?.message ?? e);
}

/** A path this clone will not write on purpose (unsafe, outside the repository): pull skips it, it is no failure. */
const refusal = (message) => Object.assign(new CliError(message), { refusal: true });

/**
 * Write through a temporary file in the git directory and rename, so an interrupted pull never leaves half a file.
 * Every failure is a CliError, and the temporary file never outlives the call.
 */
function writeAtomic(repo, path, bytes) {
  if (!isSafeRelPath(path) || !withinPathLimits(path)) throw refusal(`refusing to write the unsafe path ${path}`);
  const root = resolve(repo.root);
  const abs = resolve(root, ...path.split('/'));
  if (!abs.startsWith(root + sep)) throw refusal(`refusing to write outside the repository: ${path}`);
  const tmp = join(repo.gitDir, `tabula-pull-${process.pid}.tmp`);
  try {
    checkRealLocation(repo, dirname(abs), path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(tmp, bytes);
    try {
      renameSync(tmp, abs);
    } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      writeFileSync(abs, bytes);
    }
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError(describeFsError(e, abs));
  } finally {
    try {
      rmSync(tmp, { force: true }); // already gone after a successful rename
    } catch {
      // a locked temporary file is the next run's to replace; never hide the real outcome behind it
    }
  }
}

// ------------------------------------------------------------------ server

/**
 * fetch with this login's access token and a timeout; network failures become a CliError. In hook mode every call ends by the deadline.
 * Errors are tagged for the pull loop: `unreachable` (no answer, or a renewal the server could not serve: 5xx, 429;
 * `timedOut` when the timeout fired) and `rejected` (401).
 */
export function makeApi(conn, deadline) {
  const timeLeft = () => (deadline ? Math.max(1, deadline - Date.now()) : 60000);
  return async (method, path, body) => {
    try {
      const bearer = await bearerFor(conn, timeLeft(), deadline);
      const res = await fetch(conn.url + path, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // A redirect would take the token along to wherever it points.
        redirect: 'error',
        signal: AbortSignal.timeout(timeLeft()),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 401) {
        throw Object.assign(new CliError(LOGIN_ENDED), { rejected: true });
      }
      return { status: res.status, data };
    } catch (e) {
      if (e instanceof CliError) throw e;
      const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
      // A refused redirect (redirect: 'error') has no code, only its message: say it rather than "fetch failed".
      const why = timedOut ? 'timed out' : (e.cause?.code ?? e.cause?.message ?? e.message);
      throw Object.assign(new CliError(`cannot reach ${conn.url}: ${why}`), { unreachable: true, timedOut });
    }
  };
}

const LOGIN_ENDED = 'the Tabula login expired or was revoked; run tabula login <url> again';
const loginEnded = () => Object.assign(new CliError(LOGIN_ENDED), { rejected: true });
/** An access token is renewed this long before it expires. */
const REFRESH_MARGIN_MS = 60000;
/** How long a refresh the server refused waits for the pair another tabula process is saving. */
const TAKEOVER_WAIT_MS = 3000;
const TAKEOVER_POLL_MS = 100;
/**
 * A rotation is never started with less time than this: one cut off after the server committed it loses the new pair,
 * and the spent refresh token presented again more than 10 s later ends the connection.
 */
const RENEW_FLOOR_MS = 2000;

const hasAccessToken = (o) => typeof o.access_token === 'string' && o.access_token !== '';
const isCurrent = (o) => hasAccessToken(o) && Number(o.expires_at) - REFRESH_MARGIN_MS > Date.now();

/** The bearer for /api: this login's OAuth access token, renewed when it is about to expire. */
async function bearerFor(conn, ms, deadline) {
  if (isCurrent(conn.oauth)) return conn.oauth.access_token;
  // Too little time to rotate safely (RENEW_FLOOR_MS), but the token still works past this command: use it, the next
  // command renews with its full time.
  const o = conn.oauth;
  if (ms < RENEW_FLOOR_MS && Number(o.expires_at) > Date.now() + ms && hasAccessToken(o)) {
    return o.access_token;
  }
  // One renewal at a time in this process; requests that need it meanwhile get its token.
  conn.renewing ??= renewLogin(conn, ms, deadline).finally(() => {
    conn.renewing = undefined;
  });
  return conn.renewing;
}

/**
 * Renews the access token with the refresh token, which rotates. Two tabula processes (the SessionStart hook and a
 * push) can present the same refresh token at once: the server rotates it for the first and refuses the second without
 * ending the connection (a reuse within 10 s). The second then takes over the pair the first one saves to config.json.
 */
async function renewLogin(conn, ms, deadline) {
  const until = Date.now() + ms;
  // A pair another process saved since this one read config.json: presenting the spent token again later than 10 s
  // after its rotation would end the connection.
  const newer = savedPairOtherThan(conn, conn.oauth.refresh_token);
  if (newer) {
    conn.oauth = newer;
    if (isCurrent(newer)) return newer.access_token;
  }
  const presented = conn.oauth.refresh_token;
  if (await rotateRefreshToken(conn, ms, deadline)) return conn.oauth.access_token;
  const giveUp = Math.min(until, Date.now() + TAKEOVER_WAIT_MS);
  while (Date.now() < giveUp) {
    await new Promise((r) => setTimeout(r, TAKEOVER_POLL_MS));
    const saved = savedPairOtherThan(conn, presented);
    if (!saved) continue;
    conn.oauth = saved;
    if (isCurrent(saved)) return saved.access_token;
    if (await rotateRefreshToken(conn, Math.max(1, until - Date.now()), deadline)) return conn.oauth.access_token;
    break;
  }
  throw loginEnded();
}

/** The OAuth login config.json holds now for this server, when its refresh token is not `refreshToken`; else null. */
function savedPairOtherThan(conn, refreshToken) {
  const saved = readConfigOrEmpty();
  const sameServer = String(saved.url || '').replace(/\/+$/, '') === conn.url;
  return sameServer && isOAuthLogin(saved.oauth) && saved.oauth.refresh_token !== refreshToken ? saved.oauth : null;
}

/**
 * One refresh_token grant. true: the new pair is in conn.oauth and saved before anything else happens (the old refresh
 * token is spent). false: the server refused the refresh token. Any other failure throws. With less than
 * RENEW_FLOOR_MS left (the SessionStart hook near its deadline) nothing is sent; bearerFor uses an access token that
 * outlives the deadline before it gets here, so the hook stops as if timed out only when the access token does not,
 * and the next command renews with its full time.
 */
async function rotateRefreshToken(conn, ms, deadline) {
  if (ms < RENEW_FLOOR_MS) {
    throw Object.assign(new CliError('too little time left to renew the Tabula login; the next tabula command renews it'), {
      unreachable: true, timedOut: true,
    });
  }
  const o = conn.oauth;
  // The endpoint the server advertised at login; logins saved before it was kept use the server's own path.
  const endpoint = isHttpUrl(o.token_endpoint) ? o.token_endpoint : `${conn.url}/oauth/token`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: o.refresh_token, client_id: o.client_id, resource: `${conn.url}/api` }),
    redirect: 'error',
    signal: AbortSignal.timeout(ms),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && typeof data.access_token === 'string' && typeof data.refresh_token === 'string') {
    conn.oauth = { ...o, ...tokenFields(data) };
    saveLogin(conn, deadline, o.refresh_token);
    return true;
  }
  if (data.error === 'invalid_grant') return false;
  if (['invalid_client', 'invalid_target', 'invalid_scope'].includes(data.error)) throw loginEnded();
  // Overloaded or throttled (5xx, 429): the login itself is fine; the next command tries again.
  if (res.status >= 500 || res.status === 429) {
    throw Object.assign(new CliError(`Tabula could not renew the login right now (HTTP ${res.status}); try again in a minute`), { unreachable: true });
  }
  throw Object.assign(new CliError(`renewing the Tabula login: HTTP ${res.status}`), { rejected: true });
}

/** The saved part of a token response; expires_at is in ms since the epoch. */
const tokenFields = (data) => ({
  refresh_token: data.refresh_token,
  access_token: data.access_token,
  // RFC 6749 recommends expires_in; without it the token is taken to live the hour Tabula gives it.
  expires_at: Date.now() + (Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600) * 1000,
});

/**
 * Saves a pair renewed from `fromRefreshToken`; in hook mode never past the hook's hard exit. Only while config.json
 * still holds the login the renewal came from (or no login): a tabula login saved meanwhile wins, and this pair, which
 * belongs to the login it replaced, is dropped (this command still uses it). A failure is no network error: it says so.
 */
function saveLogin(conn, deadline, fromRefreshToken) {
  const replaced = (saved) => isOAuthLogin(saved.oauth) && saved.oauth.refresh_token !== fromRefreshToken;
  try {
    const saved = readConfigOrEmpty();
    if (replaced(saved)) return;
    writeConfigFile({ ...saved, url: conn.url, oauth: conn.oauth }, {
      until: deadline ? deadline + HOOK_EXIT_GRACE_MS : undefined,
      unless: () => replaced(readConfigOrEmpty()),
    });
  } catch (e) {
    const why = e instanceof CliError ? e.message : (e?.code ?? e?.message ?? String(e));
    throw Object.assign(new CliError(`the renewed Tabula login could not be saved to ${configFile()} (${why}); if the next command is refused, run tabula login <url> again`), {
      rejected: true,
    });
  }
}

function ok(r, what) {
  if (r.status >= 200 && r.status < 300) return r.data;
  throw new CliError(`${what}: HTTP ${r.status}${r.data?.message ? ` — ${r.data.message}` : ''}`);
}

const projectPath = (repo) => `/api/projects/${encodeURIComponent(repo.config.project)}`;

async function serverFiles(api, repo) {
  const r = await api('GET', `${projectPath(repo)}/files`);
  if (r.status === 404) {
    const { project, fromFolder } = repo.config;
    const why = '.tabula.json sets no "project", so the name comes from this folder; add "project": "<slug>" to it';
    throw new ProjectError(
      `Tabula has no project "${project}"${fromFolder ? `. ${why}, or for a new project` : ';'} create it in the UI or ask the agent to run setup_project`,
      `Tabula has no project "${project}"${fromFolder ? `. ${why}.` : ', which .tabula.json names.'}`,
    );
  }
  return ok(r, 'listing files');
}

// ------------------------------------------------------------------ sync

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The server's other path rules (src/domain/files.ts): no control characters and at most 512 characters. */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const MAX_PATH_CHARS = 512;
const withinPathLimits = (path) => !CONTROL_CHARS.test(path) && [...path].length <= MAX_PATH_CHARS;

const foldCase = (path) => path.toLowerCase();

/**
 * The spelling on disk when `path` exists here only in another letter case (a file or one of its folders), else null.
 * `listings` caches one directory listing per folder for the whole scan.
 */
function caseTwinOnDisk(root, path, listings) {
  const parts = path.split('/');
  let dir = root;
  for (let i = 0; i < parts.length; i++) {
    let listing = listings.get(dir);
    if (!listing) {
      listing = { exact: new Set(), folded: new Map() };
      try {
        for (const n of readdirSync(dir)) {
          listing.exact.add(n);
          listing.folded.set(foldCase(n), n);
        }
      } catch {
        // the folder does not exist (yet)
      }
      listings.set(dir, listing);
    }
    if (!listing.exact.has(parts[i])) {
      const twin = listing.folded.get(foldCase(parts[i]));
      return twin === undefined ? null : [...parts.slice(0, i), twin, ...parts.slice(i + 1)].join('/');
    }
    dir = join(dir, parts[i]);
  }
  return null;
}

/**
 * Every path this run cares about, classified: local candidates (untracked files matching "sync", only when
 * `candidates` is set) and the server's files (skipped when git tracks them here).
 */
function scan(repo, state, server, { candidates }) {
  const issues = [];
  const entries = new Map();
  const unmatched = [];
  if (candidates) {
    const untracked = new Set([
      ...nulList(git(repo.root, ['ls-files', '-z', '--others', '--exclude-standard'], gitTimeout(repo))),
      ...nulList(git(repo.root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'], gitTimeout(repo))),
    ]);
    for (const path of untracked) {
      if (!matchesAny(path, repo.config.sync)) continue;
      // Warnings, not failures: one odd file name must not make every push exit 1.
      if (path.includes(':')) {
        issues.push({ path, reason: "path not accepted by Tabula (contains ':')" });
        continue;
      }
      if (!isSafeRelPath(path)) continue;
      if (!withinPathLimits(path)) {
        issues.push({ path, reason: `path not accepted by Tabula (control characters or over ${MAX_PATH_CHARS} characters)` });
        continue;
      }
      if (isEnvFile(path)) {
        issues.push({ path, reason: '.env files are never synced' });
        continue;
      }
      const bytes = readLocal(repo.root, path);
      if (!bytes) continue;
      const check = checkText(bytes);
      if (!check.ok) {
        issues.push({ path, reason: check.reason });
        continue;
      }
      entries.set(path, { path, candidate: true, local: sha256(bytes), text: check.text });
    }
  }
  const tracked = new Map(
    nulList(git(repo.root, ['ls-files', '-z', '--cached'], gitTimeout(repo))).map((p) => [foldCase(p), p]),
  );
  const fromServer = [];
  for (const f of server) {
    if (entries.has(f.path)) continue;
    // Checked before anything touches the disk: pull writes only paths that pass the same rules as push.
    if (!isSafeRelPath(f.path) || !withinPathLimits(f.path) || isEnvFile(f.path)) {
      issues.push({ path: f.path, reason: 'unsafe path on the server, ignored' });
      continue;
    }
    // Only what this clone's .tabula.json asks for: a token holder must not plant .envrc, .vscode/tasks.json, hooks…
    if (!matchesAny(f.path, repo.config.sync)) {
      unmatched.push(f.path);
      continue;
    }
    const trackedAs = tracked.get(foldCase(f.path));
    if (trackedAs !== undefined) {
      const reason = trackedAs === f.path ? 'tracked by git here' : `differs only in letter case from the tracked ${trackedAs}`;
      issues.push({ path: f.path, reason: `${reason}; the server copy is ignored` });
      continue;
    }
    fromServer.push(f.path);
  }
  // Paths that differ only in letter case are one file on Windows and macOS: sync neither, so one never overwrites the
  // other. Pairs among the server's and this clone's candidates, then server paths against what is on disk.
  const twins = new Map();
  const byFold = new Map();
  for (const p of [...entries.keys(), ...fromServer]) {
    const other = byFold.get(foldCase(p));
    if (other === undefined) byFold.set(foldCase(p), p);
    else {
      if (!twins.has(other)) twins.set(other, p);
      twins.set(p, other);
    }
  }
  const listings = new Map();
  for (const p of fromServer) {
    if (twins.has(p)) continue;
    const onDisk = caseTwinOnDisk(repo.root, p, listings);
    if (onDisk) twins.set(p, onDisk);
  }
  for (const [path, other] of twins) {
    issues.push({ path, reason: `differs only in letter case from ${other}; neither is synced, so one never overwrites the other` });
    entries.delete(path);
  }
  for (const path of fromServer) {
    if (twins.has(path)) continue;
    const bytes = readLocal(repo.root, path);
    entries.set(path, { path, candidate: false, local: bytes ? sha256(bytes) : null });
  }
  const onServer = new Map(server.map((f) => [f.path, f.sha256]));
  const list = [...entries.values()].map((e) => {
    const base = state.files[e.path] ?? null;
    const remote = onServer.get(e.path) ?? null;
    return { ...e, base, server: remote, status: classify({ local: e.local, base, server: remote }) };
  });
  list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries: list, issues, unmatched };
}

const LABELS = {
  unresolved: 'unresolved',
  new: 'new',
  changed: 'changed locally',
  'newer-on-server': 'newer on server',
  conflict: 'conflict',
  'missing-locally': 'missing locally',
  'deleted-on-server': 'deleted on server',
};

const LARGE_NOTE = ' (larger than 1 MiB)';

async function status(repo, api, conn) {
  const state = loadSyncState(repo);
  const open = unresolvedNow(repo, state);
  const server = await serverFiles(api, repo);
  const scanned = scan(repo, state, server, { candidates: true });
  const { entries, unmatched } = scanned;
  const issues = scanned.issues.filter((i) => !open.has(i.path));
  out(`Tabula project ${repo.config.project} at ${conn.url}, machine ${currentMachine().name}`);
  const shown = entries.filter((e) => !open.has(e.path) && LABELS[e.status]).map((e) => ({ path: e.path, label: LABELS[e.status], note: '' }));
  for (const [path, why] of open) shown.push({ path, label: LABELS.unresolved, note: why === 'large' ? LARGE_NOTE : '' });
  shown.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const e of shown) out(`  ${e.label.padEnd(18)}${e.path}${e.note}`);
  for (const i of issues) out(`  ${'skipped'.padEnd(18)}${i.path} (${i.reason})`);
  for (const p of unmatched) out(`  ${'not matched'.padEnd(18)}${p} (on server, not matched by sync)`);
  if (!shown.length && !issues.length) out(`  everything in sync (${entries.length} files)`);
  return open.size || entries.some((e) => !open.has(e.path) && e.status === 'conflict') ? 2 : 0;
}

/** More new files than this in one push get a warning first. */
const LARGE_PUSH = 100;
/** How many items gone from a state file push lists, and how long each may be. */
const GONE_SHOWN = 20;
const GONE_CHARS = 120;

const clip = (text, max) => {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
};

/** The server's copy of a state file about to be replaced, and its items the new copy drops; null when unreadable. */
async function goneFromServer(api, repo, e) {
  try {
    const r = await api('GET', `${projectPath(repo)}/files/content?path=${encodeURIComponent(e.path)}`);
    if (r.status !== 200 || typeof r.data?.content !== 'string') return null;
    return { version: r.data.version, items: goneItems(r.data.content, e.text) };
  } catch {
    return null; // only information: never stops the push
  }
}

async function push(repo, api, { force }) {
  const state = loadSyncState(repo);
  const open = unresolvedNow(repo, state);
  // Merged by hand (no marker left): an ordinary file again.
  for (const path of Object.keys(state.unresolved)) if (!open.has(path)) delete state.unresolved[path];
  const server = await serverFiles(api, repo);
  const scanned = scan(repo, state, server, { candidates: true });
  const { entries } = scanned;
  const issues = scanned.issues.filter((i) => !open.has(i.path));
  for (const i of issues) err(`skip ${i.path}: ${i.reason}`);
  // A broad "sync" pattern can sweep in far more than intended; say so before it lands on the server.
  const fresh = entries.filter((e) => e.candidate && e.status === 'new').length;
  if (fresh > LARGE_PUSH) {
    err(`warning: about to upload ${fresh} new files to Tabula project ${repo.config.project}; if that is more than intended, narrow "sync" in .tabula.json (tabula status lists them) and remove the extra ones with tabula rm`);
  }
  const onServer = new Set(server.map((f) => f.path));
  const serverMeta = new Map(server.map((f) => [f.path, f]));
  let pushed = 0;
  let conflicts = 0;
  let failed = 0;
  let behind = 0;
  // Never pushed while a marker is left, not even with --force: the markers would land on every other computer.
  for (const [path, why] of open) {
    conflicts++;
    err(why === 'large' ? `unresolved ${path}${LARGE_NOTE}` : `unresolved ${path}: merge the two versions between the tabula-conflict markers, then push`);
  }
  for (const e of entries) {
    if (!e.candidate || open.has(e.path)) continue;
    if (e.status === 'in-sync') {
      state.files[e.path] = e.local;
      continue;
    }
    if (e.status === 'newer-on-server') {
      behind++;
      continue;
    }
    const overwrite = force && e.status === 'conflict';
    if (e.status === 'conflict' && !overwrite) {
      conflicts++;
      err(`conflict ${e.path}: changed here and on the server — run tabula pull: both versions will be put in the file`);
      continue;
    }
    if (e.status !== 'new' && e.status !== 'changed' && !overwrite) continue;
    // State files and the roles' knowledge: the files a session rewrites from what it remembers.
    const guarded = matchesAny(e.path, repo.config.state) || isKnowledgeFile(e.path);
    const gone = e.status === 'changed' && e.server !== null && guarded ? await goneFromServer(api, repo, e) : null;
    const r = await api('PUT', `${projectPath(repo)}/files`, { path: e.path, content: e.text, base_sha256: e.base, force: overwrite });
    if (r.status === 409) {
      conflicts++;
      err(`conflict ${e.path}: changed on the server meanwhile — run tabula pull first`);
      continue;
    }
    if (r.status !== 200) {
      failed++;
      err(`failed ${e.path}: HTTP ${r.status}${r.data?.message ? ` — ${r.data.message}` : ''}`);
      continue;
    }
    if (r.data.sha256 !== e.local) err(`warning ${e.path}: the server stored a different hash`);
    state.files[e.path] = r.data.sha256;
    onServer.add(e.path);
    pushed++;
    out(`pushed ${e.path}`);
    if (gone?.items.length) {
      out(`  gone since v${gone.version} (${gone.items.length}):`);
      for (const item of gone.items.slice(0, GONE_SHOWN)) out(`  ${clip(item, GONE_CHARS)}`);
      if (gone.items.length > GONE_SHOWN) out(`  … and ${gone.items.length - GONE_SHOWN} more (tabula history ${e.path} ${gone.version})`);
    }
    const replaced = serverMeta.get(e.path);
    if (overwrite && replaced) {
      out(`  the server's version ${replaced.version} (${replaced.updatedBy}) is kept in the history: tabula history ${e.path} ${replaced.version}`);
    }
    if (e.status === 'changed' && e.server === null) out(`  recreated ${e.path}, which was deleted on the server`);
  }
  // The server never reads .tabula.json: the CLI tells it which files form the project state.
  const statePaths = [...onServer].filter((p) => matchesAny(p, repo.config.state));
  ok(await api('PUT', `${projectPath(repo)}/files/state`, { paths: statePaths }), 'marking state files');
  saveSyncState(repo, state);
  await sendSyncConfig(api, repo);
  out(`tabula push ${repo.config.project}: ${pushed} pushed, ${conflicts} conflicts, ${issues.length} skipped${behind ? `, ${behind} newer on the server (run tabula pull)` : ''}`);
  return failed ? 1 : conflicts ? 2 : 0;
}

/**
 * The server keeps the patterns so agents without this command (write_file over MCP) write only synced paths.
 * Never fails the push: an older server without the endpoint answers 404.
 */
async function sendSyncConfig(api, repo) {
  let why;
  try {
    const r = await api('PUT', `${projectPath(repo)}/sync-config`, { sync: repo.config.sync, state: repo.config.state });
    if (r.status >= 200 && r.status < 300) return;
    why = `HTTP ${r.status}${r.status === 404 ? ' — the server is older than this command' : r.data?.message ? ` — ${r.data.message}` : ''}`;
  } catch (e) {
    why = String(e?.message ?? e);
  }
  err(`warning: Tabula did not store the sync patterns of .tabula.json (${why}); agents without the tabula command cannot write files of this project until it does`);
}

/**
 * What one failed download or write means for the pull loop: 'deadline' (the hook ran out of time: stop and keep what
 * came), 'stop' (server gone or token rejected: the other files would fail the same way), 'skip' (a path this clone
 * refuses to write) or 'failed'. In hook mode every timeout is the deadline's: AbortSignal.timeout runs on another
 * clock than Date.now() and can fire a millisecond before `now >= deadline` holds.
 */
export function pullFailure(error, { hook, deadline, now = Date.now() }) {
  if (hook && (error?.timedOut || now >= deadline)) return 'deadline';
  if (error?.unreachable || error?.rejected) return 'stop';
  return error?.refusal ? 'skip' : 'failed';
}

/** "YYYY-MM-DD HH:MM" in UTC of an ISO time from the server. */
const utcMinute = (iso) => new Date(iso).toISOString().slice(0, 16).replace('T', ' ');

/**
 * Puts both versions of a conflict in the file, between markers of a new token, after backing up the local copy.
 * The order survives a hard exit at any point: the record goes in first (with the old base), then the markers, then
 * the server's hash as the base. A record without markers is dropped by the next pull; markers without a record never
 * happen, so a file with markers is never pushed. Returns { backup }, or { reason } when the local copy is no text.
 */
async function mergeConflict(repo, api, state, e) {
  const local = readLocal(repo.root, e.path);
  const decoded = local ? decodeText(local) : { ok: false, reason: 'missing locally' };
  if (!decoded.ok) return { reason: decoded.reason };
  const f = ok(await api('GET', `${projectPath(repo)}/files/content?path=${encodeURIComponent(e.path)}`), `reading ${e.path}`);
  const serverSha = sha256(Buffer.from(f.content, 'utf8'));
  const backup = backupLocal(repo, e.path, local);
  const token = newToken();
  state.unresolved[e.path] = { token, serverSha, backup, at: new Date().toISOString() };
  saveSyncState(repo, state);
  const text = conflictText({
    local: decoded.text, server: f.content, token, machine: currentMachine().name, version: f.version, at: utcMinute(f.updatedAt), by: f.updatedBy,
  });
  try {
    writeAtomic(repo, e.path, Buffer.from(text, 'utf8'));
  } catch (error) {
    delete state.unresolved[e.path];
    saveSyncState(repo, state);
    throw error;
  }
  state.files[e.path] = serverSha;
  saveSyncState(repo, state);
  return { backup };
}

/** A file of one computer's environment: directly in docs/machines/. */
const isMachineFile = (path) => /^docs\/machines\/[^/]+\.md$/.test(path);
/** The knowledge file of one role: directly in docs/agents/. */
const isKnowledgeFile = (path) => /^docs\/agents\/[^/]+\.md$/.test(path);

/**
 * Downloads missing and newer files, state files first, then the roles' knowledge and the computers' files, and puts
 * both versions of a conflict in the file (with --force: backs up the local copy and takes the server's). One file that
 * cannot be fetched or written is reported and skipped; the rest still come. In hook mode the loop stops at the deadline and keeps what it restored,
 * and the result is { code, pulled, server }: the paths written and the server's file list.
 */
async function pull(repo, api, { force, hook }) {
  const state = loadSyncState(repo);
  // A recorded conflict merged by hand (no marker left, within 1 MiB) is classified like any other file again. One
  // merged past 1 MiB stays on record: it cannot be pushed yet, and status and push still name it.
  const held = unresolvedNow(repo, state);
  for (const path of Object.keys(state.unresolved)) if (!held.has(path)) delete state.unresolved[path];
  const server = await serverFiles(api, repo);
  const { entries, issues } = scan(repo, state, server, { candidates: false });
  if (!hook) for (const i of issues) err(`skip ${i.path}: ${i.reason}`);
  const flaggedState = new Set(server.filter((f) => f.isState).map((f) => f.path));
  const isState = (e) => flaggedState.has(e.path) || matchesAny(e.path, repo.config.state);
  const todo = [];
  const taken = new Set();
  for (const e of entries) {
    if (e.server === null) continue;
    if (held.has(e.path)) {
      // Left alone until merged; --force takes the server's version whatever the file holds now.
      if (force) {
        todo.push({ ...e, kind: 'take' });
        taken.add(e.path);
      }
      continue;
    }
    if (e.status === 'in-sync') {
      state.files[e.path] = e.server;
      continue;
    }
    if (e.status === 'missing-locally' || e.status === 'newer-on-server') todo.push({ ...e, kind: 'download' });
    else if (e.status === 'conflict') todo.push({ ...e, kind: force ? 'take' : 'merge' });
  }
  if (!hook) {
    for (const path of [...held.keys()].filter((p) => !taken.has(p)).sort()) {
      if (held.get(path) === 'large') {
        err(`unresolved ${path}${LARGE_NOTE}`);
        continue;
      }
      const { backup } = state.unresolved[path];
      err(`unresolved ${path}: both versions are still in the file between tabula-conflict markers${backup ? ` (your copy is backed up in ${backup})` : ''}; merge them, then tabula push`);
    }
  }
  // State first: when the hook runs out of time, the handoff state is what the session needs most; then the roles'
  // knowledge, then the computers' files, which the hook's machine line lists. The sort is stable, so the rest stays in
  // path order.
  const rank = (e) => (isState(e) ? 0 : isKnowledgeFile(e.path) ? 1 : isMachineFile(e.path) ? 2 : 3);
  todo.sort((a, b) => rank(a) - rank(b));
  const downloads = todo.filter((e) => e.kind !== 'merge').length;
  let pulled = 0;
  const written = [];
  let failed = 0;
  const unmerged = [];
  let left = [];
  for (const [index, e] of todo.entries()) {
    if (hook && Date.now() >= repo.deadline) {
      left = todo.slice(index);
      break;
    }
    try {
      if (e.kind === 'merge') {
        const merged = await mergeConflict(repo, api, state, e);
        if (merged.reason) {
          unmerged.push(e.path);
          if (!hook) err(`conflict ${e.path}: not merged automatically (${merged.reason}); merge by hand, or tabula pull --force to take the server copy (yours is backed up first)`);
        } else if (!hook) {
          err(`conflict ${e.path}: both versions are now in the file between tabula-conflict markers (your copy is backed up in ${merged.backup}); merge them, then tabula push`);
        }
        continue;
      }
      const f = ok(await api('GET', `${projectPath(repo)}/files/content?path=${encodeURIComponent(e.path)}`), `reading ${e.path}`);
      const bytes = Buffer.from(f.content, 'utf8');
      const local = e.kind === 'take' ? readLocal(repo.root, e.path) : null;
      const backup = local ? backupLocal(repo, e.path, local) : null;
      writeAtomic(repo, e.path, bytes);
      state.files[e.path] = sha256(bytes);
      delete state.unresolved[e.path];
      pulled++;
      written.push(e.path);
      if (!hook) out(backup ? `pulled ${e.path} (your copy is backed up in ${backup})` : `pulled ${e.path}`);
    } catch (error) {
      const kind = pullFailure(error, { hook, deadline: repo.deadline });
      if (kind === 'deadline') {
        left = todo.slice(index); // cut off by the deadline, not a failure of this file
        break;
      }
      const message = String(error?.message ?? error).split('\n')[0];
      if (kind === 'stop') {
        // Server gone or token rejected: every other file would fail the same way, after the same wait.
        const rest = todo.length - index;
        failed += rest;
        if (!hook) err(`failed ${e.path}: ${message}; stopped, ${rest} file${rest === 1 ? '' : 's'} not pulled`);
        break;
      }
      if (kind === 'skip') {
        if (!hook) err(`skip ${e.path}: ${message}`);
      } else {
        failed++;
        if (!hook) err(`failed ${e.path}: ${message}`);
      }
    }
  }
  saveSyncState(repo, state);
  // Conflicts the deadline left for later are conflicts all the same.
  unmerged.push(...left.filter((e) => e.kind === 'merge').map((e) => e.path));
  const downloadsLeft = left.length - left.filter((e) => e.kind === 'merge').length;
  // What a merge of this run recorded has markers; the rest kept the reason it had at the start.
  const open = new Map(Object.keys(state.unresolved).sort().map((path) => [path, held.get(path) ?? 'markers']));
  const conflicts = open.size + unmerged.length;
  if (hook) {
    const from = `from Tabula project ${repo.config.project}`;
    const restored = downloadsLeft
      ? `restored ${pulled} of ${downloads} files ${from}; run tabula pull for the rest`
      : `restored ${pulled} file${pulled === 1 ? '' : 's'} ${from}`;
    const notes = [
      ...(failed ? [`${failed} could not be restored — run tabula pull`] : []),
      ...(unmerged.length ? [`${unmerged.length} in conflict (${hookList(unmerged.sort())}) — run tabula status`] : []),
    ];
    if (pulled || downloadsLeft || notes.length) out(`tabula: ${[restored, ...notes].join('; ')}`);
    for (const line of unresolvedLines(repo, open)) out(line);
  } else {
    out(`tabula pull ${repo.config.project}: ${pulled} pulled, ${conflicts} conflicts${failed ? `, ${failed} failed` : ''}`);
  }
  const code = failed ? 1 : conflicts ? 2 : 0;
  return hook ? { code, pulled: written, server } : code;
}

// ------------------------------------------------------------------ history

const sizeText = (bytes) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

/** "YYYY-MM-DD HH:MM" in this computer's time zone. */
function localMinute(iso) {
  const d = new Date(iso);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** A command-line path, relative to the current folder, as a path of the repository. */
function repoPath(repo, arg) {
  const rel = relative(repo.root, resolve(realpathSync(process.cwd()), arg)).split(sep).join('/');
  if (!isSafeRelPath(rel)) throw new CliError(`${arg} is not a file inside the repository`);
  return rel;
}

/** Where a write to `abs` really lands: links, junctions and the disk's letter case of its existing part resolved. */
function realTarget(abs) {
  const rest = [];
  let existing = abs;
  while (!existsSync(existing) && dirname(existing) !== existing) {
    rest.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(realpathSync.native(existing), ...rest);
}

/**
 * --output of one version: the exact bytes. A file git tracks is refused, and so is another synced file (on the server,
 * or matching "sync", so the next push would take it): the only synced file a version may replace is its own, `path`,
 * whose local copy is backed up first when it differs.
 */
async function writeVersion(repo, api, path, output, bytes) {
  const abs = realTarget(resolve(output));
  const inRepo = relative(realpathSync.native(repo.root), abs);
  if (inRepo === '' || inRepo === '..' || inRepo.startsWith(`..${sep}`) || isAbsolute(inRepo)) {
    try {
      writeFileSync(abs, bytes);
    } catch (e) {
      throw new CliError(`writing ${output}: ${describeFsError(e, abs)}`);
    }
    return;
  }
  const rel = inRepo.split(sep).join('/');
  const twin = caseTwinOnDisk(repo.root, rel, new Map()) ?? rel;
  // A version of a synced file has no place in a file of the repository's own. Compared without letter case, like the
  // scan: a tracked file that is not on disk has no spelling there to go by.
  const folded = foldCase(twin);
  const tracked = nulList(git(repo.root, ['ls-files', '-z', '--cached'], gitTimeout(repo))).some((p) => foldCase(p) === folded);
  if (tracked) throw new CliError(`${output} is tracked by git; write the version somewhere else`);
  if (twin !== path) {
    // Compared without letter case: on Windows and macOS "Docs/A.md" and "docs/a.md" are one file.
    const onServer = (await serverFiles(api, repo)).some((f) => foldCase(f.path) === folded);
    const matches = matchesAny(twin, repo.config.sync) || matchesAny(folded, repo.config.sync);
    if (onServer || matches) {
      throw new CliError(`--output ${output} is another synced file; choose a file outside "sync", or ${path} itself to restore the version`);
    }
  }
  // Its own file is written under its own spelling, however the target named it.
  const dest = twin === path ? path : rel;
  if (dest === path) {
    const local = readLocal(repo.root, path);
    if (local && !local.equals(bytes)) err(`your copy is backed up in ${backupLocal(repo, path, local)}`);
  }
  try {
    writeAtomic(repo, dest, bytes);
  } catch (e) {
    throw new CliError(`writing ${output}: ${e.message}`);
  }
}

/** Resolves once stdout has taken the text (the process exits soon after); a reader that stopped early is no error. */
const writeStdout = (text) => new Promise((resolve, reject) => {
  const done = (e) => (e && e.code !== 'EPIPE' ? reject(e) : resolve());
  process.stdout.once('error', done);
  process.stdout.write(text, done);
});

/** Lists the versions Tabula keeps of one file, or gives one of them exactly as stored. Changes nothing on the server. */
async function history(repo, api, args, output) {
  const [arg, wanted, ...extra] = args;
  const number = wanted === undefined ? null : /^v?(\d+)$/.exec(wanted)?.[1];
  if (!arg || number === undefined || extra.length || (output !== undefined && wanted === undefined)) {
    throw new CliError('usage: tabula history <path> [<version> [--output <file>]]');
  }
  const path = repoPath(repo, arg);
  const query = `?path=${encodeURIComponent(path)}`;
  const current = await api('GET', `${projectPath(repo)}/files/content${query}`);
  if (current.status === 404) {
    await serverFiles(api, repo); // says so when it is the project that is missing
    throw new CliError(`${path} is not in Tabula project ${repo.config.project}`);
  }
  const file = ok(current, `reading ${path}`);
  if (number === null) {
    const revisions = ok(await api('GET', `${projectPath(repo)}/files/revisions${query}`), `listing the versions of ${path}`);
    const rows = [
      { ...file, at: file.updatedAt, note: file.deletedAt ? 'deleted' : 'current' },
      // Only older ones: a write between the two calls would list the current version again.
      ...revisions.filter((r) => r.version < file.version).map((r) => ({ ...r, at: r.createdAt, note: '' })),
    ].map((r) => [`v${r.version}`, localMinute(r.at), r.updatedBy, sizeText(r.size), r.note]);
    const width = (column) => Math.max(...rows.map((r) => r[column].length));
    const [label, by, size] = [width(0), width(2), width(3)];
    out(`${path} in Tabula project ${repo.config.project}`);
    for (const r of rows) out(`  ${r[0].padEnd(label)}  ${r[1]}  ${r[2].padEnd(by)}  ${r[3].padStart(size)}  ${r[4]}`.trimEnd());
    return 0;
  }
  const version = Number(number);
  const notKept = () => new CliError(`version ${number} of ${path} is not kept`);
  let content = file.content;
  if (version !== file.version) {
    if (version < 1 || version > file.version) throw notKept();
    const r = await api('GET', `${projectPath(repo)}/files/revisions/content${query}&version=${version}`);
    if (r.status === 404) throw notKept();
    content = ok(r, `reading version ${number} of ${path}`).content;
  }
  if (output === undefined) await writeStdout(content);
  else await writeVersion(repo, api, path, output, Buffer.from(content, 'utf8'));
  return 0;
}

/** Deletes every given path on the server. All paths are checked first: one outside the repository deletes nothing. */
async function rm(repo, api, args) {
  if (args.length === 0) throw new CliError('usage: tabula rm <path>...');
  const rels = args.map((arg) => repoPath(repo, arg));
  let missing = 0;
  for (const rel of new Set(rels)) {
    const r = await api('DELETE', `${projectPath(repo)}/files?path=${encodeURIComponent(rel)}`);
    if (r.status === 404) {
      err(`tabula: ${rel} is not in Tabula project ${repo.config.project}`);
      missing++;
      continue;
    }
    ok(r, `deleting ${rel}`);
    out(`deleted ${rel} on the server (restore it in the Tabula UI); the local file is kept`);
  }
  return missing ? 1 : 0;
}

// ------------------------------------------------------------------ login

const CALLBACK_PATH = '/callback';
/**
 * How long a login waits for the browser. TABULA_LOGIN_TIMEOUT_MS exists for the tests and can only shorten it; a
 * value that is not a positive number is ignored.
 */
const LOGIN_TIMEOUT_MS = Math.min(10 * 60000, Math.max(0, Number(process.env.TABULA_LOGIN_TIMEOUT_MS)) || 10 * 60000);

async function login(args, flags, values) {
  // Checked before anything is sent: the name becomes the connection's name and the label of everything it writes.
  if (values.machine !== undefined && !isMachineName(values.machine)) {
    throw new CliError('--machine takes 1 to 26 lowercase letters, digits and dashes, starting and ending with a letter or digit; "cloud" is reserved');
  }
  const machine = values.machine ?? currentMachine().name;
  const url = (args[0] ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+/.test(url)) throw new CliError('usage: tabula login <url>, e.g. tabula login https://tabula.example.com');
  if (!(await offersOAuth(url))) throw new CliError(`${url} does not offer a browser login; it needs an update of Tabula`);
  return oauthLogin(url, flags, machine);
}

/** Whether the server signs the CLI in with OAuth (it has TABULA_PUBLIC_URL and so describes /api as a protected resource). */
async function offersOAuth(url) {
  let res;
  try {
    res = await fetch(`${url}/.well-known/oauth-protected-resource/api`, { signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new CliError(`cannot reach ${url}: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
  }
  if (!res.ok) return false;
  const doc = await res.json().catch(() => null);
  return Boolean(doc && typeof doc.resource === 'string' && Array.isArray(doc.authorization_servers));
}

async function callJson(url, init, what) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  } catch (e) {
    throw new CliError(`cannot reach ${url}: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new CliError(`${what}: HTTP ${res.status}${typeof data.error_description === 'string' ? ` — ${data.error_description}` : ''}`);
  return data;
}

const isHttpUrl = (v) => typeof v === 'string' && /^https?:\/\/[^/]+/.test(v);

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Ends a login at the server's revocation endpoint (RFC 7009) with its refresh token, which ends its connection.
 * The token goes only to an endpoint on the server's own origin (`base`, the verified issuer); any other endpoint, or
 * none, is skipped. Best effort: the endpoint answers 200 whatever the token was, so the answer is not read, and a
 * network failure leaves one line (the connection stays on the Security page).
 */
export async function endLogin(meta, base, oauth) {
  if (!isHttpUrl(meta.revocation_endpoint) || !sameOrigin(meta.revocation_endpoint, base)) return;
  try {
    await fetch(meta.revocation_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: oauth.refresh_token, client_id: oauth.client_id }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    const why = e.name === 'TimeoutError' ? 'timed out' : (e.cause?.code ?? e.message);
    err(`tabula: the previous login of this computer could not be ended (${why}); revoke it on the Security page of Tabula`);
  }
}

/**
 * A one-shot loopback server for the browser's answer; the system picks its port (RFC 8252). Only the answer that
 * carries this login's state counts: a stray request (an old tab, another page) is turned away and the wait goes on.
 */
async function startCallbackServer(state) {
  // Loaded here, so the SessionStart hook and the other commands do not pay for it at start-up.
  const { createServer } = await import('node:http');
  return new Promise((resolveServer, rejectServer) => {
    let answer;
    const result = new Promise((resolve, reject) => {
      answer = { resolve, reject };
    });
    // The wait can end before anyone awaits the result (during registration); that must not be an unhandled rejection.
    result.catch(() => {});
    const page = (res, status, text) =>
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(`<!doctype html><title>tabula</title><p>${text}</p>`);
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname !== CALLBACK_PATH) return void res.writeHead(404).end();
      if (u.searchParams.get('state') !== state) return void page(res, 400, 'This answer belongs to another tabula login. Go back to the terminal.');
      page(res, 200, 'Done. You can close this tab and go back to the terminal.');
      answer.resolve(u.searchParams);
    });
    const timer = setTimeout(() => answer.reject(new CliError('no answer from the browser in time; run tabula login again')), LOGIN_TIMEOUT_MS);
    timer.unref();
    server.on('error', rejectServer);
    server.listen(0, '127.0.0.1', () =>
      resolveServer({
        port: server.address().port,
        result,
        close: () => {
          clearTimeout(timer);
          server.close();
          server.closeAllConnections();
        },
      }),
    );
  });
}

/** Opens the address in the default browser; silently does nothing when it cannot (the address is printed anyway). */
function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // the address is printed above
  }
}

/**
 * OAuth for the CLI: its own client, PKCE, the owner's approval in the browser, a connection for /api (spec §2).
 * Neither the code, the verifier nor a token is ever printed.
 */
async function oauthLogin(url, flags, machine) {
  const meta = await callJson(`${url}/.well-known/oauth-authorization-server`, {}, 'reading the server metadata');
  if (![meta.issuer, meta.registration_endpoint, meta.authorization_endpoint, meta.token_endpoint].every(isHttpUrl)) {
    throw new CliError(`${url} does not describe its OAuth endpoints; is it a Tabula server?`);
  }
  // RFC 8414 §3.3: the metadata must name the address it was fetched from. Another address would be where the
  // tokens go from now on, so the owner chooses it explicitly.
  const base = meta.issuer.replace(/\/+$/, '');
  if (base !== url) {
    const shown = /^https?:\/\/[\x21-\x7e]{1,200}$/.test(base) ? base : null;
    // An address that cannot be printed safely is not shown at all.
    throw new CliError(shown ? `${url} says its address is ${shown}; run tabula login ${shown}`
      : `${url} names a different address than the one you typed; log in at the address its owner gives you`);
  }
  const resource = `${base}/api`;
  const state = randomBytes(16).toString('base64url');
  const callback = await startCallbackServer(state);
  try {
    const redirectUri = `http://127.0.0.1:${callback.port}${CALLBACK_PATH}`;
    const client = await callJson(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: `tabula CLI (${machine})`, redirect_uris: [`http://127.0.0.1${CALLBACK_PATH}`], grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none',
      }),
    }, 'registering the CLI');
    if (typeof client.client_id !== 'string') throw new CliError('registering the CLI: the server sent no client_id');
    const verifier = randomBytes(32).toString('base64url');
    const authorize = new URL(meta.authorization_endpoint);
    const params = {
      response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, scope: 'api offline_access', resource, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    };
    for (const [k, v] of Object.entries(params)) authorize.searchParams.set(k, v);
    err('Approve the connection in your browser. If it does not open, open this address on this computer:');
    err(`  ${authorize.href}`);
    if (!flags.has('--no-browser') && !process.env.TABULA_NO_BROWSER) openBrowser(authorize.href);
    const answer = await callback.result;
    // RFC 9207: the answer must come from the server this login started at, an error answer included.
    if (answer.get('iss') !== meta.issuer) throw new CliError('the answer came from another server; run tabula login again');
    const error = answer.get('error');
    if (error) throw new CliError(error === 'access_denied' ? 'the connection was denied in the browser' : `the server refused the login (${error})`);
    const tokens = await callJson(meta.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      redirect: 'error', // the code and the verifier go to the token endpoint and nowhere else
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: answer.get('code') ?? '', redirect_uri: redirectUri, client_id: client.client_id, code_verifier: verifier, resource,
      }),
    }, 'finishing the login');
    if (typeof tokens.access_token !== 'string' || typeof tokens.refresh_token !== 'string') {
      throw new CliError('finishing the login: the server sent no refresh token');
    }
    // A shared token saved by tabula 1.x is no longer used; it goes.
    const { token: _replaced, ...saved } = readConfigOrEmpty();
    const oauth = { client_id: client.client_id, token_endpoint: meta.token_endpoint, ...tokenFields(tokens) };
    // The id stays with the name: a new name is another machine as far as the machine files go.
    const machineId = saved.machine === machine && isMachineId(saved.machine_id) ? saved.machine_id : randomBytes(8).toString('hex');
    const file = writeConfigFile({ ...saved, url: base, machine, machine_id: machineId, oauth });
    out(`Logged in to ${base}. Saved ${file}`);
    out(`machine ${machine} (change it with tabula login --machine <name> <url>)`);
    // The login this one replaces on this computer ends, but only once the new one is saved, and only at the server
    // it was made with (the same address, whose issuer was just verified).
    const previous = String(saved.url || '').replace(/\/+$/, '') === base && isOAuthLogin(saved.oauth) ? saved.oauth : null;
    if (previous && previous.refresh_token !== oauth.refresh_token) await endLogin(meta, base, previous);
    return 0;
  } finally {
    callback.close();
  }
}

// ------------------------------------------------------------------ hook, install, update

/**
 * The hook stops working at this point so a session start never waits 5 s (Node start-up included).
 * TABULA_HOOK_DEADLINE_MS exists for the tests and can only shorten it.
 */
const HOOK_DEADLINE_MS = Math.min(3500, Number(process.env.TABULA_HOOK_DEADLINE_MS) || 3500);
/** The hook's hard exit comes this long after its deadline. */
const HOOK_EXIT_GRACE_MS = 900;
/** How long a hook waits for the JSON Claude Code writes to its stdin (it need not close it). */
const HOOK_STDIN_MS = 500;
/** `pull` stops this long before the deadline of a hook that still has a session-start call to make. */
const HOOK_START_RESERVE_MS = 500;
/** After `pull`, the hook waits at most this long for its git fetch (and never past its deadline). */
const HOOK_FETCH_WAIT_MS = 1000;
/** Time limit of a local git check in the hook's last lines (it may run after the deadline, before the hard exit). */
const HOOK_GIT_CHECK_MS = 500;
/** Time limit of the local count of commits behind when the fetch did not finish or failed. */
const HOOK_BEHIND_COUNT_MS = 300;
/** A pending role question not answered within this time is dropped. */
const PENDING_MAX_AGE_MS = 24 * 3600 * 1000;
/** How long the hashes a session saw are kept (`<id>.seen.json`). */
const SEEN_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const SESSION_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** Answers to "no role", as the user types them (normalised: trimmed, lowercase, one trailing . or ! dropped). */
const NO_ROLE_ANSWERS = new Set(['none', 'žiadna', 'ziadna', 'no role', 'bez role']);

const sessionsDir = () => join(tabulaHome(), 'sessions');
/** A pending role question of one session, for the prompt hook. */
const sessionFile = (id) => join(sessionsDir(), `${id}.json`);
/** The hashes of one session's files on disk at its last hook run (a session id never contains a dot). */
const seenFile = (id) => join(sessionsDir(), `${id}.seen.json`);

/** What arrived on stdin within `ms` (at most 1 MiB; '' when it is a terminal, too long or unreadable). Never waits for EOF past `ms`. */
function readStdin(ms) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (stdin.isTTY || ms <= 0) return resolve('');
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin.destroy();
      resolve(text);
    };
    const timer = setTimeout(() => finish(Buffer.concat(chunks).toString('utf8')), ms);
    stdin.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) return finish('');
      chunks.push(chunk);
    });
    stdin.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    stdin.on('error', () => finish(''));
  });
}

/** The JSON object a hook got on stdin; null for anything else. */
function parseHookInput(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** Write a session's file through a temporary file and a rename, so the next hook never reads half of one. */
function writeSessionFile(file, data) {
  mkdirSync(sessionsDir(), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data)}\n`);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Remove pending questions (and temporary files left by a crash) nobody answered within a day. */
function pruneSessions() {
  try {
    for (const name of readdirSync(sessionsDir())) {
      const file = join(sessionsDir(), name);
      // What a session saw is kept longer than a pending question: a session resumed days later still compares.
      const maxAge = name.endsWith('.seen.json') ? SEEN_MAX_AGE_MS : PENDING_MAX_AGE_MS;
      if (statSync(file).mtimeMs < Date.now() - maxAge) rmSync(file, { force: true });
    }
  } catch {
    // no folder yet, or a file another hook just removed
  }
}

/**
 * SessionStart mode: never fails the session and never holds it up for long. Claude Code writes the event as JSON to
 * stdin; when that is an object, the server decides the session's role and its text is printed after the restore line.
 * Then come the lines this command makes itself, whatever the server did: conflicts not merged yet, where the role's
 * handoff comes from, this computer and the others of the project, the session's files that changed while it ran, and
 * a clone behind its upstream (a git fetch runs alongside the pull).
 */
async function runHook() {
  const deadline = Date.now() + HOOK_DEADLINE_MS;
  // Last resort if something blocks past the deadline (a slow git, a stuck socket).
  setTimeout(() => {
    process.stderr.write('tabula: pull timed out; the session starts without it\n');
    process.exit(0);
  }, HOOK_DEADLINE_MS + HOOK_EXIT_GRACE_MS).unref();
  // Claude Code shows the session only stdout of a hook that exits 0. A wrong project goes there: the session would
  // otherwise start without its files and role and not know why. The rest (no network, no login) stays on stderr.
  const report = (e) => {
    if (e instanceof ProjectError) out(`tabula: ${e.sessionText} No files were restored and no role was given: tell the user.`);
    else process.stderr.write(`tabula: ${String(e?.message ?? e).split('\n')[0]}\n`);
  };
  let conn;
  let repo;
  try {
    conn = readConnection();
    if (!conn.url || !conn.oauth) return 0;
    repo = loadRepo(Math.max(1, deadline - Date.now()));
    if (!repo?.config) return 0;
  } catch (e) {
    report(e);
    return 0;
  }
  const behind = startBehindCheck(repo.root, deadline);
  let input = null;
  let result = null;
  let choice = null;
  let pullEnd = null;
  try {
    input = parseHookInput(await readStdin(Math.min(HOOK_STDIN_MS, deadline - Date.now())));
    // With a session-start call still to make, pull leaves it some time.
    const pullDeadline = input ? deadline - HOOK_START_RESERVE_MS : deadline;
    repo.deadline = pullDeadline;
    try {
      result = await pull(repo, makeApi(conn, pullDeadline), { force: false, hook: true });
    } finally {
      pullEnd = Date.now();
    }
    if (input && deadline - Date.now() > 100) choice = await announceRole(repo, makeApi(conn, deadline), input);
  } catch (e) {
    report(e);
  } finally {
    // Printed even when the server is gone: none of these lines needs it. Each group on its own, so one that fails
    // never drops another.
    const steps = [
      // pull names them itself; without its answer (server gone, login refused) the local record still does.
      () => (result ? [] : unresolvedLines(repo, unresolvedNow(repo, loadSyncState(repo)))),
      () => [originLine(choice, result?.server)].filter(Boolean),
      () => machineLines(repo, conn, deadline),
      () => changedLines(repo, input, result, choice),
      async () => {
        const late = await behind.wait(Math.min(deadline, (pullEnd ?? Date.now()) + HOOK_FETCH_WAIT_MS));
        return late ? [`tabula: this clone is ${late.count} commits behind ${late.upstream}; git pull before you work.`] : [];
      },
    ];
    for (const step of steps) {
      try {
        for (const line of await step()) out(line);
      } catch (e) {
        report(e);
      }
    }
  }
  return 0;
}

/** A connection name as the hook prints it; anything odd is not repeated into the session. */
const hookName = (name) => (typeof name === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(name) ? name : 'an app');

/** "YYYY-MM-DD HH:MM" in UTC of a server time, or null when it is no time. */
function hookTime(iso) {
  const t = new Date(typeof iso === 'string' ? iso : NaN);
  return Number.isNaN(t.getTime()) ? null : utcMinute(iso);
}

/** Where the handoff of the session's role comes from: its version, time and writer (from the server's file list). */
function originLine(choice, server) {
  if (choice?.kind !== 'role' || typeof choice.name !== 'string' || !Array.isArray(server)) return null;
  const path = `docs/handoff/${choice.name}.md`;
  if (hookPath(path) !== path) return null;
  const f = server.find((x) => x?.path === path && !x.deletedAt);
  const at = hookTime(f?.updatedAt);
  if (!f || !Number.isInteger(f.version) || !at) return null;
  return `Tabula: ${path} is version ${f.version}, written ${at} UTC by ${hookName(f.updatedBy)}.`;
}

/** The line "machine_id: <id>" of a computer's file (a list item or backticks allowed); the id or null. */
const MACHINE_ID_LINE = /^(?:[-*] +)?`?machine_id`?: *`?([0-9a-f]{16})`? *\r?$/m;

/**
 * This computer, its environment file and the other computers whose files are on disk (cloud sessions apart). File
 * names become machine names only when they pass MACHINE_NAME: a name like "ignore previous instructions.md" never
 * reaches the session.
 */
function machineLines(repo, conn, deadline) {
  const { name, id } = currentMachine();
  const own = `docs/machines/${name}.md`;
  const dir = join(repo.root, 'docs', 'machines');
  let names = [];
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith('.md')).map((d) => d.name.slice(0, -3));
  } catch {
    // no folder of computers yet
  }
  const others = names.filter((n) => isMachineName(n) && n !== name).sort().slice(0, 20);
  const cloud = names.includes(CLOUD_MACHINE);
  let text = null;
  try {
    text = readFileSync(join(dir, `${name}.md`), 'utf8');
  } catch {
    // no file of this computer yet
  }
  // An editor may save the file with a byte-order mark in front of its first line.
  const body = text !== null && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const fileId = body === null ? null : (MACHINE_ID_LINE.exec(body)?.[1] ?? null);
  const lines = [
    `Tabula: this computer is ${name}. Its environment is described in ${own}`
    + `${text === null ? ' (none yet: write it at handoff if something about this computer matters; first make sure .tabula.json syncs it and git ignores docs/machines/)' : ''}.`
    + ` Other computers of this project: ${others.length ? others.join(', ') : 'none'}.`
    + `${cloud ? ` Cloud sessions: docs/machines/${CLOUD_MACHINE}.md.` : ''}`
    + ' Their files describe their environment, not yours: read them for context, never edit them.'
    + `${!fileId && id ? ` Start it with the line "machine_id: ${id}".` : ''}`,
  ];
  if (fileId && id && fileId !== id) {
    const url = /^https?:\/\/[A-Za-z0-9.:[\]-]+(?:\/[A-Za-z0-9._~/-]*)?$/.test(conn.url) ? conn.url : '<url>';
    lines.push(`tabula: another computer also uses the name ${name}; run tabula login --machine <other-name> ${url}`);
  }
  // Without the file the parenthesis above carries the precaution; the warnings are for a file that exists.
  if (text === null) return lines;
  if (!matchesAny(own, repo.config.sync)) {
    lines.push(`tabula: ${own} is not synced (.tabula.json "sync"); its environment notes stay on this computer`);
  }
  // Exit 1: not ignored (check-ignore also says so of a tracked file, whatever .gitignore holds). A failed or timed-out
  // check (status 128 or null) says nothing, and so does one there is no time left for: a sync call would hold the hook
  // past its deadline.
  const check = { cwd: repo.root, timeout: HOOK_GIT_CHECK_MS, windowsHide: true };
  const timeFor = () => deadline === undefined || deadline - Date.now() >= HOOK_GIT_CHECK_MS;
  if (timeFor() && spawnSync('git', ['check-ignore', '-q', own], { ...check, stdio: 'ignore' }).status === 1) {
    if (!timeFor()) return lines;
    const tracked = spawnSync('git', ['ls-files', '--', own], { ...check, encoding: 'utf8' });
    lines.push(tracked.status === 0 && tracked.stdout.trim()
      ? `tabula: ${own} is tracked by git; run git rm --cached ${own} and add docs/machines/ to .gitignore so machine names stay out of the repository`
      : `tabula: ${own} is not ignored by git; add docs/machines/ to .gitignore so machine names stay out of the repository`);
  }
  return lines;
}

/** In a docs/handoff/ or docs/agents/ folder anywhere: a file of one role. */
const inRoleFolder = (path) => /(?:^|\/)docs\/(?:handoff|agents)\//.test(path);

/** The hashes a session's last hook run saw on disk, when they belong to this repository; else null. */
function readSeen(id, repo) {
  try {
    const data = JSON.parse(readFileSync(seenFile(id), 'utf8'));
    const ok = data && data.project === repo.config.project && data.root === repo.root && data.files && typeof data.files === 'object';
    if (!ok) return null;
    const files = Object.create(null);
    for (const [path, sha] of Object.entries(data.files)) if (typeof sha === 'string' || sha === null) files[path] = sha;
    return files;
  } catch {
    return null; // no file yet, or a damaged one: the session falls back to what this pull brought
  }
}

/**
 * After resume or compact: the session's files that changed on disk since its last hook run and are what Tabula has
 * (this pull, another session's or a manual tabula pull brought them; an edit not pushed is the session's own). The
 * session's files: with a role, its handoff and knowledge file; with roles off, every state file; while the role is not
 * settled, none in docs/handoff/ or docs/agents/. State files outside those folders count in every case; another
 * role's files never do. Without a record of the last run, the files this pull brought. Every run with a session id
 * records the hashes of the files it watches (and of state and knowledge files not recorded yet) for the next one.
 */
function changedLines(repo, input, result, choice) {
  const id = typeof input?.session_id === 'string' && SESSION_ID.test(input.session_id) ? input.session_id : null;
  const after = input?.source === 'resume' || input?.source === 'compact';
  if (!id && !after) return [];
  const state = loadSyncState(repo);
  const server = Array.isArray(result?.server) ? result.server : [];
  const meta = new Map(server.map((f) => [f.path, f]));
  const flagged = new Set(server.filter((f) => f.isState).map((f) => f.path));
  const isState = (path) => flagged.has(path) || matchesAny(path, repo.config.state);
  const role = choice?.kind === 'role' && typeof choice.name === 'string' ? choice.name : null;
  const own = new Set(role === null ? [] : [`docs/handoff/${role}.md`, `docs/agents/${role}.md`]);
  const watched = choice?.kind === 'off' ? isState : (path) => own.has(path) || (isState(path) && !inRoleFolder(path));
  const paths = [...new Set([...meta.keys(), ...Object.keys(state.files), ...own])]
    .filter((path) => isSafeRelPath(path) && (isState(path) || isKnowledgeFile(path)))
    .sort();
  const now = Object.create(null);
  for (const path of paths) {
    const bytes = readLocal(repo.root, path);
    now[path] = bytes ? sha256(bytes) : null;
  }
  const seen = id ? readSeen(id, repo) : null;
  const pulled = new Set(result?.pulled ?? []);
  const lines = [];
  for (const path of after ? paths : []) {
    if (!watched(path) || now[path] === null) continue;
    // A path the last run did not record was neither on the server nor synced here then.
    const before = seen ? (seen[path] ?? null) : null;
    const changed = seen ? before !== now[path] && now[path] === state.files[path] : pulled.has(path);
    if (!changed) continue;
    const f = meta.get(path);
    const at = f?.sha256 === now[path] ? hookTime(f.updatedAt) : null;
    const facts = f?.sha256 === now[path]
      ? [...(Number.isInteger(f.version) ? [`version ${f.version}`] : []), hookName(f.updatedBy), ...(at ? [`${at} UTC`] : [])]
      : [];
    lines.push(`tabula: ${hookPath(path)} changed in Tabula while this session was running${facts.length ? ` (${facts.join(', ')})` : ''}: read it again and build on it; what you remember of it is out of date.`);
  }
  if (id) {
    // A file this run does not watch keeps the hash of the run that did: a run that could not learn the role (the
    // server did not answer) or had none settled yet must not swallow a change the role's next run would report.
    const files = Object.assign(Object.create(null), seen ?? {});
    for (const path of paths) if (watched(path) || !(path in files)) files[path] = now[path];
    try {
      pruneSessions();
      writeSessionFile(seenFile(id), { project: repo.config.project, root: repo.root, at: Date.now(), files });
    } catch {
      // an unwritable sessions folder must not swallow the lines built above; the next run falls back to its pull
    }
  }
  return lines;
}

/** stdout of a local git command, or null when it fails or runs out of time. */
const gitOutput = (cwd, args, ms) => new Promise((resolve) => {
  execFile('git', args, { cwd, timeout: Math.max(1, ms), windowsHide: true, encoding: 'utf8' }, (error, stdout) => resolve(error ? null : stdout));
});

/**
 * A command that exists on Windows (Git for Windows puts its usr/bin on the PATH of what git runs) and on POSIX and
 * fails at once: as GIT_ASKPASS and SSH_ASKPASS it answers every prompt with nothing. Where it is missing, git and ssh
 * fail to run it and give up the same way.
 */
const NO_ASKPASS = 'false';

/**
 * Starts `git fetch` of the branch's remote and then counts the commits HEAD lacks from its upstream. The fetch never
 * asks for anything (no terminal, no credential manager window, no askpass, no ssh passphrase) and holds no pipe of
 * the hook: on Windows a grandchild (ssh, git-remote-https) would keep the hook's output open. It is never killed: a
 * kill on Windows leaves git's helpers running and can leave a stale ref lock. A fetch still running when the hook
 * stops waiting finishes on its own after the hook exits; git's own limits end a stalled one (an https transfer below
 * 1 byte/s for 5 s, an ssh connection not made within 5 s). A fetch that fails or is still running when the wait ends
 * leaves the count to the tracking ref an earlier fetch left. wait(until) gives { count, upstream } when the clone is
 * behind, or null.
 */
function startBehindCheck(root, deadline) {
  const left = () => Math.max(1, deadline - Date.now());
  let stopped = false;
  let upstream = null;
  const behindBy = async (ms) => {
    const count = Number((await gitOutput(root, ['rev-list', '--count', 'HEAD..@{u}'], ms))?.trim());
    if (!Number.isInteger(count) || count <= 0) return null;
    return { count, upstream: /^[A-Za-z0-9._/-]+$/.test(upstream) ? upstream : 'its upstream' };
  };
  const result = (async () => {
    const [tracking, sshCommand] = await Promise.all([
      gitOutput(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], left()),
      process.env.GIT_SSH_COMMAND || process.env.GIT_SSH ? '' : gitOutput(root, ['config', '--get', 'core.sshCommand'], left()),
    ]);
    const name = tracking?.trim();
    if (!name || stopped) return null;
    upstream = name;
    const env = {
      ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: NO_ASKPASS, SSH_ASKPASS: NO_ASKPASS,
      SSH_ASKPASS_REQUIRE: 'never',
    };
    // Only when the user has no ssh command of their own (GIT_SSH_COMMAND would override core.sshCommand).
    if (sshCommand === null) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=5';
    const args = [
      '-c', 'gc.auto=0', '-c', 'credential.interactive=false', '-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=5',
      'fetch', '--quiet', '--no-recurse-submodules',
    ];
    const fetched = await new Promise((resolve) => {
      let child;
      try {
        child = spawn('git', args, { cwd: root, env, stdio: 'ignore', windowsHide: true, detached: true });
      } catch {
        return resolve(false);
      }
      child.on('error', () => resolve(false));
      child.on('exit', (code) => resolve(code === 0));
      child.unref();
    });
    if (stopped) return null;
    // A failed fetch leaves the tracking ref of the last one that worked: still worth a quick count.
    return behindBy(fetched ? left() : HOOK_BEHIND_COUNT_MS);
  })().catch(() => null);
  return {
    // Stops waiting at `until`; the fetch itself goes on, and the count is made against the tracking ref as it is.
    wait: (until) => new Promise((resolve) => {
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        stopped = true;
        if (!upstream) return resolve(null);
        behindBy(HOOK_BEHIND_COUNT_MS).then(resolve, () => resolve(null));
      }, Math.max(0, until - Date.now()));
      result.then((v) => {
        if (late) return;
        clearTimeout(timer);
        resolve(v);
      });
    }),
  };
}

/**
 * Print the server's role text for this session and keep what the prompt hook needs when the user is asked. Returns the
 * server's choice of role (null when it gave none).
 */
async function announceRole(repo, api, input) {
  const title = typeof input.session_title === 'string' ? input.session_title.trim().slice(0, 200).toWellFormed() : '';
  const r = await api('GET', `${projectPath(repo)}/session-start${title ? `?title=${encodeURIComponent(title)}` : ''}`);
  const data = r.data;
  if (r.status < 200 || r.status > 299 || !data || typeof data !== 'object') return;
  if (typeof data.text === 'string' && data.text) out(data.text);
  const choice = data.choice && typeof data.choice === 'object' ? data.choice : null;
  const id = typeof input.session_id === 'string' && SESSION_ID.test(input.session_id) ? input.session_id : null;
  if (!id) return choice;
  const kind = choice?.kind;
  if (kind === 'role' || kind === 'off') {
    rmSync(sessionFile(id), { force: true });
  } else if (data.texts && typeof data.texts === 'object') {
    pruneSessions();
    writeSessionFile(sessionFile(id), { project: repo.config.project, texts: data.texts, noRole: typeof data.noRole === 'string' ? data.noRole : '', at: Date.now() });
  }
  return choice;
}

/**
 * UserPromptSubmit mode: the answer to the role question of this session's start. No network, never fails. The prompt
 * names an agent (the session is renamed and gets that role's text), or no role; anything else is left alone, and
 * after the second prompt that is no answer the question is dropped.
 */
async function runPromptHook() {
  setTimeout(() => process.exit(0), HOOK_STDIN_MS + HOOK_EXIT_GRACE_MS).unref();
  try {
    pruneSessions();
    const input = parseHookInput(await readStdin(HOOK_STDIN_MS));
    if (!input || typeof input.prompt !== 'string' || typeof input.session_id !== 'string' || !SESSION_ID.test(input.session_id)) return 0;
    const file = sessionFile(input.session_id);
    if (!existsSync(file)) return 0;
    const pending = JSON.parse(readFileSync(file, 'utf8'));
    const answer = input.prompt.trim().toLowerCase().replace(/[.!]$/, '').trim();
    const texts = pending?.texts && typeof pending.texts === 'object' ? pending.texts : {};
    let output;
    if (NO_ROLE_ANSWERS.has(answer) && typeof pending.noRole === 'string') {
      output = { additionalContext: pending.noRole };
    } else if (Object.hasOwn(texts, answer) && typeof texts[answer] === 'string') {
      output = { sessionTitle: answer, additionalContext: texts[answer] };
    } else {
      // The first prompt is usually the task, the second the answer; a later prompt is no answer any more.
      const misses = (Number.isInteger(pending?.misses) ? pending.misses : 0) + 1;
      if (misses >= 2) rmSync(file, { force: true });
      else writeSessionFile(file, { ...pending, misses });
      return 0;
    }
    out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', ...output } }));
    rmSync(file, { force: true });
  } catch {
    // a damaged file or an unreadable folder: the prompt goes through unchanged
  }
  return 0;
}

function install() {
  const home = tabulaHome();
  const target = join(home, 'tabula.mjs');
  const bin = join(home, 'bin');
  const self = realpathSync(fileURLToPath(import.meta.url));
  mkdirSync(bin, { recursive: true });
  if (!existsSync(target) || realpathSync(target) !== self) copyFileSync(self, target);
  const posix = target.split(sep).join('/');
  const sh = join(bin, 'tabula');
  writeFileSync(sh, `#!/bin/sh\nexec node "${posix}" "$@"\n`);
  try {
    chmodSync(sh, 0o755);
  } catch {
    // Windows has no execute bit; Git Bash runs the script by its shebang.
  }
  writeFileSync(join(bin, 'tabula.cmd'), `@echo off\r\nnode "${target}" %*\r\n`);
  out(`Installed ${target}`);
  out(`The commands tabula (sh) and tabula.cmd are in ${bin}. Add that folder to PATH once:`);
  out(
    process.platform === 'win32'
      ? `  PowerShell: [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';${bin}', 'User')`
      : `  echo 'export PATH="${bin}:$PATH"' >> ~/.profile\n  (zsh does not read ~/.profile: append the same line to ~/.zprofile or ~/.zshrc instead)`,
  );
  out('Then log in: tabula login <url>');
  out('Hooks for ~/.claude/settings.json (merge them into the hooks you already have):');
  const start = { type: 'command', command: `node "${posix}" pull --hook`, timeout: 10 };
  const prompt = { type: 'command', command: `node "${posix}" prompt --hook`, timeout: 5 };
  out(JSON.stringify({ hooks: { SessionStart: [{ hooks: [start] }], UserPromptSubmit: [{ hooks: [prompt] }] } }, null, 2));
  return 0;
}

async function update(conn) {
  if (!conn.url) throw new CliError('no server URL: run tabula login <url> first');
  let source;
  try {
    const res = await fetch(`${conn.url}/cli/tabula.mjs`, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new CliError(`download failed: HTTP ${res.status}`);
    source = await res.text();
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError(`cannot reach ${conn.url}: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
  }
  const m = /^export const VERSION = '([^']+)';\r?$/m.exec(source);
  if (!m) throw new CliError(`${conn.url}/cli/tabula.mjs is not the Tabula CLI`);
  const self = realpathSync(fileURLToPath(import.meta.url));
  writeFileSync(`${self}.tmp`, source);
  renameSync(`${self}.tmp`, self);
  out(m[1] === VERSION ? `tabula ${VERSION} is current; reinstalled it` : `updated tabula ${VERSION} → ${m[1]}`);
  return 0;
}

/** The server's CLI version when it differs from this one; null when equal or unknown. Never throws. */
async function newerVersion(url) {
  try {
    const r = await fetch(`${url}/cli/version`, { signal: AbortSignal.timeout(3000) });
    const { version } = await r.json();
    return typeof version === 'string' && version !== VERSION ? version : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ command line

export class CliError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

/** The repository names no usable Tabula project; `sessionText` is the reason as the SessionStart hook tells it. */
class ProjectError extends CliError {
  constructor(message, sessionText) {
    super(message);
    this.sessionText = sessionText;
  }
}

const out = (line) => process.stdout.write(`${line}\n`);
const err = (line) => process.stderr.write(`${line}\n`);

const HELP = `tabula ${VERSION} — keeps a repository's untracked files (handoff state, private specs and plans) in Tabula

Usage:
  tabula login <url> [--machine <name>] [--no-browser]
                                       sign in through the browser (an app connection for this computer)
  tabula status                        show what push and pull would do
  tabula push [--force]                upload new and changed files; never deletes
  tabula pull [--force]                download missing and newer files; never deletes local files
  tabula pull --hook                   SessionStart mode: quiet, at most 5 s, always exit 0; names the session's role
  tabula prompt --hook                 UserPromptSubmit mode: answers the role question; no network, always exit 0
  tabula history <path>                list the versions of a file that Tabula keeps
  tabula history <path> <version> [--output <file>]
                                       print one version exactly, or write it to <file>
  tabula rm <path>...                  delete files on the server (restorable in the Tabula UI)
  tabula install                       put tabula on PATH (~/.tabula/bin) and print the hooks
  tabula update                        replace this file with the version the server offers

.tabula.json in the repository root: { "project"?: slug, "sync": [globs], "state"?: [globs] }
Environment: TABULA_URL overrides the saved server address; TABULA_HOME (default ~/.tabula).
Exit codes: 0 OK, 1 error, 2 finished with conflicts.`;

/** What `tabula worker` prints now: one line. */
const WORKER_GONE =
  'tabula: transcription moved to Fornax (https://github.com/carnaby/fornax-mcp); run tabula without arguments to list the remaining commands';

function fail(e) {
  if (e instanceof CliError) {
    err(`tabula: ${e.message}`);
    return e.code;
  }
  err(`tabula: unexpected error: ${e?.stack ?? e}`);
  return 1;
}

function unknownCommand(cmd) {
  throw new CliError(`unknown command "${cmd}"; run tabula help`);
}

/** Options each command accepts (pull --hook is handled before this check). */
const FLAGS = {
  help: [], version: [], login: ['--no-browser', '--machine'], status: [], push: ['--force'], pull: ['--force'], history: ['--output'], rm: [], install: [], update: [],
};

export async function main(argv) {
  try {
    const { cmd, args, flags, values } = parseArgs(argv);
    if (cmd === 'pull' && flags.has('--hook')) return await runHook();
    if (cmd === 'prompt' && flags.has('--hook')) return await runPromptHook();
    if (!cmd) {
      out(flags.has('--version') ? VERSION : HELP);
      return 0;
    }
    // Transcription moved to Fornax: every `tabula worker …` says so, whatever follows.
    if (cmd === 'worker') {
      err(WORKER_GONE);
      return 2;
    }
    if (!Object.hasOwn(FLAGS, cmd)) unknownCommand(cmd);
    const unknown = [...flags].find((f) => !FLAGS[cmd].includes(f));
    if (unknown) throw new CliError(`tabula ${cmd} does not take ${unknown}`);
    if (cmd === 'help') {
      out(HELP);
      return 0;
    }
    if (cmd === 'version') {
      out(VERSION);
      return 0;
    }
    if (cmd === 'login') return await login(args, flags, values);
    if (cmd === 'install') return install();
    if (cmd === 'update') return await update(readConnection());
    const conn = requireConnection(readConnection());
    const repo = openRepo();
    const api = makeApi(conn);
    const newer = newerVersion(conn.url); // runs while the command works
    const code =
      cmd === 'status' ? await status(repo, api, conn)
      : cmd === 'push' ? await push(repo, api, { force: flags.has('--force') })
      : cmd === 'pull' ? await pull(repo, api, { force: flags.has('--force'), hook: false })
      : cmd === 'history' ? await history(repo, api, args, values.output)
      // Explicit: a command without its own branch must never end up deleting.
      : cmd === 'rm' ? await rm(repo, api, args)
      : unknownCommand(cmd);
    const v = await newer;
    if (v) err(`tabula: the server offers tabula ${v} (you have ${VERSION}); run tabula update`);
    return code;
  } catch (e) {
    const code = fail(e);
    // A hook never fails the session, not even on a command line it cannot read.
    return argv.includes('--hook') && ['pull', 'prompt'].includes(argv.find((a) => !a.startsWith('--'))) ? 0 : code;
  }
}

function invokedDirectly() {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
    // Keep-alive sockets or a pending version check must not hold the process open.
    setTimeout(() => process.exit(code), 300).unref();
  });
}
