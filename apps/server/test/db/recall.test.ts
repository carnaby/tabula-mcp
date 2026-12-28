import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { memories, projectFiles, projects } from '../../src/db/schema.js';
import { hookNote, roleText } from '../../src/domain/agents.js';
import { buildDigest } from '../../src/domain/digest.js';
import { deleteFile, getFile, listFiles, putFile, setStatePaths } from '../../src/domain/files.js';
import { cloudNote } from '../../src/domain/machines.js';
import { createMemory, deprecateMemory } from '../../src/domain/memories.js';
import { createThought, HUMAN } from '../../src/domain/thoughts.js';
import { recall, recallDigests } from '../../src/domain/recall.js';
import { seedProject, useTestDb } from '../helpers.js';

const db = useTestDb();
const rule = (projectId: string, title: string) =>
  createMemory(db, { projectId, kind: 'rule', title, body: 'Because.', source: 'human' });
const file = (projectId: string, path: string, content: string) =>
  putFile(db, projectId, { path, content, baseSha256: null }, 'cli');
const rolesOff = (id: string) => db.update(projects).set({ rolesEnabled: false }).where(eq(projects.id, id));
/** An agent of a project: its knowledge file and its state file (a state file by flag). */
async function agent(project: string, name: string, state?: string) {
  await file(project, `docs/agents/${name}.md`, `# Agent: ${name}`);
  if (state !== undefined) await putFile(db, project, { path: `docs/handoff/${name}.md`, content: state, baseSha256: null, isState: true }, 'cli');
}

describe('recall', () => {
  it('has the global rules, the project state and the files — never project memories, thoughts or other projects', async () => {
    await seedProject(db, 'alpha');
    await seedProject(db, 'beta');
    await rule('global', 'Global rule');
    await rule('alpha', 'Alpha project memory');
    const old = await rule('global', 'Deprecated rule');
    await deprecateMemory(db, old.id, 'obsolete');
    await createThought(db, { title: 'Private thought', body: 'secret plans', pinned: true }, HUMAN);
    await file('alpha', 'docs/handoff/alpha-agent.md', 'Next: ship it');
    await file('alpha', 'docs/plan.md', 'plan');
    await file('alpha', 'docs/gone.md', 'gone');
    await deleteFile(db, 'alpha', 'docs/gone.md');
    await file('beta', 'docs/beta.md', 'beta');
    await setStatePaths(db, 'alpha', ['docs/handoff/alpha-agent.md']);

    const d = await recall(db, 'alpha', { now: new Date('2026-10-26T10:00:00Z') });
    expect(d.text).toContain('# Tabula · alpha · 2026-10-26');
    expect(d.text).toContain('Tabula: your role in project alpha is alpha-agent.');
    expect(d.text).toContain('- Global rule (#');
    expect(d.text).toMatch(/## Project state\n### docs\/handoff\/alpha-agent\.md \(\d{4}-\d{2}-\d{2}\)\nNext: ship it/);
    expect(d.text).toMatch(/^docs\/ — plan\.md \(\d{2}-\d{2}, 4 B\)$/m);
    for (const absent of ['Alpha project memory', 'Deprecated rule', 'Private thought', 'secret plans', 'beta.md', 'gone.md']) {
      expect(d.text).not.toContain(absent);
    }

    // Without state the role line is the hook note, never the role text.
    const lean = await recall(db, 'alpha', { includeState: false });
    expect(lean.text).not.toContain('Next: ship it');
    expect(lean.text).toContain(hookNote('alpha', ['alpha-agent']));
    expect(lean.text).not.toContain('your role in project');
    expect(lean.text).toMatch(/^docs\/handoff\/ — alpha-agent\.md \(\d{2}-\d{2}, 13 B, state\)$/m);
  });

  it('with roles off is the plain digest: every state file, no role line, the cloud note, the agent ignored', async () => {
    await seedProject(db, 'alpha');
    await rolesOff('alpha');
    await rule('global', 'Global rule');
    await file('alpha', 'docs/handoff/one.md', 'First handoff');
    await file('alpha', 'docs/handoff/two.md', 'Second handoff');
    await file('alpha', 'docs/plan.md', 'plan');
    await setStatePaths(db, 'alpha', ['docs/handoff/one.md', 'docs/handoff/two.md']);

    const now = new Date('2026-11-09T10:00:00Z');
    const rows = await listFiles(db, 'alpha');
    const state = await Promise.all(
      rows.filter((f) => f.isState).map(async (f) => ({ path: f.path, content: (await getFile(db, 'alpha', f.path)).content, updatedAt: f.updatedAt })),
    );
    state.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || (a.path < b.path ? -1 : 1));
    const viaDigests = (await recallDigests(db, [{ id: 'alpha', rolesEnabled: false }], now)).get('alpha')![0]!.digest;
    const expected = buildDigest({
      project: 'alpha', date: '2026-11-09', memories: await globalRows(), files: rows, state, roleNote: cloudNote(),
    });
    const d = await recall(db, 'alpha', { now });
    expect(d).toEqual(expected);
    expect(viaDigests).toEqual(expected);
    expect(d.text).toContain('First handoff');
    expect(d.text).toContain('Second handoff');
    expect(d.text.split('\n\n')[1]).toBe(cloudNote());
    expect(d.text).not.toContain('your role in project');
    expect(d.text).not.toContain(', written ');
    // An agent name changes nothing, not even for a name the project does not have.
    expect(await recall(db, 'alpha', { now, agent: 'nobody' })).toEqual(expected);
    expect((await recall(db, 'alpha', { now, includeState: false, agent: 'nobody' })).text).not.toContain('Tabula:');
  });

  it('with two agents and no agent asks for a role and carries no handoff', async () => {
    await seedProject(db, 'acme');
    await agent('acme', 'acme-agent', 'Handoff of acme-agent');
    await agent('acme', 'ships-3d', 'Handoff of ships-3d');

    const d = await recall(db, 'acme');
    expect(d.text).toContain(roleText('acme', { kind: 'ask', agents: ['acme-agent', 'ships-3d'] }, 'mcp'));
    expect(d.text).not.toContain('Handoff of acme-agent');
    expect(d.text).not.toContain('Handoff of ships-3d');
    expect(d.text).not.toContain('## Project state');
    // The role line comes right after the header.
    expect(d.text.split('\n\n').slice(0, 2)).toEqual([expect.stringMatching(/^# Tabula · acme · /), expect.stringMatching(/^Tabula: project acme has the agents/)]);

    // Without state the same call gets the hook note, not the ask text.
    const lean = await recall(db, 'acme', { includeState: false });
    expect(lean.text).toContain(hookNote('acme', ['acme-agent', 'ships-3d']));
    expect(lean.text).not.toContain('call recall again');
    expect(lean.text).not.toContain('## Project state');
  });

  it('with an agent returns only its state and its role line; the name is trimmed and case-insensitive', async () => {
    await seedProject(db, 'acme');
    await agent('acme', 'acme-agent', 'Handoff of acme-agent');
    await agent('acme', 'ships-3d', 'Handoff of ships-3d');

    for (const given of ['ships-3d', '  Ships-3D ']) {
      const d = await recall(db, 'acme', { agent: given });
      expect(d.text).toContain(roleText('acme', { kind: 'role', name: 'ships-3d', others: ['acme-agent'] }, 'mcp'));
      expect(d.text).toMatch(/## Project state\n### docs\/handoff\/ships-3d\.md/);
      expect(d.text).toContain('Handoff of ships-3d');
      expect(d.text).not.toContain('Handoff of acme-agent');
    }
    // An agent without a handoff yet has a role line and no state.
    await agent('acme', 'newcomer');
    const fresh = await recall(db, 'acme', { agent: 'newcomer' });
    expect(fresh.text).toContain('your role in project acme is newcomer.');
    expect(fresh.text).not.toContain('## Project state');
    // include_state: false never returns state, whatever the agent.
    const lean = await recall(db, 'acme', { agent: 'ships-3d', includeState: false });
    expect(lean.text).not.toContain('Handoff of ships-3d');
    // ...but it carries the agent's own role line (the disk flavour), not the generic hook note.
    expect(lean.text).toContain(roleText('acme', { kind: 'role', name: 'ships-3d', others: ['acme-agent', 'newcomer'] }, 'disk'));
    expect(lean.text).not.toContain(hookNote('acme', ['acme-agent', 'newcomer', 'ships-3d']));
  });

  it('does not include a handoff file of the agent that is not state-flagged', async () => {
    await seedProject(db, 'acme');
    await agent('acme', 'ships-3d');
    await file('acme', 'docs/handoff/ships-3d.md', 'Unflagged handoff');
    const d = await recall(db, 'acme', { agent: 'ships-3d' });
    expect(d.text).toContain('your role in project acme is ships-3d.');
    expect(d.text).not.toContain('Unflagged handoff');
    expect(d.text).not.toContain('## Project state');
  });

  it('with one agent behaves as if it was given', async () => {
    await seedProject(db, 'acme');
    await agent('acme', 'ships-3d', 'Only handoff');
    await putFile(db, 'acme', { path: 'docs/handoff/stray.md', content: 'Stray handoff', baseSha256: null, isState: true }, 'cli');
    const d = await recall(db, 'acme');
    expect(d.text).toContain('your role in project acme is ships-3d. ');
    expect(d.text).toContain('Only handoff');
    expect(d.text).not.toContain('Stray handoff');
    expect(d).toEqual(await recall(db, 'acme', { agent: 'ships-3d' }));
  });

  it('refuses an agent the project does not have, naming the agents', async () => {
    await seedProject(db, 'acme');
    await agent('acme', 'ships-3d');
    await expect(recall(db, 'acme', { agent: 'Nobody' })).rejects.toMatchObject({
      code: 'bad_request', message: 'project acme has no agent "nobody"; its agents: ships-3d',
    });
    await expect(recall(db, 'acme', { agent: 'nobody', includeState: false })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('counts the role line in the budget and never trims it', async () => {
    await seedProject(db, 'acme');
    await agent('acme', 'ships-3d', 'x'.repeat(40_000));
    await agent('acme', 'acme-agent', 'y');
    const d = await recall(db, 'acme', { agent: 'ships-3d' });
    const note = roleText('acme', { kind: 'role', name: 'ships-3d', others: ['acme-agent'] }, 'mcp');
    expect(d.text).toContain(note);
    expect(d.trimmed).toContain('state-truncated');
    expect(d.tokens).toBeLessThanOrEqual(3000);
    expect(d.tokens).toBeGreaterThan(buildDigest({ project: 'acme', date: '2026-11-28', memories: [], files: [] }).tokens);
  });

  it('builds the same digest for many projects at once as recall() does for each', async () => {
    await seedProject(db, 'alpha');
    await seedProject(db, 'beta');
    await seedProject(db, 'gamma');
    await rolesOff('gamma');
    await rule('global', 'Global rule');
    await file('alpha', 'docs/handoff/alpha-agent.md', 'Next: ship it');
    await file('alpha', 'docs/plan.md', 'plan');
    await file('alpha', 'docs/gone.md', 'gone');
    await deleteFile(db, 'alpha', 'docs/gone.md');
    await setStatePaths(db, 'alpha', ['docs/handoff/alpha-agent.md']);
    await file('beta', 'docs/beta.md', 'beta');
    await agent('beta', 'ships-3d', 'Beta ships');
    await agent('beta', 'acme-agent', 'Beta acme');
    await file('gamma', 'docs/handoff/one.md', 'Gamma one');
    await setStatePaths(db, 'gamma', ['docs/handoff/one.md']);
    for (const p of ['alpha', 'beta', 'gamma']) await file(p, 'docs/machines/cloud.md', `Cloud of ${p}`);

    const now = new Date('2026-11-09T10:00:00Z');
    const all = await recallDigests(
      db,
      [{ id: 'alpha', rolesEnabled: true }, { id: 'beta', rolesEnabled: true }, { id: 'gamma', rolesEnabled: false }, { id: 'global', rolesEnabled: true }],
      now,
    );
    expect(all.get('alpha')).toEqual([{ agent: 'alpha-agent', digest: await recall(db, 'alpha', { agent: 'alpha-agent', now }) }]);
    expect(all.get('beta')!.map((e) => e.agent)).toEqual(['acme-agent', 'ships-3d']);
    for (const e of all.get('beta')!) expect(e.digest).toEqual(await recall(db, 'beta', { agent: e.agent!, includeState: true, now }));
    expect(all.get('beta')![1]!.digest.text).toContain('Beta ships');
    expect(all.get('beta')![1]!.digest.text).not.toContain('Beta acme');
    // Roles off and global: one entry, no agent, the plain digest.
    expect(all.get('gamma')).toEqual([{ agent: null, digest: await recall(db, 'gamma', { now }) }]);
    expect(all.get('gamma')![0]!.digest.text).toContain('Gamma one');
    expect(all.get('global')).toEqual([{ agent: null, digest: await recall(db, 'global', { now }) }]);
    expect(all.get('alpha')![0]!.digest.text).not.toContain('gone.md');
    for (const id of ['alpha', 'beta', 'gamma']) expect(all.get(id)![0]!.digest.text).toContain(`Cloud of ${id}`);
    expect(all.get('alpha')![0]!.digest.text).toContain('docs/handoff/alpha-agent.md is version 1, written ');
  });

  it('never gives the global project a role', async () => {
    const d = await recall(db, 'global', { agent: 'whoever' });
    expect(d.text).not.toMatch(/^Tabula: /m);
  });

  it('tells a session without a hook about the cloud only with state, right after the role line', async () => {
    expect(cloudNote()).toBe(
      'Tabula: if a SessionStart hook named this computer, that is your machine. Otherwise, in a repository clone without the tabula command you run in the cloud (Claude Code on the web): temporary environment; its environment file is docs/machines/cloud.md. In claude.ai without a repository, machine files do not apply.',
    );
    await seedProject(db, 'acme');
    await agent('acme', 'ships-3d', 'Handoff');
    await file('acme', 'docs/handoff/ships-3d.md.bak', 'other');
    await db.update(projectFiles).set({ version: 7, updatedBy: 'claude-code', updatedAt: new Date('2026-11-09T08:05:59Z') })
      .where(eq(projectFiles.path, 'docs/handoff/ships-3d.md'));

    const d = await recall(db, 'acme');
    const note = roleText('acme', { kind: 'role', name: 'ships-3d', others: [] }, 'mcp');
    const origin = 'Tabula: docs/handoff/ships-3d.md is version 7, written 2026-11-09 08:05 UTC by claude-code.';
    expect(d.text.split('\n\n')[1]).toBe(`${note}\n${origin}\n${cloudNote()}`);

    const lean = await recall(db, 'acme', { includeState: false });
    expect(lean.text).not.toContain(cloudNote());
    expect(lean.text).not.toContain(origin);
  });

  it('names no origin for a role without a live handoff, nor before a role is chosen', async () => {
    await seedProject(db, 'acme');
    await agent('acme', 'ships-3d', 'Deleted handoff');
    await agent('acme', 'acme-agent', 'Handoff');
    await deleteFile(db, 'acme', 'docs/handoff/ships-3d.md');
    for (const d of [await recall(db, 'acme', { agent: 'ships-3d' }), await recall(db, 'acme')]) {
      expect(d.text).not.toContain(', written ');
      expect(d.text).toContain(cloudNote());
    }
  });

  it('puts the cloud environment file after the state of the role, though it is no state file', async () => {
    await seedProject(db, 'acme');
    await agent('acme', 'ships-3d', 'Role handoff');
    await agent('acme', 'acme-agent', 'Other handoff');
    await file('acme', 'docs/machines/cloud.md', 'Cloud environment');
    await file('acme', 'docs/machines/desk.md', 'Desk environment');

    const d = await recall(db, 'acme', { agent: 'ships-3d' });
    expect(d.text).toMatch(/## Project state\n### docs\/handoff\/ships-3d\.md \([\d-]+\)\nRole handoff\n\n### docs\/machines\/cloud\.md \([\d-]+\)\nCloud environment\n/);
    expect(d.text).not.toContain('Desk environment');
    expect(d.text).not.toContain('Other handoff');
    // Before a role is chosen there is no handoff, but the environment is the same for every role.
    const ask = await recall(db, 'acme');
    expect(ask.text).toContain('Cloud environment');
    expect(ask.text).not.toContain('Role handoff');
    expect((await recall(db, 'acme', { includeState: false })).text).not.toContain('Cloud environment');

    await deleteFile(db, 'acme', 'docs/machines/cloud.md');
    expect((await recall(db, 'acme', { agent: 'ships-3d' })).text).not.toContain('Cloud environment');
  });

  it('with roles off puts the cloud environment file after every state file, once even when it is state-flagged', async () => {
    await seedProject(db, 'alpha');
    await rolesOff('alpha');
    await file('alpha', 'docs/machines/cloud.md', 'Cloud environment');
    await file('alpha', 'docs/handoff/one.md', 'First handoff');
    await setStatePaths(db, 'alpha', ['docs/handoff/one.md', 'docs/machines/cloud.md']);
    // Newer than the handoff and a state file: it still comes last.
    await db.update(projectFiles).set({ updatedAt: new Date(Date.now() + 60_000) }).where(eq(projectFiles.path, 'docs/machines/cloud.md'));

    const { text } = await recall(db, 'alpha');
    expect(text.indexOf('First handoff')).toBeGreaterThan(-1);
    expect(text.indexOf('Cloud environment')).toBeGreaterThan(text.indexOf('First handoff'));
    expect(text.split('### docs/machines/cloud.md')).toHaveLength(2);
  });

  it('does not cut a long handoff for the cloud environment file, beyond the room for its pointer', async () => {
    await seedProject(db, 'acme');
    await agent('acme', 'ships-3d', 'a line of state\n'.repeat(2000));
    const kept = (text: string) => text.split('a line of state').length - 1;
    // Another computer's file with a name as long, so that both digests list the same amount of files.
    await file('acme', 'docs/machines/box-1.md', 'a cloud line\n'.repeat(1000));
    const without = await recall(db, 'acme');
    await deleteFile(db, 'acme', 'docs/machines/box-1.md');
    await file('acme', 'docs/machines/cloud.md', 'a cloud line\n'.repeat(1000));
    const d = await recall(db, 'acme');
    const pointer = '### docs/machines/cloud.md (2026-11-09)\n[omitted to fit the budget — read_file("docs/machines/cloud.md")]';
    expect(d.text).toContain('read_file("docs/machines/cloud.md")');
    expect(d.text).toContain('read_file("docs/handoff/ships-3d.md") for the rest');
    expect((kept(without.text) - kept(d.text)) * 'a line of state\n'.length).toBeLessThanOrEqual(pointer.length + 'a line of state\n'.length);
    expect(d.tokens).toBeLessThanOrEqual(3000);
  });

  it('fails for an unknown project', async () => {
    await expect(recall(db, 'nope')).rejects.toMatchObject({ code: 'not_found' });
  });
});

/** The active global memories as the digest builder takes them. */
async function globalRows() {
  return db.select({ id: memories.id, kind: memories.kind, title: memories.title, body: memories.body, updatedAt: memories.updatedAt }).from(memories).where(eq(memories.projectId, 'global'));
}
