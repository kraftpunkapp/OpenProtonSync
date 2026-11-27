/**
 * Helpers for tests running against a temporary configuration and database.
 */

import { mkdtempSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { is } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';

import {
  CONFIG_DIR,
  CONFIG_FILE,
  defaultConfig,
  ensureConfigDir,
  getConfig,
  resetConfigCache,
  type Config,
} from '../config.js';
import { db, schema, STATE_DIR } from '../db/index.js';

/** Refuse to modify anything if the application points outside the temporary directory. */
function assertTemporary(directory: string): void {
  if (!realpathSync(directory).startsWith(`${realpathSync(tmpdir())}${sep}`)) {
    throw new Error(
      `Refusing to modify non-temporary directory ${directory}: run "bun test" from the repo root`
    );
  }
}

/** Create a new temporary directory and return its resolved path. */
export function makeTempDir(prefix = 'ops-test-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** Write the test configuration (completed by the defaults) and load it. */
export function useConfig(partial: Partial<Config>): Config {
  ensureConfigDir();
  assertTemporary(CONFIG_DIR);
  writeFileSync(CONFIG_FILE, JSON.stringify({ ...defaultConfig, ...partial }, null, 2));
  resetConfigCache();
  return getConfig();
}

/** Delete every row of every table declared in the schema. */
export function resetDb(): void {
  assertTemporary(STATE_DIR);
  for (const table of Object.values(schema)) {
    if (is(table, SQLiteTable)) db.delete(table).run();
  }
}
