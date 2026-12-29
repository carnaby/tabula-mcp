import { playbookSlugProblem } from '@tabula/shared/refs';
import { badRequest } from './errors.js';

export const LIMITS = { title: 120, body: 2000, thoughtTitle: 200, thoughtBody: 50_000 } as const;

/** The order is also the order of sections in the digest. */
export const MEMORY_KINDS = ['rule', 'gotcha', 'decision', 'fact'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const charCount = (s: string): number => [...s].length;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ids from outside are checked before they reach a uuid column: Postgres answers a malformed one with an error, not a miss. */
export const isUuid = (s: string): boolean => UUID.test(s);

/** Postgres text columns reject NUL; better a 400 than a 500 from the DB. */
export function rejectNul(value: string, field: string): void {
  if (value.includes('\u0000')) throw badRequest(`${field} must not contain NUL characters`);
}

function requireTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw badRequest('title must not be empty');
  rejectNul(title, 'title');
  if (/[\r\n]/.test(title)) throw badRequest('title must be a single line');
  return title;
}

export function validateMemoryText(input: { title: string; body: string }): { title: string; body: string } {
  const title = requireTitle(input.title);
  const t = charCount(title);
  if (t > LIMITS.title) {
    throw badRequest(`title is ${t} characters; the limit is ${LIMITS.title}. Shorten it and move detail into body.`);
  }
  const body = input.body.trim();
  if (!body) throw badRequest('body must not be empty: explain the why and the context in 1-5 sentences');
  rejectNul(body, 'body');
  const b = charCount(body);
  if (b > LIMITS.body) throw badRequest(`body is ${b} characters; the limit is ${LIMITS.body}.`);
  return { title, body };
}

export function validateThoughtText(input: { title: string; body: string }): { title: string; body: string } {
  const title = requireTitle(input.title);
  const t = charCount(title);
  if (t > LIMITS.thoughtTitle) throw badRequest(`title is ${t} characters; the limit is ${LIMITS.thoughtTitle}.`);
  const body = input.body.trim();
  rejectNul(body, 'body');
  const b = charCount(body);
  if (b > LIMITS.thoughtBody) {
    throw badRequest(`body is ${b} characters; the limit is ${LIMITS.thoughtBody}. Split it into several thoughts.`);
  }
  return { title, body };
}

export function normalizeTags(tags?: readonly string[]): string[] {
  const out = new Set<string>();
  for (const t of tags ?? []) {
    const v = t.trim().toLowerCase();
    if (v) out.add(v);
  }
  return [...out];
}

/** A playbook slug from outside: undefined leaves it alone, null or blank removes it, anything else is trimmed, lowercased and checked. */
export function normalizeSlug(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  const problem = playbookSlugProblem(trimmed.toLowerCase());
  if (problem) throw badRequest(`slug "${trimmed}" is invalid: ${problem}`);
  return trimmed.toLowerCase();
}

/** The longest agent label, and so the longest connection name. */
export const MAX_LABEL_LENGTH = 40;
const LABEL = new RegExp(`^[a-z0-9._-]{1,${MAX_LABEL_LENGTH}}$`);

/** An agent label, which a connection name becomes: never "human", which the UI alone writes as. */
export const isAgentLabel = (v: string): boolean => LABEL.test(v) && v !== 'human';

const MODEL = /^[a-z0-9._-]{1,60}$/;

/**
 * The model an agent says it is (spec §5): lower case, every other character a dash, at most 60. Only a statement:
 * which app wrote is known from the token, which model only from what the model says.
 */
export function normalizeModel(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown';
  const v = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return MODEL.test(v) ? v : 'unknown';
}

/** The slug rule of projects (and of agent names). */
export const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The list filter and the open-report counts use this word for reports without a project. */
export const NO_PROJECT = 'none';

/** The sender of a message the owner sent through an app (App API): never a project's slug. */
export const AUTHOR_SENDER = 'author';

/** The sender of a message an agent sent outside any project (MCP without from): never a project's slug. */
export const EXTERNAL_SENDER = 'external';

export function validateProjectSlug(id: string): string {
  const v = id.trim();
  if (!SLUG.test(v)) throw badRequest(`project slug "${id}" is invalid: use lowercase letters, digits and dashes (max 40)`);
  if (v === NO_PROJECT) throw badRequest(`project slug "${NO_PROJECT}" is reserved: it means "no project" in report filters`);
  if (v === AUTHOR_SENDER) throw badRequest(`project slug "${AUTHOR_SENDER}" is reserved: it names you, the owner, as the sender of a message`);
  if (v === EXTERNAL_SENDER) throw badRequest(`project slug "${EXTERNAL_SENDER}" is reserved: it marks messages from agents that work outside any project`);
  return v;
}
