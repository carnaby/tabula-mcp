import { asc, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/client.js';
import { messages } from '../../src/db/schema.js';
import {
  approveMessage, createMessage, deleteMessage, type FeedCursor, findMessageByRef, getMessage, inboxFeed, listMessageEvents, listMessageHeaders, type Message, type MessageActor,
  messageCounts, messageDetailView, messageSummaryView, pageMessages, readMessage, updateMessage,
} from '../../src/domain/messages.js';
import { seedProject, useTestDb } from '../helpers.js';

const db = useTestDb();
const editor = { source: 'agent' as const, label: 'test-agent' };
const full: MessageActor = { source: 'agent', label: 'test-agent', access: 'full' };
const narrow: MessageActor = { source: 'agent', label: 'token:reader', access: 'inbox', projects: ['beta'], canClose: false };
const NUL = String.fromCharCode(0);
/** Runs `fn` with this process's clock a year ahead, so that anything taking its time from the process instead of the database shows. */
async function withClockAhead<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 365 * 24 * 3_600_000);
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(async () => {
  await seedProject(db, 'alpha');
  await seedProject(db, 'beta');
});

const send = (over: Partial<Parameters<typeof createMessage>[1]> = {}) =>
  createMessage(db, { to: 'beta', from: 'alpha', type: 'request', title: 'Open a port', body: 'Please open it.', ...over }, editor);
const move = (m: Message, patch: Partial<Parameters<typeof updateMessage>[2]>, actor: MessageActor = full) =>
  updateMessage(db, m.id, { expectedVersion: m.version, ...patch }, actor);

const external = (over: Partial<Parameters<typeof createMessage>[1]> = {}) =>
  createMessage(db, { to: 'beta', from: null, sender: 'claude.ai chat', type: 'request', title: 'Add a job type', body: 'Please.', ...over }, editor);
const fromAuthor = () =>
  createMessage(db, { to: 'beta', from: null, type: 'request', title: 'Renew it', body: 'By Friday.' }, { source: 'human', label: 'klara' });

describe('a message from an agent outside any project', () => {
  it('stores it without a sender project, with the description, and shows it as external via the connection', async () => {
    const m = await external();
    expect(m).toMatchObject({ fromProject: null, sender: 'claude.ai chat', source: 'agent', createdBy: 'test-agent' });
    expect(messageSummaryView(m)).toMatchObject({ from: 'external', via: 'test-agent', sender: 'claude.ai chat' });
    expect(messageDetailView(m, [])).toMatchObject({ from: 'external', via: 'test-agent', sender: 'claude.ai chat' });
    expect(messageSummaryView(await fromAuthor())).not.toHaveProperty('sender');
    expect(messageSummaryView(await send())).not.toHaveProperty('sender');
  });

  it('keeps the description on one line and within 80 characters', async () => {
    expect((await external({ sender: '  claude.ai\n\tchat  ' })).sender).toBe('claude.ai chat');
    expect((await external({ sender: '😀'.repeat(80) })).sender).toBe('😀'.repeat(80));
    // Zero-width, bidirectional and separator characters would let a description pose as another one.
    const invisible = [0x200b, 0x200e, 0x202e, 0x2066].map((c) => `claude${String.fromCharCode(c)}.ai`);
    for (const sender of ['', ' \n ', 'x'.repeat(81), `a${NUL}b`, ...invisible]) {
      await expect(external({ sender }), JSON.stringify(sender)).rejects.toMatchObject({ code: 'bad_request' });
    }
  });

  it('needs exactly one of a sender project and a description', async () => {
    await expect(send({ sender: 'claude.ai chat' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('not both') });
    await expect(external({ sender: undefined })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('sender (who you are') });
    await expect(
      createMessage(db, { to: 'beta', from: null, sender: 'x', type: 'request', title: 'T', body: 'B' }, { source: 'human', label: 'klara' }),
    ).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('no sender description') });
    expect(await db.select().from(messages)).toHaveLength(0);
  });

  it('tells an agent with an unknown or global sender project how to send without one', async () => {
    await expect(send({ from: 'claude-ai-chat' })).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('leave out from and pass sender') });
    await expect(send({ from: 'global' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('leave out from and pass sender') });
    await expect(send({ to: 'nope' })).rejects.toMatchObject({ code: 'not_found', message: expect.not.stringContaining('pass sender') });
  });

  it('lets it wait on the author but not on the sender', async () => {
    const m = await external();
    await expect(move(m, { status: 'waiting', waitingOn: 'sender' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('no sender project') });
    expect(await move(m, { status: 'waiting', waitingOn: 'author' })).toMatchObject({ status: 'waiting', waitingOn: 'author', version: 2 });
  });

  it('is listed by from "external", and from "author" lists only what the owner sent', async () => {
    const ext = await external();
    const own = await fromAuthor();
    await send();
    const ids = async (from: string) => (await listMessageHeaders(db, { from, limit: 10 })).items.map((m) => m.id);
    expect(await ids('external')).toEqual([ext.id]);
    expect(await ids('author')).toEqual([own.id]);
  });
});

describe('createMessage', () => {
  it('stores the message as new with a first history entry', async () => {
    const m = await send();
    expect(m).toMatchObject({ status: 'new', version: 1, toProject: 'beta', fromProject: 'alpha', createdBy: 'test-agent', source: 'agent' });
    expect(await listMessageEvents(db, m.id)).toMatchObject([{ version: 1, fromStatus: null, toStatus: 'new', actor: 'test-agent' }]);
  });

  it('refuses unknown projects and the global project', async () => {
    await expect(send({ to: 'nope' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(send({ from: 'nope' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(send({ to: 'global' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(send({ from: 'global' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it.each([
    ['blank title', { title: '   ' }],
    ['blank body', { body: ' \n ' }],
    ['long title', { title: 'x'.repeat(201) }],
    ['long body', { body: 'x'.repeat(50_001) }],
    ['NUL in title', { title: `a${NUL}b` }],
    ['NUL in body', { body: `a${NUL}b` }],
    ['NUL in the recipient', { to: `a${NUL}b` }],
    ['NUL in the sender', { from: `a${NUL}b` }],
  ])('refuses %s', async (_name, over) => {
    await expect(send(over)).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('links a related message by reference and refuses an unknown one', async () => {
    const first = await send();
    expect((await send({ relatedTo: `tabula:${first.id.slice(0, 8)}` })).relatedTo).toBe(first.id);
    await expect(send({ relatedTo: '00000000-0000-4000-8000-000000000000' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('stores a message of the author without a sender project, and refuses it from an agent', async () => {
    const m = await createMessage(db, { to: 'beta', from: null, type: 'request', title: 'Renew it', body: 'By Friday.' }, { source: 'human', label: 'klara' });
    expect(m).toMatchObject({ fromProject: null, toProject: 'beta', source: 'human', createdBy: 'klara' });
    expect(messageSummaryView(m)).toMatchObject({ from: 'author', via: 'klara' });
    expect(messageSummaryView(await send())).not.toHaveProperty('via');
    await expect(createMessage(db, { to: 'beta', from: null, type: 'request', title: 'T', body: 'B' }, editor)).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      db.insert(messages).values({ toProject: 'beta', fromProject: null, type: 'request', title: 'T', body: 'B', source: 'agent', createdBy: 'x' }),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
  });

  it('refuses to let a message of the author wait on the sender, for every actor, and lets it wait on the author', async () => {
    const m = await createMessage(db, { to: 'beta', from: null, type: 'request', title: 'Renew it', body: 'By Friday.' }, { source: 'human', label: 'klara' });
    for (const actor of [full, narrow, { source: 'human', label: 'human', access: 'full' } as const]) {
      await expect(move(m, { status: 'waiting', waitingOn: 'sender' }, actor)).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('waiting_on "author"') });
    }
    expect((await getMessage(db, m.id))!.version).toBe(1);
    expect(await move(m, { status: 'waiting', waitingOn: 'author' })).toMatchObject({ status: 'waiting', waitingOn: 'author', version: 2 });
    expect(await messageCounts(db)).toEqual({ open: 1, waiting_author: 1 });
  });
});

describe('updateMessage', () => {
  it('keeps two messages of one project independent', async () => {
    const a = await send();
    const b = await send({ title: 'Second' });
    await move(a, { status: 'done' });
    expect((await getMessage(db, b.id))!.status).toBe('new');
  });

  it('records a reply and a state change in one history entry', async () => {
    const m = await move(await send(), { status: 'in_progress', reply: ' Looking. ' });
    expect(m).toMatchObject({ status: 'in_progress', version: 2 });
    expect((await listMessageEvents(db, m.id))[1]).toMatchObject({ version: 2, fromStatus: 'new', toStatus: 'in_progress', reply: 'Looking.' });
  });

  it('records a reply without a state change', async () => {
    const m = await move(await send(), { reply: 'Noted' });
    expect(m).toMatchObject({ status: 'new', version: 2 });
    expect((await listMessageEvents(db, m.id))[1]).toMatchObject({ fromStatus: null, toStatus: null, reply: 'Noted' });
  });

  it('refuses a stale version without writing history', async () => {
    const m = await send();
    await move(m, { reply: 'First' });
    await expect(move(m, { reply: 'Second' })).rejects.toMatchObject({ code: 'conflict' });
    expect(await listMessageEvents(db, m.id)).toHaveLength(2);
  });

  it('lets exactly one of two simultaneous writers win', async () => {
    const m = await send();
    const results = await Promise.allSettled([move(m, { reply: 'One' }), move(m, { reply: 'Two' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'conflict' } });
    expect(await listMessageEvents(db, m.id)).toHaveLength(2);
  });

  it.each([
    ['nothing to write', {}],
    ['a blank reply', { reply: '   ' }],
    ['a reply with NUL', { reply: `a${NUL}b` }],
    ['a reply over the limit', { reply: 'x'.repeat(20_001) }],
    ['waiting without waiting_on', { status: 'waiting' as const }],
    ['waiting_on without waiting', { status: 'in_progress' as const, waitingOn: 'author' as const }],
    ['rejected without a reason', { status: 'rejected' as const }],
    ['a return to new', { status: 'new' as const }],
  ])('refuses %s', async (_name, patch) => {
    await expect(move(await send(), patch)).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('refuses a return to new from in_progress', async () => {
    const m = await move(await send(), { status: 'in_progress' });
    await expect(move(m, { status: 'new' })).rejects.toMatchObject({ code: 'bad_request' });
    expect((await getMessage(db, m.id))!).toMatchObject({ status: 'in_progress', version: 2 });
  });

  it('follows the state table', async () => {
    let m = await move(await send(), { status: 'waiting', waitingOn: 'author' });
    expect(m).toMatchObject({ status: 'waiting', waitingOn: 'author' });
    await expect(move(m, { status: 'waiting', waitingOn: 'author' })).rejects.toMatchObject({ code: 'bad_request' });
    m = await move(m, { status: 'waiting', waitingOn: 'sender' });
    m = await move(m, { status: 'in_progress' });
    expect(m.waitingOn).toBeNull();
    await expect(move(m, { status: 'in_progress' })).rejects.toMatchObject({ code: 'bad_request' });
    m = await move(m, { status: 'rejected', reply: 'Not needed' });
    expect(m.closedAt).toBeInstanceOf(Date);
    await expect(move(m, { status: 'done' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(move(m, { reply: 'More' })).rejects.toMatchObject({ code: 'conflict' });
    m = await move(m, { status: 'in_progress' });
    expect(m.closedAt).toBeNull();
    for (const patch of [
      { status: 'in_progress' as const },
      { status: 'waiting' as const, waitingOn: 'sender' as const },
      { status: 'done' as const },
      { status: 'rejected' as const, reply: 'No' },
    ]) {
      const approved = await approveMessage(db, (await send()).id, { expectedVersion: 1, reply: null, passkey: { name: 'Phone', credentialId: 'cred-1' } });
      expect(await move(approved, patch), patch.status).toMatchObject({ status: patch.status });
    }
  });

  it('limits a narrow token to open messages of its project and two states', async () => {
    const m = await send();
    expect(await move(m, { status: 'in_progress' }, narrow)).toMatchObject({ status: 'in_progress', version: 2 });
    const current = (await getMessage(db, m.id))!;
    await expect(move(current, { status: 'done' }, narrow)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(move(current, { status: 'rejected', reply: 'No' }, narrow)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(move(current, { status: 'new' }, narrow)).rejects.toMatchObject({ code: 'forbidden' });
    const closed = await move(current, { status: 'done' });
    await expect(move(closed, { reply: 'Late' }, narrow)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(move(closed, { status: 'in_progress' }, narrow)).rejects.toMatchObject({ code: 'forbidden' });
    const foreign = await send({ to: 'alpha', from: 'beta' });
    await expect(move(foreign, { reply: 'Hi' }, narrow)).rejects.toMatchObject({ code: 'not_found' });
  });

  it.each([
    ['in progress', { status: 'in_progress' as const }],
    ['in progress with a reply', { status: 'in_progress' as const, reply: 'Taking it' }],
    ['waiting for the sender', { status: 'waiting' as const, waitingOn: 'sender' as const }],
  ])('does not let a narrow token move a message waiting for the author to %s', async (_name, patch) => {
    const m = await move(await send(), { status: 'waiting', waitingOn: 'author' });
    await expect(move(m, patch, narrow)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await getMessage(db, m.id)).toMatchObject({ status: 'waiting', waitingOn: 'author', version: m.version });
    expect(await listMessageEvents(db, m.id)).toHaveLength(2);
  });

  it('lets a narrow token reply to a message waiting for the author, which keeps waiting', async () => {
    const m = await move(await send(), { status: 'waiting', waitingOn: 'author' });
    expect(await move(m, { reply: 'One more detail' }, narrow)).toMatchObject({ status: 'waiting', waitingOn: 'author', version: m.version + 1 });
  });

  it('lets a narrow token move a message waiting for the sender', async () => {
    const m = await move(await send(), { status: 'waiting', waitingOn: 'sender' });
    expect(await move(m, { status: 'in_progress' }, narrow)).toMatchObject({ status: 'in_progress', waitingOn: null });
  });

  it('lets full access move a message waiting for the author', async () => {
    const m = await move(await send(), { status: 'waiting', waitingOn: 'author' });
    expect(await move(m, { status: 'in_progress' })).toMatchObject({ status: 'in_progress', waitingOn: null });
  });
});

describe('approval', () => {
  const key = { name: 'Phone', credentialId: 'cred-1' };
  const human: MessageActor = { source: 'human', label: 'human', access: 'full' };
  const approve = (m: Message, reply: string | null = null) => approveMessage(db, m.id, { expectedVersion: m.version, reply, passkey: key });
  const approval = async (m: Message) => (await readMessage(db, m.id)).approval;
  /** What an operator runs to take approvals back before a rollback: a change without a history entry. */
  const rollBack = () => db.execute(sql`UPDATE messages SET status = 'waiting', waiting_on = 'author', updated_at = clock_timestamp(), version = version + 1 WHERE status = 'approved'`);
  const current = async (m: Message) => (await getMessage(db, m.id))!;

  it('approves a new or waiting request with the note and the passkey in one history entry', async () => {
    const waiting = await move(await send(), { status: 'waiting', waitingOn: 'author', reply: 'Proposal' });
    const m = await approve(waiting, 'Yes, without the migration.');
    expect(m).toMatchObject({ status: 'approved', waitingOn: null, closedAt: null, version: 3 });
    const events = await listMessageEvents(db, m.id);
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({ source: 'human', actor: 'human', fromStatus: 'waiting', toStatus: 'approved', reply: 'Yes, without the migration.', passkeyName: 'Phone', passkeyCredentialId: 'cred-1' });
    const view = messageDetailView(m, events);
    expect(view.approval).toEqual({ version: 2, at: events[2]!.at.toISOString(), by: 'author', passkey: 'Phone', note: 'Yes, without the migration.' });
    expect(view.events[2]).toMatchObject({ passkey: 'Phone' });
    expect(view.events[0]).toMatchObject({ passkey: null });
    expect(JSON.stringify(view)).not.toContain('cred-1');
    expect((await approve(await send())).status).toBe('approved');
  });

  it('approves a request that waits for the sender', async () => {
    const m = await approve(await move(await send(), { status: 'waiting', waitingOn: 'sender', reply: 'Which port?' }));
    expect(m).toMatchObject({ status: 'approved', waitingOn: null });
    expect(await approval(m)).toMatchObject({ version: 2 });
  });

  it('refuses a report, another state and a stale version, and writes no event', async () => {
    const refused = async (m: Message, code: string, message: string, version = m.version) => {
      const before = await listMessageEvents(db, m.id);
      await expect(approveMessage(db, m.id, { expectedVersion: version, reply: null, passkey: key }), message)
        .rejects.toMatchObject({ code, message: expect.stringContaining(message) });
      expect(await listMessageEvents(db, m.id)).toEqual(before);
      expect(await current(m)).toMatchObject({ status: m.status, version: m.version });
    };
    await refused(await send({ type: 'report' }), 'bad_request', 'only a request can be approved');
    await refused(await move(await send(), { status: 'in_progress' }), 'bad_request', 'a message cannot be approved from in_progress');
    await refused(await approve(await send()), 'bad_request', 'a message cannot be approved from approved');
    await refused(await move(await send(), { status: 'done' }), 'bad_request', 'a message cannot be approved from done');
    await refused(await move(await send(), { status: 'rejected', reply: 'No' }), 'bad_request', 'a message cannot be approved from rejected');
    const stale = await move(await send(), { reply: 'Changed' });
    await refused(stale, 'conflict', 'message was changed meanwhile', 1);
    // The version comes first: what the author read is not there any more, whatever the state says now.
    await refused(await move(await send(), { status: 'in_progress' }), 'conflict', 'message was changed meanwhile', 1);
    await refused(await send({ type: 'report' }), 'conflict', 'message was changed meanwhile', 2);
    await expect(approveMessage(db, '00000000-0000-4000-8000-000000000000', { expectedVersion: 1, reply: null, passkey: key }))
      .rejects.toMatchObject({ code: 'not_found' });
  });

  it('does not let updateMessage approve, whoever asks', async () => {
    const m = await send();
    for (const actor of [full, narrow, human]) {
      await expect(move(m, { status: 'approved', reply: 'Yes' }, actor)).rejects.toMatchObject({ code: 'forbidden', message: 'only the author approves, in the web UI with a passkey' });
    }
    expect(await current(m)).toMatchObject({ status: 'new', version: 1 });
    const foreign = await send({ to: 'alpha', from: 'beta' });
    await expect(move(foreign, { status: 'approved' }, narrow)).rejects.toMatchObject({ code: 'not_found' });
  });

  it.each([['full access', full], ['a narrow token', narrow], ['the human', human]])('is withdrawn by a reply without a status from %s', async (_name, actor) => {
    const m = await move(await approve(await send()), { reply: 'One question' }, actor);
    expect(m).toMatchObject({ status: 'waiting', waitingOn: 'author', version: 3 });
    expect((await listMessageEvents(db, m.id))[2]).toMatchObject({ fromStatus: 'approved', toStatus: 'waiting', waitingOn: 'author', reply: 'One question' });
    expect(await approval(m)).toBeNull();
  });

  it.each([
    ['waiting', { status: 'waiting' as const, waitingOn: 'author' as const }],
    ['done', { status: 'done' as const }],
  ])('stays while the work is in progress and ends at %s', async (_name, end) => {
    const approved = await approve(await send(), 'Go');
    const given = await approval(approved);
    let m = await move(approved, { status: 'in_progress', reply: 'Taking it' });
    expect(await approval(m)).toEqual(given);
    m = await move(m, { reply: 'Half done' });
    expect(await approval(m)).toEqual(given);
    expect(given).toMatchObject({ version: 1, note: 'Go' });
    m = await move(m, end);
    expect(await approval(m)).toBeNull();
  });

  it('is withdrawn by a reply of the author during the work, not by one of an agent', async () => {
    const started = await move(await approve(await send(), 'Go'), { status: 'in_progress' });
    const given = await approval(started);
    let m = started;
    for (const actor of [full, narrow]) {
      m = await move(m, { reply: 'Half done' }, actor);
      expect(m).toMatchObject({ status: 'in_progress', waitingOn: null });
      expect((await listMessageEvents(db, m.id)).at(-1)).toMatchObject({ fromStatus: null, toStatus: null });
      expect(await approval(m)).toEqual(given);
    }
    m = await move(m, { reply: 'Stop, not like this.' }, human);
    expect(m).toMatchObject({ status: 'waiting', waitingOn: 'author' });
    expect((await listMessageEvents(db, m.id)).at(-1)).toMatchObject({
      source: 'human', fromStatus: 'in_progress', toStatus: 'waiting', waitingOn: 'author', reply: 'Stop, not like this.',
    });
    expect(await approval(m)).toBeNull();
  });

  it('a reply of the author keeps the status of work without an approval in force', async () => {
    const withdrawn = await move(await approve(await send()), { status: 'waiting', waitingOn: 'author' });
    for (const before of [await send(), withdrawn]) {
      const m = await move(await move(before, { status: 'in_progress' }), { reply: 'Thanks' }, human);
      expect(m).toMatchObject({ status: 'in_progress', waitingOn: null });
      expect((await listMessageEvents(db, m.id)).at(-1)).toMatchObject({ fromStatus: null, toStatus: null });
    }
  });

  it('is not back when the approved work is reopened', async () => {
    let m = await move(await approve(await send()), { status: 'in_progress' });
    m = await move(m, { status: 'done' });
    m = await move(m, { status: 'in_progress' });
    expect(await approval(m)).toBeNull();
  });

  it('is not back when a withdrawn approval is followed by in_progress', async () => {
    let m = await move(await approve(await send()), { status: 'waiting', waitingOn: 'author' });
    m = await move(m, { status: 'in_progress' });
    expect(await approval(m)).toBeNull();
  });

  it('carries the latest approval after a second one', async () => {
    let m = await move(await approve(await send(), 'First'), { reply: 'Changed the plan' });
    m = await approve(m, 'Second');
    const events = await listMessageEvents(db, m.id);
    expect(await approval(m)).toEqual({ version: 3, at: events.at(-1)!.at.toISOString(), by: 'author', passkey: 'Phone', note: 'Second' });
  });

  it('is not reported after it was taken back without a history entry', async () => {
    const approved = await approve(await send());
    await rollBack();
    expect(await approval(approved)).toBeNull();
    // Whoever read the message while it was approved has to read it again.
    await expect(move(approved, { status: 'in_progress' })).rejects.toMatchObject({ code: 'conflict' });
    const m = await move(await current(approved), { status: 'in_progress' });
    expect(await approval(m)).toBeNull();
  });

  it('is null before anybody approved', async () => {
    expect(await approval(await send())).toBeNull();
  });

  it('lets exactly one of two simultaneous takers win', async () => {
    const m = await approve(await send());
    const results = await Promise.allSettled([move(m, { status: 'in_progress' }), move(m, { status: 'in_progress' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'conflict' } });
  });

  it('lets exactly one of an approval and a reply on one version win', async () => {
    const m = await send();
    const results = await Promise.allSettled([approve(m), move(m, { reply: 'One more detail' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'conflict' } });
    expect(await listMessageEvents(db, m.id)).toHaveLength(2);
  });

  it('stores a note trimmed or not at all, within the limit of a reply', async () => {
    expect((await listMessageEvents(db, (await approve(await send(), '   ')).id))[1]!.reply).toBeNull();
    expect((await listMessageEvents(db, (await approve(await send(), ' Go. ')).id))[1]!.reply).toBe('Go.');
    const m = await send();
    for (const note of ['x'.repeat(20_001), `a${NUL}b`]) {
      await expect(approve(m, note)).rejects.toMatchObject({ code: 'bad_request' });
    }
    expect(await current(m)).toMatchObject({ status: 'new', version: 1 });
  });

  it('counts as open, not as waiting for the author, and a narrow token takes it on but does not close it', async () => {
    const m = await approve(await move(await send(), { status: 'waiting', waitingOn: 'author' }));
    expect((await pageMessages(db, {})).items.map((x) => x.id)).toEqual([m.id]);
    expect((await pageMessages(db, { status: 'waiting' })).total).toBe(0);
    expect((await pageMessages(db, { status: 'archive' })).total).toBe(0);
    expect(await messageCounts(db)).toEqual({ open: 1, waiting_author: 0 });
    expect((await listMessageHeaders(db, { waitingOn: 'author', limit: 10 })).items).toEqual([]);
    expect((await inboxFeed(db, ['beta'])).items.map((x) => x.id)).toEqual([m.id]);
    await expect(move(m, { status: 'done' }, narrow)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await move(m, { status: 'in_progress' }, narrow)).toMatchObject({ status: 'in_progress' });
  });
});

describe('reading', () => {
  it('reads a message and its history as they were at one moment', async () => {
    const m = await send();
    // The reader has the message and waits for its history while somebody changes both.
    const { reading } = await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE message_events IN ACCESS EXCLUSIVE MODE`);
      const reading = readMessage(db, m.id);
      await expect.poll(async () => {
        const rows = await tx.execute(sql`SELECT 1 FROM pg_locks WHERE relation = 'message_events'::regclass AND NOT granted`);
        return rows.length;
      }).toBe(1);
      await updateMessage(tx as unknown as Db, m.id, { expectedVersion: 1, reply: 'One more thing', status: 'in_progress' }, full);
      return { reading };
    });
    const read = await reading;
    expect(read).toMatchObject({ version: 1, status: 'new' });
    expect(read.events.map((e) => e.version)).toEqual([1]);
    expect(await readMessage(db, m.id)).toMatchObject({ version: 2, events: [{ version: 1 }, { version: 2 }] });
  });

  it('reads nothing of another project for a reader bound to one', async () => {
    const m = await send();
    expect(await readMessage(db, m.id, ['beta'])).toMatchObject({ id: m.id });
    const missing = { code: 'not_found', message: `message ${m.id} does not exist` };
    await expect(readMessage(db, m.id, ['alpha'])).rejects.toMatchObject(missing);
    await deleteMessage(db, m.id);
    await expect(readMessage(db, m.id, ['beta'])).rejects.toMatchObject(missing);
  });

  it('lists open messages by default and closed ones in the archive', async () => {
    const open = await send();
    const closed = await move(await send({ title: 'Closed' }), { status: 'done' });
    expect((await pageMessages(db, {})).items.map((m) => m.id)).toEqual([open.id]);
    expect((await pageMessages(db, { status: 'archive' })).items.map((m) => m.id)).toEqual([closed.id]);
    expect((await pageMessages(db, { status: 'all' })).total).toBe(2);
    expect((await pageMessages(db, { status: 'done' })).total).toBe(1);
  });

  it('filters by recipient, sender and type', async () => {
    const m = await send({ type: 'report' });
    await send({ to: 'alpha', from: 'beta' });
    expect((await pageMessages(db, { to: 'beta' })).items.map((x) => x.id)).toEqual([m.id]);
    expect((await pageMessages(db, { from: 'alpha' })).items.map((x) => x.id)).toEqual([m.id]);
    expect((await pageMessages(db, { type: 'report' })).items.map((x) => x.id)).toEqual([m.id]);
  });

  it('counts open messages and those waiting for the author', async () => {
    await move(await send(), { status: 'waiting', waitingOn: 'author' });
    await move(await send(), { status: 'waiting', waitingOn: 'sender' });
    await move(await send(), { status: 'done' });
    expect(await messageCounts(db)).toEqual({ open: 2, waiting_author: 1 });
  });

  it('finds a message by reference, uuid and not by the old short form', async () => {
    const m = await send();
    expect((await findMessageByRef(db, `tabula:${m.id.slice(0, 8)}`))!.id).toBe(m.id);
    expect((await findMessageByRef(db, m.id))!.id).toBe(m.id);
    expect(await findMessageByRef(db, `#${m.id.slice(0, 4)}`)).toBeUndefined();
  });

  it('feeds open messages of one project, oldest change first, and never loses a change', async () => {
    const a = await send();
    const b = await send({ title: 'B' });
    await send({ to: 'alpha', from: 'beta' });
    const realNow = Date.now();
    const first = await withClockAhead(() => inboxFeed(db, ['beta']));
    expect(first.items.map((m) => m.id)).toEqual([a.id, b.id]);
    expect(first.truncated).toBe(false);
    // The database clock, five seconds back; this process's clock is never read.
    expect(Math.abs(first.nextSince.getTime() - (realNow - 5000))).toBeLessThan(3000);
    expect(first.nextCursor.id).toBeUndefined();
    expect(Date.parse(first.nextCursor.t)).toBe(first.nextSince.getTime());
    // Backdated, so only the change itself can bring the message back into the feed.
    await db.update(messages).set({ updatedAt: new Date(Date.now() - 3_600_000) }).where(eq(messages.id, a.id));
    const since = new Date(Date.now() - 60_000);
    expect((await inboxFeed(db, ['beta'], since)).items.map((m) => m.id)).not.toContain(a.id);
    await move((await getMessage(db, a.id))!, { reply: 'Changed' });
    expect((await inboxFeed(db, ['beta'], since)).items.map((m) => m.id)).toContain(a.id);
    const none = await inboxFeed(db, ['beta'], new Date(Date.now() + 60_000));
    expect(none.items).toEqual([]);
  });

  it('stops at 200 items and continues from the last one, also when all share one updated_at', async () => {
    await db.insert(messages).values(Array.from({ length: 201 }, (_, i) => ({
      toProject: 'beta', fromProject: 'alpha', type: 'request' as const, title: `M${i}`, body: 'Text', source: 'agent' as const, createdBy: 'test',
    })));
    const page = await inboxFeed(db, ['beta']);
    expect(page.items).toHaveLength(200);
    expect(page.truncated).toBe(true);
    expect(page.nextSince.getTime()).toBe(page.items.at(-1)!.updatedAt.getTime());
    expect(page.nextCursor.id).toBe(page.items.at(-1)!.id);
    const all = await db.select().from(messages);
    expect(new Set(all.map((m) => m.updatedAt.getTime())).size).toBe(1);
    const next = await inboxFeed(db, ['beta'], page.nextCursor);
    expect(next.truncated).toBe(false);
    expect(next.items).toHaveLength(1);
    expect(new Set([...page.items, ...next.items].map((m) => m.id)).size).toBe(201);
  });

  it('pages through changes that differ only in microseconds, skipping and repeating nothing', async () => {
    await db.insert(messages).values(Array.from({ length: 450 }, (_, i) => ({
      toProject: 'beta', fromProject: 'alpha', type: 'request' as const, title: `M${i}`, body: 'Text', source: 'agent' as const, createdBy: 'test',
    })));
    // All inside one millisecond: a cursor cut to milliseconds would start every page at the first row again.
    await db.execute(sql`
      UPDATE messages m SET updated_at = timestamptz '2030-01-01 00:00:00+00' + r.n * interval '1 microsecond'
      FROM (SELECT id, row_number() OVER (ORDER BY id) AS n FROM messages) r WHERE m.id = r.id`);
    const seen: string[] = [];
    const cursors: FeedCursor[] = [];
    let from: Parameters<typeof inboxFeed>[2];
    for (let i = 0; i < 5; i += 1) {
      const page = await inboxFeed(db, ['beta'], from);
      seen.push(...page.items.map((m) => m.id));
      cursors.push(page.nextCursor);
      if (!page.truncated) break;
      from = page.nextCursor;
    }
    // The anchor is taken on the first truncated page, travels with every truncated cursor and the last cursor returns to it.
    expect(cursors).toHaveLength(3);
    const anchor = cursors[0]!.a!;
    expect(anchor).toMatch(/\.\d{6}Z$/);
    expect(cursors[1]).toMatchObject({ a: anchor, id: expect.any(String) });
    expect(cursors[2]).toEqual({ t: anchor });
    expect(seen).toHaveLength(450);
    expect(new Set(seen).size).toBe(450);
    const ordered = await db.select({ id: messages.id }).from(messages).orderBy(asc(messages.updatedAt), asc(messages.id));
    expect(seen).toEqual(ordered.map((m) => m.id));
  });

  it('takes the time of a change from the database', async () => {
    const m = await send();
    await db.update(messages).set({ updatedAt: new Date(Date.now() - 3_600_000) }).where(eq(messages.id, m.id));
    const current = (await getMessage(db, m.id))!;
    const changed = await withClockAhead(() => move(current, { reply: 'Changed' }));
    const [row] = await db.execute<{ ms: string }>(sql`SELECT (extract(epoch FROM now() - ${changed.updatedAt.toISOString()}::timestamptz) * 1000)::text AS ms`);
    expect(Math.abs(Number(row!.ms))).toBeLessThan(5000);
  });

  it('shows exactly the agreed fields in a list item and adds the text in the detail', async () => {
    const m = await send();
    expect(Object.keys(messageSummaryView(m)).sort()).toEqual([
      'created_at', 'from', 'id', 'ref', 'related_to', 'status', 'title', 'to', 'type', 'updated_at', 'version', 'waiting_on',
    ]);
    const detail = messageDetailView(m, await listMessageEvents(db, m.id));
    expect(detail).toMatchObject({ body: 'Please open it.', created_by: 'test-agent', events: [{ version: 1, to_status: 'new' }] });
  });

  it('deletes a message and leaves a message that pointed to it', async () => {
    const first = await send();
    const second = await send({ relatedTo: first.id });
    await move(first, { reply: 'Looking' });
    await deleteMessage(db, first.id);
    expect(await getMessage(db, first.id)).toBeUndefined();
    expect(await listMessageEvents(db, first.id)).toEqual([]);
    expect(await listMessageEvents(db, second.id)).toHaveLength(1);
    expect((await getMessage(db, second.id))!.relatedTo).toBeNull();
    await expect(deleteMessage(db, first.id)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('listMessageHeaders', () => {
  const at = (m: Message, iso: string) => db.update(messages).set({ updatedAt: new Date(iso) }).where(eq(messages.id, m.id));

  it('lists open messages of every project, newest change first, and says when more matched', async () => {
    const a = await send({ title: 'First' });
    const b = await send({ to: 'alpha', from: 'beta', title: 'Second' });
    const c = await send({ title: 'Third' });
    await move(c, { status: 'done' });
    await at(a, '2026-11-01T10:00:00Z');
    await at(b, '2026-11-02T10:00:00Z');
    expect((await listMessageHeaders(db, { limit: 50 })).items.map((m) => m.title)).toEqual(['Second', 'First']);
    expect(await listMessageHeaders(db, { limit: 1 })).toMatchObject({ items: [{ title: 'Second' }], truncated: true });
    expect((await listMessageHeaders(db, { limit: 2 })).truncated).toBe(false);
    expect((await listMessageHeaders(db, { status: 'all', limit: 50 })).items).toHaveLength(3);
  });

  it('orders messages changed at the same moment by id', async () => {
    const a = await send({ title: 'A' });
    const b = await send({ title: 'B' });
    await at(a, '2026-11-01T10:00:00Z');
    await at(b, '2026-11-01T10:00:00Z');
    expect((await listMessageHeaders(db, { limit: 50 })).items.map((m) => m.id)).toEqual([a.id, b.id].sort());
  });

  it('filters by recipient, sender, the author as sender and who a waiting message waits on', async () => {
    await send({ title: 'alpha to beta' });
    await send({ to: 'alpha', from: 'beta', title: 'beta to alpha' });
    await createMessage(db, { to: 'beta', from: null, type: 'request', title: 'from the author', body: 'B' }, { source: 'human', label: 'klara' });
    const w = await send({ title: 'waits on the author' });
    await move(w, { status: 'waiting', waitingOn: 'author' });
    const titles = async (f: Partial<Parameters<typeof listMessageHeaders>[1]>) =>
      (await listMessageHeaders(db, { limit: 50, ...f })).items.map((m) => m.title).sort();
    expect(await titles({ to: 'alpha' })).toEqual(['beta to alpha']);
    expect(await titles({ from: 'alpha' })).toEqual(['alpha to beta', 'waits on the author']);
    expect(await titles({ from: 'author' })).toEqual(['from the author']);
    expect(await titles({ to: 'beta', from: 'author' })).toEqual(['from the author']);
    expect(await titles({ waitingOn: 'author' })).toEqual(['waits on the author']);
    expect(await titles({ waitingOn: 'sender' })).toEqual([]);
    expect(await titles({ status: 'done', waitingOn: 'author' })).toEqual([]);
  });
});
