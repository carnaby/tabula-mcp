import { describe, expect, it } from 'vitest';
import { MACHINE_NAME } from '../../src/domain/machines.js';

type CliMachines = { MACHINE_NAME: RegExp };
// A non-literal specifier keeps TypeScript from looking for type declarations of the plain .mjs file.
const cli = (await import(new URL('../../../cli/tabula.mjs', import.meta.url).href)) as CliMachines;

describe('machine names', () => {
  it('follow one rule on the server and in the CLI', () => {
    expect(MACHINE_NAME.source).toBe(cli.MACHINE_NAME.source);
    expect(MACHINE_NAME.flags).toBe(cli.MACHINE_NAME.flags);
  });
});
