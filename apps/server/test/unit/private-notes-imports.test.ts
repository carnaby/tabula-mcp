import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../src', import.meta.url));
/** Every source file by its path in src/, with / and LF on every system. */
const files = new Map(
  readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && f.name.endsWith('.ts'))
    .map((f) => join(f.parentPath, f.name))
    .map((path) => [relative(src, path).split(sep).join('/'), readFileSync(path, 'utf8').replaceAll('\r\n', '\n')] as const),
);

const DOMAIN = 'domain/private-notes.ts';
const ROUTES = ['http/note-routes.ts', 'http/notes-api.ts', 'http/private-notes-api.ts'];

/**
 * The modules of the private notes that a file names, each time it does: any quoted relative path to one of them. The
 * path is matched, not the statement around it, so no way of writing an import (comments, spacing, import()) hides one.
 */
const notesModulesIn = (file: string, text: string): string[] =>
  [...text.matchAll(/(['"`])(\.{1,2}\/(?:[^'"`\n]*\/)?(?:private-notes|note-routes|notes-api|private-notes-api))(?:\.[jt]s)?\1/g)]
    .map((m) => `${posix.join(posix.dirname(file), m[2]!)}.ts`);

describe('the search for imports', () => {
  it.each([
    ['a plain import', "import { listNoteHeads } from './private-notes.js';"],
    ['a comment in the braces', "import {\n  listNoteHeads, // only their number\n} from './private-notes.js';"],
    ['no spaces', "import{listNoteHeads}from'./private-notes.js'"],
    ['a namespace', "import * as notes from './private-notes.js';"],
    ['a type', "import type { Note } from './private-notes.js';"],
    ['a re-export with a comment', "export {\n  listNoteHeads, // for agents\n} from './private-notes.js';"],
    ['export *', "export * from './private-notes.js';"],
    ['a side effect', "import './private-notes.js';"],
    ['import()', "const notes = await import('./private-notes.js');"],
    ['import() with a comment', "await import(/* lazy */ './private-notes.js')"],
    ['import() of a template literal', 'await import(`./private-notes.js`)'],
    ['double quotes', 'import { listNoteHeads } from "./private-notes.js";'],
    ['a path without .js', "import { listNoteHeads } from './private-notes';"],
    ['a way around', "import { listNoteHeads } from '../http/../domain/private-notes.js';"],
  ])('finds %s', (_, text) => {
    expect(notesModulesIn('domain/recall.ts', text)).toEqual([DOMAIN]);
  });

  it('finds each of the route modules, and nothing in a route prefix or a similar name', () => {
    const text = "import './note-routes.js'; import './notes-api.js'; import './private-notes-api.js';";
    expect(notesModulesIn('http/api.ts', text)).toEqual(ROUTES);
    expect(notesModulesIn('http/api.ts', "{ prefix: '/private-notes' } '/notes-api' './my-private-notes.js' '@tabula/shared/notes'")).toEqual([]);
  });
});

/**
 * AI must not reach the private notes. The HTTP tests ask every endpoint there is; this one keeps the notes' code and
 * tables out of everything that agents' tools, search and summaries are built from, before there is an endpoint to ask.
 */
describe('the code of the private notes', () => {
  it('is imported only by its own routes, and those only where they are registered', () => {
    expect(files.size).toBeGreaterThan(50);
    expect([...files].flatMap(([file, text]) => notesModulesIn(file, text).map((module) => `${file} <- ${module}`)).sort()).toEqual([
      'http/api.ts <- http/private-notes-api.ts',
      'http/app.ts <- http/notes-api.ts',
      'http/note-routes.ts <- domain/private-notes.ts',
      'http/notes-api.ts <- domain/private-notes.ts',
      'http/notes-api.ts <- http/note-routes.ts',
      'http/private-notes-api.ts <- domain/private-notes.ts',
      'http/private-notes-api.ts <- http/note-routes.ts',
    ]);
    // The only mention of the module in each file, so these lines are all they take from it: the route plugin.
    expect(files.get('http/api.ts')).toContain("\nimport { ownerNoteRoutes } from './private-notes-api.js';\n");
    expect(files.get('http/app.ts')).toContain("\nimport { notesApiRoutes } from './notes-api.js';\n");
  });

  it('is the only one that names the tables', () => {
    // In any case: SQL reads PRIVATE_NOTES as the same table.
    const names = /privateNote|private_note/i;
    const allowed = ['db/schema.ts', DOMAIN, ...ROUTES];
    expect([...files].filter(([file, text]) => names.test(text) && !allowed.includes(file)).map(([file]) => file)).toEqual([]);

    // In the schema only their two definitions do: no relation, view or list of tables that something else could read.
    const schema = files.get('db/schema.ts')!;
    const definitions = /^export const (?:privateNotes|privateNoteRevisions) = pgTable\(\n[\s\S]*?\n\);$/gm;
    expect(schema.match(definitions)).toHaveLength(2);
    expect(schema.replace(definitions, '')).not.toMatch(names);
  });
});
