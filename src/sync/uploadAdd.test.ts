import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import chokidar from 'chokidar';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { eq } from 'drizzle-orm';

import { getConfig, type RemoteDeleteBehavior, type SyncDir, type SyncMode } from '../config.js';
import { db, schema } from '../db/index.js';
import { SyncEventType } from '../db/schema.js';
import { FLAGS, hasFlag } from '../flags.js';
import { findFileByName, traverseRemotePath } from '../proton/utils.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { runOneShotSync, runWatchMode } from './engine.js';
import { drainQueue } from './processor.js';
import { enqueueJob } from './queue.js';
import { closeWatcher } from './watcher.js';

let drive: FakeDriveClient;
let source: string;

function configure(
  behavior: RemoteDeleteBehavior,
  mode: SyncMode = 'upload_add',
  syncDirs: SyncDir[] = [{ source_path: source, remote_root: '/Photos', sync_mode: mode }]
): void {
  useConfig({ sync_dirs: syncDirs, remote_delete_behavior: behavior });
}

async function sync(): Promise<void> {
  await runOneShotSync({ config: getConfig(), client: drive, dryRun: false, watch: false });
}

function write(name: string, content: string, root = source): string {
  const path = join(root, name);
  writeFileSync(path, content);
  return path;
}

/** Remote node of a file, with its active revision. */
async function remoteFile(remotePath: string) {
  const parts = remotePath.split('/').filter(Boolean);
  const name = parts.pop()!;
  const root = await drive.getMyFilesRootFolder();
  const folderUid = await traverseRemotePath(drive, root.value!.uid, parts);
  return (await findFileByName(drive, folderUid!, name))!;
}

function deleteJobs() {
  return db
    .select()
    .from(schema.syncJobs)
    .where(eq(schema.syncJobs.eventType, SyncEventType.DELETE))
    .all();
}

/** Local paths still tracked, either by change token or by node mapping. */
function trackedPaths(): string[] {
  const tracked = [
    ...db.select().from(schema.fileState).all(),
    ...db.select().from(schema.nodeMapping).all(),
  ].map((row) => row.localPath);
  return [...new Set(tracked)].sort();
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

function expectNothingDeleted(): void {
  expect(drive.trashedPaths).toEqual([]);
  expect(drive.deletedPaths).toEqual([]);
}

beforeEach(() => {
  resetDb();
  drive = new FakeDriveClient();
  source = makeTempDir();
});

describe.each(['trash', 'permanent'] as const)('upload_add (remote deletes: %s)', (behavior) => {
  beforeEach(() => configure(behavior));

  test('keeps remote file after local delete', async () => {
    const path = write('a.jpg', 'photo');
    await sync();

    rmSync(path);
    await sync();

    expect(drive.listPaths()).toContain('/Photos/a.jpg');
    expectNothingDeleted();
    expect(deleteJobs()).toEqual([]);
    expect(trackedPaths()).toEqual([]);
  });

  test('keeps a whole remote folder after a local folder delete', async () => {
    mkdirSync(join(source, 'trip', 'day1'), { recursive: true });
    write('trip/a.jpg', 'first');
    write('trip/day1/b.jpg', 'second');
    await sync();

    rmSync(join(source, 'trip'), { recursive: true });
    await sync();

    expect(drive.listPaths()).toEqual([
      '/Photos',
      '/Photos/trip',
      '/Photos/trip/a.jpg',
      '/Photos/trip/day1',
      '/Photos/trip/day1/b.jpg',
    ]);
    expectNothingDeleted();
    expect(deleteJobs()).toEqual([]);
    expect(trackedPaths()).toEqual([]);
  });

  test('uploads a modification as a new revision', async () => {
    write('a.jpg', 'photo');
    await sync();
    const before = await remoteFile('/Photos/a.jpg');

    write('a.jpg', 'retouched photo');
    await sync();

    const after = await remoteFile('/Photos/a.jpg');
    expect(after.uid).toBe(before.uid);
    expect(after.activeRevision!.uid).not.toBe(before.activeRevision!.uid);
    expect(drive.readFile('/Photos/a.jpg')).toBe('retouched photo');
    expectNothingDeleted();
  });

  test('rename keeps both', async () => {
    write('a.jpg', 'photo');
    await sync();

    renameSync(join(source, 'a.jpg'), join(source, 'b.jpg'));
    await sync();

    expect(drive.listPaths()).toEqual(['/Photos', '/Photos/a.jpg', '/Photos/b.jpg']);
    expectNothingDeleted();
  });

  test('rejects queued DELETE after switching mode', async () => {
    configure(behavior, 'upload');
    drive.putFile('/Photos/a.jpg', 'photo');
    queueDelete(join(source, 'a.jpg'), '/Photos/a.jpg');
    expect(deleteJobs()).toHaveLength(1);

    configure(behavior, 'upload_add');
    await drainQueue(drive, false);

    expect(drive.listPaths()).toContain('/Photos/a.jpg');
    expectNothingDeleted();
    expect(db.select().from(schema.syncJobs).all()).toEqual([]);
    expect(db.select().from(schema.processingQueue).all()).toEqual([]);
  });

  test('prefilled destination is not re-sent', async () => {
    drive.putFile('/Photos/a.jpg', 'photo');
    const before = await remoteFile('/Photos/a.jpg');
    write('a.jpg', 'photo');

    await sync();

    const after = await remoteFile('/Photos/a.jpg');
    expect(after.uid).toBe(before.uid);
    expect(after.activeRevision!.uid).toBe(before.activeRevision!.uid);
    expect(drive.listPaths()).toEqual(['/Photos', '/Photos/a.jpg']);
  });
});

describe('mode of each mapping', () => {
  test('the same source folder cannot be mapped twice', () => {
    expect(() =>
      configure('trash', 'upload', [
        { source_path: source, remote_root: '/Mirror', sync_mode: 'upload' },
        { source_path: source, remote_root: '/Photos', sync_mode: 'upload_add' },
      ])
    ).toThrow('Overlapping sync directories are not allowed');
  });

  test('only the mirrored mapping propagates deletes', async () => {
    const mirrored = makeTempDir();
    configure('trash', 'upload', [
      { source_path: mirrored, remote_root: '/Mirror', sync_mode: 'upload' },
      { source_path: source, remote_root: '/Photos', sync_mode: 'upload_add' },
    ]);
    const mirroredPath = write('a.jpg', 'photo', mirrored);
    const keptPath = write('a.jpg', 'photo');
    await sync();

    rmSync(mirroredPath);
    rmSync(keptPath);
    await sync();

    expect(drive.trashedPaths).toEqual(['/Mirror/a.jpg']);
    expect(drive.listPaths()).toContain('/Photos/a.jpg');
  });
});

/** Replaces chokidar so that tests emit the live events themselves (no FSEvents involved). */
describe('live watcher', () => {
  type Handler = (path: string) => void;
  const handlers = new Map<string, Handler>();
  let watchSpy: { mockRestore: () => void };

  beforeEach(() => {
    handlers.clear();
    const watcher = {
      on(event: string, handler: Handler) {
        handlers.set(event, handler);
        return watcher;
      },
      close: async () => {},
    };
    watchSpy = spyOn(chokidar, 'watch').mockImplementation(
      () => watcher as unknown as ReturnType<typeof chokidar.watch>
    );
  });

  afterEach(async () => {
    await closeWatcher();
    watchSpy.mockRestore();
  });

  async function waitFor(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200 && !condition(); attempt++) await Bun.sleep(10);
    expect(condition()).toBe(true);
  }

  /** Sync a folder, then delete it and its file while the daemon is watching. */
  async function deleteWhileWatching(mode: SyncMode): Promise<void> {
    configure('trash', mode);
    mkdirSync(join(source, 'trip'));
    write('a.jpg', 'photo');
    write('trip/b.jpg', 'other photo');
    await sync();

    const running = runWatchMode({
      config: getConfig(),
      client: drive,
      dryRun: false,
      watch: true,
    });
    try {
      await waitFor(() => hasFlag(FLAGS.STARTUP_READY));

      rmSync(join(source, 'a.jpg'));
      handlers.get('unlink')!(join(source, 'a.jpg'));
      rmSync(join(source, 'trip'), { recursive: true });
      handlers.get('unlinkDir')!(join(source, 'trip'));

      await waitFor(() => trackedPaths().length === 0);
      if (mode === 'upload') await waitFor(() => drive.trashedPaths.length === 2);
      else await Bun.sleep(100);
    } finally {
      process.emit('SIGINT');
      await running;
    }
  }

  test('propagates live deletes in upload mode', async () => {
    await deleteWhileWatching('upload');

    expect([...drive.trashedPaths].sort()).toEqual(['/Photos/a.jpg', '/Photos/trip']);
  });

  test('keeps remote files and folders after live deletes in upload_add mode', async () => {
    await deleteWhileWatching('upload_add');

    expect(drive.listPaths()).toEqual([
      '/Photos',
      '/Photos/a.jpg',
      '/Photos/trip',
      '/Photos/trip/b.jpg',
    ]);
    expectNothingDeleted();
    expect(deleteJobs()).toEqual([]);
  });
});
