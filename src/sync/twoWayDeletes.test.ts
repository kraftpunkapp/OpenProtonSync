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

import { db } from '../db/index.js';
import { remoteSyncState, SyncEventType } from '../db/schema.js';
import type { Config, ExcludePattern } from '../config.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { runOneShotSync } from './engine.js';
import { drainQueue } from './processor.js';
import { enqueueJob } from './queue.js';
import { startTwoWaySync } from './twoWay.js';

const NFC_DIR = 'été'.normalize('NFC');
const NFD_DIR = 'été'.normalize('NFD');
const FILE_NAME = 'Œuvre.txt';

let drive: FakeDriveClient;
let source: string;
let config: Config;

beforeEach(() => {
  drive = new FakeDriveClient();
  resetDb();
  source = makeTempDir();
  config = configure([]);
});

afterEach(() => rmSync(source, { recursive: true, force: true }));

function configure(excludePatterns: ExcludePattern[]): Config {
  return useConfig({
    sync_dirs: [{ source_path: source, remote_root: '/R', sync_mode: 'two_way' }],
    exclude_patterns: excludePatterns,
  });
}

const local = (...parts: string[]) => join(source, ...parts);
const read = (...parts: string[]) => readFileSync(local(...parts), 'utf8');

async function sync(): Promise<void> {
  await runOneShotSync({ config, client: drive, dryRun: false, watch: false });
}

/** Queue a propagated delete, as the watcher does when it sees a local delete. */
function queueDelete(relativePath: string): void {
  db.transaction((tx) =>
    enqueueJob(
      {
        eventType: SyncEventType.DELETE,
        localPath: local(...relativePath.split('/')),
        remotePath: `/R/${relativePath}`,
        changeToken: null,
      },
      false,
      tx
    )
  );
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

describe('two-way local deletes', () => {
  beforeEach(async () => {
    drive.putFile('/R/f.txt', 'f');
    await sync();
    expect(read('f.txt')).toBe('f');
  });

  test('local delete while stopped is propagated', async () => {
    rmSync(local('f.txt'));

    await sync();

    expect(existsSync(local('f.txt'))).toBe(false);
    expect(drive.trashedPaths).toEqual(['/R/f.txt']);
  });

  test('local delete racing the queue is not undone', async () => {
    rmSync(local('f.txt'));
    queueDelete('f.txt');

    const handle = await startTwoWaySync(drive, config, false, { subscribe: false });
    await handle.stop();

    expect(existsSync(local('f.txt'))).toBe(false);
  });

  test('remote edit wins over local delete', async () => {
    rmSync(local('f.txt'));
    drive.putFile('/R/f.txt', 'remote edit');

    await sync();

    expect(read('f.txt')).toBe('remote edit');
    expect(drive.trashedPaths).toEqual([]);
  });

  test('queued delete does not trash a newer remote revision', async () => {
    rmSync(local('f.txt'));
    queueDelete('f.txt');
    drive.putFile('/R/f.txt', 'remote edit');

    await drainQueue(drive, false);
    expect(drive.trashedPaths).toEqual([]);

    await sync();
    expect(read('f.txt')).toBe('remote edit');
  });

  test('remote rename wins over local delete', async () => {
    rmSync(local('f.txt'));
    const uid = await nodeUid('/R/f.txt');
    await drive.renameNode(uid, 'g.txt');

    await sync();

    expect(read('g.txt')).toBe('f');
    expect(drive.trashedPaths).toEqual([]);
  });

  test('recreated file with pending DELETE is kept', async () => {
    rmSync(local('f.txt'));
    queueDelete('f.txt');
    writeFileSync(local('f.txt'), 'again');

    await drainQueue(drive, false);

    expect(drive.trashedPaths).toEqual([]);
  });

  test('local rename while stopped moves the file', async () => {
    renameSync(local('f.txt'), local('g.txt'));

    await sync();

    expect(existsSync(local('f.txt'))).toBe(false);
    expect(read('g.txt')).toBe('f');
    expect(drive.trashedPaths).toEqual(['/R/f.txt']);
    expect(drive.readFile('/R/g.txt')).toBe('f');
  });

  test('file uploaded then deleted locally is propagated', async () => {
    writeFileSync(local('new.txt'), 'new');
    await sync();
    expect(drive.readFile('/R/new.txt')).toBe('new');

    rmSync(local('new.txt'));
    await sync();

    expect(existsSync(local('new.txt'))).toBe(false);
    expect(drive.trashedPaths).toEqual(['/R/new.txt']);
  });

  test('a failed download leaves a baseline that keeps the remote edit', async () => {
    drive.putFile('/R/f.txt', 'remote edit');
    const original = drive.getFileDownloader.bind(drive);
    drive.getFileDownloader = async () => {
      throw new Error('connection lost');
    };
    await sync();
    drive.getFileDownloader = original;
    expect(read('f.txt')).toBe('f');

    rmSync(local('f.txt'));
    await sync();

    expect(read('f.txt')).toBe('remote edit');
    expect(drive.trashedPaths).toEqual([]);
  });

  test('a missing local folder deletes nothing', async () => {
    rmSync(source, { recursive: true });
    queueDelete('f.txt');

    await sync();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.readFile('/R/f.txt')).toBe('f');
  });

  test('first run without a baseline deletes nothing', async () => {
    db.delete(remoteSyncState).run();
    rmSync(local('f.txt'));
    queueDelete('f.txt');

    await sync();

    expect(read('f.txt')).toBe('f');
    expect(drive.trashedPaths).toEqual([]);
  });
});

describe('two-way remote deletes', () => {
  test('local edit wins over remote delete', async () => {
    drive.putFile('/R/f.txt', 'f');
    await sync();
    writeFileSync(local('f.txt'), 'local edit');
    drive.removeNode('/R/f.txt');

    await sync();

    expect(read('f.txt')).toBe('local edit');
    expect(drive.readFile('/R/f.txt')).toBe('local edit');
    expect(existsSync(local('.proton-sync-recovery'))).toBe(false);
  });

  test('remote delete of an unmodified file is recovered', async () => {
    drive.putFile('/R/f.txt', 'f');
    await sync();
    drive.removeNode('/R/f.txt');

    await sync();

    expect(existsSync(local('f.txt'))).toBe(false);
    expect(recovered()).toEqual(['f.txt']);
    expect(drive.listPaths()).toEqual(['/R']);
  });

  test('remote delete of a folder keeps a locally edited child', async () => {
    drive.putFile('/R/D/x.txt', 'x');
    drive.putFile('/R/D/y.txt', 'y');
    drive.putFile('/R/D/sub/z.txt', 'z');
    await sync();
    writeFileSync(local('D', 'x.txt'), 'local edit');
    drive.removeNode('/R/D');

    await sync();

    expect(read('D', 'x.txt')).toBe('local edit');
    expect(drive.readFile('/R/D/x.txt')).toBe('local edit');
    expect(existsSync(local('D', 'y.txt'))).toBe(false);
    expect(existsSync(local('D', 'sub'))).toBe(false);
    expect(recovered()).toEqual(['D/sub/z.txt', 'D/y.txt']);
    expect(drive.listPaths()).toEqual(['/R', '/R/D', '/R/D/x.txt']);
  });

  test('remote delete of a folder keeps a never-synced local file', async () => {
    drive.putFile('/R/D/y.txt', 'y');
    await sync();
    drive.removeNode('/R/D');
    writeFileSync(local('D', 'mine.txt'), 'mine');

    await sync();

    expect(read('D', 'mine.txt')).toBe('mine');
    expect(drive.readFile('/R/D/mine.txt')).toBe('mine');
    expect(recovered()).toEqual(['D/y.txt']);
  });
});

describe('two-way folder deletes', () => {
  test('local folder delete while stopped is propagated', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    drive.putFile('/R/D/sub/b.txt', 'b');
    await sync();
    rmSync(local('D'), { recursive: true });

    await sync();

    expect(existsSync(local('D'))).toBe(false);
    expect(drive.trashedPaths).toEqual(['/R/D']);
  });

  test('empty folder delete is propagated', async () => {
    drive.putFile('/R/Empty/tmp.txt', 'tmp');
    drive.removeNode('/R/Empty/tmp.txt');
    await sync();
    expect(existsSync(local('Empty'))).toBe(true);
    rmSync(local('Empty'), { recursive: true });

    await sync();

    expect(existsSync(local('Empty'))).toBe(false);
    expect(drive.trashedPaths).toEqual(['/R/Empty']);
  });

  test('folder with a new remote child is kept', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    rmSync(local('D'), { recursive: true });
    drive.putFile('/R/D/new.txt', 'new');

    await sync();

    expect(read('D', 'new.txt')).toBe('new');
    expect(existsSync(local('D', 'a.txt'))).toBe(false);
    expect(drive.trashedPaths).toEqual(['/R/D/a.txt']);
  });

  test('nested folder with a remote edit is kept', async () => {
    drive.putFile('/R/D/E/F/c.txt', 'c');
    drive.putFile('/R/D/other.txt', 'o');
    await sync();
    rmSync(local('D'), { recursive: true });
    drive.putFile('/R/D/E/F/c.txt', 'remote edit');

    await sync();

    expect(read('D', 'E', 'F', 'c.txt')).toBe('remote edit');
    expect(existsSync(local('D', 'other.txt'))).toBe(false);
    expect(drive.trashedPaths).toEqual(['/R/D/other.txt']);
  });

  test('folder with an excluded remote child is kept', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    drive.putFile('/R/D/x.log', 'log');
    config = configure([{ path: '/', globs: ['*.log'] }]);
    await sync();
    expect(existsSync(local('D', 'x.log'))).toBe(false);
    rmSync(local('D'), { recursive: true });

    await sync();

    expect(drive.readFile('/R/D/x.log')).toBe('log');
    expect(drive.trashedPaths).toEqual(['/R/D/a.txt']);
  });

  test('folder with an unreadable child is kept', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    drive.putFile('/R/D/sub/b.txt', 'b');
    await sync();
    rmSync(local('D'), { recursive: true });
    drive.failListingOf.add('/R/D/sub');

    await sync();

    expect(drive.trashedPaths).toEqual([]);
  });

  test('queued folder delete does not trash a remote edit inside it', async () => {
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    rmSync(local('D'), { recursive: true });
    queueDelete('D');
    drive.putFile('/R/D/a.txt', 'remote edit');

    await drainQueue(drive, false);

    expect(drive.trashedPaths).toEqual([]);
  });
});

describe('two-way names', () => {
  test('never-seen remote file is downloaded', async () => {
    drive.putFile('/R/new.txt', 'new');

    await sync();

    expect(read('new.txt')).toBe('new');
  });

  test('queued delete of a never-seen remote file trashes nothing', async () => {
    drive.putFile('/R/other.txt', 'other');
    queueDelete('other.txt');

    await drainQueue(drive, false);

    expect(drive.trashedPaths).toEqual([]);
  });

  for (const [localName, remoteName, label] of [
    [NFD_DIR, NFC_DIR, 'NFD locally, NFC remotely'],
    [NFC_DIR, NFD_DIR, 'NFC locally, NFD remotely'],
  ]) {
    test(`accented names: ${label}`, async () => {
      mkdirSync(local(localName));
      writeFileSync(local(localName, FILE_NAME), 'same');
      drive.putFile(`/R/${remoteName}/${FILE_NAME}`, 'same');

      await sync();
      await sync();

      expect(readdirSync(source).filter((name) => !name.startsWith('.'))).toEqual([localName]);
      expect(readdirSync(local(localName))).toEqual([FILE_NAME]);
      expect(drive.listPaths()).toEqual([
        '/R',
        `/R/${remoteName}`,
        `/R/${remoteName}/${FILE_NAME}`,
      ]);
      expect(existsSync(local('.proton-sync-conflicts'))).toBe(false);
      expect(drive.trashedPaths).toEqual([]);
    });

    test(`accented names after a local delete: ${label}`, async () => {
      mkdirSync(local(localName));
      writeFileSync(local(localName, FILE_NAME), 'same');
      drive.putFile(`/R/${remoteName}/${FILE_NAME}`, 'same');
      await sync();

      rmSync(local(localName, FILE_NAME));
      await sync();

      expect(existsSync(local(localName, FILE_NAME))).toBe(false);
      expect(drive.trashedPaths).toEqual([`/R/${remoteName}/${FILE_NAME}`]);
      expect(drive.listPaths()).toEqual(['/R', `/R/${remoteName}`]);
      expect(existsSync(local('.proton-sync-recovery'))).toBe(false);
    });
  }
});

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
