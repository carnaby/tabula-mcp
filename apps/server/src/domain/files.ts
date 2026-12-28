import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, notInArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { projectFileRevisions, projectFiles } from '../db/schema.js';
import { badRequest, conflict, notFound, tooLarge } from './errors.js';
import { requireProject } from './projects.js';
import { charCount } from './validation.js';

export const FILE_LIMITS = { pathChars: 512, contentBytes: 1_048_576 } as const;
/** Previous versions kept per file; older ones are deleted in the same transaction. */
export const KEEP_FILE_REVISIONS = 20;

const BLOCKED_SEGMENTS = new Set(['', '.', '..', '.git', 'node_modules']);
const CONTROL = /[\x00-\x1f\x7f]/;

/**
 * Case-insensitive and ignoring trailing dots/spaces: on Windows and macOS these resolve into the real directory.
 * "git~1" and the like are Windows 8.3 short names, which can point at .git as well.
 */
const isBlockedSegment = (segment: string): boolean => {
  const s = segment.toLowerCase().replace(/[. ]+$/, '');
  return BLOCKED_SEGMENTS.has(s) || /^git~\d+$/.test(s);
};

/** .env and .env.*, case-insensitive and without trailing dots and spaces (one file on Windows); .envrc is allowed. */
export const isEnvFileName = (name: string): boolean => {
  const n = name.toLowerCase().replace(/[. ]+$/, '');
  return n === '.env' || n.startsWith('.env.');
};

export function validateFilePath(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) throw badRequest('path must not be empty');
  const n = charCount(raw);
  if (n > FILE_LIMITS.pathChars) throw badRequest(`path is ${n} characters; the limit is ${FILE_LIMITS.pathChars}`);
  if (CONTROL.test(raw)) throw badRequest('path must not contain control characters');
  if (raw.includes('\\')) throw badRequest('path must use forward slashes (a POSIX path relative to the repository root)');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw badRequest('path must be relative to the repository root');
  // On Windows a colon starts an NTFS stream (".git::$INDEX_ALLOCATION" is the .git directory itself).
  if (raw.includes(':')) throw badRequest("path must not contain ':'");
  const segments = raw.split('/');
  if (segments.some(isBlockedSegment)) {
    throw badRequest('path must not contain empty, ".", "..", ".git", "git~N" or "node_modules" segments');
  }
  if (isEnvFileName(segments[segments.length - 1]!)) throw badRequest('.env files are never stored in Tabula');
  return raw;
}

/** A marker line that "tabula pull" writes around the two versions of a conflict; the token is 16 hex digits. */
export const CONFLICT_MARKER = /^(<<<<<<<|>>>>>>>) tabula-conflict [0-9a-f]{16} /m;

export function validateFileContent(content: string): { sha256: string; size: number } {
  if (content.includes(String.fromCharCode(0))) {
    throw badRequest('content must not contain NUL characters; binary files are not synced');
  }
  const bytes = Buffer.from(content, 'utf8');
  // Lone surrogates do not survive a UTF-8 round trip: Postgres would store U+FFFD and the hash would lie.
  if (bytes.toString('utf8') !== content) throw badRequest('content must be valid UTF-8 text');
  if (bytes.length > FILE_LIMITS.contentBytes) {
    throw tooLarge(`content is ${bytes.length} bytes; the limit is ${FILE_LIMITS.contentBytes} (1 MiB)`);
  }
  // A leading BOM must not hide a marker on line 1 (the CLI ignores it too).
  if (CONFLICT_MARKER.test(content.charCodeAt(0) === 0xfeff ? content.slice(1) : content)) {
    throw badRequest('content has unresolved Tabula conflict markers (lines starting with "<<<<<<< tabula-conflict" or '
      + '">>>>>>> tabula-conflict"); merge the two versions, remove the markers and save again');
  }
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

export type FileMeta = {
  id: string;
  path: string;
  sha256: string;
  size: number;
  version: number;
  isState: boolean;
  updatedBy: string;
  updatedByModel: string | null;
  updatedAt: Date;
  deletedAt: Date | null;
};
export type ProjectFile = FileMeta & { projectId: string; content: string; createdAt: Date };
export type FileRevisionMeta = {
  version: number; sha256: string; size: number; updatedBy: string; updatedByModel: string | null; createdAt: Date;
};
export type FileRevision = FileRevisionMeta & { content: string };
/** isState, when given, sets the file's state flag with the write (agents writing over MCP); otherwise it is kept. */
export type PutFileInput = { path: string; content: string; baseSha256: string | null; force?: boolean; isState?: boolean };
export type PutFileResult =
  | { ok: true; sha256: string; version: number; changed: boolean }
  | { ok: false; sha256: string };

const meta = {
  id: projectFiles.id,
  path: projectFiles.path,
  sha256: projectFiles.sha256,
  size: projectFiles.size,
  version: projectFiles.version,
  isState: projectFiles.isState,
  updatedBy: projectFiles.updatedBy,
  updatedByModel: projectFiles.updatedByModel,
  updatedAt: projectFiles.updatedAt,
  deletedAt: projectFiles.deletedAt,
};
const full = { ...meta, projectId: projectFiles.projectId, content: projectFiles.content, createdAt: projectFiles.createdAt };
const revisionMeta = {
  version: projectFileRevisions.version,
  sha256: projectFileRevisions.sha256,
  size: projectFileRevisions.size,
  updatedBy: projectFileRevisions.updatedBy,
  updatedByModel: projectFileRevisions.updatedByModel,
  createdAt: projectFileRevisions.createdAt,
};
/** Setting updated_at to itself stops Drizzle's $onUpdate: deleting, restoring and state marking are not edits. */
const keepUpdatedAt = { updatedAt: sql`${projectFiles.updatedAt}` };
const at = (projectId: string, path: string) => and(eq(projectFiles.projectId, projectId), eq(projectFiles.path, path));

/**
 * Optimistic locking: the write is accepted only if baseSha256 is the server's current hash, or the file does not
 * exist (a soft-deleted file counts as not existing), or force is set. Identical content is always a no-op.
 */
export async function putFile(
  db: Db, projectId: string, input: PutFileInput, updatedBy: string, updatedByModel: string | null = null,
): Promise<PutFileResult> {
  await requireProject(db, projectId);
  const path = validateFilePath(input.path);
  const { sha256, size } = validateFileContent(input.content);
  return db.transaction(async (tx) => {
    const lock = async () => (await tx.select(full).from(projectFiles).where(at(projectId, path)).for('update'))[0];
    let cur = await lock();
    if (!cur) {
      const [created] = await tx
        .insert(projectFiles)
        .values({ projectId, path, content: input.content, sha256, size, updatedBy, updatedByModel, isState: input.isState ?? false })
        .onConflictDoNothing({ target: [projectFiles.projectId, projectFiles.path] })
        .returning({ version: projectFiles.version });
      if (created) return { ok: true, sha256, version: created.version, changed: true };
      // Another writer created the same path meanwhile: continue as an update of its row.
      cur = await lock();
      if (!cur) throw new Error(`project file ${projectId}:${path} vanished during insert`);
    }
    const alive = cur.deletedAt === null;
    const stateFlag = input.isState === undefined ? {} : { isState: input.isState };
    if (cur.sha256 === sha256) {
      if (!alive || (input.isState !== undefined && input.isState !== cur.isState)) {
        await tx.update(projectFiles).set({ deletedAt: null, ...stateFlag, ...keepUpdatedAt }).where(eq(projectFiles.id, cur.id));
      }
      return { ok: true, sha256, version: cur.version, changed: !alive };
    }
    if (alive && !input.force && input.baseSha256 !== cur.sha256) return { ok: false, sha256: cur.sha256 };

    const version = cur.version + 1;
    await tx.insert(projectFileRevisions).values({
      fileId: cur.id, version: cur.version, content: cur.content, sha256: cur.sha256, size: cur.size,
      updatedBy: cur.updatedBy, updatedByModel: cur.updatedByModel, createdAt: cur.updatedAt,
    });
    await tx
      .delete(projectFileRevisions)
      .where(and(eq(projectFileRevisions.fileId, cur.id), lte(projectFileRevisions.version, version - 1 - KEEP_FILE_REVISIONS)));
    await tx
      .update(projectFiles)
      .set({ content: input.content, sha256, size, version, updatedBy, updatedByModel, deletedAt: null, ...stateFlag })
      .where(eq(projectFiles.id, cur.id));
    return { ok: true, sha256, version, changed: true };
  });
}

export async function listFiles(db: Db, projectId: string, opts: { includeDeleted?: boolean } = {}): Promise<FileMeta[]> {
  await requireProject(db, projectId);
  return db
    .select(meta)
    .from(projectFiles)
    .where(and(eq(projectFiles.projectId, projectId), opts.includeDeleted ? undefined : isNull(projectFiles.deletedAt)))
    .orderBy(asc(projectFiles.path));
}

/** Also returns soft-deleted files (deletedAt is set); callers decide whether that counts. */
export async function getFile(db: Db, projectId: string, rawPath: string): Promise<ProjectFile> {
  await requireProject(db, projectId);
  const path = validateFilePath(rawPath);
  const [row] = await db.select(full).from(projectFiles).where(at(projectId, path));
  if (!row) throw notFound(`file "${path}" does not exist in project "${projectId}"; call list_files for the paths`);
  return row;
}

/** A file by its id, soft-deleted ones too (references point at a file whatever happened to it). */
export async function getFileById(db: Db, id: string): Promise<ProjectFile | undefined> {
  const [row] = await db.select(full).from(projectFiles).where(eq(projectFiles.id, id));
  return row;
}

/** With baseSha256 the delete happens only while that is still the current version; otherwise it is a conflict. */
export async function deleteFile(
  db: Db, projectId: string, path: string, opts: { baseSha256?: string } = {},
): Promise<{ changed: boolean }> {
  const f = await getFile(db, projectId, path);
  const expected = opts.baseSha256 === undefined ? undefined : eq(projectFiles.sha256, opts.baseSha256);
  const rows = await db
    .update(projectFiles)
    .set({ deletedAt: sql`now()`, ...keepUpdatedAt })
    .where(and(eq(projectFiles.id, f.id), isNull(projectFiles.deletedAt), expected))
    .returning({ id: projectFiles.id });
  if (rows.length === 0 && expected) {
    const now = await getFile(db, projectId, path);
    if (now.deletedAt === null) {
      throw conflict(
        `"${now.path}" changed since the version you read: the current version is ${now.version} with sha256 ${now.sha256}; read it again with read_file`,
      );
    }
  }
  return { changed: rows.length > 0 };
}

export async function restoreFile(db: Db, projectId: string, path: string): Promise<{ changed: boolean }> {
  const f = await getFile(db, projectId, path);
  const rows = await db
    .update(projectFiles)
    .set({ deletedAt: null, ...keepUpdatedAt })
    .where(and(eq(projectFiles.id, f.id), isNotNull(projectFiles.deletedAt)))
    .returning({ id: projectFiles.id });
  return { changed: rows.length > 0 };
}

export async function listFileRevisions(db: Db, projectId: string, path: string): Promise<FileRevisionMeta[]> {
  const f = await getFile(db, projectId, path);
  return db
    .select(revisionMeta)
    .from(projectFileRevisions)
    .where(eq(projectFileRevisions.fileId, f.id))
    .orderBy(desc(projectFileRevisions.version));
}

export async function getFileRevision(db: Db, projectId: string, path: string, version: number): Promise<FileRevision> {
  const f = await getFile(db, projectId, path);
  const [row] = await db
    .select({ ...revisionMeta, content: projectFileRevisions.content })
    .from(projectFileRevisions)
    .where(and(eq(projectFileRevisions.fileId, f.id), eq(projectFileRevisions.version, version)));
  if (!row) throw notFound(`version ${version} of "${f.path}" is not kept (only the last ${KEEP_FILE_REVISIONS} previous versions are)`);
  return row;
}

/** The CLI sends the paths that match the "state" patterns of .tabula.json; every other file of the project is unmarked. */
export async function setStatePaths(db: Db, projectId: string, paths: string[]): Promise<{ updated: number }> {
  await requireProject(db, projectId);
  const inProject = eq(projectFiles.projectId, projectId);
  return db.transaction(async (tx) => {
    const on = paths.length
      ? await tx
          .update(projectFiles)
          .set({ isState: true, ...keepUpdatedAt })
          .where(and(inProject, eq(projectFiles.isState, false), inArray(projectFiles.path, paths)))
          .returning({ id: projectFiles.id })
      : [];
    const off = await tx
      .update(projectFiles)
      .set({ isState: false, ...keepUpdatedAt })
      .where(and(inProject, eq(projectFiles.isState, true), paths.length ? notInArray(projectFiles.path, paths) : undefined))
      .returning({ id: projectFiles.id });
    return { updated: on.length + off.length };
  });
}
