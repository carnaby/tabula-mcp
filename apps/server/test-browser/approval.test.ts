import { refOf } from '@tabula/shared/refs';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import puppeteer, { type Browser, type BrowserContext, type CDPSession, type HTTPRequest, type Page } from 'puppeteer-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRegistration } from '../src/auth/passkeys/registrations.js';
import { countPasskeys } from '../src/auth/passkeys/store.js';
import { messageEvents, passkeyRegistrations, passkeys } from '../src/db/schema.js';
import { approveMessage, createMessage, type Message, type MessageStatus, requireMessage, updateMessage } from '../src/domain/messages.js';
import { seedProject, useTestDb } from '../test/helpers.js';
import { useAuthServer } from '../test/oauth-flow.js';
import { chromePath } from './chrome.js';

const WEB_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url));
if (!existsSync(WEB_DIST)) throw new Error('run `pnpm build` first: this test opens the built web app');

const APPROVE = 'Approve with passkey';
const READ = 'I have read it';
const PASSKEY = 'Test key';
const NOTE = 'Yes, without the migration.';
const LOST = 'The answer was lost, so it is not known whether the request was approved. Look at its status.';
const CHANGED = 'The message changed meanwhile. Look at it again; your text is kept.';
const EXACT_VIEW = 'Switch every text back to the exact view before you approve.';
const WITHDRAWS = 'Any reply withdraws the approval.';
const WITHDRAWS_WORK = 'Your reply withdraws the approval. The agent learns it when it next reads or writes the message.';
const HANGUL_FILLER = String.fromCodePoint(0x3164);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);

/** What the tests keep on the page's window about the passkey prompt. */
type Probe = {
  /** One entry per prompt: null while it is open, then "signed" or the name of the error. */
  prompts: { ended: string | null }[];
  /** Lets a held prompt give its answer. */
  release: () => void;
  /** Closes the prompt as the person would. */
  cancel: () => void;
};

const db = useTestDb();
const server = useAuthServer(db, { webDist: WEB_DIST });
let browser: Browser;
// Every test gets a browser profile, a page and a virtual authenticator of its own, so none sees what another one left.
let context: BrowserContext;
let page: Page;
let cdp: CDPSession;
let authenticatorId: string;
/** Every /api request of the page, as "GET /api/messages/…". */
let sent: string[];
let addresses = 0;

const agent = { source: 'agent' as const, label: 'beta-agent' };
const eventually = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 15_000 });

/** A platform passkey with user verification that answers without a prompt. */
async function addAuthenticator(): Promise<string> {
  const added = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return added.authenticatorId;
}

/** The first passkey from a registration link signs this browser in. */
async function signIn() {
  const token = await createRegistration(db, 'link', new Date());
  await page.goto(`${server.url}/passkey/register/${token}`);
  await page.$eval('#name', (el, name) => {
    (el as HTMLInputElement).value = name;
  }, PASSKEY);
  await page.click('#go');
  await page.waitForSelector('.sidebar');
}

beforeAll(async () => {
  browser = await puppeteer.launch({
    executablePath: chromePath(), headless: true, defaultViewport: { width: 1280, height: 900 }, args: ['--no-first-run', '--no-default-browser-check'],
  });
});
afterAll(() => browser?.close());

beforeEach(async () => {
  context = await browser.createBrowserContext();
  page = await context.newPage();
  // The limits per address of one server outlive a test, so every test comes from an address of its own.
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': `198.51.100.${++addresses}` });
  // Kept text makes the page ask before leaving.
  page.on('dialog', (d) => void d.accept());
  sent = [];
  page.on('request', (req) => {
    const { pathname } = new URL(req.url());
    if (pathname.startsWith('/api/')) sent.push(`${req.method()} ${pathname}`);
  });
  cdp = await page.createCDPSession();
  await cdp.send('WebAuthn.enable', { enableUI: false });
  authenticatorId = await addAuthenticator();
  await seedProject(db, 'alpha');
  await seedProject(db, 'beta');
  await signIn();
});
afterEach(() => context?.close());

const newMessage = (o: { type?: 'request' | 'report'; title?: string; body?: string } = {}) =>
  createMessage(db, { to: 'alpha', from: 'beta', type: 'request', title: 'Open a port', body: 'Please open port 8080.', ...o }, agent);
const agentUpdates = (m: Message, patch: { reply?: string; status?: MessageStatus; waitingOn?: 'author' }) =>
  updateMessage(db, m.id, { expectedVersion: m.version, ...patch }, { ...agent, access: 'full' });
/** A request with an agent's proposal, waiting for the author: version 2. */
const newProposal = async (title = 'Open a port') =>
  agentUpdates(await newMessage({ title }), { reply: 'I would open it on the router.', status: 'waiting', waitingOn: 'author' });

const stateOf = async (m: Message) => {
  const { status, waitingOn, version } = await requireMessage(db, m.id);
  return { status, waitingOn, version };
};
const UNTOUCHED = { status: 'waiting', waitingOn: 'author', version: 2 };
const approvalsOf = (m: Message) =>
  db.select().from(messageEvents).where(and(eq(messageEvents.messageId, m.id), eq(messageEvents.toStatus, 'approved')));

/** Opens a message in the running app and waits until this message, not the one before it, is on screen. */
async function open(m: Message) {
  await page.goto(`${server.url}/#/inbox/${m.id}`);
  await page.waitForFunction((title) => document.querySelector('.message-page h1')?.textContent?.includes(title), {}, m.title);
}
/** A real mouse click, once the button is there, enabled and not moving. */
const click = (name: string) => page.locator(`::-p-aria([name="${name}"][role="button"])`).click();
const button = (name: string) =>
  page.evaluate((text) => {
    const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
    return !found ? 'absent' : found.disabled ? 'disabled' : 'enabled';
  }, name);
const writeNote = (text: string) => page.type('.message-reply textarea', text);
const note = () => page.$eval('.message-reply textarea', (el) => (el as HTMLTextAreaElement).value);
const texts = (selector: string) => page.$$eval(selector, (els) => els.map((el) => el.textContent ?? ''));
const toasts = () => texts('.t-toast__msg');
/** What the icons of the toasts draw: a check mark for something that worked, a circled "i" for neutral news. */
const toastIcons = () => page.$$eval('.t-toast > .t-icon', (els) => els.map((el) => (el.querySelector('circle') ? 'info' : el.innerHTML)));
const CHECK_MARK = '<path d="M20 6 9 17l-5-5"></path>';
/** Closes the one toast as a person would, with its own button. */
const dismissToast = async () => {
  await click('Dismiss');
  await eventually(toasts).toEqual([]);
};
const alerts = async () => (await texts('.message-page .t-alert')).join('\n');
const history = async () => (await texts('.message-history')).join('\n');

const prompts = () => page.evaluate(() => (window as unknown as Probe).prompts.map((p) => p.ended));
/** Records every passkey prompt; the browser's own one still answers. */
const watchPrompts = () =>
  page.evaluate(() => {
    const probe = window as unknown as Probe;
    const real = navigator.credentials.get.bind(navigator.credentials);
    probe.prompts = [];
    navigator.credentials.get = (options) => {
      const prompt: Probe['prompts'][number] = { ended: null };
      probe.prompts.push(prompt);
      const answer = real(options);
      answer.then(() => (prompt.ended = 'signed'), (e: Error) => (prompt.ended = e.name));
      return answer;
    };
  });
/** The passkey signs, but its answer waits for release(), and the signal to stop is ignored: some providers do that. */
const holdSignature = () =>
  page.evaluate(() => {
    const probe = window as unknown as Probe;
    const real = navigator.credentials.get.bind(navigator.credentials);
    probe.prompts = [];
    navigator.credentials.get = async (options) => {
      const prompt: Probe['prompts'][number] = { ended: null };
      probe.prompts.push(prompt);
      const credential = await real({ publicKey: options?.publicKey });
      prompt.ended = 'signed';
      await new Promise<void>((resolve) => (probe.release = resolve));
      return credential;
    };
  });
const releaseSignature = () => page.evaluate(() => (window as unknown as Probe).release());
/** The next prompt stays open until cancelPrompt(); the one after it is the browser's own again. */
const holdPrompt = () =>
  page.evaluate(() => {
    const probe = window as unknown as Probe;
    const real = navigator.credentials.get.bind(navigator.credentials);
    probe.prompts = [];
    navigator.credentials.get = () => {
      navigator.credentials.get = real;
      probe.prompts.push({ ended: null });
      return new Promise((_, reject) => (probe.cancel = () => reject(new DOMException('', 'NotAllowedError'))));
    };
  });
const cancelPrompt = () => page.evaluate(() => (window as unknown as Probe).cancel());

const isOptions = (req: HTTPRequest) => req.method() === 'POST' && req.url().endsWith('/approval/options');
const isApproval = (req: HTTPRequest) => req.method() === 'POST' && req.url().endsWith('/approval');
/** The first request that matches goes to `handle` instead of the server; all others go through, a retry too. */
async function interceptFirst(matches: (req: HTTPRequest) => boolean, handle: (req: HTTPRequest) => Promise<void>) {
  let used = false;
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const mine = !used && matches(req);
    if (mine) used = true;
    void (mine ? handle(req) : req.continue());
  });
}
/** Holds the first request that matches: `held` once it was sent, and release() lets it go on to the server. */
async function holdFirst(matches: (req: HTTPRequest) => boolean) {
  let hold: (req: HTTPRequest) => void = () => {};
  const held = new Promise<HTTPRequest>((resolve) => (hold = resolve));
  await interceptFirst(matches, async (req) => hold(req));
  return { held, release: async () => (await held).continue() };
}

/**
 * One request of the page there and back, after React has rendered: what the page was about to send before it has been
 * sent by now. For tests that nothing happens.
 */
const roundTrip = () =>
  page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
    await fetch('/api/auth/me');
  });
const reads = (m: Message) => sent.filter((r) => r === `GET /api/messages/${m.id}`).length;
const approvalsSent = () => sent.filter((r) => r.startsWith('POST ') && r.endsWith('/approval')).length;
/** The window regains focus, again and again, until `done`: the page reloads at the earliest 5 s after it opened. */
async function refocusUntil(done: () => boolean | Promise<boolean>) {
  await eventually(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    return done();
  }).toBe(true);
}

describe('approving a request with a passkey in a real browser', () => {
  it('approves with a real click, and a reply from the page withdraws it', async () => {
    const m = await newProposal();
    await open(m);
    await writeNote(NOTE);
    await click(APPROVE);

    await eventually(alerts).toContain(`with passkey ${PASSKEY} (version 2). ${WITHDRAWS}`);
    expect(await stateOf(m)).toEqual({ status: 'approved', waitingOn: null, version: 3 });
    const [key] = await db.select().from(passkeys);
    const approvals = await approvalsOf(m);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ source: 'human', version: 3, reply: NOTE, passkeyName: PASSKEY, passkeyCredentialId: key!.credentialId });
    expect(await history()).toContain(`approved the request (version 2) with passkey ${PASSKEY}`);
    expect(await history()).toContain(NOTE);
    expect(await note()).toBe('');
    expect(await button(APPROVE)).toBe('absent');

    await writeNote('Wait, one more thing.');
    await click('Save');
    await eventually(alerts).not.toContain('Approved by you');
    expect(await stateOf(m)).toEqual({ status: 'waiting', waitingOn: 'author', version: 4 });
    // The page knows both changes as the owner's own, so the request can be approved again at once.
    await eventually(() => button(APPROVE)).toBe('enabled');
    expect(await alerts()).toBe('');
  });

  it('approves without a note', async () => {
    const m = await newMessage();
    await open(m);
    await click(APPROVE);
    await eventually(alerts).toContain('(version 1)');
    expect(await approvalsOf(m)).toMatchObject([{ fromStatus: 'new', version: 2, reply: null }]);
  });

  it('keeps the note when the prompt is cancelled, and the next attempt approves', async () => {
    const m = await newProposal();
    await open(m);
    await holdPrompt();
    await writeNote(NOTE);
    await click(APPROVE);
    await eventually(prompts).toHaveLength(1);
    expect(await button(APPROVE)).toBe('disabled');
    await cancelPrompt();

    await eventually(toasts).toEqual(['Nothing was approved.']);
    // Nothing succeeded, so there is no check mark.
    expect(await toastIcons()).toEqual(['info']);
    // It would go away by itself after a while; the next attempt has to remove it.
    await page.evaluate(() => (window.setTimeout = (() => 0) as unknown as typeof window.setTimeout));
    expect(await note()).toBe(NOTE);
    expect(await button(APPROVE)).toBe('enabled');
    expect(await stateOf(m)).toEqual(UNTOUCHED);
    expect(approvalsSent()).toBe(0);

    await click(APPROVE);
    await eventually(alerts).toContain('(version 2)');
    expect(await toasts()).toEqual([]);
    expect(await approvalsOf(m)).toMatchObject([{ version: 3, reply: NOTE }]);
  });
});

describe('copying the reference of a message', () => {
  it('confirms it with a check mark', async () => {
    const m = await newMessage();
    await open(m);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } }));
    await click('Copy reference');
    await eventually(toasts).toEqual([`Copied ${refOf(m.id)}`]);
    expect(await toastIcons()).toEqual([CHECK_MARK]);
  });

  it('leaves the reference to select when it fails, and lets clicks beside it through', async () => {
    const m = await newMessage();
    await open(m);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('no')) } });
      document.execCommand = () => false;
    });
    await click('Copy reference');
    await eventually(toasts).toEqual([`Copy failed — the reference is ${refOf(m.id)}`]);
    await page.$eval('.t-toast', (el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => undefined));
    const beside = await page.$eval('.t-toast', (toast) => {
      const r = toast.getBoundingClientRect();
      return toast.contains(document.elementFromPoint(r.left + 4, r.top + 4));
    });
    expect(beside).toBe(false);
    await page.click('.t-toast__copy');
    expect(await page.evaluate(() => getSelection()!.toString())).toBe(refOf(m.id));
  });
});

describe('an approval covers only what the owner has seen', () => {
  it('does not approve what changed meanwhile', async () => {
    const m = await newProposal();
    await open(m);
    await agentUpdates(m, { reply: 'And I would also drop the old table.' });
    await writeNote(NOTE);
    await click(APPROVE);

    await eventually(toasts).toEqual([CHANGED]);
    await eventually(history).toContain('And I would also drop the old table.');
    expect(await stateOf(m)).toEqual({ ...UNTOUCHED, version: 3 });
    expect(await note()).toBe(NOTE);
    expect(await alerts()).toContain('This message changed while it was open (version 2 is now 3).');
    expect(await button(APPROVE)).toBe('disabled');

    await dismissToast();
    await click(READ);
    await click(APPROVE);
    await eventually(alerts).toContain('(version 3)');
    expect(await approvalsOf(m)).toMatchObject([{ version: 4, reply: NOTE }]);
  });

  it('does not approve what changed while the prompt was open', async () => {
    const m = await newProposal();
    await open(m);
    await holdSignature();
    await writeNote(NOTE);
    await click(APPROVE);
    await eventually(prompts).toEqual(['signed']);
    await agentUpdates(m, { reply: 'And I would also drop the old table.' });
    await releaseSignature();

    await eventually(toasts).toEqual([CHANGED]);
    expect(approvalsSent()).toBe(1);
    await eventually(history).toContain('And I would also drop the old table.');
    expect(await stateOf(m)).toEqual({ ...UNTOUCHED, version: 3 });
    expect(await note()).toBe(NOTE);
    expect(await button(APPROVE)).toBe('disabled');
  });

  it('waits for the message after an own save', async () => {
    const m = await newProposal();
    await open(m);
    const reload = await holdFirst((req) => req.method() === 'GET' && req.url().endsWith(`/api/messages/${m.id}`));
    await writeNote('Two things first.');
    await click('Save');
    await reload.held;
    // The answer to the save is here and the page still shows the version before it.
    await eventually(note).toBe('');
    expect(await history()).not.toContain('Two things first.');
    await eventually(() => button(APPROVE)).toBe('disabled');
    await reload.release();
    await eventually(() => button(APPROVE)).toBe('enabled');
    await click(APPROVE);
    await eventually(alerts).toContain('(version 3)');
    expect(await approvalsOf(m)).toMatchObject([{ version: 4 }]);
    expect(await toasts()).toEqual([]);
  });

  it('takes the click while the message is only being refreshed', async () => {
    const m = await newProposal();
    await open(m);
    let held = false;
    const refresh = await holdFirst((req) => req.method() === 'GET' && req.url().endsWith(`/api/messages/${m.id}`));
    void refresh.held.then(() => (held = true));
    await refocusUntil(() => held);
    expect(await button(APPROVE)).toBe('enabled');
    await click(APPROVE);
    await eventually(alerts).toContain('(version 2)');
    expect(await approvalsOf(m)).toMatchObject([{ version: 3 }]);
    expect(await toasts()).toEqual([]);
  });

  it('asks to read a change first', async () => {
    const m = await newProposal();
    await open(m);
    expect(await button(APPROVE)).toBe('enabled');
    await agentUpdates(m, { reply: 'And I would also drop the old table.' });
    await refocusUntil(async () => (await history()).includes('And I would also drop the old table.'));

    expect(await alerts()).toContain('This message changed while it was open (version 2 is now 3). Read what is new before you approve.');
    expect(await button(APPROVE)).toBe('disabled');
    await click(READ);
    await eventually(() => button(APPROVE)).toBe('enabled');
    expect(await alerts()).toBe('');
    await click(APPROVE);
    await eventually(alerts).toContain('(version 3)');
    expect(await approvalsOf(m)).toMatchObject([{ version: 4 }]);
  });

  it('does not take an own save for reading a change', async () => {
    const m = await newProposal();
    await open(m);
    await agentUpdates(m, { reply: 'And I would also drop the old table.' });
    await writeNote(NOTE);
    await click(APPROVE);
    await eventually(() => button(READ)).toBe('enabled');
    await dismissToast();

    const save = await holdFirst((req) => req.method() === 'PATCH');
    await click('Save');
    await save.held;
    await eventually(() => button(READ)).toBe('disabled');
    await save.release();
    await eventually(alerts).toContain('(version 2 is now 4)');
    expect(await button(APPROVE)).toBe('disabled');
    await eventually(() => button(READ)).toBe('enabled');
  });

  it('marks a hidden character', async () => {
    const body = `Open port 80${RIGHT_TO_LEFT_OVERRIDE}08 now.`;
    await open(await newMessage({ title: 'Only in the text', body }));
    expect(await page.$$eval('.hidden-char', (els) => els.map((el) => el.getAttribute('data-code')))).toEqual(['U+202E']);
    // The marker is really drawn, and the element's text is still exactly the stored one.
    expect(await page.$eval('.hidden-char', (el) => getComputedStyle(el, '::before').content + getComputedStyle(el, '::after').content)).toContain('U+202E');
    expect(await texts('.message-text__source')).toEqual([body]);
    expect(await alerts()).toBe('This request contains hidden characters (U+202E). They are marked in the exact text, and agents receive them.');

    // In the title and in a reply too; the warning names each code once.
    const title = `Ti${ZERO_WIDTH_SPACE}tle`;
    const reply = `Re${RIGHT_TO_LEFT_OVERRIDE}p${ZERO_WIDTH_SPACE}ly`;
    const m = await agentUpdates(await newMessage({ title, body }), { reply });
    await open(m);
    expect(await page.$$eval('h1 .hidden-char', (els) => els.map((el) => el.getAttribute('data-code')))).toEqual(['U+200B']);
    expect(await page.$$eval('.message-history .hidden-char', (els) => els.map((el) => el.getAttribute('data-code')))).toEqual(['U+202E', 'U+200B']);
    expect(await texts('.message-text__source')).toEqual([body, reply]);
    expect(await alerts()).toContain('hidden characters (U+200B, U+202E).');

    // And in the owner's own note, which agents receive as typed.
    const typed = `Y${ZERO_WIDTH_SPACE}es`;
    await writeNote(typed);
    await eventually(alerts).toContain('Your note contains hidden characters (U+200B). Agents receive them.');
    await click(APPROVE);
    await eventually(alerts).toContain('Approved by you');
    expect(await approvalsOf(m)).toMatchObject([{ reply: typed }]);
  });
});

describe('leaving the page drops the approval', () => {
  let a: Message;
  let b: Message;
  beforeEach(async () => {
    a = await newProposal('Request A');
    b = await newProposal('Request B');
    await open(a);
    await writeNote(NOTE);
  });
  const expectNothingApproved = async () => {
    await roundTrip();
    expect(approvalsSent()).toBe(0);
    expect(await stateOf(a)).toEqual(UNTOUCHED);
    expect(await stateOf(b)).toEqual(UNTOUCHED);
    expect(await toasts()).toEqual([]);
  };

  it('before the prompt opens', async () => {
    await watchPrompts();
    const options = await holdFirst(isOptions);
    await click(APPROVE);
    const request = await options.held;
    await open(b);
    // The answer reaches the browser, or the page has dropped the request, which would do as well.
    await options.release();
    await eventually(() => request.response() !== null || request.failure() !== null).toBe(true);
    await expectNothingApproved();
    expect(await prompts()).toEqual([]);
  });

  it('while the prompt is open', async () => {
    await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: false });
    await watchPrompts();
    await click(APPROVE);
    await eventually(prompts).toEqual([null]);
    await open(b);
    await eventually(prompts).toEqual(['AbortError']);
    await expectNothingApproved();
  });

  it('also when the passkey signs all the same', async () => {
    await holdSignature();
    await click(APPROVE);
    await eventually(prompts).toEqual(['signed']);
    await open(b);
    await releaseSignature();
    await expectNothingApproved();
  });
});

describe('the message while the prompt is open', () => {
  it('is not reloaded', async () => {
    const m = await newProposal();
    await open(m);
    const opened = await page.evaluate(() => performance.now());
    await holdPrompt();
    // From here on the focus would reload the message, were it not for the prompt.
    await page.waitForFunction((since) => performance.now() - since > 5100, {}, opened);
    await click(APPROVE);
    await eventually(prompts).toHaveLength(1);
    const before = reads(m);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await roundTrip();
    expect(reads(m)).toBe(before);

    // Once the prompt is closed, the same event reloads it again.
    await cancelPrompt();
    await eventually(toasts).toEqual(['Nothing was approved.']);
    await refocusUntil(() => reads(m) > before);
  });
});

describe('a failed approval keeps the note and the button', () => {
  let m: Message;
  beforeEach(async () => {
    m = await newProposal();
    await open(m);
    await writeNote(NOTE);
  });
  /** Nothing is approved and the note is still there; the same button then approves with it. */
  const expectRetryWorks = async () => {
    expect(await stateOf(m)).toEqual(UNTOUCHED);
    expect(await note()).toBe(NOTE);
    await eventually(() => button(APPROVE)).toBe('enabled');
    await click(APPROVE);
    await eventually(alerts).toContain('(version 2)');
    // The toast of the failed attempt does not stay beside the approval.
    expect(await toasts()).toEqual([]);
    expect(await approvalsOf(m)).toMatchObject([{ version: 3, reply: NOTE }]);
  };

  it('when the passkey is refused', async () => {
    await interceptFirst(isApproval, (req) => {
      const body = JSON.parse(req.postData()!) as { response: { response: { signature: string } } };
      const { signature } = body.response.response;
      const i = Math.floor(signature.length / 2);
      body.response.response.signature = signature.slice(0, i) + (signature[i] === 'A' ? 'B' : 'A') + signature.slice(i + 1);
      return req.continue({ postData: JSON.stringify(body) });
    });
    await click(APPROVE);
    await eventually(toasts).toEqual(['the passkey was not accepted; try again']);
    await expectRetryWorks();
  });

  it('when there were too many attempts', async () => {
    const message = 'too many approval attempts from this address; wait a minute';
    await interceptFirst(isOptions, (req) =>
      req.respond({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'too_many_requests', message }) }));
    await click(APPROVE);
    await eventually(toasts).toEqual([message]);
    await expectRetryWorks();
  });

  it('when an error says nothing', async () => {
    // As over HTTP/2 behind a proxy: no JSON and no status text.
    await page.evaluate(() => {
      const real = window.fetch;
      window.fetch = async (input, init) => {
        if (!String(input).endsWith('/approval/options')) return real(input, init);
        window.fetch = real;
        return new Response(null, { status: 503 });
      };
    });
    await click(APPROVE);
    await eventually(toasts).toEqual(['The request failed (503)']);
    await expectRetryWorks();
  });

  it.each<[string, (req: HTTPRequest) => Promise<void>]>([
    ['the connection breaks', (req) => req.abort('connectionreset')],
    ['a proxy answers for the server', (req) => req.respond({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' })],
  ])('when %s', async (_name, fail) => {
    await interceptFirst(isApproval, fail);
    const before = reads(m);
    await click(APPROVE);
    await eventually(toasts).toEqual([LOST]);
    await eventually(() => reads(m)).toBeGreaterThan(before);
    await expectRetryWorks();
  });

  it('and shows the approval when only the answer was lost', async () => {
    // The server gets the request and stores the approval; its answer never reaches the page.
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/approval', requestStage: 'Response' }] });
    cdp.on('Fetch.requestPaused', ({ requestId }) => void cdp.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionReset' }));
    await click(APPROVE);
    await eventually(toasts).toEqual([LOST]);
    await eventually(alerts).toContain(`with passkey ${PASSKEY} (version 2). ${WITHDRAWS}`);
    expect(await approvalsOf(m)).toHaveLength(1);
    expect(await note()).toBe(NOTE);
    expect(await button(APPROVE)).toBe('absent');
  });
});

describe('where the button is', () => {
  /** An approval as the server stores it, without the browser. */
  const approved = async (title: string, name = 'Phone') => {
    const m = await newProposal(title);
    return approveMessage(db, m.id, { expectedVersion: m.version, reply: null, passkey: { name, credentialId: 'phone' } });
  };

  it('only on a request that nobody works on yet', async () => {
    const report = await newMessage({ type: 'report', title: 'A report' });
    const started = await agentUpdates(await newMessage({ title: 'Started' }), { status: 'in_progress' });
    const agreed = await approved('Agreed');
    const done = await agentUpdates(await newMessage({ title: 'Finished' }), { status: 'done' });
    for (const m of [report, started, agreed, done]) {
      await open(m);
      expect([m.title, await button(APPROVE)]).toEqual([m.title, 'absent']);
    }
    for (const m of [await newMessage({ title: 'Just sent' }), await newProposal('Proposed')]) {
      await open(m);
      expect([m.title, await button(APPROVE)]).toEqual([m.title, 'enabled']);
    }
  });

  it('disabled when another status is chosen', async () => {
    await open(await newProposal());
    await page.select('select[aria-label="Status"]', 'in_progress');
    await eventually(() => button(APPROVE)).toBe('disabled');
    await page.select('select[aria-label="Status"]', 'reply');
    await eventually(() => button(APPROVE)).toBe('enabled');
  });

  it('disabled while a text is shown formatted', async () => {
    await open(await newProposal());
    await click('Show formatted');
    await eventually(() => button(APPROVE)).toBe('disabled');
    expect(await alerts()).toBe(EXACT_VIEW);
    await click('Show exact text');
    await eventually(() => button(APPROVE)).toBe('enabled');
    expect(await alerts()).toBe('');
  });

  it('under a toast it still takes the click', async () => {
    const message = 'too many approval attempts from this address; wait a minute';
    await page.setViewport({ width: 480, height: 700 });
    const m = await newProposal();
    await open(m);
    await interceptFirst(isOptions, (req) =>
      req.respond({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'too_many_requests', message }) }));
    await click(APPROVE);
    await eventually(toasts).toEqual([message]);
    await eventually(() => button(APPROVE)).toBe('enabled');
    // The middle of the button once it is under the toast, which has finished moving.
    const point = await page.evaluate(async (text) => {
      const toast = document.querySelector('.t-toast')!;
      await Promise.all(toast.getAnimations().map((a) => a.finished));
      const approve = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;
      const middle = (r: DOMRect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      // Room to scroll: the button is near the end of the page.
      document.body.style.paddingBottom = '400px';
      window.scrollBy(0, middle(approve.getBoundingClientRect()).y - middle(toast.getBoundingClientRect()).y);
      const { x, y } = middle(approve.getBoundingClientRect());
      const over = toast.getBoundingClientRect();
      return { x, y, covered: x > over.left && x < over.right && y > over.top && y < over.bottom };
    }, APPROVE);
    expect(point.covered).toBe(true);
    await page.mouse.click(point.x, point.y);
    await eventually(alerts).toContain('(version 2)');
    expect(await approvalsOf(m)).toHaveLength(1);
  });

  it('the banner marks hidden characters in the name of the passkey, and so does the history', async () => {
    const name = `Ph${HANGUL_FILLER}one`;
    await open(await approved('Agreed', name));
    const marks = (selector: string) => page.$$eval(`${selector} .hidden-char`, (els) => els.map((el) => el.getAttribute('data-code')));
    expect(await marks('.t-alert')).toEqual(['U+3164']);
    expect(await marks('.message-history')).toEqual(['U+3164']);
    expect(await alerts()).toContain(`with passkey ${name} (version 2).`);
    expect(await history()).toContain(`approved the request (version 2) with passkey ${name}`);
  });

  it('the banner stays while the approved work runs, until the owner replies', async () => {
    const m = await approved('Agreed');
    await open(m);
    expect(await alerts()).toContain(`with passkey Phone (version 2). ${WITHDRAWS}`);
    const started = await agentUpdates(await approved('Agreed and started'), { status: 'in_progress' });
    await open(started);
    expect(await alerts()).toContain(`with passkey Phone (version 2). ${WITHDRAWS_WORK}`);
    expect(await alerts()).not.toContain(WITHDRAWS);
    expect((await texts('select[aria-label="Status"] option'))[0]).toBe('Reply and withdraw the approval');
    await writeNote('Stop, not like this.');
    await click('Save');
    await eventually(alerts).not.toContain('Approved by you');
    expect(await stateOf(started)).toEqual({ status: 'waiting', waitingOn: 'author', version: 5 });
    await eventually(() => button(APPROVE)).toBe('enabled');
  });
});

describe('Security in a real browser', () => {
  it('says what to do when the permission expired before the second step', async () => {
    await page.goto(`${server.url}/passkey/add`);
    await click('Confirm with an existing passkey');
    await page.waitForSelector('#create-go', { visible: true });
    await db.update(passkeyRegistrations).set({ expiresAt: new Date(Date.now() - 1000) });
    await click('Create passkey');
    await eventually(() => texts('#status')).toEqual(['The permission has expired. Reload the page and confirm again.']);
    expect(await countPasskeys(db)).toBe(1);
  });

  it('adds a second passkey on one address, with the permission only in memory', async () => {
    await page.goto(`${server.url}/#/security`);
    const visited: string[] = [];
    page.on('framenavigated', (frame) => visited.push(frame.url().slice(server.url.length)));
    const answer = page.waitForResponse((res) => res.url().endsWith('/auth/passkey/add/verify'));
    await click('Add passkey');
    await page.waitForSelector('body[data-mode="add"]');
    // The page's script listens for the click once the document is ready.
    await page.waitForFunction(() => document.readyState === 'complete');
    expect(await page.$eval('#create', (el) => getComputedStyle(el).display)).toBe('none');
    await click('Confirm with an existing passkey');
    await page.waitForSelector('#create-go', { visible: true });
    await page.waitForSelector('#confirm', { hidden: true });
    const { token } = (await (await answer).json()) as { token: string };
    expect(token).toMatch(/^[\w-]{43}$/);
    const kept = () =>
      page.evaluate(() => [
        location.href, document.documentElement.outerHTML, document.cookie, JSON.stringify([window.history.state, { ...localStorage }, { ...sessionStorage }]),
      ].join());
    expect(await kept()).not.toContain(token);
    expect(await countPasskeys(db)).toBe(1);

    // This device has a passkey here already, so it is refused; the same step then works with another device.
    await click('Create passkey');
    await eventually(() => texts('#status')).not.toEqual(['Follow your browser to create the passkey…']);
    await eventually(() => button('Create passkey')).toBe('enabled');
    expect(await countPasskeys(db)).toBe(1);
    expect(await kept()).not.toContain(token);
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
    await addAuthenticator();
    await click('Create passkey');

    await page.waitForSelector('.security-card');
    expect(page.url()).toBe(`${server.url}/#/security`);
    expect(visited).toEqual(['/passkey/add', '/#/security']);
    expect(await countPasskeys(db)).toBe(2);
    await eventually(async () => (await texts('[aria-labelledby="sec-passkeys"] .security-row')).length).toBe(2);
  });
});
