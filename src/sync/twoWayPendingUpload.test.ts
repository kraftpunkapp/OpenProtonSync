import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { fileState, syncJobs, SyncEventType, SyncJobStatus } from '../db/schema.js';
import type { Config } from '../config.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { runOneShotSync } from './engine.js';
import { computeFileSha1 } from './fileState.js';
import { drainQueue } from './processor.js';
import { enqueueJob } from './queue.js';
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

/** A complete one-shot sync: remote pass, local scan, queue drained. */
async function sync(dryRun = false): Promise<void> {
  await runOneShotSync({ config, client: drive, dryRun, watch: false });
}

/** Only the remote pass, as when the queue is busy or the program stops right after it. */
async function remotePass(dryRun = false): Promise<void> {
  const handle = await startTwoWaySync(drive, config, dryRun, { subscribe: false });
  await handle.stop();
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

function jobs(): [string, string, string][] {
  return db
    .select()
    .from(syncJobs)
    .all()
    .map((job) => [job.eventType, job.status, relative(source, job.localPath)]);
}

/** A conflict on f.txt whose upload of the local version has not run yet. */
async function pendingConflict(): Promise<void> {
  drive.putFile('/R/f.txt', 'old');
  await sync();
  writeFileSync(local('f.txt'), 'local edit');
  drive.putFile('/R/f.txt', 'remote edit 1');
  await remotePass();
  expect(conflictCopies()).toEqual(['f.txt: remote edit 1']);
  expect(jobs()).toEqual([[SyncEventType.UPDATE, SyncJobStatus.PENDING, 'f.txt']]);
}

/** Queue an upload as the watcher does, its next attempt postponed (a network retry). */
function queueDelayedUpload(eventType: SyncEventType, path: string): void {
  const current = statSync(path);
  db.transaction((tx) =>
    enqueueJob(
      {
        eventType,
        localPath: path,
        remotePath: `/R/${relative(source, path)}`,
        changeToken: `${current.mtimeMs}:${current.size}`,
      },
      false,
      tx
    )
  );
  postponeJobs();
}

function postponeJobs(): void {
  db.update(syncJobs)
    .set({ retryAt: new Date(Date.now() + 60 * 60 * 1000), nRetries: 1, lastError: 'network' })
    .run();
}

function blockJobs(): void {
  db.update(syncJobs)
    .set({ status: SyncJobStatus.BLOCKED, lastError: 'failed permanently', finishedAt: new Date() })
    .run();
}

async function nodeUid(remotePath: string): Promise<string> {
  const root = await drive.getMyFilesRootFolder();
  let uid = root.value?.uid ?? '';
  for (const part of remotePath.split('/').filter(Boolean)) {
    let next = '';
    for await (const child of drive.iterateFolderChildren(uid)) {
      if (child.value?.name === part) next = child.value.uid;
    }
    uid = next;
  }
  return uid;
}

describe('two-way remote edit while the upload of a conflict is pending', () => {
  test('a pending upload: the remote edit is a new conflict, the local version kept', async () => {
    await pendingConflict();
    drive.putFile('/R/f.txt', 'remote edit 2');

    await remotePass();

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit 1', 'f.txt: remote edit 2']);
    await drainQueue(drive, false);
    expect(drive.readFile('/R/f.txt')).toBe('local edit');
    expect(read('f.txt')).toBe('local edit');
  });

  test('an upload waiting for a network retry', async () => {
    await pendingConflict();
    postponeJobs();
    drive.putFile('/R/f.txt', 'remote edit 2');

    await remotePass();

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit 1', 'f.txt: remote edit 2']);
  });

  test('a blocked upload', async () => {
    await pendingConflict();
    blockJobs();
    drive.putFile('/R/f.txt', 'remote edit 2');

    await remotePass();

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit 1', 'f.txt: remote edit 2']);
    await drainQueue(drive, false);
    expect(drive.readFile('/R/f.txt')).toBe('local edit');
  });

  test('a blocked upload purged from the queue: the local version is still kept', async () => {
    await pendingConflict();
    db.delete(syncJobs).run();
    drive.putFile('/R/f.txt', 'remote edit 2');

    await remotePass();

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit 1', 'f.txt: remote edit 2']);
    await drainQueue(drive, false);
    expect(drive.readFile('/R/f.txt')).toBe('local edit');
  });

  test('a purged upload is queued again by the next sync, after a restart', async () => {
    await pendingConflict();
    db.delete(syncJobs).run();

    await sync();

    expect(drive.readFile('/R/f.txt')).toBe('local edit');
    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit 1']);
  });

  test('passes while the upload is pending neither copy again nor queue more', async () => {
    await pendingConflict();
    blockJobs();

    await remotePass();
    await remotePass();
    await remotePass();

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit 1']);
    expect(jobs()).toEqual([[SyncEventType.UPDATE, SyncJobStatus.BLOCKED, 'f.txt']]);
  });

  test('two conflicts of the same instant keep both remote copies', async () => {
    setSystemTime(new Date('2026-01-02T03:04:05.678Z'));
    try {
      await pendingConflict();
      drive.putFile('/R/f.txt', 'remote edit 2');

      await remotePass();
    } finally {
      setSystemTime();
    }

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit 1', 'f.txt: remote edit 2']);
  });

  test('a dry run changes nothing', async () => {
    await pendingConflict();
    drive.putFile('/R/f.txt', 'remote edit 2');

    await remotePass(true);

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit 1']);
    expect(jobs()).toEqual([[SyncEventType.UPDATE, SyncJobStatus.PENDING, 'f.txt']]);
  });
});

describe('two-way remote edit while an ordinary local upload is pending', () => {
  test('a local edit waiting for a retry is never overwritten', async () => {
    drive.putFile('/R/f.txt', 'old');
    await sync();
    writeFileSync(local('f.txt'), 'local edit');
    queueDelayedUpload(SyncEventType.UPDATE, local('f.txt'));
    drive.putFile('/R/f.txt', 'remote edit');

    await remotePass();

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit']);
  });

  test('a local state recorded before the upload ran (earlier versions) is not trusted', async () => {
    drive.putFile('/R/f.txt', 'old');
    await sync();
    writeFileSync(local('f.txt'), 'local edit');
    queueDelayedUpload(SyncEventType.UPDATE, local('f.txt'));
    // Earlier versions stored the local state of a conflict before its upload.
    const current = statSync(local('f.txt'));
    db.update(fileState)
      .set({
        changeToken: `${current.mtimeMs}:${current.size}`,
        contentSha1: await computeFileSha1(local('f.txt')),
      })
      .where(eq(fileState.localPath, local('f.txt')))
      .run();
    drive.putFile('/R/f.txt', 'remote edit');

    await remotePass();

    expect(read('f.txt')).toBe('local edit');
    expect(conflictCopies()).toEqual(['f.txt: remote edit']);
  });

  test('a pending delete is not taken for a pending upload', async () => {
    drive.putFile('/R/f.txt', 'old');
    await sync();
    db.transaction((tx) =>
      enqueueJob(
        {
          eventType: SyncEventType.DELETE,
          localPath: local('f.txt'),
          remotePath: '/R/f.txt',
          changeToken: null,
        },
        false,
        tx
      )
    );
    postponeJobs();
    drive.putFile('/R/f.txt', 'remote edit');

    await remotePass();

    // The local file was never edited: the remote edit is a plain download.
    expect(read('f.txt')).toBe('remote edit');
    expect(conflictCopies()).toEqual([]);
  });

  test('a folder moved remotely while an upload under it is pending', async () => {
    drive.putFile('/R/d/f.txt', 'old');
    await sync();
    writeFileSync(local('d', 'f.txt'), 'local edit');
    queueDelayedUpload(SyncEventType.UPDATE, local('d', 'f.txt'));
    await drive.renameNode(await nodeUid('/R/d'), 'e');

    await remotePass();

    expect(existsSync(local('d', 'f.txt'))).toBe(false);
    expect(read('e', 'f.txt')).toBe('local edit');
    await drainQueue(drive, false);
    expect(drive.readFile('/R/e/f.txt')).toBe('local edit');
    expect(read('e', 'f.txt')).toBe('local edit');
    expect(drive.listPaths()).toEqual(['/R', '/R/e', '/R/e/f.txt']);
  });

  test('a local edit moved along with its file, upload pending, is uploaded', async () => {
    drive.putFile('/R/f.txt', 'old');
    await sync();
    writeFileSync(local('f.txt'), 'local edit');
    queueDelayedUpload(SyncEventType.UPDATE, local('f.txt'));
    await drive.renameNode(await nodeUid('/R/f.txt'), 'g.txt');

    await remotePass();
    await remotePass();

    expect(read('g.txt')).toBe('local edit');
    // Without waiting for a local scan: the pass itself queues the upload.
    await drainQueue(drive, false);
    expect(drive.readFile('/R/g.txt')).toBe('local edit');
    expect(read('g.txt')).toBe('local edit');
  });
});
