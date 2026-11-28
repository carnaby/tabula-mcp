import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { apiWriterLabel } from '../auth/authenticate.js';
import type { Db } from '../db/client.js';
import {
  agentFileTemplate, AGENTS_DIR, agentsOf, chooseRole, isAgentName, noRoleText, roleText, rolesOn, type RoleChoice,
} from '../domain/agents.js';
import { badRequest, conflict } from '../domain/errors.js';
import { getFile, listFiles } from '../domain/files.js';
import { requireProject } from '../domain/projects.js';
import { writeSyncedFile } from '../domain/sync-config.js';
import { parse } from './parse.js';

const idParams = z.object({ id: z.string() });
const MAX_TITLE = 200;

export const agentRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  // The SessionStart hook asks here what a session of this title should do; the CLI has no agent list of its own.
  app.get('/projects/:id/session-start', async (req) => {
    const { id } = parse(idParams, req.params);
    const { title } = parse(z.object({ title: z.string().max(MAX_TITLE).optional() }), req.query);
    const project = await requireProject(db, id);
    const on = rolesOn(project);
    const agents = on ? agentsOf(id, await listFiles(db, id)) : [];
    const choice = chooseRole({ agents: agents.map((a) => a.name), title, rolesEnabled: on });
    const text = roleText(id, choice, 'disk');
    if (choice.kind !== 'ask' && choice.kind !== 'unknown') return { text, choice };
    // Role texts the hook can print once the user has answered, from the files on disk.
    const names = choice.agents;
    const wanted = choice.kind === 'unknown' && choice.name !== null ? [...names, choice.name] : names;
    const texts: Record<string, string> = {};
    for (const name of wanted) {
      const role: RoleChoice = { kind: 'role', name, others: names.filter((n) => n !== name) };
      texts[name] = roleText(id, role, 'disk');
    }
    return { text, choice, texts, noRole: noRoleText() };
  });

  app.get('/projects/:id/agents', async (req) => {
    const { id } = parse(idParams, req.params);
    const project = await requireProject(db, id);
    if (!rolesOn(project)) return { rolesEnabled: false, agents: [] };
    return { rolesEnabled: true, agents: agentsOf(id, await listFiles(db, id)) };
  });

  app.post('/projects/:id/agents', async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { name } = parse(z.object({ name: z.string() }), req.body);
    const project = await requireProject(db, id);
    if (id === 'global') throw badRequest('the global project has no agents');
    if (name === 'none') throw badRequest('"none" is reserved');
    if (!isAgentName(id, name)) {
      throw badRequest(`agent name "${name}" is invalid: use lowercase letters, digits and dashes (max 40), or exactly "${id}-agent"`);
    }
    const path = `${AGENTS_DIR}${name}.md`;
    const existing = await getFile(db, id, path).catch(() => null);
    if (existing && existing.deletedAt === null) throw conflict(`agent "${name}" already exists`);
    await writeSyncedFile(db, id, { path, content: agentFileTemplate(name, project.id), baseSha256: null }, apiWriterLabel(req));
    return reply.code(201).send({ path });
  });
};
