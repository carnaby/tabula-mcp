import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { NoteFields } from '@tabula/shared/notes';
import puppeteer, { type Browser, type BrowserContext, type CDPSession, type Page } from 'puppeteer-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uiSessions } from '../src/db/schema.js';
import type { Note, NoteHead, NoteState } from '../src/domain/private-notes.js';
import { issueTestAccessToken, useTestDb } from '../test/helpers.js';
import { signedInCookie, useAuthServer } from '../test/oauth-flow.js';
import { chromePath } from './chrome.js';

const WEB_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url));
if (!existsSync(WEB_DIST)) throw new Error('run `pnpm build` first: this test opens the built web app');

const CHANGED = 'Not saved: this note was changed elsewhere while you were editing.';
const LOST = 'Not saved for certain: the connection was lost. Save again.';
const DELETED = 'This note was deleted elsewhere. Your text is still here.';
const NOTHING_DONE = 'This note was changed elsewhere, so nothing was done.';
const NOW_SHOWN = 'Its current version is shown now.';
const EDITOR = '#private-note-text';

const db = useTestDb();
const server = useAuthServer(db, { webDist: WEB_DIST });
let browser: Browser;
// Every test gets a browser profile of its own, so none sees what another one left.
let context: BrowserContext;
let page: Page;
let cdp: CDPSession;
let appToken: string;
/** Every request of the page. */
let sent: { method: string; url: string }[];
/** The browser's own questions about unsaved text, and whether the person agrees to leave. */
let asked: string[];
let leave: boolean;
let pageErrors: string[];

/** What happens to the first note request that matches: before the server gets it, or once it has answered. */
type Rule = { stage: 'request' | 'answer'; matches: (method: string, url: string) => boolean; act: (requestId: string) => void };
let rules: Rule[];

const eventually = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 15_000 });

/** Signs this browser in with a new session; an old cookie is replaced. */
async function signIn() {
  const [name, value] = (await signedInCookie(db)).split('=') as [string, string];
  await context.setCookie({ name, value, domain: 'localhost', path: '/', httpOnly: true, secure: false, sameSite: 'Strict' });
}

beforeAll(async () => {
  browser = await puppeteer.launch({ executablePath: chromePath(), headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
});
afterAll(() => browser?.close());

beforeEach(async () => {
  appToken = (await issueTestAccessToken(db, { resource: 'notes', name: 'notes-app' })).value;
  context = await browser.createBrowserContext();
  page = await context.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  sent = [];
  asked = [];
  leave = true;
  pageErrors = [];
  rules = [];
  page.on('request', (req) => sent.push({ method: req.method(), url: req.url() }));
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('dialog', (d) => {
    asked.push(d.type());
    void (leave ? d.accept() : d.dismiss());
  });
  cdp = await page.createCDPSession();
  cdp.on('Fetch.requestPaused', ({ requestId, request, responseStatusCode }) => {
    const stage = responseStatusCode === undefined ? 'request' : 'answer';
    const i = rules.findIndex((r) => r.stage === stage && r.matches(request.method, request.url));
    if (i >= 0) rules.splice(i, 1)[0]!.act(requestId);
    // A request the page has given up meanwhile cannot go on.
    else void cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
  });
  const urlPattern = '*/api/private-notes*';
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern, requestStage: 'Request' }, { urlPattern, requestStage: 'Response' }] });
  await signIn();
});
afterEach(async () => {
  await context?.close();
  expect(pageErrors).toEqual([]);
});

// ---------- The other side: a connected notes app ----------

async function call<T>(method: string, path: string, body?: object): Promise<{ status: number; body: T }> {
  const res = await fetch(`${server.url}/notes-api/v1/notes${path}`, {
    method,
    headers: { authorization: `Bearer ${appToken}`, ...(body && { 'content-type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as T };
}
const theApp = {
  list: async () => (await call<{ items: NoteHead[] }>('GET', '')).body.items,
  read: async (id: string) => (await call<Note>('GET', `/${id}`)).body,
  async create(fields: Partial<NoteFields> = {}): Promise<string> {
    const id = randomUUID();
    const note = {
      name: '2026-01-02-030405-from-the-app', body: 'Original text', extra: '', created: null, changed_at: Date.UTC(2026, 0, 2), pinned: false, archived: false,
      ...fields,
    };
    expect((await call('PUT', `/${id}`, { ...note, base_rev: null })).status).toBe(200);
    return id;
  },
  async change(id: string, fields: Partial<NoteFields>): Promise<void> {
    const { id: _, version: _v, rev, ...note } = await theApp.read(id);
    expect((await call('PUT', `/${id}`, { ...note, changed_at: note.changed_at + 1, ...fields, base_rev: rev })).status).toBe(200);
  },
  async remove(id: string): Promise<void> {
    const { rev } = await theApp.read(id);
    expect((await call<NoteState>('DELETE', `/${id}?base_rev=${rev}`)).status).toBe(200);
  },
};
const liveNotes = async () => {
  const live = (await theApp.list()).filter((n) => !n.deleted);
  return Promise.all(live.map((n) => theApp.read(n.id)));
};

// ---------- The network between the page and the server ----------

/** The server gets the request and stores what it says; its answer never reaches the page. */
const loseAnswer = (method: string) =>
  rules.push({
    stage: 'answer', matches: (m) => m === method, act: (requestId) => void cdp.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionReset' }),
  });
/** The server never gets the request. */
const loseRequest = (method: string) =>
  rules.push({
    stage: 'request', matches: (m) => m === method, act: (requestId) => void cdp.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionReset' }),
  });
/** Holds the first such request before the server gets it, or its answer: `held` once it is there, release() lets it go on. */
function hold(method: string, stage: Rule['stage'] = 'request') {
  let arrived: (requestId: string) => void = () => {};
  const held = new Promise<string>((resolve) => (arrived = resolve));
  rules.push({ stage, matches: (m) => m === method, act: (id) => arrived(id) });
  return { held, release: async () => void (await cdp.send('Fetch.continueRequest', { requestId: await held })) };
}

// ---------- The page ----------

const buttonSelector = (name: string) => `::-p-aria([name="${name}"][role="button"])`;
/** A real mouse click, once the button is there, enabled and not moving. */
const click = (name: string) => page.locator(buttonSelector(name)).click();
const clickLink = (name: string) => page.locator(`::-p-aria([name="${name}"][role="link"])`).click();
/** The same in the open dialog, whose buttons may be named like those of the page behind it. */
const answer = (name: string) => page.locator(`dialog[open] ${buttonSelector(name)}`).click();
const button = (name: string) =>
  page.evaluate((wanted) => {
    const found = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === wanted);
    return !found ? 'absent' : found.disabled ? 'disabled' : 'enabled';
  }, name);
const texts = (selector: string) => page.$$eval(selector, (els) => els.map((el) => el.textContent ?? ''));
const toasts = () => texts('.t-toast__msg');
const dialogText = async () => (await texts('dialog[open]')).join('\n');
const warnings = async () => (await texts('main [role="status"]')).join('\n');
const errors = async () => (await texts('main [role="alert"]')).join('\n');
/** The text on the reading page; null while the note is edited or not there. */
const shown = () => page.evaluate(() => document.querySelector('article[aria-label="Note text"]')?.textContent?.trim() ?? null);
/** The text in the editor; null when it is closed. */
const typed = () => page.evaluate((s) => document.querySelector<HTMLTextAreaElement>(s)?.value ?? null, EDITOR);
const unsavedDot = async () => (await page.$('[aria-label="Unsaved changes"]')) !== null;
const hash = () => page.evaluate(() => location.hash);
const heading = () => page.evaluate(() => document.querySelector('main h1')?.textContent ?? null);
const go = (address: string) => page.goto(`${server.url}/${address}`);

/** Opens a note in the running app and waits until its text is on screen. */
async function open(id: string, text = 'Original text') {
  await go(`#/private-notes/${id}`);
  await eventually(shown).toContain(text);
}
/** Replaces the text in the editor, key by key. */
async function write(text: string) {
  await page.waitForSelector(EDITOR);
  await page.focus(EDITOR);
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(text);
  expect(await typed()).toBe(text);
}
async function edit(text?: string) {
  await click('Edit');
  await page.waitForSelector(EDITOR);
  if (text !== undefined) await write(text);
}
const pressSave = async () => {
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyS');
  await page.keyboard.up('Control');
};
/**
 * One request of the page there and back, after React has rendered: what the page was about to do before it has been
 * done by now. For tests that nothing happens.
 */
const roundTrip = () =>
  page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
    await fetch('/api/auth/me');
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
  });
const focusWindow = () => page.evaluate(() => void window.dispatchEvent(new Event('focus')));
/** The window regains focus and the open note has asked the server whether it is still current. */
async function focusAndCheck(id: string) {
  const checked = page.waitForResponse((res) => res.request().method() === 'GET' && res.url().endsWith(`/api/private-notes/${id}`));
  await focusWindow();
  await checked;
  await roundTrip();
}
const puts = () => sent.filter((r) => r.method === 'PUT').length;
const expectNoSidewaysScroll = async (where: string) =>
  expect([where, await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)]).toEqual([where, 0]);

/** Leaving asks first, and with "stay" the text is still there. */
async function expectLeavingAsks(text: string) {
  const before = asked.length;
  const address = await hash();
  leave = false;
  await clickLink('Back to Private notes');
  await eventually(() => asked.length).toBe(before + 1);
  leave = true;
  await roundTrip();
  expect(await hash()).toBe(address);
  expect(await typed()).toBe(text);
}
async function expectCancelAsks(title: string, text: string) {
  await click('Cancel');
  await eventually(dialogText).toContain(title);
  await answer('Keep editing');
  await eventually(dialogText).toBe('');
  expect(await typed()).toBe(text);
}

describe.each([1280, 390])('at a width of %i px', (width) => {
  it('a note lives from its first save to its deletion', async () => {
    const WORD = 'quokka';
    const text = `# Weekend shopping\n\n${WORD} ${'long'.repeat(100)}\n\n| a | b |\n|---|---|\n| ${'wide'.repeat(60)} | c |`;
    await page.setViewport({ width, height: 844 });
    await go('#/private-notes');
    await eventually(heading).toBe('Private notes');
    await eventually(() => texts('main')).toEqual([expect.stringContaining('No active notes')]);
    await expectNoSidewaysScroll('empty list');

    await clickLink('New note');
    await page.waitForSelector(EDITOR);
    expect(await button('Save')).toBe('disabled');
    await write(text);
    expect(await theApp.list()).toEqual([]);
    await expectNoSidewaysScroll('editor');
    await click('Save');
    await eventually(shown).toContain('Weekend shopping');
    await expectNoSidewaysScroll('note');
    const [created] = await liveNotes();
    const id = created!.id;
    expect(created).toMatchObject({ body: text, extra: '', version: 1, pinned: false, archived: false });
    expect(created!.name).toMatch(/^\d{4}-\d\d-\d\d-\d{6}-weekend-shopping$/);
    expect(created!.created).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    expect(await hash()).toBe(`#/private-notes/${id}`);

    await click('Pin');
    await eventually(() => button('Unpin')).toBe('enabled');
    await edit('Another text');
    await click('Save');
    await eventually(shown).toBe('Another text');
    expect(await theApp.read(id)).toMatchObject({ body: 'Another text', name: created!.name, created: created!.created, pinned: true, version: 3 });

    await page.click('[aria-label^="Last edited"]');
    await click('Version history');
    // Version 1 has the same text as version 2, which only pinned the note.
    await eventually(() => texts('button.revision strong')).toEqual(['v2']);
    await page.click('button.revision');
    await eventually(dialogText).toContain(WORD);
    await expectNoSidewaysScroll('history');
    await answer('Restore this version');
    await eventually(shown).toContain(WORD);
    expect(await theApp.read(id)).toMatchObject({ body: text, version: 4 });

    await click('Archive');
    await eventually(() => button('Restore')).toBe('enabled');
    await expectNoSidewaysScroll('archived note');
    await clickLink('Back to Private notes');
    await eventually(() => texts('main')).toEqual([expect.stringContaining('No active notes')]);
    await click('Archived');
    await eventually(() => texts('.note-row__title')).toEqual(['Weekend shopping']);
    await expectNoSidewaysScroll('archive');
    const pressed = () => texts('[role="group"][aria-label="Archive"] [aria-pressed="true"]');
    // The tab outlives an opened note, with the page's own way back and with the browser's.
    for (const back of [() => clickLink('Back to Private notes'), () => page.goBack()]) {
      await page.click('.note-row');
      await eventually(shown).toContain(WORD);
      await back();
      await eventually(pressed).toEqual(['Archived']);
      await eventually(() => texts('.note-row__title')).toEqual(['Weekend shopping']);
    }

    await theApp.create({ body: 'Something else' });
    await page.type('main input[type="search"]', `${WORD.toUpperCase()} week`);
    await eventually(() => texts('.note-row')).toEqual([expect.stringMatching(/Weekend shopping.*Archived/)]);
    await expectNoSidewaysScroll('search');
    await page.click('.note-row');
    await eventually(shown).toContain(WORD);
    await clickLink('Back to Private notes');
    await eventually(() => page.evaluate(() => document.querySelector<HTMLInputElement>('main input[type="search"]')?.value)).toBe(`${WORD.toUpperCase()} week`);
    await eventually(() => texts('.note-row__title')).toEqual(['Weekend shopping']);

    // Neither the address nor what the browser keeps says anything about the note.
    const kept = await page.evaluate(() => [document.title, location.href, JSON.stringify([history.state, { ...localStorage }, { ...sessionStorage }])].join('\n'));
    for (const secret of [WORD, id, 'eekend']) expect(kept.toLowerCase()).not.toContain(secret);

    await page.click('.note-row');
    await click('Restore');
    await eventually(() => button('Archive')).toBe('enabled');
    expect(await page.title()).toBe('Private notes · Tabula');
    await click('Delete');
    await eventually(dialogText).toContain('Database backups keep a copy until they expire.');
    await expectNoSidewaysScroll('delete');
    expect(await theApp.read(id)).toMatchObject({ archived: false });
    await answer('Delete');
    await eventually(hash).toBe('#/private-notes');
    expect((await theApp.list()).find((n) => n.id === id)).toMatchObject({ deleted: true, name: null });
    await go(`#/private-notes/${id}`);
    await eventually(() => texts('main')).toEqual([expect.stringContaining('Note not found')]);

    const urls = sent.map((r) => decodeURIComponent(r.url).toLowerCase());
    expect(urls.some((url) => url.endsWith('/api/private-notes/search'))).toBe(true);
    expect(urls.filter((url) => url.includes(WORD) || url.includes('week'))).toEqual([]);
  });
});

describe('addresses', () => {
  it('of the old notes still open Thoughts', async () => {
    await go('#/notes');
    await eventually(heading).toBe('Thoughts');
  });

  it('of a note leave its id out of the sign-in link', async () => {
    const id = await theApp.create();
    await context.deleteCookie(...(await context.cookies()));
    await go(`#/private-notes/${id}`);
    await eventually(() => page.$$eval('a[href^="/signin"]', (els) => els.map((el) => el.getAttribute('href')))).toEqual([
      `/signin?next=${encodeURIComponent('/#/private-notes')}`,
    ]);
  });
});

describe('when the answer to a save is lost', () => {
  it('a new note saved again is the same note', async () => {
    await go('#/private-notes/new');
    await write('Only once');
    loseAnswer('PUT');
    await click('Save');
    await eventually(errors).toBe(LOST);
    expect(await typed()).toBe('Only once');
    await click('Save');
    await eventually(shown).toBe('Only once');
    expect(await warnings()).toBe('');
    expect(puts()).toBe(2);
    expect(await liveNotes()).toMatchObject([{ body: 'Only once', version: 1 }]);
  });

  it('a new note typed on asks, and stays one note with the full text', async () => {
    await go('#/private-notes/new');
    await write('First half');
    loseAnswer('PUT');
    await click('Save');
    await eventually(errors).toBe(LOST);
    await page.focus(EDITOR);
    await page.keyboard.type(', second half');
    await click('Save');
    await eventually(warnings).toContain(CHANGED);
    await click('Keep mine and save');
    await eventually(shown).toBe('First half, second half');
    expect(await liveNotes()).toMatchObject([{ body: 'First half, second half', version: 2 }]);
  });

  it('an existing note shows what the server has, after a focus and after Cancel', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Saved after all');
    await eventually(unsavedDot).toBe(true);
    loseAnswer('PUT');
    await click('Save');
    await eventually(errors).toBe(LOST);
    await focusAndCheck(id);
    expect(await errors()).toBe('');
    expect(await warnings()).toBe('');
    // The person's own text is no change from elsewhere: the page is as after a save.
    expect(await toasts()).toEqual(['Saved']);
    expect(await shown()).toBe('Saved after all');
    expect(await unsavedDot()).toBe(false);

    await edit('And once more');
    loseAnswer('PUT');
    await click('Save');
    await eventually(errors).toBe(LOST);
    await eventually(toasts).toEqual([]);
    await click('Cancel');
    await answer('Discard');
    await eventually(shown).toBe('And once more');
    expect(await errors()).toBe('');
    expect(await toasts()).toEqual(['Saved']);
    expect(await theApp.read(id)).toMatchObject({ body: 'And once more', version: 3 });

    // From here on another version is somebody else's again.
    await eventually(toasts).toEqual([]);
    await theApp.change(id, { pinned: true });
    await focusAndCheck(id);
    expect(await toasts()).toEqual([expect.stringContaining('changed elsewhere')]);
  });

  it.each(['', ' and more'])('a pin while editing goes on from the saved text, with "%s" typed since', async (more) => {
    const id = await theApp.create();
    await open(id);
    await edit('Mine');
    loseAnswer('PUT');
    await click('Save');
    await eventually(errors).toBe(LOST);
    await page.focus(EDITOR);
    if (more) await page.keyboard.type(more);
    await click('Pin');
    await eventually(toasts).toEqual(['Pinned']);
    expect(await warnings()).toBe('');
    expect(await errors()).toBe('');
    expect(await typed()).toBe(`Mine${more}`);
    expect(await unsavedDot()).toBe(more !== '');
    expect(await theApp.read(id)).toMatchObject({ body: 'Mine', pinned: true, version: 3 });
    if (!more) return;
    await click('Save');
    await eventually(shown).toBe(`Mine${more}`);
    expect(await theApp.read(id)).toMatchObject({ body: `Mine${more}`, pinned: true, version: 4 });
  });

  it('a pin is still refused when the app has changed the saved text since', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Mine');
    loseAnswer('PUT');
    await click('Save');
    await eventually(errors).toBe(LOST);
    await theApp.change(id, { body: 'Theirs' });
    await click('Pin');
    await eventually(toasts).toEqual([`${NOTHING_DONE} ${NOW_SHOWN}`]);
    expect(await warnings()).toContain(CHANGED);
    expect(await typed()).toBe('Mine');
    expect(await theApp.read(id)).toMatchObject({ body: 'Theirs', pinned: false, version: 3 });
  });
});

describe('a note deleted elsewhere while its text is open', () => {
  /** An edited note the app has deleted, as the page knows after a refused save. */
  async function lastCopy(text: string): Promise<string> {
    const id = await theApp.create({ extra: 'tags: [home]', pinned: true });
    await open(id);
    await edit(text);
    await theApp.remove(id);
    await click('Save');
    await eventually(warnings).toContain(DELETED);
    return id;
  }
  /** Presses a button that saves and waits until that save has failed. */
  async function failedSave(name: string) {
    const before = puts();
    await click(name);
    await eventually(puts).toBe(before + 1);
    await eventually(() => button('Save as a new note')).toBe('enabled');
    expect(await errors()).toBe(LOST);
  }

  it.each(['Save', 'Save as a new note'])('stays the last copy until the new note is saved, which "%s" then does once', async (retry) => {
    const id = await lastCopy('My last words');
    loseRequest('PUT');
    await failedSave('Save as a new note');
    expect(await warnings()).toContain(DELETED);
    await write('');
    await expectLeavingAsks('');
    await expectCancelAsks('Discard this text?', '');
    await write('My last words');
    loseAnswer('PUT');
    await failedSave(retry);
    await click(retry);
    await eventually(shown).toBe('My last words');
    expect(await liveNotes()).toMatchObject([{ body: 'My last words', extra: 'tags: [home]', pinned: true, version: 1 }]);
    const written = sent.filter((r) => r.method === 'PUT').map((r) => r.url.split('/').pop());
    expect(written).toEqual([id, written[1], written[1], written[1]]);
  });

  it('gets one more id when the new note is deleted too before its answer arrives', async () => {
    const id = await lastCopy('My last words');
    loseAnswer('PUT');
    await failedSave('Save as a new note');
    const [copy] = await liveNotes();
    await theApp.remove(copy!.id);
    await click('Save');
    await eventually(errors).toBe('');
    await eventually(() => button('Save as a new note')).toBe('enabled');
    expect(await warnings()).toContain(DELETED);
    expect(await button('Save')).toBe('disabled');
    await click('Save as a new note');
    await eventually(shown).toBe('My last words');
    const live = await liveNotes();
    expect(live).toMatchObject([{ body: 'My last words', extra: 'tags: [home]', pinned: true }]);
    expect([id, copy!.id]).not.toContain(live[0]!.id);
  });

  it('continues as a new note, one only even when that answer is lost', async () => {
    const id = await theApp.create({ extra: 'tags: [home]', pinned: true });
    await open(id);
    await edit('My last words');
    await theApp.remove(id);
    await click('Save');
    await eventually(warnings).toContain(DELETED);
    expect(await typed()).toBe('My last words');
    loseAnswer('PUT');
    await click('Save as a new note');
    await eventually(errors).toBe(LOST);
    expect(await typed()).toBe('My last words');
    await click('Save');
    await eventually(shown).toBe('My last words');

    const heads = await theApp.list();
    expect(heads.filter((n) => n.deleted).map((n) => n.id)).toEqual([id]);
    const [copy, ...more] = await liveNotes();
    expect(more).toEqual([]);
    expect(copy).toMatchObject({ body: 'My last words', extra: 'tags: [home]', pinned: true, version: 1 });
    expect(await hash()).toBe(`#/private-notes/${copy!.id}`);
  });

  it('keeps its text when the edits are undone', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Changed');
    await theApp.remove(id);
    await click('Save');
    await eventually(warnings).toContain(DELETED);
    await write('Original text');
    await focusAndCheck(id);
    expect(await warnings()).toContain(DELETED);
    await expectLeavingAsks('Original text');
    await expectCancelAsks('Discard this text?', 'Original text');
    await click('Save as a new note');
    await eventually(shown).toBe('Original text');
    expect(await liveNotes()).toMatchObject([{ body: 'Original text' }]);
  });

  it('keeps its text when nothing was typed', async () => {
    const id = await theApp.create();
    await open(id);
    await edit();
    await theApp.remove(id);
    await focusAndCheck(id);
    expect(await warnings()).toContain(DELETED);
    expect(await typed()).toBe('Original text');
    await expectLeavingAsks('Original text');
  });

  it('asks before it is left with a cleared text, also after the text is back', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('');
    await theApp.remove(id);
    await focusAndCheck(id);
    expect(await warnings()).toContain(DELETED);
    await expectLeavingAsks('');
    await expectCancelAsks('Discard this text?', '');
    await write('Original text');
    await expectLeavingAsks('Original text');
    await expectCancelAsks('Discard this text?', 'Original text');
  });

  it('says so without the error of the save before', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Changed');
    loseRequest('PUT');
    await click('Save');
    await eventually(errors).toBe(LOST);
    await theApp.remove(id);
    await focusAndCheck(id);
    expect(await warnings()).toContain(DELETED);
    expect(await errors()).toBe('');
  });
});

describe('a note changed elsewhere while it is edited', () => {
  it('shows the other text only after a yes', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Mine');
    await theApp.change(id, { body: 'Theirs' });
    await click('Save');
    await eventually(warnings).toContain(`${CHANGED} If you keep yours, their text stays in the version history.`);
    await click('Load their version');
    await eventually(dialogText).toContain('Your unsaved text will be lost.');
    await answer('Cancel');
    await eventually(dialogText).toBe('');
    expect(await typed()).toBe('Mine');
    await click('Load their version');
    await answer('Load');
    await eventually(shown).toBe('Theirs');
    expect(await theApp.read(id)).toMatchObject({ body: 'Theirs', version: 2 });
  });

  it('keeps the pin and the name the app gave it, and asks again after another change', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Mine');
    await theApp.change(id, { body: 'Theirs', name: 'renamed', pinned: true });
    await click('Save');
    await eventually(warnings).toContain(CHANGED);

    // The app is faster once more, between reading its version and writing mine.
    const save = hold('PUT');
    await click('Keep mine and save');
    await save.held;
    await theApp.change(id, { body: 'Theirs again' });
    await save.release();
    await eventually(() => button('Keep mine and save')).toBe('enabled');
    expect(await warnings()).toContain(CHANGED);
    expect(await typed()).toBe('Mine');
    expect((await theApp.read(id)).body).toBe('Theirs again');

    await click('Keep mine and save');
    await eventually(shown).toBe('Mine');
    expect(await theApp.read(id)).toMatchObject({ body: 'Mine', name: 'renamed', pinned: true, version: 4 });
  });

  it('pins nothing, and a plain save cannot overwrite the other text', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Mine');
    await theApp.change(id, { body: 'Theirs' });
    await click('Pin');
    await eventually(toasts).toEqual([`${NOTHING_DONE} ${NOW_SHOWN}`]);
    expect(await warnings()).toContain(CHANGED);
    expect(await button('Save')).toBe('disabled');
    const before = puts();
    await page.focus(EDITOR);
    await pressSave();
    await roundTrip();
    expect(puts()).toBe(before);
    expect(await typed()).toBe('Mine');
    expect(await theApp.read(id)).toMatchObject({ body: 'Theirs', pinned: false, version: 2 });
  });
});

describe('while a request is on its way', () => {
  it('a save takes no more typing', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('What is saved');
    const save = hold('PUT');
    await pressSave();
    await save.held;
    await page.focus(EDITOR);
    await page.keyboard.type(' and lost');
    expect(await typed()).toBe('What is saved');
    await save.release();
    await eventually(shown).toBe('What is saved');
    expect((await theApp.read(id)).body).toBe('What is saved');
  });

  it('a pin lets the typing go on, and the next save is no conflict', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Before');
    const pin = hold('PUT');
    await click('Pin');
    await pin.held;
    await page.focus(EDITOR);
    await page.keyboard.type(' and after');
    await pin.release();
    await eventually(() => button('Unpin')).toBe('enabled');
    expect(await typed()).toBe('Before and after');
    await click('Save');
    await eventually(shown).toBe('Before and after');
    expect(await theApp.read(id)).toMatchObject({ body: 'Before and after', pinned: true, version: 3 });
  });

  it('an old answer that comes after a save changes nothing', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Newer');
    const check = hold('GET', 'answer');
    await focusWindow();
    await check.held;
    await click('Save');
    await eventually(shown).toBe('Newer');
    await eventually(toasts).toEqual(['Saved']);
    await check.release();
    await roundTrip();
    expect(await shown()).toBe('Newer');
    expect(await toasts()).toEqual(['Saved']);
  });

  it.each(['existing', 'new'])('a save of an %s note ends after the person has gone on to another one', async (kind) => {
    const other = await theApp.create({ body: 'The other note' });
    if (kind === 'new') await go('#/private-notes/new');
    else {
      await open(await theApp.create());
      await edit();
    }
    await write('Saved in the background');
    const save = hold('PUT');
    await click('Save');
    await save.held;
    await open(other, 'The other note');
    expect(asked).toEqual(['confirm']);
    await edit('The other note, edited');
    await save.release();
    await eventually(async () => (await liveNotes()).map((n) => n.body).sort()).toEqual(['Saved in the background', 'The other note']);
    await eventually(toasts).toEqual(['Saved']);
    await roundTrip();
    expect(await hash()).toBe(`#/private-notes/${other}`);
    expect(await typed()).toBe('The other note, edited');
    await click('Save');
    await eventually(shown).toBe('The other note, edited');
    expect(await theApp.read(other)).toMatchObject({ body: 'The other note, edited', version: 2 });
  });
});

describe('a save that fails after the person has left the page says so', () => {
  type Held = ReturnType<typeof hold>;
  const cases: [string, string, (id: string, save: Held) => Promise<unknown>][] = [
    ['changed elsewhere', 'The note was not saved: it was changed elsewhere', async (id, save) => {
      await theApp.change(id, { body: 'Theirs' });
      await save.release();
    }],
    ['deleted elsewhere', 'The note was not saved: it was deleted elsewhere', async (id, save) => {
      await theApp.remove(id);
      await save.release();
    }],
    ['signed out', 'The note was not saved: you are signed out', async (_, save) => {
      await db.delete(uiSessions);
      await save.release();
    }],
    ['too long', 'The note was not saved: a note can have at most 1 MiB of text', async (_, save) =>
      cdp.send('Fetch.fulfillRequest', { requestId: await save.held, responseCode: 413, body: btoa('{"error":"too_large","message":"too long"}') })],
    ['no answer', 'The note may not have been saved: the connection was lost.', async (_, save) =>
      cdp.send('Fetch.failRequest', { requestId: await save.held, errorReason: 'ConnectionReset' })],
  ];
  it.each(cases)('%s', async (_, message, fail) => {
    const id = await theApp.create();
    await open(id);
    await edit('Mine');
    const save = hold('PUT');
    await click('Save');
    await save.held;
    await go('#/thoughts');
    await eventually(heading).toBe('Thoughts');
    expect(asked).toEqual(['confirm']);
    // The requests of the new page are done, so only the save is left to fail.
    await page.waitForNetworkIdle({ concurrency: 1, idleTime: 300 });
    await fail(id, save);
    await eventually(toasts).toEqual([message]);
    expect(await heading()).toBe('Thoughts');
    expect((await theApp.list()).filter((n) => !n.deleted).length).toBeLessThanOrEqual(1);
  });
});

describe('signed out with unsaved text', () => {
  it('nothing reloads the page, and a new session saves the text', async () => {
    const id = await theApp.create();
    await open(id);
    await edit('Not lost');
    await page.evaluate(() => ((window as unknown as { samePage: boolean }).samePage = true));
    await db.delete(uiSessions);
    const refused = new Set<string>();
    page.on('response', (res) => {
      if (res.status() === 401) refused.add(new URL(res.url()).pathname);
    });
    // Every query of the page asks again, those that wait 5 s between two reloads too.
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 60_000;
    });
    await focusWindow();
    await eventually(() => [...refused]).toEqual(expect.arrayContaining(['/api/projects', `/api/private-notes/${id}`]));
    await roundTrip();
    await click('Save');
    await eventually(errors).toContain('Not saved: You are signed out.');
    expect(await typed()).toBe('Not lost');
    expect(await page.evaluate(() => (window as unknown as { samePage?: boolean }).samePage)).toBe(true);

    await signIn();
    await click('Save');
    await eventually(shown).toBe('Not lost');
    expect(await theApp.read(id)).toMatchObject({ body: 'Not lost', version: 2 });
  });

  it('Sign out asks about the text and shows the sign-in screen', async () => {
    await open(await theApp.create());
    await click('Sign out');
    await eventually(dialogText).toContain('You sign in again with your passkey.');
    expect(await dialogText()).not.toContain('unsaved');
    await answer('Cancel');
    await eventually(dialogText).toBe('');
    await edit('Given up');
    await db.delete(uiSessions);
    await click('Sign out');
    await eventually(dialogText).toContain('Your unsaved text will be lost.');
    await answer('Sign out');
    await eventually(() => texts('h1')).toEqual(['Sign in to Tabula']);
    expect(asked).toEqual(['beforeunload']);
  });
});

describe('deleting and restoring a version of a note changed elsewhere', () => {
  it('asks about the new version before deleting it', async () => {
    const id = await theApp.create();
    await open(id);
    await theApp.change(id, { body: 'Theirs' });
    await click('Delete');
    await answer('Delete');
    await eventually(dialogText).toContain(`${NOTHING_DONE} ${NOW_SHOWN}`);
    expect(await shown()).toBe('Theirs');
    expect(await theApp.read(id)).toMatchObject({ body: 'Theirs', version: 2 });
    await answer('Delete');
    await eventually(hash).toBe('#/private-notes');
    expect(await liveNotes()).toEqual([]);
  });

  it('says that nothing was deleted when the new version cannot be loaded', async () => {
    const id = await theApp.create();
    await open(id);
    await theApp.change(id, { body: 'Theirs' });
    await click('Delete');
    loseRequest('GET');
    await answer('Delete');
    await eventually(toasts).toEqual([expect.any(String), NOTHING_DONE]);
    expect(await shown()).toBe('Original text');
    expect((await theApp.read(id)).body).toBe('Theirs');
  });

  it('says that nothing was deleted also to a person who has left', async () => {
    const id = await theApp.create();
    await open(id);
    await theApp.change(id, { body: 'Theirs' });
    await click('Delete');
    const reload = hold('GET');
    await answer('Delete');
    await reload.held;
    await go('#/thoughts');
    await eventually(heading).toBe('Thoughts');
    await reload.release();
    await eventually(toasts).toEqual([NOTHING_DONE]);
    expect((await theApp.read(id)).body).toBe('Theirs');
  });

  it('restores the text and leaves what the app keeps with the note', async () => {
    const SAME = 'Same text as the next version';
    const id = await theApp.create({ body: 'First', extra: 'a' });
    await theApp.change(id, { extra: 'b' });
    await theApp.change(id, { body: 'Second' });
    await theApp.change(id, { extra: 'c' });
    await open(id, 'Second');
    await page.click('[aria-label^="Last edited"]');
    await click('Version history');
    await eventually(() => texts('button.revision strong')).toEqual(['v3', 'v2', 'v1']);
    const select = async (n: number, text: string) => {
      await page.locator(`button.revision:nth-of-type(${n})`).click();
      await eventually(() => texts('dialog[open] .private-note')).toEqual([expect.stringContaining(text)]);
    };
    // v3 differs from the current version, and v1 from v2, only in what the app keeps.
    await select(1, 'Second');
    await eventually(dialogText).toContain(SAME);
    // Its text is the current one, so there is nothing to restore.
    expect(await button('Restore this version')).toBe('disabled');
    await select(2, 'First');
    await roundTrip();
    expect(await dialogText()).not.toContain(SAME);
    await select(3, 'First');
    await eventually(dialogText).toContain(SAME);
    await answer('Restore this version');
    await eventually(shown).toBe('First');
    expect(await theApp.read(id)).toMatchObject({ body: 'First', extra: 'c', version: 5 });
  });

  it('restores nothing over the new version', async () => {
    const id = await theApp.create({ body: 'First' });
    await theApp.change(id, { body: 'Second' });
    await open(id, 'Second');
    await page.click('[aria-label^="Last edited"]');
    await click('Version history');
    await page.waitForSelector('button.revision');
    await page.click('button.revision');
    await eventually(dialogText).toContain('First');
    await theApp.change(id, { body: 'Theirs' });
    await answer('Restore this version');
    await eventually(toasts).toEqual([`${NOTHING_DONE} ${NOW_SHOWN}`]);
    expect(await shown()).toBe('Theirs');
    expect(await theApp.read(id)).toMatchObject({ body: 'Theirs', version: 3 });
  });
});

describe('the text of a note', () => {
  it.each([1280, 390])('is edited from its end, which is on screen at a width of %i px', async (width) => {
    await page.setViewport({ width, height: 844 });
    const body = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');
    const id = await theApp.create({ body });
    await open(id, 'line 200');
    await page.evaluate(() => window.scrollTo(0, 0));
    await edit();
    await roundTrip();
    const cursor = await page.$eval(EDITOR, (el) => {
      const area = el as HTMLTextAreaElement;
      const style = getComputedStyle(area);
      const line = parseFloat(style.lineHeight);
      // No line wraps, so the last one ends 200 lines below the start of the text.
      const bottom = area.getBoundingClientRect().top + area.clientTop + parseFloat(style.paddingTop) + 200 * line - area.scrollTop;
      return { focused: document.activeElement === area, at: [area.selectionStart, area.selectionEnd], top: bottom - line, bottom, height: innerHeight };
    });
    expect(cursor).toMatchObject({ focused: true, at: [body.length, body.length] });
    expect(cursor.top).toBeGreaterThan(0);
    expect(cursor.bottom).toBeLessThanOrEqual(cursor.height);
  });

  it('that did not change elsewhere stays open when the app pins the note', async () => {
    const id = await theApp.create();
    await open(id);
    await edit();
    await theApp.change(id, { pinned: true });
    await focusAndCheck(id);
    expect(await toasts()).toEqual([expect.stringContaining('its current version is shown now')]);
    expect(await typed()).toBe('Original text');
  });

  it('from another system is unchanged until it is edited, and pinning keeps every byte', async () => {
    const body = '  First line  \r\nSecond line  \r\n\r\n';
    const id = await theApp.create({ body });
    await open(id, 'First line');
    await edit();
    await roundTrip();
    expect(await unsavedDot()).toBe(false);
    expect(await button('Save')).toBe('disabled');
    await click('Pin');
    await eventually(() => button('Unpin')).toBe('enabled');
    expect(await theApp.read(id)).toMatchObject({ body, pinned: true, version: 2 });
  });

  it('over 1 MiB is refused and kept', async () => {
    const id = await theApp.create();
    // A narrow window has no preview beside the editor, which would render all of it.
    await page.setViewport({ width: 390, height: 844 });
    await open(id);
    await edit();
    const length = 1_048_577;
    await page.$eval(EDITOR, (el, n) => {
      // As React hears it: the setter of the element's own class, then an input event.
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, 'x'.repeat(n));
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, length);
    await click('Save');
    await eventually(errors).toBe('Not saved: a note can have at most 1 MiB of text');
    expect((await typed())!.length).toBe(length);
    expect(await theApp.read(id)).toMatchObject({ body: 'Original text', version: 1 });
  });

  it('makes the browser fetch nothing, wherever it is shown', async () => {
    const images = '![one](secret-relative.png) ![two](https://images.example.com/secret-external.png) <img src="secret-html.png">';
    const id = await theApp.create({ body: `Old ${images}` });
    await theApp.change(id, { body: `New ${images}` });
    await open(id, 'New');
    await page.click('[aria-label^="Last edited"]');
    await click('Version history');
    await page.waitForSelector('button.revision');
    await page.click('button.revision');
    await eventually(dialogText).toContain('secret-html.png');
    await answer('Restore this version');
    await eventually(shown).toContain('Old');
    await edit();
    await click('Preview');
    await eventually(() => texts('.t-md-editor__preview')).toEqual([expect.stringContaining('secret-html.png')]);
    await roundTrip();
    expect(sent.filter((r) => r.url.includes('secret'))).toEqual([]);
  });
});
