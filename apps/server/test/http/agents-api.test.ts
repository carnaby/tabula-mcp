import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { projects } from '../../src/db/schema.js';
import { agentFileTemplate, listAgents, noRoleText } from '../../src/domain/agents.js';
import { putFile } from '../../src/domain/files.js';
import { setSyncConfig } from '../../src/domain/sync-config.js';
import { buildApp } from '../../src/http/app.js';
import { seedProject, TEST_TOKEN, testConfig, useTestDb, useTestTokens } from '../helpers.js';

const db = useTestDb();
useTestTokens(db);
let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ config: testConfig(), db });
});
afterAll(() => app.close());
beforeEach(() => seedProject(db, 'acme'));

const auth = { authorization: `Bearer ${TEST_TOKEN}` };
const get = (url: string, headers: Record<string, string> = auth) => app.inject({ method: 'GET', url, headers });
const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: auth, payload });
const addAgent = (name: string) => putFile(db, 'acme', { path: `docs/agents/${name}.md`, content: `# ${name}`, baseSha256: null }, 'cli');
const sync = () => setSyncConfig(db, 'acme', { sync: ['docs/**'], state: ['docs/handoff/**'] });
const t = encodeURIComponent;
const seedGlobal = () => db.insert(projects).values({ id: 'global', name: 'global', description: 'g' }).onConflictDoNothing();

describe('GET /api/projects/:id/session-start', () => {
  it('requires sign-in', async () => {
    expect((await get('/api/projects/acme/session-start', {})).statusCode).toBe(401);
    expect((await get('/api/projects/acme/agents', {})).statusCode).toBe(401);
  });

  it('gives the role text of the agent a title names, with no texts', async () => {
    await addAgent('acme-agent');
    await addAgent('ships-3d');
    const r = await get(`/api/projects/acme/session-start?title=${t('Ships-3D')}`);
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.choice).toEqual({ kind: 'role', name: 'ships-3d', others: ['acme-agent'] });
    expect(b.text).toContain('your role in project acme is ships-3d');
    expect(b.text).toContain('docs/handoff/ships-3d.md');
    expect(b.texts).toBeUndefined();
    expect(b.noRole).toBeUndefined();
  });

  it('takes the only agent without a title', async () => {
    const b = (await get('/api/projects/acme/session-start')).json();
    expect(b.choice).toMatchObject({ kind: 'role', name: 'acme-agent' });
  });

  it('asks with the disk text of every agent and the no-role text; an empty title counts as none', async () => {
    await addAgent('acme-agent');
    await addAgent('ships-3d');
    for (const url of ['/api/projects/acme/session-start', '/api/projects/acme/session-start?title=']) {
      const b = (await get(url)).json();
      expect(b.choice).toEqual({ kind: 'ask', agents: ['acme-agent', 'ships-3d'] });
      expect(b.text).toContain('has the agents acme-agent, ships-3d');
      expect(Object.keys(b.texts).sort()).toEqual(['acme-agent', 'ships-3d']);
      expect(b.texts['ships-3d']).toContain('your role in project acme is ships-3d');
      expect(b.texts['ships-3d']).toContain('Read docs/handoff/ships-3d.md and docs/agents/ships-3d.md now');
      expect(b.texts['acme-agent']).toContain('Other agents of this project: ships-3d;');
      expect(b.noRole).toBe(noRoleText());
    }
  });

  it('for an unknown title maps the agents and the normalised new name to their role text', async () => {
    await addAgent('acme-agent');
    await addAgent('ships-3d');
    const b = (await get(`/api/projects/acme/session-start?title=${t('  Planes ')}`)).json();
    expect(b.choice).toEqual({ kind: 'unknown', title: 'Planes', name: 'planes', agents: ['acme-agent', 'ships-3d'] });
    expect(b.text).toContain('a new agent planes');
    expect(Object.keys(b.texts).sort()).toEqual(['acme-agent', 'planes', 'ships-3d']);
    expect(b.texts.planes).toContain('your role in project acme is planes');
    expect(b.texts.planes).toContain('Other agents of this project: acme-agent, ships-3d;');
    expect(b.noRole).toBe(noRoleText());
  });

  it('treats a title that is no valid name (an automatic title) as no title', async () => {
    await addAgent('acme-agent');
    for (const title of ['Bad_Name', 'none', 'Fix login bug']) {
      const b = (await get(`/api/projects/acme/session-start?title=${t(title)}`)).json();
      expect(b.choice).toEqual({ kind: 'role', name: 'acme-agent', others: [] });
    }
    await addAgent('ships-3d');
    const b = (await get(`/api/projects/acme/session-start?title=${t('Fix login bug')}`)).json();
    expect(b.choice).toEqual({ kind: 'ask', agents: ['acme-agent', 'ships-3d'] });
  });

  it('returns an empty text when roles are off, and for global', async () => {
    await db.update(projects).set({ rolesEnabled: false }).where(eq(projects.id, 'acme'));
    expect((await get('/api/projects/acme/session-start?title=x')).json()).toEqual({ text: '', choice: { kind: 'off' } });
    await seedGlobal();
    expect((await get('/api/projects/global/session-start')).json()).toEqual({ text: '', choice: { kind: 'off' } });
  });

  it('answers 404 for an unknown project', async () => {
    expect((await get('/api/projects/nope/session-start')).statusCode).toBe(404);
  });

  it('accepts a title of 200 characters and refuses 201', async () => {
    expect((await get(`/api/projects/acme/session-start?title=${'a'.repeat(200)}`)).statusCode).toBe(200);
    expect((await get(`/api/projects/acme/session-start?title=${'a'.repeat(201)}`)).statusCode).toBe(400);
  });
});

describe('GET /api/projects/:id/agents', () => {
  it('lists the default agent of a project without agent files', async () => {
    const b = (await get('/api/projects/acme/agents')).json();
    expect(b).toEqual({ rolesEnabled: true, agents: [{ name: 'acme-agent', knowledge: false, stateUpdatedAt: null, isDefault: true }] });
  });

  it('lists agents with the state date as an ISO string', async () => {
    await addAgent('ships-3d');
    await putFile(db, 'acme', { path: 'docs/handoff/ships-3d.md', content: 's', baseSha256: null }, 'cli');
    const b = (await get('/api/projects/acme/agents')).json();
    expect(b.agents).toHaveLength(1);
    expect(b.agents[0]).toMatchObject({ name: 'ships-3d', knowledge: true, isDefault: false });
    expect(new Date(b.agents[0].stateUpdatedAt).toISOString()).toBe(b.agents[0].stateUpdatedAt);
  });

  it('reports rolesEnabled false when switched off', async () => {
    await db.update(projects).set({ rolesEnabled: false }).where(eq(projects.id, 'acme'));
    expect((await get('/api/projects/acme/agents')).json().rolesEnabled).toBe(false);
  });

  it('gives no agents for global', async () => {
    await seedGlobal();
    expect((await get('/api/projects/global/agents')).json()).toEqual({ rolesEnabled: false, agents: [] });
  });

  it('answers 404 for an unknown project', async () => {
    expect((await get('/api/projects/nope/agents')).statusCode).toBe(404);
  });
});

describe('POST /api/projects/:id/agents', () => {
  it('creates docs/agents/<name>.md from the template', async () => {
    await sync();
    const r = await post('/api/projects/acme/agents', { name: 'ships-3d' });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ path: 'docs/agents/ships-3d.md' });
    const file = (await get(`/api/projects/acme/files/content?path=${t('docs/agents/ships-3d.md')}`)).json();
    expect(file.content).toBe(agentFileTemplate('ships-3d', 'acme'));
    expect(await listAgents(db, 'acme')).toEqual([expect.objectContaining({ name: 'ships-3d', knowledge: true })]);
  });

  it('answers 409 when the agent exists', async () => {
    await sync();
    expect((await post('/api/projects/acme/agents', { name: 'ships-3d' })).statusCode).toBe(201);
    const r = await post('/api/projects/acme/agents', { name: 'ships-3d' });
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toBe('agent "ships-3d" already exists');
  });

  it('refuses a name that breaks the rule, and the reserved "none"', async () => {
    await sync();
    const bad = await post('/api/projects/acme/agents', { name: 'Bad_Name' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toContain('"Bad_Name"');
    const none = await post('/api/projects/acme/agents', { name: 'none' });
    expect(none.statusCode).toBe(400);
    expect(none.json().message).toBe('"none" is reserved');
  });

  it('accepts the default name even when longer than 40 characters', async () => {
    const id = 'p'.repeat(40);
    await seedProject(db, id);
    await setSyncConfig(db, id, { sync: ['docs/**'], state: [] });
    const r = await post(`/api/projects/${id}/agents`, { name: `${id}-agent` });
    expect(r.statusCode).toBe(201);
  });

  it('answers 400 when the project has no sync config', async () => {
    const r = await post('/api/projects/acme/agents', { name: 'ships-3d' });
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toContain('tabula push');
  });

  it('answers 400 with the sync message when the patterns do not cover docs/agents/', async () => {
    await setSyncConfig(db, 'acme', { sync: ['notes/**'], state: [] });
    const r = await post('/api/projects/acme/agents', { name: 'ships-3d' });
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toContain('is not a synced file of project "acme"');
  });

  it('answers 400 for global and 404 for an unknown project', async () => {
    await seedGlobal();
    expect((await post('/api/projects/global/agents', { name: 'ships-3d' })).statusCode).toBe(400);
    expect((await post('/api/projects/nope/agents', { name: 'ships-3d' })).statusCode).toBe(404);
  });
});
