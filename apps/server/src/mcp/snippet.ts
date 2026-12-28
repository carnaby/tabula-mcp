/** Single source of the CLAUDE.md sections (agent role + Tabula protocol); templates/claude-md-snippet.md must stay identical (see test). */
export function claudeMdSection(slug: string): string {
  return `## Handoff state (read at session start)
Your role and its two files (\`docs/agents/<role>.md\`, \`docs/handoff/<role>.md\`) come from Tabula at session start: the SessionStart hook names them, or \`recall\` for \`${slug}\` does when there is no hook (claude.ai, Claude Code on the web). With no file in docs/agents/ the role is \`${slug}-agent\`.

## Memory (Tabula)
Tabula keeps this project's files that are not in git (handoff state, private specs and plans) and the global rules that apply to every project. This project's Tabula project is \`${slug}\`; \`.tabula.json\` says which untracked files are synced.
- At session start call \`recall\` for \`${slug}\` and follow the global rules. With the files on disk (the SessionStart hook ran \`tabula pull\`) pass \`include_state: false\`.
- Without the \`tabula\` command (Claude Code on the web, claude.ai): read synced files with \`read_file\` and save every new or changed one (spec, plan, \`progress.md\`, handoff state) with \`write_file\`.
- At handoff run \`tabula push\` after writing the state file.
- Never write project memories. Add a global rule only when the user explicitly asks.
`;
}

/**
 * The .tabula.json that setup_project and the Setup tab suggest. It names the project: without "project" the CLI uses
 * the folder name, which is wrong in a clone or a git worktree whose folder is called something else.
 */
export const tabulaJson = (slug: string): string => `{
  "project": ${JSON.stringify(slug)},
  "sync": ["docs/**", ".superpowers/sdd/*/progress.md"],
  "state": ["docs/handoff/*.md"]
}
`;
