import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { fileState, nodeMapping, SyncEventType, syncJobs, SyncJobStatus } from '../db/schema.js';
import type { Config } from '../config.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { handleFileChangeBatch, runOneShotSync } from './engine.js';
import { getStoredEventId } from './eventCursor.js';
import { deleteChangeTokensUnderPath, storeFileState } from './fileState.js';
import { deleteNodeMappingsUnderPath, setNodeMapping } from './nodes.js';
import { drainQueue } from './processor.js';
import { enqueueJob } from './queue.js';
import { startTwoWaySync, type TwoWayHandle } from './twoWay.js';
import { listTwoWayErrors } from './twoWayStatus.js';
import type { FileChange } from './watcher.js';

/** Longer than the two-way debounce, so a scheduled reconciliation has run. */
const SETTLE_MS = 1_900;

/** How the temporary volume, where the tests run, compares names. */
function probeVolume(): { caseInsensitive: boolean; normalizationInsensitive: boolean } {
  const probe = makeTempDir('ops-volume-probe-');
  try {
    writeFileSync(join(probe, 'Probé'.normalize('NFC')), '');
    return {
      caseInsensitive: existsSync(join(probe, 'probé'.normalize('NFC'))),
      normalizationInsensitive: existsSync(join(probe, 'Probé'.normalize('NFD'))),
    };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const volume = probeVolume();
if (!volume.caseInsensitive) {
  console.warn('Skipping case collision tests: the temporary volume is case-sensitive');
}
if (!volume.normalizationInsensitive) {
  console.warn('Skipping NFC/NFD collision tests: the volume distinguishes normalizations');
}

let drive: FakeDriveClient;
let source: string;
let config: Config;
let handles: TwoWayHandle[];

beforeEach(() => {
  drive = new FakeDriveClient();
  resetDb();
  source = makeTempDir();
  handles = [];
  config = useConfig({
    sync_dirs: [{ source_path: source, remote_root: '/R', sync_mode: 'two_way' }],
    exclude_patterns: [],
  });
});

afterEach(async () => {
  await Promise.all(handles.map((handle) => handle.stop()));
  rmSync(source, { recursive: true, force: true });
});

const local = (...parts: string[]) => join(source, ...parts);
const read = (...parts: string[]) => readFileSync(local(...parts), 'utf8');
const names = (...parts: string[]) =>
  readdirSync(local(...parts))
    .filter((name) => !name.startsWith('.proton-sync-'))
    .sort();

async function sync(): Promise<void> {
  await runOneShotSync({ config, client: drive, dryRun: false, watch: false });
}

async function settle(): Promise<void> {
  await sync();
  await sync();
  await drainQueue(drive, false);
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

function errorMessage(): string {
  return listTwoWayErrors().find((error) => error.sourcePath === source)?.message ?? '';
}

describe('exact state cleanup under a path', () => {
  test('neither case nor LIKE wildcards reach other paths', () => {
    db.transaction((tx) => {
      for (const path of ['/s/D/x', '/s/d/x', '/s/aXb/c', '/s/a_b/c']) {
        storeFileState(path, '1:1', null, false, tx);
        setNodeMapping(path, `/R${path.slice(2)}`, `uid-${path}`, 'parent', false, false, tx);
      }
    });

    db.transaction((tx) => {
      deleteChangeTokensUnderPath('/s/D', tx);
      deleteNodeMappingsUnderPath('/s/D', '/R/D', tx);
      deleteChangeTokensUnderPath('/s/a_b', tx);
      deleteNodeMappingsUnderPath('/s/a_b', '/R/a_b', tx);
    });

    const left = (table: typeof fileState | typeof nodeMapping) =>
      db
        .select({ path: table.localPath })
        .from(table)
        .all()
        .map((row) => row.path)
        .sort();
    expect(left(fileState)).toEqual(['/s/aXb/c', '/s/d/x']);
    expect(left(nodeMapping)).toEqual(['/s/aXb/c', '/s/d/x']);
  });
});

describe.skipIf(!volume.caseInsensitive)('watcher events of a case-only rename', () => {
  test('the unlink of the old spelling neither deletes nor re-uploads', async () => {
    drive.putFile('/R/D/x.txt', 'x');
    drive.putFile('/R/D/sub/y.txt', 'y');
    await sync();
    await drive.renameNode(await nodeUid('/R/D'), 'd');
    const handle = await startTwoWaySync(drive, config, false, { subscribe: false });
    await handle.stop();
    expect(names()).toEqual(['d']);

    // As the watcher reports the rename: unlink of the old spelling, add of the new one.
    const change = (name: string, exists: boolean, type: 'f' | 'd'): FileChange => {
      const stats = exists ? statSync(local(name)) : null;
      return {
        name,
        size: stats?.size ?? 0,
        mtime_ms: stats?.mtimeMs ?? 0,
        exists,
        type,
        new: exists,
        watchRoot: source,
        ino: stats?.ino ?? 0,
      };
    };
    // Watcher events arrive after the echo guard of the earlier downloads has expired.
    setSystemTime(new Date(Date.now() + 60_000));
    try {
      await handleFileChangeBatch(
        [
          change('D/x.txt', false, 'f'),
          change('D/sub/y.txt', false, 'f'),
          change('D/sub', false, 'd'),
          change('D', false, 'd'),
          change('d', true, 'd'),
          change('d/x.txt', true, 'f'),
          change('d/sub', true, 'd'),
          change('d/sub/y.txt', true, 'f'),
        ],
        config,
        false
      );
    } finally {
      setSystemTime();
    }

    expect(db.select().from(syncJobs).all()).toEqual([]);
    const token = (path: string) =>
      db.select().from(fileState).where(eq(fileState.localPath, path)).get();
    expect(token(local('d', 'x.txt'))).toBeDefined();
    expect(token(local('d', 'sub', 'y.txt'))).toBeDefined();

    drive.putFile('/R/d/x.txt', 'remote newer');
    await settle();

    expect(read('d', 'x.txt')).toBe('remote newer');
    expect(drive.readFile('/R/d/x.txt')).toBe('remote newer');
    expect(drive.trashedPaths).toEqual([]);
  });
});

describe.skipIf(!volume.caseInsensitive)('remote siblings colliding by case', () => {
  test('both present at the first sync: neither is synced, the rest is', async () => {
    drive.putFile('/R/Photo.JPG', 'A');
    drive.putFile('/R/photo.jpg', 'B');
    drive.putFile('/R/other.txt', 'o');

    await settle();

    expect(names()).toEqual(['other.txt']);
    expect(errorMessage()).toContain('Photo.JPG');
    expect(errorMessage()).toContain('photo.jpg');
    expect(drive.readFile('/R/Photo.JPG')).toBe('A');
    expect(drive.readFile('/R/photo.jpg')).toBe('B');
    expect(drive.trashedPaths).toEqual([]);
  });

  test('a sibling added later leaves the local file alone', async () => {
    drive.putFile('/R/Photo.JPG', 'A');
    await sync();
    drive.putFile('/R/photo.jpg', 'B');

    await settle();

    expect(names()).toEqual(['Photo.JPG']);
    expect(read('Photo.JPG')).toBe('A');
    expect(drive.readFile('/R/Photo.JPG')).toBe('A');
    expect(drive.readFile('/R/photo.jpg')).toBe('B');
    expect(errorMessage()).toContain('photo.jpg');
    expect(existsSync(local('.proton-sync-recovery'))).toBe(false);
    expect(existsSync(local('.proton-sync-conflicts'))).toBe(false);
  });

  test('a local delete trashes neither sibling', async () => {
    drive.putFile('/R/Photo.JPG', 'A');
    await sync();
    drive.putFile('/R/photo.jpg', 'B');
    await sync();
    rmSync(local('Photo.JPG'));

    await settle();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.readFile('/R/Photo.JPG')).toBe('A');
    expect(drive.readFile('/R/photo.jpg')).toBe('B');
    expect(names()).toEqual([]);
  });

  test('a local edit is uploaded into neither sibling', async () => {
    drive.putFile('/R/Photo.JPG', 'A');
    await sync();
    drive.putFile('/R/photo.jpg', 'B');
    await sync();
    writeFileSync(local('Photo.JPG'), 'local edit');

    // Past the echo guard of the earlier downloads, so that an upload would happen.
    setSystemTime(new Date(Date.now() + 60_000));
    try {
      await settle();
    } finally {
      setSystemTime();
    }

    expect(read('Photo.JPG')).toBe('local edit');
    expect(drive.readFile('/R/Photo.JPG')).toBe('A');
    expect(drive.readFile('/R/photo.jpg')).toBe('B');
  });

  test('colliding folders are left alone', async () => {
    drive.putFile('/R/D/x.txt', 'x');
    await sync();
    drive.putFile('/R/d/y.txt', 'y');
    drive.putFile('/R/D/new.txt', 'new');

    await settle();

    expect(names()).toEqual(['D']);
    expect(names('D')).toEqual(['x.txt']);
    expect(errorMessage()).toContain('/R/d');
    expect(drive.trashedPaths).toEqual([]);

    rmSync(local('D'), { recursive: true });
    await settle();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.listPaths()).toEqual([
      '/R',
      '/R/D',
      '/R/D/new.txt',
      '/R/D/x.txt',
      '/R/d',
      '/R/d/y.txt',
    ]);
  });

  test('syncing resumes once the collision is gone', async () => {
    drive.putFile('/R/Photo.JPG', 'A');
    drive.putFile('/R/photo.jpg', 'B');
    await settle();
    expect(errorMessage()).not.toBe('');

    drive.removeNode('/R/photo.jpg');
    await settle();

    expect(errorMessage()).toBe('');
    expect(read('Photo.JPG')).toBe('A');
  });

  test('the event cursor does not move past a mapping with collisions', async () => {
    drive.putFile('/R/Photo.JPG', 'A');
    drive.putFile('/R/photo.jpg', 'B');
    handles.push(await startTwoWaySync(drive, config, false));

    await drive.emitEvent({
      type: 'node_created',
      nodeUid: 'some-node',
      treeEventScopeId: drive.treeEventScopeId,
      eventId: 'e1',
    });
    await Bun.sleep(SETTLE_MS);

    expect(errorMessage()).not.toBe('');
    expect(getStoredEventId(drive.treeEventScopeId)).toBeNull();
  });
});

/** One two-way pass, as the watch mode runs it, without the local scan of a one-shot sync. */
async function pass(): Promise<void> {
  const handle = await startTwoWaySync(drive, config, false, { subscribe: false });
  await handle.stop();
}

/** Report local changes as the watcher does, past the echo guard of earlier downloads. */
async function watcherReports(...changes: Array<[string, boolean, 'f' | 'd']>): Promise<void> {
  const batch = changes.map(([name, exists, type]): FileChange => {
    const stats = exists ? statSync(local(name)) : null;
    return {
      name,
      size: stats?.size ?? 0,
      mtime_ms: stats?.mtimeMs ?? 0,
      exists,
      type,
      new: exists,
      watchRoot: source,
      ino: stats?.ino ?? 0,
    };
  });
  await handleFileChangeBatch(batch, config, false);
}

const blockedJobs = () =>
  db.select().from(syncJobs).where(eq(syncJobs.status, SyncJobStatus.BLOCKED)).all();

describe.skipIf(!volume.caseInsensitive)('uploads blocked by a collision', () => {
  test('a blocked local edit is uploaded once the collision is resolved, at runtime', async () => {
    drive.putFile('/R/a.txt', 'A');
    drive.putFile('/R/other.txt', 'o');
    await sync();
    drive.putFile('/R/A.txt', 'B');
    await sync();
    writeFileSync(local('a.txt'), 'local edit');
    // A job blocked for another reason must stay blocked.
    db.transaction((tx) => {
      enqueueJob(
        {
          eventType: SyncEventType.UPDATE,
          localPath: local('other.txt'),
          remotePath: '/R/other.txt',
          changeToken: null,
        },
        false,
        tx
      );
      tx.update(syncJobs)
        .set({ status: SyncJobStatus.BLOCKED, lastError: 'Quota exceeded' })
        .where(eq(syncJobs.localPath, local('other.txt')))
        .run();
    });

    setSystemTime(new Date(Date.now() + 60_000));
    try {
      await watcherReports(['a.txt', true, 'f']);
      await drainQueue(drive, false);
      expect(blockedJobs().map((job) => job.localPath)).toContain(local('a.txt'));
      expect(drive.readFile('/R/a.txt')).toBe('A');

      // Resolved on the web; no restart and no new local event.
      drive.removeNode('/R/A.txt');
      await pass();
      await drainQueue(drive, false);
    } finally {
      setSystemTime();
    }

    expect(errorMessage()).toBe('');
    expect(drive.readFile('/R/a.txt')).toBe('local edit');
    expect(blockedJobs().map((job) => [job.localPath, job.lastError])).toEqual([
      [local('other.txt'), 'Quota exceeded'],
    ]);
    expect(drive.trashedPaths).toEqual([]);
  });

  test('a blocked job of a mapping that still collides stays blocked', async () => {
    drive.putFile('/R/a.txt', 'A');
    await sync();
    drive.putFile('/R/A.txt', 'B');
    await sync();
    writeFileSync(local('a.txt'), 'local edit');

    setSystemTime(new Date(Date.now() + 60_000));
    try {
      await watcherReports(['a.txt', true, 'f']);
      await drainQueue(drive, false);
      await pass();
      expect(blockedJobs().map((job) => job.localPath)).toEqual([local('a.txt')]);
    } finally {
      setSystemTime();
    }
    expect(drive.readFile('/R/a.txt')).toBe('A');
    expect(drive.readFile('/R/A.txt')).toBe('B');
  });
});

describe.skipIf(!volume.caseInsensitive)('local case-only renames', () => {
  test('a renamed folder creates no remote sibling, and recovers', async () => {
    drive.putFile('/R/Docs/x.txt', 'x');
    drive.putFile('/R/Docs/sub/y.txt', 'y');
    await sync();
    renameSync(local('Docs'), local('docs'));
    writeFileSync(local('docs', 'x.txt'), 'edited under the new spelling');

    setSystemTime(new Date(Date.now() + 60_000));
    try {
      await watcherReports(
        ['Docs/x.txt', false, 'f'],
        ['Docs/sub/y.txt', false, 'f'],
        ['Docs/sub', false, 'd'],
        ['Docs', false, 'd'],
        ['docs', true, 'd'],
        ['docs/x.txt', true, 'f'],
        ['docs/sub', true, 'd'],
        ['docs/sub/y.txt', true, 'f']
      );
      await drainQueue(drive, false);

      expect(drive.listPaths()).toEqual([
        '/R',
        '/R/Docs',
        '/R/Docs/sub',
        '/R/Docs/sub/y.txt',
        '/R/Docs/x.txt',
      ]);
      const errors = blockedJobs().map((job) => job.lastError ?? '');
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some((error) => error.includes('/R/docs') && error.includes('/R/Docs'))).toBe(
        true
      );

      // The next pass restores the remote spelling; the blocked jobs then recover.
      await pass();
      await drainQueue(drive, false);
    } finally {
      setSystemTime();
    }

    expect(names()).toEqual(['Docs']);
    expect(drive.listPaths()).toEqual([
      '/R',
      '/R/Docs',
      '/R/Docs/sub',
      '/R/Docs/sub/y.txt',
      '/R/Docs/x.txt',
    ]);
    expect(drive.readFile('/R/Docs/x.txt')).toBe('edited under the new spelling');
    expect(drive.readFile('/R/Docs/sub/y.txt')).toBe('y');
    expect(blockedJobs()).toEqual([]);
    expect(drive.trashedPaths).toEqual([]);
    expect(existsSync(local('.proton-sync-recovery'))).toBe(false);
  });

  test('a renamed file creates no remote sibling', async () => {
    drive.putFile('/R/x.txt', 'x');
    await sync();
    renameSync(local('x.txt'), local('X.txt'));

    setSystemTime(new Date(Date.now() + 60_000));
    try {
      await watcherReports(['x.txt', false, 'f'], ['X.txt', true, 'f']);
      await drainQueue(drive, false);
      expect(drive.listPaths()).toEqual(['/R', '/R/x.txt']);
      expect(blockedJobs().map((job) => job.lastError ?? '')).toEqual([
        expect.stringContaining('/R/X.txt'),
      ]);

      await pass();
      await drainQueue(drive, false);
    } finally {
      setSystemTime();
    }

    expect(names()).toEqual(['x.txt']);
    expect(drive.listPaths()).toEqual(['/R', '/R/x.txt']);
    expect(blockedJobs()).toEqual([]);
    expect(drive.trashedPaths).toEqual([]);
  });

  test('a rename made on the web to the new spelling lets the blocked upload through', async () => {
    drive.putFile('/R/x.txt', 'x');
    await sync();
    renameSync(local('x.txt'), local('X.txt'));
    writeFileSync(local('X.txt'), 'edited');

    setSystemTime(new Date(Date.now() + 60_000));
    try {
      await watcherReports(['x.txt', false, 'f'], ['X.txt', true, 'f']);
      await drainQueue(drive, false);
      expect(blockedJobs()).toHaveLength(1);

      await drive.renameNode(await nodeUid('/R/x.txt'), 'X.txt');
      await pass();
      await drainQueue(drive, false);
    } finally {
      setSystemTime();
    }

    expect(names()).toEqual(['X.txt']);
    expect(drive.listPaths()).toEqual(['/R', '/R/X.txt']);
    expect(drive.readFile('/R/X.txt')).toBe('edited');
    expect(blockedJobs()).toEqual([]);
    expect(drive.trashedPaths).toEqual([]);
  });
});

describe.skipIf(!volume.normalizationInsensitive)('remote siblings colliding by NFC/NFD', () => {
  test('neither is synced, and a local delete trashes neither', async () => {
    const nfc = 'été.txt'.normalize('NFC');
    const nfd = 'été.txt'.normalize('NFD');
    drive.putFile(`/R/${nfc}`, 'C');
    await sync();
    drive.putFile(`/R/${nfd}`, 'D');

    await settle();

    expect(read(nfc)).toBe('C');
    expect(errorMessage()).not.toBe('');
    rmSync(local(nfc));
    await settle();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.readFile(`/R/${nfc}`)).toBe('C');
    expect(drive.readFile(`/R/${nfd}`)).toBe('D');
  });
});
