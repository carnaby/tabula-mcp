import { importCli } from '../cli-package.js';

/** A machine name follows the CLI's own rule, so the server accepts exactly the names `tabula login` saves. */
type CliMachines = { MACHINE_NAME: RegExp };

export const { MACHINE_NAME } = await importCli<CliMachines>();
