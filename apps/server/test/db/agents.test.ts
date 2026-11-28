import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projects } from '../../src/db/schema.js';
import { listAgents } from '../../src/domain/agents.js';
import { deleteFile, getFile, putFile } from '../../src/domain/files.js';
import { listProjects, requireProject, updateProject } from '../../src/domain/projects.js';
import { buildApp } from '../../src/http/app.js';
import { signedInCookie } from '../oauth-flow.js';
import { seedProject, TEST_PUBLIC_URL, TEST_TOKEN, testConfig, useTestDb, useTestTokens } from '../helpers.js';

const db = useTestDb();
useTestTokens(db);
const put = (project: string, path: string) => putFile(db, project, { path, content: 'x', baseSha256: null }, 'cli');

describe('listAgents', () => {
  it('returns the default agent for a project without docs/agents/', async () => {
    await seedProject(db, 'acme');
    expect(await listAgents(db, 'acme')).toEqual([{ name: 'acme-agent', isDefault: true, knowledge: false, stateUpdatedAt: null }]);
  });

  it('lists live agent files only, with the time of the handoff file', async () => {
    await seedProject(db, 'acme');
    for (const p of [
      'docs/agents/ships-3d.md', 'docs/agents/sub/x.md', 'docs/agents/Bad_Name.md', 'docs/agents/old.md',
      'docs/handoff/ships-3d.md', 'docs/handoff/archive-2026.md',
    ]) await put('acme', p);
    await deleteFile(db, 'acme', 'docs/agents/old.md');
    const handoff = await getFile(db, 'acme', 'docs/handoff/ships-3d.md');
    expect(await listAgents(db, 'acme')).toEqual([
      { name: 'ships-3d', isDefault: false, knowledge: true, stateUpdatedAt: handoff.updatedAt },
    ]);
  });
});

describe('roles flag', () => {
  it('defaults to on, persists through updateProject and shows in listProjects', async () => {
    await seedProject(db, 'acme');
    expect((await requireProject(db, 'acme')).rolesEnabled).toBe(true);
    expect((await listProjects(db)).find((p) => p.id === 'acme')).toMatchObject({ roles_enabled: true });
    await updateProject(db, 'acme', { rolesEnabled: false });
    expect((await requireProject(db, 'acme')).rolesEnabled).toBe(false);
    expect((await listProjects(db)).find((p) => p.id === 'acme')).toMatchObject({ roles_enabled: false });
  });
});

describe('PATCH /api/projects/:id with rolesEnabled', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ config: testConfig(), db });
  });
  afterAll(() => app.close());

  it('needs the web session; a token gets 403', async () => {
    await seedProject(db, 'acme');
    const bearer = await app.inject({
      method: 'PATCH', url: '/api/projects/acme', headers: { authorization: `Bearer ${TEST_TOKEN}` }, payload: { rolesEnabled: false },
    });
    expect(bearer.statusCode).toBe(403);
    expect(bearer.json().message).toBe('only the web UI can switch roles');
    expect((await requireProject(db, 'acme')).rolesEnabled).toBe(true);

    const ui = { cookie: await signedInCookie(db), origin: TEST_PUBLIC_URL };
    const ok = await app.inject({ method: 'PATCH', url: '/api/projects/acme', headers: ui, payload: { rolesEnabled: false } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ id: 'acme', rolesEnabled: false });
    const [row] = await db.select().from(projects).where(eq(projects.id, 'acme'));
    expect(row!.rolesEnabled).toBe(false);
  });

  it('lets a token patch other fields', async () => {
    await seedProject(db, 'acme');
    const res = await app.inject({
      method: 'PATCH', url: '/api/projects/acme', headers: { authorization: `Bearer ${TEST_TOKEN}` }, payload: { description: 'd' },
    });
    expect(res.statusCode).toBe(200);
  });
});
