import { importCli } from '../cli-package.js';

/** A machine name follows the CLI's own rule, so the server accepts exactly the names `tabula login` saves. */
type CliMachines = { MACHINE_NAME: RegExp };

export const { MACHINE_NAME } = await importCli<CliMachines>();

/** The environment file of a session in the cloud: no hook runs there, so `recall` carries it. */
export const CLOUD_MACHINE_FILE = 'docs/machines/cloud.md';

/** How a session that reads its state through `recall` learns which computer it is on. */
export function cloudNote(): string {
  return `Tabula: if a SessionStart hook named this computer, that is your machine. Otherwise, in a repository clone without the tabula command you run in the cloud (Claude Code on the web): temporary environment; its environment file is ${CLOUD_MACHINE_FILE}. In claude.ai without a repository, machine files do not apply.`;
}
