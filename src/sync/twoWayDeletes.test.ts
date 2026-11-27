import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { join, relative } from 'path';
import { eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { fileState, remoteSyncState, SyncEventType } from '../db/schema.js';
import type { Config } from '../config.js';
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
  config = configure();
});

afterEach(() => rmSync(source, { recursive: true, force: true }));

function configure(extra: Partial<Config> = {}): Config {
  return useConfig({
    sync_dirs: [{ source_path: source, remote_root: '/R', sync_mode: 'two_way' }],
    exclude_patterns: [],
    ...extra,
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
    config = configure({ exclude_patterns: [{ path: '/', globs: ['*.log'] }] });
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

/** Two passes and the queue drained: a replacement must survive all of them. */
async function settle(): Promise<void> {
  await sync();
  await sync();
  await drainQueue(drive, false);
}

describe('two-way replaced nodes', () => {
  test('file replaced remotely with the same content', async () => {
    drive.putFile('/R/f.txt', 'same');
    await sync();
    drive.removeNode('/R/f.txt');
    drive.putFile('/R/f.txt', 'same');

    await settle();

    expect(read('f.txt')).toBe('same');
    expect(drive.readFile('/R/f.txt')).toBe('same');
    expect(drive.trashedPaths).toEqual([]);
    expect(recovered()).toEqual([]);
  });

  test('file replaced remotely with other content, unmodified locally', async () => {
    drive.putFile('/R/f.txt', 'old');
    await sync();
    drive.removeNode('/R/f.txt');
    drive.putFile('/R/f.txt', 'new');

    await settle();

    expect(read('f.txt')).toBe('new');
    expect(drive.readFile('/R/f.txt')).toBe('new');
    expect(drive.trashedPaths).toEqual([]);
    expect(existsSync(local('.proton-sync-conflicts'))).toBe(false);
  });

  test('file replaced remotely with other content, modified locally', async () => {
    drive.putFile('/R/f.txt', 'old');
    await sync();
    writeFileSync(local('f.txt'), 'local edit');
    drive.removeNode('/R/f.txt');
    drive.putFile('/R/f.txt', 'new');

    await settle();

    expect(read('f.txt')).toBe('local edit');
    expect(existsSync(local('.proton-sync-conflicts'))).toBe(true);
    expect(drive.listPaths()).toContain('/R/f.txt');
    expect(drive.trashedPaths).toEqual([]);
  });

  test('folder recreated remotely with the same files', async () => {
    drive.putFile('/R/D/x.txt', 'x');
    await sync();
    drive.removeNode('/R/D');
    drive.putFile('/R/D/x.txt', 'x');

    await settle();

    expect(read('D', 'x.txt')).toBe('x');
    expect(drive.listPaths()).toEqual(['/R', '/R/D', '/R/D/x.txt']);
    expect(drive.trashedPaths).toEqual([]);
    expect(recovered()).toEqual([]);
  });

  test('empty folder recreated remotely', async () => {
    drive.putFile('/R/E/tmp.txt', 'tmp');
    drive.removeNode('/R/E/tmp.txt');
    await sync();
    drive.removeNode('/R/E');
    drive.putFile('/R/E/tmp.txt', 'tmp');
    drive.removeNode('/R/E/tmp.txt');

    await settle();

    expect(existsSync(local('E'))).toBe(true);
    expect(drive.listPaths()).toEqual(['/R', '/R/E']);
    expect(drive.trashedPaths).toEqual([]);
  });

  test('file replaced remotely by a folder', async () => {
    drive.putFile('/R/f', 'file');
    await sync();
    drive.removeNode('/R/f');
    drive.putFile('/R/f/inner.txt', 'inner');

    await settle();

    expect(read('f', 'inner.txt')).toBe('inner');
    expect(recovered()).toEqual(['f']);
    expect(drive.listPaths()).toEqual(['/R', '/R/f', '/R/f/inner.txt']);
    expect(drive.trashedPaths).toEqual([]);
  });

  test('folder replaced remotely by a file', async () => {
    drive.putFile('/R/D/x.txt', 'x');
    await sync();
    drive.removeNode('/R/D');
    drive.putFile('/R/D', 'file');

    await settle();

    expect(read('D')).toBe('file');
    expect(recovered()).toEqual(['D/x.txt']);
    expect(drive.listPaths()).toEqual(['/R', '/R/D']);
    expect(drive.trashedPaths).toEqual([]);
  });

  test('remote rename onto a path that exists locally', async () => {
    drive.putFile('/R/f.txt', 'old f');
    drive.putFile('/R/g.txt', 'g');
    await sync();
    drive.removeNode('/R/f.txt');
    await drive.renameNode(await nodeUid('/R/g.txt'), 'f.txt');

    await settle();

    expect(read('f.txt')).toBe('g');
    expect(existsSync(local('g.txt'))).toBe(false);
    expect(drive.listPaths()).toEqual(['/R', '/R/f.txt']);
    expect(drive.trashedPaths).toEqual([]);
  });

  test('remote rename onto a path modified locally keeps both', async () => {
    drive.putFile('/R/f.txt', 'old f');
    drive.putFile('/R/g.txt', 'g');
    await sync();
    writeFileSync(local('f.txt'), 'local edit');
    drive.removeNode('/R/f.txt');
    await drive.renameNode(await nodeUid('/R/g.txt'), 'f.txt');

    await settle();

    expect(read('f.txt')).toBe('local edit');
    expect(existsSync(local('.proton-sync-conflicts'))).toBe(true);
    expect(drive.trashedPaths).toEqual([]);
  });

  test('remote swap of two names keeps both contents', async () => {
    drive.putFile('/R/a.txt', 'A');
    drive.putFile('/R/b.txt', 'B');
    await sync();
    await drive.renameNode(await nodeUid('/R/a.txt'), 'tmp.txt');
    await drive.renameNode(await nodeUid('/R/b.txt'), 'a.txt');
    await drive.renameNode(await nodeUid('/R/tmp.txt'), 'b.txt');

    await settle();

    expect(read('a.txt')).toBe('B');
    expect(read('b.txt')).toBe('A');
    expect(drive.readFile('/R/a.txt')).toBe('B');
    expect(drive.readFile('/R/b.txt')).toBe('A');
    expect(drive.trashedPaths).toEqual([]);
  });
});

/** Whether the temporary volume, where the tests run, ignores the case of names (APFS default). */
function isCaseInsensitiveVolume(): boolean {
  const probe = makeTempDir('ops-case-probe-');
  try {
    writeFileSync(join(probe, 'CaseProbe'), '');
    return existsSync(join(probe, 'caseprobe'));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const caseInsensitive = isCaseInsensitiveVolume();
if (!caseInsensitive) {
  console.warn('Skipping case-only rename tests: the temporary volume is case-sensitive');
}

describe.skipIf(!caseInsensitive)('two-way case-only changes (case-insensitive volume)', () => {
  /** Names in a local folder, outside the safety folders. */
  const names = (...parts: string[]) =>
    readdirSync(local(...parts))
      .filter((name) => !name.startsWith('.proton-sync-'))
      .sort();

  test('file replaced remotely by a case-only variant, same content', async () => {
    drive.putFile('/R/Photo.JPG', 'X');
    await sync();
    drive.removeNode('/R/Photo.JPG');
    drive.putFile('/R/photo.jpg', 'X');

    await settle();

    expect(names()).toEqual(['photo.jpg']);
    expect(read('photo.jpg')).toBe('X');
    expect(drive.listPaths()).toEqual(['/R', '/R/photo.jpg']);
    expect(drive.trashedPaths).toEqual([]);
    expect(recovered()).toEqual([]);
  });

  test('file replaced remotely by a case-only variant, other content', async () => {
    drive.putFile('/R/Photo.JPG', 'X');
    await sync();
    drive.removeNode('/R/Photo.JPG');
    drive.putFile('/R/photo.jpg', 'Y');

    await settle();

    expect(names()).toEqual(['photo.jpg']);
    expect(read('photo.jpg')).toBe('Y');
    expect(drive.listPaths()).toEqual(['/R', '/R/photo.jpg']);
    expect(drive.trashedPaths).toEqual([]);
    expect(existsSync(local('.proton-sync-conflicts'))).toBe(false);
  });

  test('file replaced remotely by a case-only variant, modified locally', async () => {
    drive.putFile('/R/Photo.JPG', 'X');
    await sync();
    writeFileSync(local('Photo.JPG'), 'local edit');
    drive.removeNode('/R/Photo.JPG');
    drive.putFile('/R/photo.jpg', 'Y');

    await settle();

    expect(names()).toEqual(['photo.jpg']);
    expect(read('photo.jpg')).toBe('local edit');
    expect(existsSync(local('.proton-sync-conflicts'))).toBe(true);
    expect(drive.listPaths()).toEqual(['/R', '/R/photo.jpg']);
    expect(drive.trashedPaths).toEqual([]);
  });

  test('case-only remote rename renames the local file', async () => {
    drive.putFile('/R/Photo.JPG', 'X');
    await sync();
    await drive.renameNode(await nodeUid('/R/Photo.JPG'), 'photo.jpg');

    await settle();

    expect(names()).toEqual(['photo.jpg']);
    expect(read('photo.jpg')).toBe('X');
    expect(drive.listPaths()).toEqual(['/R', '/R/photo.jpg']);
    expect(drive.trashedPaths).toEqual([]);
    expect(recovered()).toEqual([]);
  });

  test('case-only remote rename keeps a local modification', async () => {
    drive.putFile('/R/Photo.JPG', 'X');
    await sync();
    writeFileSync(local('Photo.JPG'), 'local edit');
    await drive.renameNode(await nodeUid('/R/Photo.JPG'), 'photo.jpg');

    await settle();

    expect(names()).toEqual(['photo.jpg']);
    expect(read('photo.jpg')).toBe('local edit');
    expect(drive.readFile('/R/photo.jpg')).toBe('local edit');
    expect(drive.listPaths()).toEqual(['/R', '/R/photo.jpg']);
    expect(drive.trashedPaths).toEqual([]);
    expect(recovered()).toEqual([]);
  });

  const folderPaths = ['/R', '/R/d', '/R/d/sub', '/R/d/sub/y.txt', '/R/d/x.txt'];

  test('case-only remote rename of a folder renames it locally', async () => {
    drive.putFile('/R/D/x.txt', 'x');
    drive.putFile('/R/D/sub/y.txt', 'y');
    await sync();
    writeFileSync(local('D', 'x.txt'), 'local edit');
    await drive.renameNode(await nodeUid('/R/D'), 'd');

    await settle();

    expect(names()).toEqual(['d']);
    expect(read('d', 'x.txt')).toBe('local edit');
    expect(read('d', 'sub', 'y.txt')).toBe('y');
    expect(drive.readFile('/R/d/x.txt')).toBe('local edit');
    expect(drive.listPaths()).toEqual(folderPaths);
    expect(drive.trashedPaths).toEqual([]);
    expect(recovered()).toEqual([]);
  });

  test('folder replaced remotely by a case-only variant with the same files', async () => {
    drive.putFile('/R/D/x.txt', 'x');
    drive.putFile('/R/D/sub/y.txt', 'y');
    await sync();
    drive.removeNode('/R/D');
    drive.putFile('/R/d/x.txt', 'x');
    drive.putFile('/R/d/sub/y.txt', 'y');

    await settle();

    expect(names()).toEqual(['d']);
    expect(read('d', 'x.txt')).toBe('x');
    expect(read('d', 'sub', 'y.txt')).toBe('y');
    expect(drive.listPaths()).toEqual(folderPaths);
    expect(drive.trashedPaths).toEqual([]);
    expect(recovered()).toEqual([]);
  });

  test('folder replaced remotely by a case-only variant keeps a local modification', async () => {
    drive.putFile('/R/D/x.txt', 'x');
    drive.putFile('/R/D/sub/y.txt', 'y');
    await sync();
    writeFileSync(local('D', 'x.txt'), 'local edit');
    drive.removeNode('/R/D');
    drive.putFile('/R/d/x.txt', 'x2');
    drive.putFile('/R/d/sub/y.txt', 'y');

    await settle();

    expect(names()).toEqual(['d']);
    expect(read('d', 'x.txt')).toBe('local edit');
    expect(read('d', 'sub', 'y.txt')).toBe('y');
    expect(existsSync(local('.proton-sync-conflicts'))).toBe(true);
    expect(drive.listPaths()).toEqual(folderPaths);
    expect(drive.trashedPaths).toEqual([]);
  });
});

describe('two-way delete cleanup', () => {
  test('a file delete keeps the state of a folder its name matches as a LIKE pattern', async () => {
    drive.putFile('/R/a_b', 'file');
    drive.putFile('/R/aXb/c.txt', 'c');
    await sync();
    const tokenOf = (path: string) =>
      db.select().from(fileState).where(eq(fileState.localPath, path)).get();
    expect(tokenOf(local('aXb', 'c.txt'))).toBeDefined();
    rmSync(local('a_b'));

    await sync();

    expect(drive.trashedPaths).toEqual(['/R/a_b']);
    expect(tokenOf(local('aXb', 'c.txt'))).toBeDefined();
  });
});

describe('two-way deletes are recoverable', () => {
  test('a propagated delete is trashed even when permanent deletes are configured', async () => {
    config = configure({ remote_delete_behavior: 'permanent' });
    drive.putFile('/R/f.txt', 'f');
    await sync();
    rmSync(local('f.txt'));

    await sync();

    expect(drive.trashedPaths).toEqual(['/R/f.txt']);
    expect(drive.deletedPaths).toEqual([]);
  });

  test('the verified node is trashed, not a node put at its path afterwards', async () => {
    drive.putFile('/R/f.txt', 'f');
    await sync();
    rmSync(local('f.txt'));
    queueDelete('f.txt');
    const original = drive.getNode.bind(drive);
    drive.getNode = async (uid) => {
      const node = await original(uid);
      // Replace the node right after the check read it.
      drive.getNode = original;
      drive.removeNode('/R/f.txt');
      drive.putFile('/R/f.txt', 'replacement');
      return node;
    };

    await drainQueue(drive, false);

    expect(drive.readFile('/R/f.txt')).toBe('replacement');
    expect(drive.trashedPaths).toEqual([]);
  });
});

describe('two-way unavailable local entries', () => {
  let external: string;

  beforeEach(() => {
    external = makeTempDir();
  });

  afterEach(() => rmSync(external, { recursive: true, force: true }));

  test('a folder symlink to an unmounted volume is kept', async () => {
    symlinkSync(external, local('D'));
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    expect(readFileSync(join(external, 'a.txt'), 'utf8')).toBe('a');
    rmSync(external, { recursive: true });

    await settle();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.readFile('/R/D/a.txt')).toBe('a');
    expect(existsSync(external)).toBe(false);
    expect(recovered()).toEqual([]);
  });

  test('a file symlink to an unmounted volume is kept', async () => {
    writeFileSync(join(external, 'f.txt'), 'f');
    symlinkSync(join(external, 'f.txt'), local('f.txt'));
    drive.putFile('/R/f.txt', 'f');
    await sync();
    rmSync(external, { recursive: true });

    await settle();

    expect(drive.trashedPaths).toEqual([]);
    expect(drive.readFile('/R/f.txt')).toBe('f');
    expect(existsSync(external)).toBe(false);
  });

  test('a queued delete under a broken symlink is not propagated', async () => {
    symlinkSync(external, local('D'));
    drive.putFile('/R/D/a.txt', 'a');
    await sync();
    rmSync(external, { recursive: true });
    queueDelete('D/a.txt');
    queueDelete('D');

    await drainQueue(drive, false);

    expect(drive.trashedPaths).toEqual([]);
  });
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
