import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  type AgentContext, agentDeprecate, agentFindThoughts, agentGet, agentListFiles, agentListProjects,
  agentDeleteFile, agentReadFile, agentRecall, agentRemember, agentSaveThought, agentSearch, agentUpdateThought, agentWriteFile,
  agentCreateReport, agentEditTranscript, agentGetFrame, agentGetReport, agentGetDocument, agentGetTranscript, agentListReports, agentNameSpeakers, agentUpdateReport, agentViewAttachment, type AgentImage,
  type AgentBlock, type AgentFileRead,
} from '../agent/operations.js';
import { agentGetMessage, agentListMessages, agentSendMessage, agentUpdateMessage } from '../agent/messages.js';
import { REPORT_STATUSES } from '../domain/reports.js';
import { badRequest, DomainError, isNulRefusal, loggableError, NUL_REFUSED } from '../domain/errors.js';
import { MESSAGE_STATUSES, MESSAGE_TYPES, UPDATE_STATUSES, WAITING_ON } from '../domain/messages.js';
import { createProject } from '../domain/projects.js';
import { MEMORY_KINDS, normalizeModel, validateProjectSlug } from '../domain/validation.js';
import { SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS as D } from './descriptions.js';
import { claudeMdSection, tabulaJson } from './snippet.js';

/** Returned by setup_project: the first push uploads everything "sync" matches, so look before it does. */
const SETUP_NEXT_STEP =
  'Save tabula_json as .tabula.json in the repository root, then run `tabula status` before the first `tabula push` and check the files it lists; narrow "sync" if it would upload more than the untracked files meant for Tabula.';

const idParam = z.string().describe('A reference "tabula:xxxxxxxx", a full uuid, or the short #xxxx id shown in recall. Pass a tabula: reference as given, with its prefix.');
const projectParam = z.string().describe('Project slug from the "Memory (Tabula)" section, e.g. "acme".');
const kindParam = z.enum(MEMORY_KINDS);

const modelParam = z
  .string()
  .min(1)
  .describe('Required. The exact identifier of the model generating this call, e.g. "claude-opus-5-5"; "unknown" if you do not know it. Stored with what you write, as stated by you.');
/** get_frame mostly reads; a frame it saves keeps the model when given. */
const optionalModelParam = z
  .string()
  .optional()
  .describe('The exact identifier of the model generating this call, e.g. "claude-opus-5-5"; optional here: stored only when a frame is saved.');

/** Logger is optional only for places where the server is built without a request (e.g. tests). */
export type McpLogger = { error(obj: unknown): void; warn(obj: unknown): void };
export type McpContext = AgentContext & { log?: McpLogger };

/** Like runTool, for tools that answer with an image (and a line of JSON about it). */
async function runImageTool(log: McpLogger | undefined, fn: () => Promise<AgentImage>) {
  try {
    const r = await fn();
    return {
      content: [
        { type: 'image' as const, data: r.image.toString('base64'), mimeType: r.mime },
        { type: 'text' as const, text: r.text },
      ],
    };
  } catch (e) {
    return runTool(log, () => Promise.reject(e));
  }
}

/** get answers in separate blocks: the headline first, then JSON, a file's text or an image. */
async function runBlocks(log: McpLogger | undefined, fn: () => Promise<AgentBlock[]>) {
  try {
    const blocks = await fn();
    return {
      content: blocks.map((b) =>
        b.type === 'text'
          ? { type: 'text' as const, text: b.text }
          : { type: 'image' as const, data: b.image.toString('base64'), mimeType: b.mime },
      ),
    };
  } catch (e) {
    return runTool(log, () => Promise.reject(e));
  }
}

/** read_file answers in separate text blocks, so the file's text is never mixed with the header or the footer. */
async function runFileRead(log: McpLogger | undefined, fn: () => Promise<AgentFileRead>) {
  try {
    const r = await fn();
    const blocks = [r.header, r.text, r.footer].filter((t): t is string => t !== undefined);
    return { content: blocks.map((text) => ({ type: 'text' as const, text })) };
  } catch (e) {
    return runTool(log, () => Promise.reject(e));
  }
}

async function runTool(log: McpLogger | undefined, fn: () => Promise<unknown>) {
  try {
    const result = await fn();
    const text = typeof result === 'string' ? result : JSON.stringify(result);
    return { content: [{ type: 'text' as const, text }] };
  } catch (e) {
    if (e instanceof DomainError) {
      if (e.cause) log?.error({ err: loggableError(e.cause), msg: e.message });
      return { content: [{ type: 'text' as const, text: `${e.status}: ${e.message}` }], isError: true };
    }
    if (isNulRefusal(e)) {
      log?.warn({ err: loggableError(e), msg: NUL_REFUSED });
      return { content: [{ type: 'text' as const, text: `400: ${NUL_REFUSED}` }], isError: true };
    }
    log?.error(loggableError(e));
    return { content: [{ type: 'text' as const, text: '500: internal error in Tabula; retry later' }], isError: true };
  }
}

/**
 * Array elements plus object members one tools/call may carry (GHSA-46jr-4wx8-v453: without a cap, validating a
 * huge argument list can exhaust memory). Real calls carry a few tags at most.
 */
const MAX_TOOL_INPUT_ELEMENTS = 10_000;

export function buildMcpServer(ctx: McpContext): McpServer {
  const server = new McpServer(
    { name: 'tabula', version: '0.1.0' },
    { instructions: SERVER_INSTRUCTIONS, maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS },
  );
  const run = (fn: () => Promise<unknown>) => runTool(ctx.log, fn);
  /** One write: the model the agent named, normalized; a missing one is stored as "unknown" (spec §5). */
  const writing = (model: string | undefined): McpContext => ({ ...ctx, model: normalizeModel(model) });

  server.registerTool('list_projects', { description: D.list_projects, inputSchema: z.object({}) }, () =>
    run(() => agentListProjects(ctx)),
  );

  server.registerTool(
    'recall',
    {
      description: D.recall,
      inputSchema: z.object({
        project: projectParam,
        include_state: z.boolean().default(true).describe('Include the content of the project state files. Pass false only when the `tabula` command restored them to disk (Claude Code on a computer with the repository).'),
        agent: z.string().optional().describe('The agent role to take when the project has agent roles (its recall tells you which; case does not matter). Only the state of that agent is returned. Ignored when the project has no roles.'),
      }),
    },
    ({ project, include_state, agent }) => run(() => agentRecall(ctx, project, include_state, agent)),
  );

  server.registerTool(
    'search',
    {
      description: D.search,
      inputSchema: z.object({
        query: z.string().min(1).describe('Words to look for (prefix match, diacritics ignored); supports "quoted phrases", OR and -exclusion.'),
        project: projectParam.optional().describe('Search this project\'s files (global rules are always included). Omit to search the files of every project.'),
        kind: kindParam.optional().describe('Only global memories of this kind (excludes files).'),
        include_deprecated: z.boolean().default(false),
        limit: z.number().int().min(1).max(50).default(10),
      }),
    },
    (a) =>
      run(() =>
        agentSearch(ctx, { query: a.query, project: a.project, kind: a.kind, includeDeprecated: a.include_deprecated, limit: a.limit }),
      ),
  );

  server.registerTool('get', { description: D.get, inputSchema: z.object({ id: idParam }) }, ({ id }) =>
    runBlocks(ctx.log, () => agentGet(ctx, id)),
  );

  server.registerTool(
    'remember',
    {
      description: D.remember,
      inputSchema: z.object({
        project: z.string().describe('Must be "global": Tabula keeps only global rules.'),
        kind: kindParam.describe('rule = how to do things; decision = what was chosen and why; fact = state of the world not in code; gotcha = a trap already hit.'),
        title: z.string().describe('One line, max 120 characters.'),
        body: z.string().describe('The why and the context in 1–5 sentences, max 2000 characters.'),
        tags: z.array(z.string()).optional().describe('Free lowercase tags.'),
        supersedes_id: idParam.optional().describe('Id of the rule this one replaces; it will be deprecated.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentRemember(writing(a.model), a)),
  );

  server.registerTool(
    'deprecate',
    {
      description: D.deprecate,
      inputSchema: z.object({ id: idParam, reason: z.string().describe('Why the rule is no longer valid.'), model: modelParam }),
    },
    (a) => run(() => agentDeprecate(writing(a.model), a)),
  );

  server.registerTool(
    'setup_project',
    {
      description: D.setup_project,
      inputSchema: z.object({
        id: z.string().describe('Project slug = project folder name in lowercase (letters, digits, dashes, max 40).'),
        name: z.string().optional().describe('Display name; defaults to the slug.'),
        description: z.string().optional().describe('One sentence about the project.'),
        model: modelParam,
      }),
    },
    (a) =>
      run(async () => {
        const id = validateProjectSlug(a.id);
        if (id === 'global') {
          throw badRequest('"global" is not a project to onboard; it holds rules shared by every project. Use the project folder name as the slug.');
        }
        const existing = (await agentListProjects(ctx)).find((p) => p.id === id);
        const result = { claude_md_section: claudeMdSection(id), tabula_json: tabulaJson(id), next_step: SETUP_NEXT_STEP };
        if (existing) return { created: false, project: existing, ...result };
        const project = await createProject(ctx.db, { id, name: a.name ?? id, description: a.description });
        return { created: true, project, ...result };
      }),
  );

  server.registerTool('list_files', { description: D.list_files, inputSchema: z.object({ project: projectParam }) }, ({ project }) =>
    run(() => agentListFiles(ctx, project)),
  );

  server.registerTool(
    'read_file',
    {
      description: D.read_file,
      inputSchema: z.object({
        project: projectParam,
        path: z.string().describe('Path relative to the repository root, exactly as list_files shows it.'),
        offset: z.number().int().min(0).default(0).describe('Character offset for long files; the previous reply names it.'),
        version: z.number().int().min(1).optional().describe('An earlier version to read instead of the current one.'),
        history: z.boolean().optional().describe('true = list the versions instead of the text; not together with version.'),
      }),
    },
    (a) => runFileRead(ctx.log, () => agentReadFile(ctx, a)),
  );

  const sha256Param = z.string().regex(/^[0-9a-f]{64}$/, 'a lowercase hex sha256 (64 characters)');

  server.registerTool(
    'write_file',
    {
      description: D.write_file,
      inputSchema: z.object({
        project: projectParam,
        path: z.string().describe('Path relative to the repository root, e.g. "docs/superpowers/specs/2026-11-02-topic.md"; must match the project\'s sync patterns.'),
        content: z.string().describe('The whole new text of the file (UTF-8, at most 1 MiB).'),
        base_sha256: sha256Param.optional().describe('The sha256 from the read_file header of the version you changed. Required when the file exists; omit for a new file.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentWriteFile(writing(a.model), a)),
  );

  server.registerTool(
    'delete_file',
    {
      description: D.delete_file,
      inputSchema: z.object({
        project: projectParam,
        path: z.string().describe('Path exactly as list_files shows it.'),
        base_sha256: sha256Param.describe('The sha256 of the current version, from list_files or the read_file header.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentDeleteFile(writing(a.model), a)),
  );

  const tagsParam = z.array(z.string()).optional().describe('Free lowercase tags, e.g. topic words.');

  server.registerTool(
    'save_thought',
    {
      description: D.save_thought,
      inputSchema: z.object({
        title: z.string().describe('Specific one-line title, max 200 characters.'),
        body: z.string().describe('Markdown, max 50 000 characters.'),
        tags: tagsParam,
        slug: z.string().optional().describe('Only when the user asks for one: the playbook name, e.g. "move-project"; tabula:move-project then opens this thought.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentSaveThought(writing(a.model), a)),
  );

  server.registerTool(
    'update_thought',
    {
      description: D.update_thought,
      inputSchema: z.object({
        id: idParam,
        title: z.string().optional(),
        body: z.string().optional().describe('Replaces the whole body.'),
        append: z.string().optional().describe('Markdown added at the end after a blank line.'),
        tags: z.array(z.string()).optional().describe('Replaces all tags.'),
        archived: z.boolean().optional().describe('true moves the thought to the archive, false brings it back. Needs no expected_version and keeps the version.'),
        slug: z.string().nullable().optional().describe('Sets or changes the playbook name; null removes it. Needs no expected_version and keeps the version.'),
        expected_version: z.number().int().positive().optional().describe('The version you read (from get or find_thoughts). Required with body or title; optional with append only.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentUpdateThought(writing(a.model), a)),
  );

  server.registerTool(
    'find_thoughts',
    {
      description: D.find_thoughts,
      inputSchema: z.object({
        query: z.string().optional().describe('Words to look for (prefix match). Omit for the newest thoughts.'),
        tag: z.string().optional(),
        playbooks: z.boolean().optional().describe('true: only playbooks (thoughts with a slug), ordered by slug. Only when the user asks for their playbooks.'),
        limit: z.number().int().min(1).max(50).default(10),
        offset: z.number().int().min(0).default(0).describe('How many to skip, for the next page (e.g. 50 after a full page of 50).'),
      }),
    },
    (a) => run(() => agentFindThoughts(ctx, a)),
  );

  const reportId = z.string().describe('Report: its reference (tabula:xxxxxxxx), a full uuid or the short #xxxx id.');
  const attachmentId = z.string().describe('Attachment: its reference (tabula:xxxxxxxx) from get_report, a full uuid or its first 8+ characters.');

  server.registerTool(
    'list_reports',
    {
      description: D.list_reports,
      inputSchema: z.object({
        project: z.string().optional().describe('Project slug; "none" for the reports without a project; omit for every project.'),
        status: z.enum([...REPORT_STATUSES, 'open', 'all']).default('open').describe('"open" = new and triaged.'),
        query: z.string().optional().describe('Words to look for (prefix match).'),
        limit: z.number().int().min(1).max(50).default(20),
      }),
    },
    (a) => run(() => agentListReports(ctx, a)),
  );

  server.registerTool('get_report', { description: D.get_report, inputSchema: z.object({ id: reportId }) }, ({ id }) =>
    run(() => agentGetReport(ctx, id)),
  );

  server.registerTool(
    'create_report',
    {
      description: D.create_report,
      inputSchema: z.object({
        project: z.string().optional().describe('Project slug as list_projects shows it; leave it out when the user names no project.'),
        title: z.string().optional().describe('One line, max 200 characters; for a bug, what is broken. Without it: the first line of the description, or the date and time.'),
        description: z.string().optional().describe('Markdown: what happened, steps to reproduce, expected result; or what the recording is about.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentCreateReport(writing(a.model), a)),
  );

  server.registerTool(
    'update_report',
    {
      description: D.update_report,
      inputSchema: z.object({
        id: reportId,
        triage: z.string().optional().describe('Replaces the whole triage (Markdown).'),
        append_triage: z.string().optional().describe('Markdown added at the end of the triage.'),
        status: z.enum(REPORT_STATUSES).optional(),
        title: z.string().optional(),
        expected_version: z.number().int().positive().optional().describe('The version from get_report. Required with triage, title or status "done".'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentUpdateReport(writing(a.model), a)),
  );

  server.registerTool('view_attachment', { description: D.view_attachment, inputSchema: z.object({ id: attachmentId }) }, ({ id }) =>
    runImageTool(ctx.log, () => agentViewAttachment(ctx, id)),
  );

  server.registerTool(
    'get_frame',
    {
      description: D.get_frame,
      inputSchema: z.object({
        video_id: attachmentId,
        at: z.union([z.string(), z.number()]).describe('"2:41", "1:02:03" or seconds (161.5).'),
        model: optionalModelParam,
      }),
    },
    (a) => runImageTool(ctx.log, () => agentGetFrame(writing(a.model), a)),
  );

  server.registerTool(
    'get_transcript',
    {
      description: D.get_transcript,
      inputSchema: z.object({
        attachment_id: attachmentId,
        offset: z.number().int().min(0).default(0).describe("Character offset; the previous reply's last line names it."),
      }),
    },
    (a) => run(() => agentGetTranscript(ctx, a)),
  );

  server.registerTool(
    'get_document',
    {
      description: D.get_document,
      inputSchema: z.object({
        attachment_id: attachmentId,
        offset: z.number().int().min(0).default(0).describe("Character offset; the previous reply's last line names it."),
      }),
    },
    (a) => run(() => agentGetDocument(ctx, a)),
  );

  server.registerTool(
    'name_speakers',
    {
      description: D.name_speakers,
      inputSchema: z.object({
        attachment_id: attachmentId,
        names: z.record(z.string(), z.string()).describe('Speaker → name, e.g. {"S2": "Tomáš"}; only the speakers whose names you know.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentNameSpeakers(writing(a.model), a)),
  );

  server.registerTool(
    'edit_transcript',
    {
      description: D.edit_transcript,
      inputSchema: z.object({
        attachment_id: attachmentId,
        // The limit of 50 is checked by Tabula, so the agent gets its message instead of a schema error.
        edits: z
          .array(
            z.object({
              at: z.string().describe('When the line starts, as the transcript shows it: "0:12" or "1:02:03".'),
              from: z.string().optional().describe('Exact text in that line; its first occurrence is replaced.'),
              to: z.string().optional().describe('The text that replaces from.'),
              speaker: z.string().optional().describe('Another speaker for the line, e.g. "S2".'),
            }),
          )
          .describe('1 to 50 corrections.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentEditTranscript(writing(a.model), a)),
  );

  const messageId = z.string().describe('Message: its reference (tabula:xxxxxxxx) or full uuid.');

  server.registerTool(
    'send_message',
    {
      description: D.send_message,
      inputSchema: z.object({
        to: z.string().describe('Slug of the project that receives the message.'),
        from: z.string().optional().describe('Slug of your own project. Leave it out only when you work outside any Tabula project, and pass sender instead.'),
        sender: z
          .string()
          .optional()
          .describe('Only when you work outside any Tabula project (then leave out from): who you are, e.g. "claude.ai chat"; max 80 characters. Shown with the name of your app connection.'),
        type: z.enum(MESSAGE_TYPES).describe('"request": you ask for something. "report": you say what you did.'),
        title: z.string().describe('One sentence, max 200 characters.'),
        body: z.string().describe('Markdown, max 50 000 characters.'),
        related_to: messageId.optional().describe('The message this one follows up: its reference or uuid.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentSendMessage(writing(a.model), a)),
  );

  server.registerTool(
    'list_messages',
    {
      description: D.list_messages,
      inputSchema: z.object({
        project: projectParam,
        box: z.enum(['received', 'sent']).default('received'),
        status: z.enum([...MESSAGE_STATUSES, 'open', 'archive', 'all']).default('open'),
        limit: z.number().int().min(1).max(50).default(20),
      }),
    },
    (a) => runBlocks(ctx.log, () => agentListMessages(ctx, a)),
  );

  server.registerTool('get_message', { description: D.get_message, inputSchema: z.object({ id: messageId }) }, ({ id }) =>
    runBlocks(ctx.log, () => agentGetMessage(ctx, id)),
  );

  server.registerTool(
    'update_message',
    {
      description: D.update_message,
      inputSchema: z.object({
        id: messageId,
        as_project: z.string().describe('Your project; it must be the recipient of the message.'),
        expected_version: z.number().int().positive().describe('The version you read with get_message or list_messages.'),
        reply: z.string().optional().describe('Markdown, max 20 000 characters. Required for status rejected.'),
        status: z.enum(UPDATE_STATUSES).optional(),
        waiting_on: z.enum(WAITING_ON).optional().describe('Required with status waiting: who the message waits for. "author" is the human who owns this Tabula, "sender" is the project that sent the message.'),
        model: modelParam,
      }),
    },
    (a) => run(() => agentUpdateMessage(writing(a.model), a)),
  );

  return server;
}
