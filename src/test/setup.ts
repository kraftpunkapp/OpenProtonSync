/**
 * Preloaded by `bun test` (see bunfig.toml): redirects configuration and state to
 * temporary directories and replaces the system keychain. The application resolves its
 * directories when `config` and `db` are first imported, so this module must not import any
 * application code.
 */

import { mock } from 'bun:test';
import { mkdtempSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { keytarModule, memoryKeytar } from './memoryKeytar.js';

function tempHome(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

// Bun keeps an inherited NODE_ENV; the guards in paths.ts and keychain.ts rely on this value.
process.env.NODE_ENV = 'test';
mock.module('keytar', () => keytarModule(memoryKeytar));
process.env.XDG_CONFIG_HOME = tempHome('ops-test-config-');
process.env.XDG_STATE_HOME = tempHome('ops-test-state-');
// Under sudo the application would resolve another user's directories.
delete process.env.SUDO_USER;
