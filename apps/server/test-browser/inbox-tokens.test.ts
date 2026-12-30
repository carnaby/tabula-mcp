import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRegistration } from '../src/auth/passkeys/registrations.js';
import { uiSessions } from '../src/db/schema.js';
import { listMessageTokens } from '../src/domain/message-tokens.js';
import { seedProject, useTestDb } from '../test/helpers.js';
import { useAuthServer } from '../test/oauth-flow.js';
import { chromePath } from './chrome.js';

const WEB_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url));
if (!existsSync(WEB_DIST)) throw new Error('run `pnpm build` first: this test opens the built web app');

const CAN_CLOSE = 'May mark Done, with a reply, a message it set In progress itself';

const db = useTestDb();
const server = useAuthServer(db, { webDist: WEB_DIST });
let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await puppeteer.launch({
    executablePath: chromePath(), headless: true, defaultViewport: { width: 1280, height: 900 }, args: ['--no-first-run', '--no-default-browser-check'],
  });
  page = await browser.newPage();
  const cdp = await page.createCDPSession();
  await cdp.send('WebAuthn.enable', { enableUI: false });
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
});
afterAll(() => browser?.close());

const click = (name: string, role = 'button') => page.locator(`::-p-aria([name="${name}"][role="${role}"])`).click();
/** What the form holds: the ticked projects, the name and whether the token may close messages. */
const form = () =>
  page.$eval('.message-tokens', (el) => ({
    projects: [...el.querySelectorAll('fieldset label')].filter((l) => l.querySelector('input')!.checked).map((l) => l.textContent),
    name: el.querySelector<HTMLInputElement>('.t-input')!.value,
    canClose: el.querySelector<HTMLInputElement>('[role="switch"]')!.checked,
  }));

describe('creating an Inbox token in a real browser', () => {
  it('for several projects, and the passkey check on the way keeps what was filled in', async () => {
    for (const id of ['alpha', 'beta', 'gamma']) await seedProject(db, id);
    await page.goto(`${server.url}/passkey/register/${await createRegistration(db, 'link', new Date())}`);
    await page.click('#go');
    await page.waitForSelector('.sidebar');
    // Signed in, but the last passkey check is too long ago to issue a token.
    await db.update(uiSessions).set({ verifiedAt: new Date(Date.now() - 10 * 60_000) });

    await page.goto(`${server.url}/#/inbox`);
    await click('gamma', 'checkbox');
    await click('alpha', 'checkbox');
    await page.type('.message-tokens .t-input', 'runner');
    await click(CAN_CLOSE, 'switch');
    const filled = { projects: ['alpha', 'gamma'], name: 'runner', canClose: true };
    expect(await form()).toEqual(filled);
    // Global is not a project a token can open.
    expect(await page.$$eval('.message-tokens fieldset label', (els) => els.map((e) => e.textContent))).toEqual(['alpha', 'beta', 'gamma']);

    // Changing one's mind about the check leaves nothing behind for a later visit.
    await click('Create token');
    await click('Cancel');
    await expect.poll(() => page.evaluate(() => sessionStorage.length), { timeout: 15_000 }).toBe(0);
    expect(await form()).toEqual(filled);

    await click('Create token');
    await Promise.all([page.waitForNavigation(), click('Continue')]);
    await page.waitForSelector('.message-tokens fieldset label', { timeout: 30_000 });
    await expect.poll(form, { timeout: 15_000 }).toEqual(filled);
    expect(await listMessageTokens(db)).toEqual([]);

    await click('Create token');
    await page.waitForSelector('.message-tokens__value');
    expect(await listMessageTokens(db)).toMatchObject([{ name: 'runner', projects: ['alpha', 'gamma'], can_close: true }]);
    expect(await form()).toEqual({ projects: [], name: '', canClose: false });
    const value = await page.$eval('.message-tokens__value', (el) => el.textContent!);
    expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }))).not.toContain(value);
    await page.waitForSelector('.message-tokens__row');
    const row = await page.$eval('.message-tokens__row', (el) => el.textContent);
    for (const text of ['runner', 'alpha', 'gamma', 'May mark Done', 'Active']) expect(row).toContain(text);
  });
});
