/**
 * A two-way baseline must not survive a period where the mapping was not two-way: local
 * deletes made meanwhile were never meant for Drive, and resuming two-way sync must restore
 * those files, never trash them.
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

import { CONFIG_FILE, getConfig, resetConfigCache, type Config, type SyncDir } from '../config.js';
import { saveConfigRaw } from '../cli/config.js';
import { app, applyConfig } from '../dashboard/app.js';
import { db, schema } from '../db/index.js';
import { SyncEventType } from '../db/schema.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { handleFileChangeBatch, runOneShotSync } from './engine.js';
import { enqueueJob } from './queue.js';
import type { FileChange } from './watcher.js';

let drive: FakeDriveClient;
let photos: string;
let shared: string;
let config: Config;

function photosDir(): SyncDir {
  return { source_path: photos, remote_root: '/Photos', sync_mode: 'upload_add' };
}

function sharedDir(mode: SyncDir['sync_mode'], remoteRoot = '/R'): SyncDir {
  return { source_path: shared, remote_root: remoteRoot, sync_mode: mode };
}

function configure(syncDirs: SyncDir[]): void {
  config = useConfig({ sync_dirs: syncDirs, exclude_patterns: [] });
}

async function sync(): Promise<void> {
  await runOneShotSync({ config, client: drive, dryRun: false, watch: false });
}

function recoveryExists(): boolean {
  return existsSync(join(shared, '.proton-sync-recovery'));
}

function baselineRows(sourcePath: string) {
  return db
    .select()
    .from(schema.remoteSyncState)
    .all()
    .filter((row) => row.sourcePath === sourcePath);
}

beforeEach(async () => {
  drive = new FakeDriveClient();
  resetDb();
  photos = makeTempDir();
  shared = makeTempDir();
  configure([photosDir(), sharedDir('two_way')]);

  drive.putFile('/R/f.txt', 'f');
  drive.putFile('/R/d/x.txt', 'x');
  drive.putFile('/R/d/y.txt', 'y');
  await sync();
  expect(readFileSync(join(shared, 'f.txt'), 'utf-8')).toBe('f');
  expect(readFileSync(join(shared, 'd', 'x.txt'), 'utf-8')).toBe('x');
  expect(baselineRows(shared).length).toBeGreaterThan(0);
});

afterEach(() => {
  rmSync(photos, { recursive: true, force: true });
  rmSync(shared, { recursive: true, force: true });
});

describe('two_way -> upload_add -> local delete -> two_way', () => {
  test('a deleted file is restored, never trashed', async () => {
    configure([photosDir(), sharedDir('upload_add')]);
    await sync();
    rmSync(join(shared, 'f.txt'));
    await sync();

    configure([photosDir(), sharedDir('two_way')]);
    await sync();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.deletedPaths).toEqual([]);
    expect(readFileSync(join(shared, 'f.txt'), 'utf-8')).toBe('f');
    expect(drive.listPaths()).toContain('/R/f.txt');
  });

  test('a deleted folder is restored, never trashed', async () => {
    configure([photosDir(), sharedDir('upload_add')]);
    await sync();
    rmSync(join(shared, 'd'), { recursive: true });
    await sync();

    configure([photosDir(), sharedDir('two_way')]);
    await sync();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.deletedPaths).toEqual([]);
    expect(readFileSync(join(shared, 'd', 'x.txt'), 'utf-8')).toBe('x');
    expect(readFileSync(join(shared, 'd', 'y.txt'), 'utf-8')).toBe('y');
  });

  test('the add-only delete forgets the baseline of the deleted path', async () => {
    // Rows left as if no purge had run, to check the delete branch on its own.
    configure([photosDir(), sharedDir('upload_add')]);
    rmSync(join(shared, 'd'), { recursive: true });
    const deleted: FileChange = {
      name: 'd',
      size: 0,
      mtime_ms: 0,
      exists: false,
      type: 'd',
      new: false,
      watchRoot: shared,
      ino: 0,
    };

    // Past the echo guard of the download that created the folder.
    setSystemTime(new Date(Date.now() + 60_000));
    try {
      await handleFileChangeBatch([deleted], config, false);
    } finally {
      setSystemTime();
    }

    const left = baselineRows(shared).map((row) => row.localPath);
    expect(left.filter((path) => path.startsWith(join(shared, 'd')))).toEqual([]);
    expect(left).toContain(join(shared, 'f.txt'));
  });
});

describe('mapping removed, then added again as two_way', () => {
  test('a file deleted meanwhile is restored, never trashed', async () => {
    configure([photosDir()]);
    await sync();
    rmSync(join(shared, 'f.txt'));

    configure([photosDir(), sharedDir('two_way')]);
    await sync();

    expect(drive.trashedPaths).toEqual([]);
    expect(readFileSync(join(shared, 'f.txt'), 'utf-8')).toBe('f');
  });
});

describe('mode flipped twice while the program is stopped', () => {
  test('through the command line: nothing trashed, file restored', async () => {
    saveConfigRaw({ ...config, sync_dirs: [photosDir(), sharedDir('upload_add')] });
    rmSync(join(shared, 'f.txt'));
    rmSync(join(shared, 'd'), { recursive: true });
    saveConfigRaw({ ...config, sync_dirs: [photosDir(), sharedDir('two_way')] });
    resetConfigCache();
    config = getConfig();

    await sync();

    expect(drive.trashedPaths).toEqual([]);
    expect(readFileSync(join(shared, 'f.txt'), 'utf-8')).toBe('f');
    expect(readFileSync(join(shared, 'd', 'x.txt'), 'utf-8')).toBe('x');
  });

  test('through the dashboard: nothing trashed, file restored', async () => {
    // As the settings page does: each mapping carries the mode it replaces.
    const save = (syncDirs: SyncDir[]) => {
      const saved = (JSON.parse(readFileSync(CONFIG_FILE, 'utf-8')) as Config).sync_dirs;
      const posted = syncDirs.map((dir) => ({
        ...dir,
        original_sync_mode: saved.find((entry) => entry.source_path === dir.source_path)?.sync_mode,
      }));
      return app.request('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sync_dirs: posted }),
      });
    };
    applyConfig(config);
    expect((await save([photosDir(), sharedDir('upload_add')])).status).toBe(200);
    rmSync(join(shared, 'f.txt'));
    expect((await save([photosDir(), sharedDir('two_way')])).status).toBe(200);
    resetConfigCache();
    config = getConfig();

    await sync();

    expect(drive.trashedPaths).toEqual([]);
    expect(readFileSync(join(shared, 'f.txt'), 'utf-8')).toBe('f');
  });
});

describe('jobs left in the queue across upload_add -> two_way', () => {
  test('a queued DELETE trashes nothing once the baseline is gone', async () => {
    rmSync(join(shared, 'f.txt'));
    db.transaction((tx) =>
      enqueueJob(
        {
          eventType: SyncEventType.DELETE,
          localPath: join(shared, 'f.txt'),
          remotePath: '/R/f.txt',
          changeToken: null,
        },
        false,
        tx
      )
    );
    saveConfigRaw({ ...config, sync_dirs: [photosDir(), sharedDir('upload_add')] });
    saveConfigRaw({ ...config, sync_dirs: [photosDir(), sharedDir('two_way')] });
    resetConfigCache();
    config = getConfig();

    await sync();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.deletedPaths).toEqual([]);
    expect(readFileSync(join(shared, 'f.txt'), 'utf-8')).toBe('f');
  });
});

describe('remote_root changed on a two_way mapping', () => {
  test('nothing trashed, nothing moved to recovery, local files kept', async () => {
    drive.putFile('/R2/f.txt', 'f');
    writeFileSync(join(shared, 'local-only.txt'), 'mine');
    mkdirSync(join(shared, 'e'));

    configure([photosDir(), sharedDir('two_way', '/R2')]);
    await sync();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.deletedPaths).toEqual([]);
    expect(recoveryExists()).toBe(false);
    expect(readFileSync(join(shared, 'f.txt'), 'utf-8')).toBe('f');
    expect(readFileSync(join(shared, 'd', 'x.txt'), 'utf-8')).toBe('x');
    expect(readFileSync(join(shared, 'd', 'y.txt'), 'utf-8')).toBe('y');
    expect(drive.listPaths()).toContain('/R/f.txt');
    expect(baselineRows(shared).every((row) => row.remotePath.startsWith('/R2/'))).toBe(true);
  });

  test('a local delete after the change does not trash the old Drive folder', async () => {
    configure([photosDir(), sharedDir('two_way', '/R2')]);
    drive.putFile('/R2/keep.txt', 'k');
    await sync();
    rmSync(join(shared, 'f.txt'));
    await sync();

    expect(drive.trashedPaths.filter((path) => path.startsWith('/R/'))).toEqual([]);
    expect(drive.listPaths()).toContain('/R/f.txt');
  });
});
