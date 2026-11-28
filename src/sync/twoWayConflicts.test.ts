import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, relative } from 'path';

import { db } from '../db/index.js';
import { syncJobs, SyncEventType } from '../db/schema.js';
import type { Config } from '../config.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { runOneShotSync } from './engine.js';
import * as fileStateModule from './fileState.js';
import { drainQueue } from './processor.js';
import { startTwoWaySync } from './twoWay.js';

let drive: FakeDriveClient;
let source: string;
let config: Config;

beforeEach(() => {
  drive = new FakeDriveClient();
  resetDb();
  source = makeTempDir();
  config = useConfig({
    sync_dirs: [{ source_path: source, remote_root: '/R', sync_mode: 'two_way' }],
    exclude_patterns: [],
  });
});

afterEach(() => rmSync(source, { recursive: true, force: true }));

const local = (...parts: string[]) => join(source, ...parts);
const read = (...parts: string[]) => readFileSync(local(...parts), 'utf8');

async function sync(): Promise<void> {
  await runOneShotSync({ config, client: drive, dryRun: false, watch: false });
}

/** Contents of the conflict copies, by path relative to their dated folder. */
function conflictCopies(): string[] {
  const root = local('.proton-sync-conflicts');
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const name = relative(root, path).split('/').slice(1).join('/');
      return `${name}: ${readFileSync(path, 'utf8')}`;
    })
    .sort();
}

describe('two-way conflicts', () => {
  test('edited on both sides: the local version is uploaded, the remote one kept', async () => {
    drive.putFile('/R/f.txt', 'old');
    await sync();
    writeFileSync(local('f.txt'), 'local edit');
    drive.putFile('/R/f.txt', 'remote edit');

    await sync();

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit']);
    expect(drive.readFile('/R/f.txt')).toBe('local edit');
    expect(drive.trashedPaths).toEqual([]);
  });

  test('further passes neither loop nor copy the conflict again', async () => {
    drive.putFile('/R/f.txt', 'old');
    await sync();
    writeFileSync(local('f.txt'), 'local edit');
    drive.putFile('/R/f.txt', 'remote edit');
    await sync();

    await sync();
    await sync();

    expect(conflictCopies()).toEqual(['f.txt: remote edit']);
    expect(drive.readFile('/R/f.txt')).toBe('local edit');
    expect(read('f.txt')).toBe('local edit');
    // The single upload of the conflict, done: later passes queue nothing.
    const jobs = db.select().from(syncJobs).all();
    expect(jobs.map((job) => [job.eventType, job.status])).toEqual([['UPDATE', 'SYNCED']]);
  });

  test('a first pass with different files on both sides uploads the local one', async () => {
    drive.putFile('/R/f.txt', 'remote');
    writeFileSync(local('f.txt'), 'local');

    await sync();

    expect(read('f.txt')).toBe('local');
    expect(conflictCopies()).toEqual(['f.txt: remote']);
    expect(drive.readFile('/R/f.txt')).toBe('local');
  });

  test('the upload survives a restart before it runs', async () => {
    drive.putFile('/R/f.txt', 'old');
    await sync();
    writeFileSync(local('f.txt'), 'local edit');
    drive.putFile('/R/f.txt', 'remote edit');

    // Only the remote pass runs, then the program stops.
    const handle = await startTwoWaySync(drive, config, false, { subscribe: false });
    await handle.stop();
    const queued = db.select().from(syncJobs).all();
    expect(queued.map((job) => [job.eventType, job.localPath])).toEqual([
      [SyncEventType.UPDATE, local('f.txt')],
    ]);
    expect(drive.readFile('/R/f.txt')).toBe('remote edit');

    await sync();
    await drainQueue(drive, false);

    expect(drive.readFile('/R/f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit']);
  });
});

describe('two-way passes over unchanged files', () => {
  test('reuse the stored SHA1 instead of hashing the file again', async () => {
    drive.putFile('/R/f.txt', 'content');
    await sync();
    const hash = spyOn(fileStateModule, 'computeFileSha1');
    try {
      const handle = await startTwoWaySync(drive, config, false, { subscribe: false });
      await handle.stop();

      expect(hash.mock.calls.map(([path]) => path)).not.toContain(local('f.txt'));
    } finally {
      hash.mockRestore();
    }
    expect(read('f.txt')).toBe('content');
  });
});
