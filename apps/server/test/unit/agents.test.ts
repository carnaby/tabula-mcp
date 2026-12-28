import { describe, expect, it } from 'vitest';
import { agentFileTemplate, agentsOf, chooseRole, hookNote, noRoleText, roleText, rolesOn, type RoleChoice } from '../../src/domain/agents.js';

const on = { rolesEnabled: true };

describe('chooseRole', () => {
  it('is off when roles are disabled', () => {
    expect(chooseRole({ agents: ['a'], title: 'a', rolesEnabled: false })).toEqual({ kind: 'off' });
  });

  it('takes the agent named by the title, ignoring case and spaces, and lists the others', () => {
    expect(chooseRole({ agents: ['acme-agent', 'ships-3d'], title: '  Ships-3D ', ...on })).toEqual({
      kind: 'role', name: 'ships-3d', others: ['acme-agent'],
    });
  });

  it('takes the only agent without a title, also with an empty or blank title', () => {
    for (const title of [undefined, null, '', '   ']) {
      expect(chooseRole({ agents: ['acme-agent'], title, ...on })).toEqual({ kind: 'role', name: 'acme-agent', others: [] });
    }
  });

  it('asks with several agents and no title', () => {
    expect(chooseRole({ agents: ['a', 'b'], ...on })).toEqual({ kind: 'ask', agents: ['a', 'b'] });
    expect(chooseRole({ agents: ['a', 'b'], title: ' ', ...on })).toEqual({ kind: 'ask', agents: ['a', 'b'] });
  });

  it('is unknown for a title that is no agent, with the normalised name when it passes the rule', () => {
    expect(chooseRole({ agents: ['a', 'b'], title: ' New-One ', ...on })).toEqual({
      kind: 'unknown', title: 'New-One', name: 'new-one', agents: ['a', 'b'],
    });
    expect(chooseRole({ agents: ['a'], title: 'statoin-3d', ...on })).toMatchObject({ kind: 'unknown', name: 'statoin-3d' });
  });

  it('counts a title that is no valid agent name (an automatic title) as no title', () => {
    for (const title of ['Fix login bug', 'Ships 3D', 'none', 'Bad_Name', 'x'.repeat(41)]) {
      expect(chooseRole({ agents: ['a'], title, ...on })).toEqual({ kind: 'role', name: 'a', others: [] });
      expect(chooseRole({ agents: ['a', 'b'], title, ...on })).toEqual({ kind: 'ask', agents: ['a', 'b'] });
    }
  });

  it('takes an existing agent named exactly <project>-agent even when it is longer than 40 characters', () => {
    const long = `${'p'.repeat(40)}-agent`;
    expect(chooseRole({ agents: [long, 'b'], title: long, ...on })).toEqual({ kind: 'role', name: long, others: ['b'] });
  });

  it('never gives a named session the only agent when the title differs', () => {
    expect(chooseRole({ agents: ['acme-agent'], title: 'other', ...on })).toMatchObject({ kind: 'unknown', name: 'other' });
  });

  it('offers a 40-character name as a new agent', () => {
    expect(chooseRole({ agents: ['a'], title: 'x'.repeat(40), ...on })).toMatchObject({ kind: 'unknown', name: 'x'.repeat(40) });
  });
});

describe('rolesOn', () => {
  it('is false for global and for a project with roles disabled', () => {
    expect(rolesOn({ id: 'global', rolesEnabled: true })).toBe(false);
    expect(rolesOn({ id: 'acme', rolesEnabled: false })).toBe(false);
    expect(rolesOn({ id: 'acme', rolesEnabled: true })).toBe(true);
  });
});

describe('roleText', () => {
  const role: RoleChoice = { kind: 'role', name: 'ships-3d', others: ['acme-agent', 'x'] };
  const ask: RoleChoice = { kind: 'ask', agents: ['a', 'b'] };

  it('role, disk', () => {
    expect(roleText('acme', role, 'disk')).toBe(
      'Tabula: your role in project acme is ships-3d. Read docs/handoff/ships-3d.md and docs/agents/ships-3d.md now; a missing file means a new agent without experience yet. At the end of your first reply say "Role: ships-3d". At handoff write these two files and run tabula push. Other agents of this project: acme-agent, x; do not read their files.',
    );
  });

  it('role without others says none', () => {
    expect(roleText('acme', { kind: 'role', name: 'n', others: [] }, 'disk')).toContain('Other agents of this project: none; do not');
  });

  it('role, mcp', () => {
    expect(roleText('acme', role, 'mcp')).toBe(
      'Tabula: your role in project acme is ships-3d. Its state docs/handoff/ships-3d.md is in this recall when it exists (read it with read_file if it is cut off); read docs/agents/ships-3d.md with read_file now; a missing file means a new agent without experience yet. At the end of your first reply say "Role: ships-3d". At handoff save these two files (and your computer\'s environment file when it changed) with write_file. Other agents of this project: acme-agent, x; do not read their files.',
    );
  });

  it('ask, disk and mcp', () => {
    expect(roleText('acme', ask, 'disk')).toBe(
      'Tabula: project acme has the agents a, b. Before any work ask the user which role to take, or none; read no handoff until they answer. When they name an agent, read docs/handoff/<name>.md and docs/agents/<name>.md, say "Role: <name>" and use these two files at handoff. If they pick an existing agent in a question dialog instead of typing its name, tell them to run /rename <name> so the role holds after /clear. With no role, read no handoff, write none, and say "Role: none".',
    );
    expect(roleText('acme', ask, 'mcp')).toBe(
      'Tabula: project acme has the agents a, b. Before any work ask the user which role to take, or none; read no handoff until they answer. When they name an agent, call recall again with agent: "<name>" and follow its role line. With no role, read no handoff, write none, and say "Role: none".',
    );
  });

  it('unknown, disk', () => {
    expect(roleText('acme', { kind: 'unknown', title: 'New-One', name: 'new-one', agents: ['a', 'b'] }, 'disk')).toBe(
      'Tabula: this session is named "New-One", but project acme has no agent of that name (agents: a, b). Ask the user: a new agent new-one (its files docs/agents/new-one.md and docs/handoff/new-one.md are created at its first handoff), one of the existing agents, or no role. Read no handoff until they answer. If they pick an existing agent in a question dialog instead of typing its name, tell them to run /rename <name> so the role holds after /clear.',
    );
  });

  it('unknown over mcp is a programming error; off is empty', () => {
    expect(() => roleText('acme', { kind: 'unknown', title: 't', name: 't', agents: [] }, 'mcp')).toThrow(Error);
    expect(roleText('acme', { kind: 'off' }, 'disk')).toBe('');
    expect(roleText('acme', { kind: 'off' }, 'mcp')).toBe('');
  });
});

describe('noRoleText, hookNote and agentFileTemplate', () => {
  it('match the rulings', () => {
    expect(noRoleText()).toBe(
      'Tabula: no role for this session. Read no handoff and write none at handoff. At the end of your first reply say "Role: none".',
    );
    expect(hookNote('acme', ['acme-agent'])).toBe(
      "Tabula: the agent of project acme is acme-agent. Follow the \"Tabula:\" role line a hook printed (at session start or after the user's answer); without one, take the role acme-agent: read docs/handoff/acme-agent.md and docs/agents/acme-agent.md, say \"Role: acme-agent\" and use these two files at handoff.",
    );
    expect(hookNote('acme', ['a', 'b'])).toBe(
      "Tabula: project acme has the agents a, b. Follow the \"Tabula:\" role line a hook printed (at session start or after the user's answer); without one, ask the user which role to take, or none, before reading any handoff.",
    );
    expect(agentFileTemplate('ships-3d', 'acme')).toBe(
      '# Agent: ships-3d\n\n## Identity and role\nNew agent of project acme; no experience yet. The next sessions fill this file at handoff.\n',
    );
  });
});

describe('agentsOf', () => {
  const at = (d: number) => new Date(Date.UTC(2026, 10, d));
  const f = (path: string, d = 1) => ({ path, updatedAt: at(d) });

  it('falls back to the default agent', () => {
    expect(agentsOf('acme', [f('README.md')])).toEqual([{ name: 'acme-agent', isDefault: true, knowledge: false, stateUpdatedAt: null }]);
  });

  it('keeps only valid agent names and takes the state time from the handoff file', () => {
    const files = [
      f('docs/agents/ships-3d.md', 2), f('docs/agents/sub/x.md'), f('docs/agents/Bad_Name.md'), f('docs/agents/none.md'),
      f('docs/handoff/ships-3d.md', 5), f('docs/handoff/archive-2026.md', 6), f('docs/agents/notes.txt'),
    ];
    expect(agentsOf('acme', files)).toEqual([{ name: 'ships-3d', isDefault: false, knowledge: true, stateUpdatedAt: at(5) }]);
  });

  it('sorts by name; the default name may exceed 40 characters', () => {
    const project = 'p'.repeat(40);
    const long = `${project}-agent`;
    const names = agentsOf(project, [f(`docs/agents/${long}.md`), f('docs/agents/b.md'), f(`docs/agents/${'q'.repeat(41)}.md`)]).map((a) => a.name);
    expect(names).toEqual(['b', long]);
  });

  it('gives the default agent its handoff time', () => {
    expect(agentsOf('acme', [f('docs/handoff/acme-agent.md', 3)])).toEqual([
      { name: 'acme-agent', isDefault: true, knowledge: false, stateUpdatedAt: at(3) },
    ]);
  });
});
