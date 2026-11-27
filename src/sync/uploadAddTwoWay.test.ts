/**
 * Add-only and two-way mappings side by side: the two-way delete paths must never reach an
 * add-only mapping.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { eq } from 'drizzle-orm';

import type { Config, RemoteDeleteBehavior, SyncDir } from '../config.js';
import { db, schema } from '../db/index.js';
import { SyncEventType, SyncJobStatus } from '../db/schema.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { runOneShotSync } from './engine.js';
import { drainQueue } from './processor.js';
import { enqueueJob, requeueBlockedJobs } from './queue.js';
import { TWO_WAY_COLLISION_BLOCK } from './twoWay.js';

let drive: FakeDriveClient;
let photos: string;
let shared: string;
let config: Config;

function configure(
  sharedMode: SyncDir['sync_mode'],
  behavior: RemoteDeleteBehavior = 'permanent'
): Config {
  config = useConfig({
    sync_dirs: [
      { source_path: photos, remote_root: '/Photos', sync_mode: 'upload_add' },
      { source_path: shared, remote_root: '/R', sync_mode: sharedMode },
    ],
    exclude_patterns: [],
    remote_delete_behavior: behavior,
  });
  return config;
}

async function sync(): Promise<void> {
  await runOneShotSync({ config, client: drive, dryRun: false, watch: false });
}

function deleteJobs() {
  return db
    .select()
    .from(schema.syncJobs)
    .where(eq(schema.syncJobs.eventType, SyncEventType.DELETE))
    .all();
}

function queueDelete(localPath: string, remotePath: string): void {
  db.transaction((tx) =>
    enqueueJob(
      { eventType: SyncEventType.DELETE, localPath, remotePath, changeToken: null },
      false,
      tx
    )
  );
}

beforeEach(async () => {
  drive = new FakeDriveClient();
  resetDb();
  photos = makeTempDir();
  shared = makeTempDir();
  configure('two_way');

  writeFileSync(join(photos, 'a.jpg'), 'photo');
  drive.putFile('/R/f.txt', 'f');
  await sync();
  expect(drive.listPaths()).toContain('/Photos/a.jpg');
  expect(existsSync(join(shared, 'f.txt'))).toBe(true);
});

afterEach(() => {
  rmSync(photos, { recursive: true, force: true });
  rmSync(shared, { recursive: true, force: true });
});

describe('upload_add next to two_way', () => {
  test('two_way local delete trashes, upload_add local delete does not', async () => {
    rmSync(join(photos, 'a.jpg'));
    rmSync(join(shared, 'f.txt'));

    await sync();

    expect(drive.trashedPaths).toEqual(['/R/f.txt']);
    expect(drive.deletedPaths).toEqual([]);
    expect(drive.listPaths()).toContain('/Photos/a.jpg');
    expect(deleteJobs().filter((job) => job.localPath.startsWith(photos))).toEqual([]);
  });

  test('a local folder delete in upload_add deletes nothing while two_way runs', async () => {
    mkdirSync(join(photos, 'trip'));
    writeFileSync(join(photos, 'trip', 'b.jpg'), 'second');
    await sync();

    rmSync(join(photos, 'trip'), { recursive: true });
    await sync();

    expect(drive.listPaths()).toContain('/Photos/trip/b.jpg');
    expect(drive.trashedPaths).toEqual([]);
    expect(drive.deletedPaths).toEqual([]);
  });
});

describe.each(['trash', 'permanent'] as const)(
  'mode switched two_way -> upload_add (remote deletes: %s)',
  (behavior) => {
    test('a pending DELETE is discarded, not executed', async () => {
      rmSync(join(shared, 'f.txt'));
      queueDelete(join(shared, 'f.txt'), '/R/f.txt');
      configure('upload_add', behavior);

      // One-shot sync drains every pending job, including the queued DELETE.
      await sync();

      expect(drive.trashedPaths).toEqual([]);
      expect(drive.deletedPaths).toEqual([]);
      expect(drive.listPaths()).toContain('/R/f.txt');
      expect(deleteJobs().every((job) => job.status !== SyncJobStatus.PENDING)).toBe(true);
    });

    test('a requeued blocked DELETE is discarded, not executed', async () => {
      queueDelete(join(shared, 'f.txt'), '/R/f.txt');
      const [job] = deleteJobs();
      // Only non-DELETE jobs are collision-blocked in practice; the worst case is forced here.
      db.update(schema.syncJobs)
        .set({ status: SyncJobStatus.BLOCKED, lastError: `${TWO_WAY_COLLISION_BLOCK}x` })
        .where(eq(schema.syncJobs.id, job!.id))
        .run();
      rmSync(join(shared, 'f.txt'));
      configure('upload_add', behavior);

      expect(requeueBlockedJobs(shared, TWO_WAY_COLLISION_BLOCK)).toBe(1);
      await drainQueue(drive, false);

      expect(drive.trashedPaths).toEqual([]);
      expect(drive.deletedPaths).toEqual([]);
      expect(drive.listPaths()).toContain('/R/f.txt');
    });
  }
);

describe('Drive folder overlap with two_way', () => {
  test('NFC and NFD spellings of one Drive folder overlap', () => {
    const name = 'été';
    expect(() =>
      useConfig({
        sync_dirs: [
          {
            source_path: photos,
            remote_root: `/${name.normalize('NFC')}`,
            sync_mode: 'upload_add',
          },
          { source_path: shared, remote_root: `/${name.normalize('NFD')}`, sync_mode: 'two_way' },
        ],
      })
    ).toThrow('Overlapping Drive folders');
  });
});
