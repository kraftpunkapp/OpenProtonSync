import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'os';
import { join } from 'path';

import { makeTempDir } from './harness.js';

const PATHS_MODULE = join(import.meta.dir, '..', 'paths.ts');
// Does not exist and cannot be created: nothing is touched even if the guard is missing.
const OUTSIDE = '/nonexistent-ops-test';

/** Resolve an application directory in a fresh process, without the test preload. */
function resolveDir(name: 'getStateDir' | 'getConfigDir', env: Record<string, string>) {
  const home = makeTempDir();
  const script = `const paths = await import(${JSON.stringify(PATHS_MODULE)});
console.log(paths.${name}());`;
  const result = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: home,
    env: { HOME: home, TMPDIR: tmpdir(), NODE_ENV: 'test', ...env },
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString(),
  };
}

describe.skipIf(process.platform === 'win32')('directory resolution under tests', () => {
  for (const [name, variable] of [
    ['getStateDir', 'XDG_STATE_HOME'],
    ['getConfigDir', 'XDG_CONFIG_HOME'],
  ] as const) {
    test(`${name} refuses a directory outside the temporary directory`, () => {
      const result = resolveDir(name, { [variable]: OUTSIDE });
      expect(result.stderr).toContain('Refusing');
      expect(result.exitCode).not.toBe(0);
    });

    test(`${name} refuses the default directory of a non-temporary home`, () => {
      const result = resolveDir(name, { HOME: OUTSIDE });
      expect(result.stderr).toContain('Refusing');
      expect(result.exitCode).not.toBe(0);
    });

    test(`${name} accepts a temporary directory`, () => {
      const parent = makeTempDir();
      const result = resolveDir(name, { [variable]: parent });
      expect(result.stdout).toBe(join(parent, 'openprotonsync'));
    });

    test(`${name} is unrestricted outside tests`, () => {
      const result = resolveDir(name, { [variable]: OUTSIDE, NODE_ENV: 'production' });
      expect(result.stdout).toBe(join(OUTSIDE, 'openprotonsync'));
    });
  }
});
