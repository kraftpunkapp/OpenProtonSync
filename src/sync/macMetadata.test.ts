import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join, relative } from 'path';
import { eq } from 'drizzle-orm';

import type { Config, SyncMode } from '../config.js';
import { db } from '../db/index.js';
import { fileState, nodeMapping, remoteSyncState } from '../db/schema.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { runOneShotSync } from './engine.js';
import { listTwoWayErrors } from './twoWayStatus.js';

let drive: FakeDriveClient;
let source: string;
let config: Config;

beforeEach(() => {
  drive = new FakeDriveClient();
  resetDb();
  source = makeTempDir();
  config = configure('two_way');
});

afterEach(() => rmSync(source, { recursive: true, force: true }));

function configure(mode: SyncMode): Config {
  return useConfig({
    sync_dirs: [{ source_path: source, remote_root: '/R', sync_mode: mode }],
    exclude_patterns: [],
  });
}

const local = (...parts: string[]) => join(source, ...parts);

function write(relativePath: string, content: string): void {
  const path = local(...relativePath.split('/'));
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

async function sync(): Promise<void> {
  await runOneShotSync({ config, client: drive, dryRun: false, watch: false });
}

/** Paths, relative to the recovery folder of the mapping, of the files it holds. */
function recovered(): string[] {
  const root = local('.proton-sync-recovery');
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(root, join(entry.parentPath, entry.name)).split('/').slice(1).join('/')
    )
    .sort();
}

/**
 * A file synced in both directions by a version without built-in exclusions: it is on
 * Drive, on disk and in the baseline under `name`, in folder D.
 */
async function syncedBeforeExclusion(name: string, content: string): Promise<void> {
  const uid = drive.putFile('/R/D/seed', content);
  await sync();
  await drive.renameNode(uid, name);
  const oldLocal = local('D', 'seed');
  const newLocal = local('D', name);
  renameSync(oldLocal, newLocal);
  db.update(fileState).set({ localPath: newLocal }).where(eq(fileState.localPath, oldLocal)).run();
  db.update(nodeMapping)
    .set({ localPath: newLocal, remotePath: `/R/D/${name}` })
    .where(eq(nodeMapping.localPath, oldLocal))
    .run();
  db.update(remoteSyncState)
    .set({ localPath: newLocal, remotePath: `/R/D/${name}` })
    .where(eq(remoteSyncState.localPath, oldLocal))
    .run();
}

describe('macOS metadata is never transferred', () => {
  for (const mode of ['upload', 'upload_add', 'two_way'] as const) {
    test(`local metadata is not uploaded (${mode})`, async () => {
      config = configure(mode);
      write('D/a.txt', 'a');
      write('D/.DS_Store', 'finder');
      write('D/._a.txt', 'apple double');
      write('.Spotlight-V100/store.db', 'index');
      write('.fseventsd/0001', 'events');
      write('.TemporaryItems/tmp', 'tmp');

      await sync();

      expect(drive.listPaths()).toEqual(['/R', '/R/D', '/R/D/a.txt']);
    });
  }

  test('remote metadata is not downloaded (two_way)', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    drive.putFile('/R/D/.DS_Store', 'finder');
    drive.putFile('/R/D/._a.txt', 'apple double');

    await sync();

    expect(readdirSync(local('D'))).toEqual(['a.txt']);
  });

  test('a name that only resembles metadata is synced', async () => {
    write('notes._txt', 'n');
    write('my.DS_Store.txt', 'm');

    await sync();

    expect(drive.readFile('/R/notes._txt')).toBe('n');
    expect(drive.readFile('/R/my.DS_Store.txt')).toBe('m');
  });
});

describe('metadata synced before it was excluded', () => {
  test('is left alone on both sides', async () => {
    await syncedBeforeExclusion('.DS_Store', 'finder');

    await sync();
    await sync();

    expect(drive.readFile('/R/D/.DS_Store')).toBe('finder');
    expect(readFileSync(local('D', '.DS_Store'), 'utf8')).toBe('finder');
    expect(drive.trashedPaths).toEqual([]);
    expect(recovered()).toEqual([]);
    expect(listTwoWayErrors()).toEqual([]);
  });

  test('deleted remotely, is kept locally and not recovered', async () => {
    await syncedBeforeExclusion('.DS_Store', 'finder');
    drive.removeNode('/R/D/.DS_Store');

    await sync();
    await sync();

    expect(readFileSync(local('D', '.DS_Store'), 'utf8')).toBe('finder');
    expect(recovered()).toEqual([]);
    expect(drive.listPaths()).toEqual(['/R', '/R/D']);
    expect(listTwoWayErrors()).toEqual([]);
  });

  test('deleted locally, is not trashed remotely', async () => {
    await syncedBeforeExclusion('.DS_Store', 'finder');
    rmSync(local('D', '.DS_Store'));

    await sync();
    await sync();

    expect(drive.readFile('/R/D/.DS_Store')).toBe('finder');
    expect(existsSync(local('D', '.DS_Store'))).toBe(false);
    expect(drive.trashedPaths).toEqual([]);
  });
});

describe('metadata does not block two-way folder deletes', () => {
  test('a local folder delete is propagated despite a synced .DS_Store', async () => {
    await syncedBeforeExclusion('.DS_Store', 'finder');
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    rmSync(local('D'), { recursive: true });

    await sync();

    expect(existsSync(local('D'))).toBe(false);
    expect(drive.trashedPaths).toEqual(['/R/D']);
  });

  test('a local folder delete is propagated despite a remote-only .DS_Store', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    drive.putFile('/R/D/.DS_Store', 'finder');
    drive.putFile('/R/D/.Spotlight-V100/store.db', 'index');
    rmSync(local('D'), { recursive: true });

    await sync();

    expect(existsSync(local('D'))).toBe(false);
    expect(drive.trashedPaths).toEqual(['/R/D']);
  });

  test('an AppleDouble file next to its companion does not block the delete', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    drive.putFile('/R/D/._a.txt', 'apple double');
    rmSync(local('D'), { recursive: true });

    await sync();

    expect(drive.trashedPaths).toEqual(['/R/D']);
  });

  test('an AppleDouble-like file without companion keeps the folder', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    drive.putFile('/R/D/._notes', 'maybe a user file');
    rmSync(local('D'), { recursive: true });

    await sync();

    expect(drive.readFile('/R/D/._notes')).toBe('maybe a user file');
    expect(drive.trashedPaths).toEqual(['/R/D/a.txt']);
  });

  test('a remotely deleted folder holding a Finder .DS_Store is recovered, not recreated', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    write('D/.DS_Store', 'finder');
    drive.removeNode('/R/D');

    await sync();

    expect(existsSync(local('D'))).toBe(false);
    // Files are recovered first, then the folder left with its metadata, beside them.
    expect(recovered().map((path) => path.split('/').pop())).toEqual(['.DS_Store', 'a.txt']);
    expect(drive.listPaths()).toEqual(['/R']);
  });

  test('a remotely deleted folder holding a synced .DS_Store is recovered, not recreated', async () => {
    await syncedBeforeExclusion('.DS_Store', 'finder');
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    drive.removeNode('/R/D');

    await sync();

    expect(existsSync(local('D'))).toBe(false);
    // Files are recovered first, then the folder left with its metadata, beside them.
    expect(recovered().map((path) => path.split('/').pop())).toEqual(['.DS_Store', 'a.txt']);
    expect(drive.listPaths()).toEqual(['/R']);
    expect(listTwoWayErrors()).toEqual([]);
  });
});
