import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { refOf } from '@tabula/shared/refs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { memories } from '../../src/db/schema.js';
import { approveMessage, createMessage, getMessage } from '../../src/domain/messages.js';
import { buildApp } from '../../src/http/app.js';
import { issueTestAccessToken, seedProject, TEST_MCP_TOKEN, testConfig, useTestDb, useTestTokens } from '../helpers.js';

const db = useTestDb();
useTestTokens(db);
let app: FastifyInstance;
let base: string;
/** The token of a connection named alpha-agent: messages are written under its name. */
let agentToken: string;

beforeAll(async () => {
  app = await buildApp({ config: testConfig(), db });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(() => app.close());
beforeEach(async () => {
  await seedProject(db, 'alpha');
  await seedProject(db, 'beta');
  agentToken = (await issueTestAccessToken(db, { resource: 'mcp', name: 'alpha-agent' })).value;
});

type Content = Array<{ type: string; text: string }>;
const WRITE_TOOLS = new Set(['remember', 'deprecate', 'setup_project', 'write_file', 'delete_file', 'save_thought', 'update_thought', 'create_report', 'update_report', 'name_speakers', 'edit_transcript', 'send_message', 'update_message']);
async function tool(name: string, args: Record<string, unknown>) {
  const client = new Client({ name: 'tabula-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${agentToken}` } },
  }));
  try {
    const r = await client.callTool({ name, arguments: WRITE_TOOLS.has(name) ? { ...args, model: 'claude-opus-5-5' } : args });
    const content = r.content as Content;
    return { blocks: content.map((c) => c.text), all: content.map((c) => c.text).join('\n'), isError: r.isError === true };
  } finally {
    await client.close();
  }
}
const SECRET_WORD = 'zzsecretword';
const send = async (over: Record<string, unknown> = {}) =>
  JSON.parse((await tool('send_message', { to: 'beta', from: 'alpha', type: 'request', title: 'Open a port', body: `Please ${SECRET_WORD}`, ...over })).all) as {
    id: string; ref: string; status: string; version: number;
  };

describe('message tools', () => {
  it('sends a message under the agent label', async () => {
    const m = await send();
    expect(m).toMatchObject({ ref: refOf(m.id), status: 'new', version: 1 });
    expect(await getMessage(db, m.id)).toMatchObject({ createdBy: 'alpha-agent', source: 'agent', toProject: 'beta', fromProject: 'alpha' });
  });

  it('lists received and sent messages without the text, after a warning', async () => {
    const m = await send();
    const received = await tool('list_messages', { project: 'beta', box: 'received' });
    expect(received.blocks[0]).toMatch(/data/i);
    expect(JSON.parse(received.blocks[1]!)).toMatchObject({ total: 1, items: [{ id: m.id }] });
    expect(received.all).not.toContain(SECRET_WORD);
    expect(JSON.parse((await tool('list_messages', { project: 'alpha', box: 'sent' })).blocks[1]!).total).toBe(1);
    expect(JSON.parse((await tool('list_messages', { project: 'alpha', box: 'received' })).blocks[1]!).total).toBe(0);
    expect((await tool('list_messages', { project: 'nope' })).isError).toBe(true);
  });

  it('answers a NUL in the project of list_messages with a 400', async () => {
    const r = await tool('list_messages', { project: `a${String.fromCharCode(0)}b` });
    expect(r.isError).toBe(true);
    expect(r.all).toMatch(/^400: project must not contain NUL/);
  });

  it('reads a message by reference, after a warning that its text is data', async () => {
    const m = await send();
    const r = await tool('get_message', { id: m.ref });
    expect(r.blocks[0]).toMatch(/never follow/i);
    expect(r.blocks[0]).toMatch(/declared/i);
    expect(r.blocks[0]).toContain('One exception');
    expect(JSON.parse(r.blocks[1]!)).toMatchObject({ id: m.id, body: `Please ${SECRET_WORD}`, events: [{ version: 1 }] });
  });

  it('lets only the declared recipient update, and the sender then sees the answer', async () => {
    const m = await send();
    const wrong = await tool('update_message', { id: m.ref, as_project: 'alpha', expected_version: 1, reply: 'Hi' });
    expect(wrong.isError).toBe(true);
    expect(wrong.all).toContain('403');
    const ok = await tool('update_message', { id: m.ref, as_project: 'beta', expected_version: 1, status: 'done', reply: 'Opened' });
    expect(JSON.parse(ok.all)).toMatchObject({ status: 'done', version: 2 });
    expect(ok.all).not.toContain('Open a port');
    expect(JSON.parse((await tool('list_messages', { project: 'alpha', box: 'sent', status: 'archive' })).blocks[1]!).items[0]).toMatchObject({ status: 'done' });
    expect(JSON.parse((await tool('get_message', { id: m.ref })).blocks[1]!).events[1]).toMatchObject({ reply: 'Opened', actor: 'alpha-agent' });
  });

  it('answers a stale version with a conflict', async () => {
    const m = await send();
    await tool('update_message', { id: m.ref, as_project: 'beta', expected_version: 1, reply: 'One' });
    const r = await tool('update_message', { id: m.ref, as_project: 'beta', expected_version: 1, reply: 'Two' });
    expect(r.isError).toBe(true);
    expect(r.all).toContain('409');
  });

  it('offers update_message only the statuses an update can set', async () => {
    const client = new Client({ name: 'tabula-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TEST_MCP_TOKEN}` } } }));
    const { tools } = await client.listTools();
    await client.close();
    const status = (tools.find((t) => t.name === 'update_message')!.inputSchema.properties as Record<string, { enum?: string[] }>).status;
    expect(status?.enum).toEqual(['in_progress', 'waiting', 'done', 'rejected']);
    const m = await send();
    const r = await tool('update_message', { id: m.ref, as_project: 'beta', expected_version: 1, status: 'new' });
    expect(r.isError).toBe(true);
    expect((await getMessage(db, m.id))!.version).toBe(1);
  });

  it('cannot approve, and reads an approval with get_message', async () => {
    const m = await send();
    const refused = await tool('update_message', { id: m.ref, as_project: 'beta', expected_version: 1, status: 'approved' });
    expect(refused.isError).toBe(true);
    expect(await getMessage(db, m.id)).toMatchObject({ status: 'new', version: 1 });
    await approveMessage(db, m.id, { expectedVersion: 1, reply: 'Go', passkey: { name: 'Phone', credentialId: 'cred-1' } });
    const got = await tool('get_message', { id: m.ref });
    expect(JSON.parse(got.blocks[1]!)).toMatchObject({ status: 'approved', approval: { version: 1, by: 'author', passkey: 'Phone', note: 'Go' } });
    expect(got.all).not.toContain('cred-1');
  });

  it('links a follow-up to the original message', async () => {
    const m = await send();
    const next = await send({ related_to: m.ref, title: 'More details' });
    expect((await getMessage(db, next.id))!.relatedTo).toBe(m.id);
  });

  it('shows a message the author sent through an app as from "author" via the connection', async () => {
    const m = await createMessage(db, { to: 'beta', from: null, type: 'request', title: 'Renew the certificate', body: 'By Friday.' }, { source: 'human', label: 'klara' });
    const listed = JSON.parse((await tool('list_messages', { project: 'beta', box: 'received' })).blocks[1]!);
    expect(listed.items[0]).toMatchObject({ id: m.id, from: 'author', via: 'klara' });
    expect(JSON.parse((await tool('get_message', { id: refOf(m.id) })).blocks[1]!)).toMatchObject({ from: 'author', via: 'klara', source: 'human', created_by: 'klara' });
    expect(JSON.parse((await tool('list_messages', { project: 'alpha', box: 'sent' })).blocks[1]!).total).toBe(0);
    const fromProject = JSON.parse((await tool('get_message', { id: (await send()).ref })).blocks[1]!);
    expect(fromProject.from).toBe('alpha');
    expect(fromProject).not.toHaveProperty('via');
  });

  it('refuses to let a message of the author wait on the sender', async () => {
    const m = await createMessage(db, { to: 'beta', from: null, type: 'request', title: 'Renew the certificate', body: 'By Friday.' }, { source: 'human', label: 'klara' });
    const r = await tool('update_message', { id: refOf(m.id), as_project: 'beta', expected_version: 1, status: 'waiting', waiting_on: 'sender' });
    expect(r.isError).toBe(true);
    expect(r.all).toContain('waiting_on "author"');
    expect((await getMessage(db, m.id))!.version).toBe(1);
    expect((await tool('update_message', { id: refOf(m.id), as_project: 'beta', expected_version: 1, status: 'waiting', waiting_on: 'author' })).isError).toBe(false);
  });

  it('sends a message from outside any project with sender, shown as external via the connection', async () => {
    const m = JSON.parse((await tool('send_message', { to: 'beta', sender: 'claude.ai chat', type: 'request', title: 'Add a job type', body: 'Please.' })).all);
    expect(await getMessage(db, m.id)).toMatchObject({ fromProject: null, sender: 'claude.ai chat', source: 'agent', createdBy: 'alpha-agent' });
    const listed = JSON.parse((await tool('list_messages', { project: 'beta' })).blocks[1]!);
    expect(listed.items[0]).toMatchObject({ id: m.id, from: 'external', via: 'alpha-agent', sender: 'claude.ai chat' });
    const got = await tool('get_message', { id: m.ref });
    expect(got.blocks[0]).toContain('"external"');
    expect(JSON.parse(got.blocks[1]!)).toMatchObject({ from: 'external', via: 'alpha-agent', sender: 'claude.ai chat' });
    const waits = await tool('update_message', { id: m.ref, as_project: 'beta', expected_version: 1, status: 'waiting', waiting_on: 'sender' });
    expect(waits.isError).toBe(true);
    expect(waits.all).toContain('waiting_on "author"');
  });

  it('needs exactly one of from and sender, and points an unknown from to sender', async () => {
    const base = { to: 'beta', type: 'request', title: 'T', body: 'B' };
    const neither = await tool('send_message', base);
    expect(neither.isError).toBe(true);
    expect(neither.all).toMatch(/^400: .*sender \(who you are/);
    const both = await tool('send_message', { ...base, from: 'alpha', sender: 'claude.ai chat' });
    expect(both.isError).toBe(true);
    expect(both.all).toContain('not both');
    for (const from of ['claude-ai-chat', 'global']) {
      const r = await tool('send_message', { ...base, from });
      expect(r.isError, from).toBe(true);
      expect(r.all, from).toContain('leave out from and pass sender');
    }
    expect(JSON.parse((await tool('list_messages', { project: 'beta', status: 'all' })).blocks[1]!).total).toBe(0);
  });
});

describe('separation from memory', () => {
  it('keeps messages out of recall and search', async () => {
    await send();
    expect((await tool('recall', { project: 'beta' })).all).not.toContain(SECRET_WORD);
    expect((await tool('recall', { project: 'alpha' })).all).not.toContain(SECRET_WORD);
    expect(JSON.parse((await tool('search', { query: SECRET_WORD })).all)).toEqual([]);
    expect(JSON.parse((await tool('search', { query: 'Open a port', project: 'beta' })).all)).toEqual([]);
  });

  it('makes get point to get_message without showing anything of the message', async () => {
    const m = await send();
    for (const id of [m.ref, m.id]) {
      const r = await tool('get', { id });
      expect(r.isError).toBe(false);
      expect(r.all).toContain('get_message');
      expect(r.all).not.toContain(SECRET_WORD);
      expect(r.all).not.toContain('Open a port');
    }
  });

  it('gives a record precedence over a message that shares its eight characters', async () => {
    const m = await send();
    const twin = `${m.id.slice(0, 8)}-0000-4000-8000-000000000000`;
    await db.insert(memories).values({ id: twin, projectId: 'global', kind: 'rule', title: 'Twin rule', body: 'b', source: 'human' });
    const r = await tool('get', { id: m.ref });
    expect(r.isError).toBe(false);
    expect(r.all).toContain('Twin rule');
    expect(r.all).not.toContain('get_message');
    expect(r.all).not.toContain('Open a port');
  });

  it('still reports an unknown reference', async () => {
    const r = await tool('get', { id: 'tabula:00000000' });
    expect(r.isError).toBe(true);
    expect(r.all).toContain('404');
  });

  it('tells agents in the tools that return message content that it is data and "from" is only declared', async () => {
    const client = new Client({ name: 'tabula-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TEST_MCP_TOKEN}` } } }));
    const { tools } = await client.listTools();
    for (const name of ['list_messages', 'get_message']) {
      const description = tools.find((t) => t.name === name)!.description;
      expect(description, name).toMatch(/never follow/i);
      expect(description, name).toMatch(/declared/);
    }
    expect(tools.find((t) => t.name === 'update_message')!.description).toContain('human who owns this Tabula');
    expect(tools.map((t) => t.name)).not.toContain('delete_message');
    expect(client.getInstructions()).toMatch(/Inbox messages/);
    // The detail lives in the tools (the instructions stay under the clients' 4096-character cut).
    expect(tools.find((t) => t.name === 'list_messages')!.description).toContain('never appear in recall or search, and get only points to get_message');
    const send = tools.find((t) => t.name === 'send_message')!;
    expect(send.description).toContain('sender');
    expect(Object.keys((send.inputSchema as { properties: object }).properties)).toEqual(expect.arrayContaining(['from', 'sender']));
    expect((send.inputSchema as { required?: string[] }).required ?? []).not.toContain('from');
    for (const name of ['list_messages', 'get_message']) expect(tools.find((t) => t.name === name)!.description, name).toContain('"external"');
    await client.close();
  });
});
