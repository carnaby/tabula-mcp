import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../src', import.meta.url));
/** Every source file by its path in src/, with / on every system. */
const files = new Map(
  readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && f.name.endsWith('.ts'))
    .map((f) => join(f.parentPath, f.name))
    .map((path) => [relative(src, path).split(sep).join('/'), readFileSync(path, 'utf8')] as const),
);

const DOMAIN = 'domain/private-notes.ts';
const ROUTES = ['http/note-routes.ts', 'http/notes-api.ts', 'http/private-notes-api.ts'];

type Import = { file: string; target: string; names: string };
/** Static imports, re-exports, side-effect and dynamic imports of the project's own files. */
const imports: Import[] = [...files].flatMap(([file, text]) =>
  [...text.matchAll(/(?:\b(?:import|export)\s+([\w\s{},*$]+?)\s+from\s*|\bimport\s*\(?\s*)['"](\.[^'"]+)['"]/g)].map((m) => ({
    file, target: posix.join(posix.dirname(file), m[2]!).replace(/\.js$/, '.ts'), names: (m[1] ?? '*').replace(/\s+/g, ' ').trim(),
  })),
);
const importersOf = (target: string) => imports.filter((i) => i.target === target);

/**
 * AI must not reach the private notes. The HTTP tests ask every endpoint there is; this one keeps the notes' code and
 * tables out of everything that agents' tools, search and summaries are built from, before there is an endpoint to ask.
 */
it('only the routes of the private notes import their domain', () => {
  expect(files.size).toBeGreaterThan(50);
  expect(importersOf(DOMAIN).map((i) => i.file).sort()).toEqual(ROUTES);
});

it('nothing else names the tables of the private notes', () => {
  const allowed = new Set(['db/schema.ts', DOMAIN, ...ROUTES]);
  const naming = [...files].filter(([, text]) => /privateNote|private_note/.test(text)).map(([file]) => file);
  expect(naming).toEqual(expect.arrayContaining(['db/schema.ts', DOMAIN]));
  expect(naming.filter((file) => !allowed.has(file))).toEqual([]);
});

it('the rest of the server imports only the route plugins', () => {
  const taken = ROUTES.flatMap((route) => importersOf(route).map((i) => `${i.file}: ${i.names} from ${route}`));
  expect(taken.sort()).toEqual([
    'http/api.ts: { ownerNoteRoutes } from http/private-notes-api.ts',
    'http/app.ts: { notesApiRoutes } from http/notes-api.ts',
    'http/notes-api.ts: { noteItemRoutes } from http/note-routes.ts',
    'http/private-notes-api.ts: { noteItemRoutes } from http/note-routes.ts',
  ]);
});
