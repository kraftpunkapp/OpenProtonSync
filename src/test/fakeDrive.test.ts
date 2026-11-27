import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';

import { CONFIG_FILE, getConfig } from '../config.js';
import { db, schema, STATE_DIR } from '../db/index.js';
import { createNode } from '../proton/create.js';
import { deleteNode } from '../proton/delete.js';
import type { DriveEvent, NodeResult, ProtonDriveClient } from '../proton/types.js';
import { startTwoWaySync } from '../sync/twoWay.js';
import { FakeDriveClient } from './fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from './harness.js';

async function rootUid(client: ProtonDriveClient): Promise<string> {
  const root = await client.getMyFilesRootFolder();
  return root.value!.uid;
}

async function listChildren(client: ProtonDriveClient, folderUid: string): Promise<NodeResult[]> {
  const results: NodeResult[] = [];
  for await (const result of client.iterateFolderChildren(folderUid)) results.push(result);
  return results;
}

async function download(client: ProtonDriveClient, nodeUid: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  const downloader = await client.getFileDownloader(nodeUid);
  await downloader
    .downloadToStream(
      new WritableStream<Uint8Array>({
        write: (chunk) => {
          chunks.push(chunk);
        },
      })
    )
    .completion();
  return Buffer.concat(chunks).toString('utf-8');
}

function sha1(content: string): string {
  return new Bun.CryptoHasher('sha1').update(content).digest('hex');
}

let drive: FakeDriveClient;

beforeEach(() => {
  drive = new FakeDriveClient();
  resetDb();
});

describe('test harness isolation', () => {
  test('keeps configuration and state inside the temporary directory', () => {
    const tempRoot = `${realpathSync(tmpdir())}${sep}`;
    expect(realpathSync(STATE_DIR).startsWith(tempRoot)).toBe(true);
    useConfig({});
    expect(realpathSync(CONFIG_FILE).startsWith(tempRoot)).toBe(true);
  });

  test('useConfig completes the defaults and replaces the cached configuration', () => {
    expect(useConfig({ sync_concurrency: 2 }).sync_concurrency).toBe(2);
    const config = useConfig({ dashboard_port: 5555 });
    expect(config.sync_concurrency).toBe(4);
    expect(config.dashboard_port).toBe(5555);
    expect(getConfig()).toBe(config);
  });

  test('resetDb empties the tables', () => {
    db.insert(schema.flags).values({ name: 'running' }).run();
    db.insert(schema.signals).values({ signal: 'stop' }).run();
    resetDb();
    expect(db.select().from(schema.flags).all()).toEqual([]);
    expect(db.select().from(schema.signals).all()).toEqual([]);
  });
});

describe('FakeDriveClient', () => {
  test('putFile creates the file and its parent folders', () => {
    drive.putFile('/A/b.txt', 'x');
    expect(drive.listPaths()).toEqual(['/A', '/A/b.txt']);
    expect(drive.readFile('/A/b.txt')).toBe('x');
    expect(drive.readFile('/A/missing.txt')).toBeUndefined();
  });

  test('each revision has its own uid and the SHA1 of its content', async () => {
    const uid = drive.putFile('/A/b.txt', 'x');
    const first = (await drive.getNode(uid)).activeRevision!;
    expect(drive.putFile('/A/b.txt', 'y')).toBe(uid);
    const second = (await drive.getNode(uid)).activeRevision!;
    expect(second.uid).not.toBe(first.uid);
    expect(first.claimedDigests?.sha1).toBe(sha1('x'));
    expect(second.claimedDigests?.sha1).toBe(sha1('y'));
  });

  test('trashNodes records the path and hides the node', async () => {
    const uid = drive.putFile('/A/b.txt', 'x');
    for await (const result of drive.trashNodes([uid])) expect(result.ok).toBe(true);
    expect(drive.trashedPaths).toEqual(['/A/b.txt']);
    expect(drive.listPaths()).toEqual(['/A']);
    expect((await drive.getNode(uid)).trashTime).toBeInstanceOf(Date);
  });

  test('removeNode drops a subtree without recording a client deletion', () => {
    drive.putFile('/A/b.txt', 'x');
    drive.removeNode('/A');
    expect(drive.listPaths()).toEqual([]);
    expect(drive.trashedPaths).toEqual([]);
    expect(drive.deletedPaths).toEqual([]);
  });

  test('failListingOf makes the listing of a folder yield ok: false', async () => {
    drive.putFile('/A/b.txt', 'x');
    drive.failListingOf.add('/A');
    const [folder] = await listChildren(drive, await rootUid(drive));
    const results = await listChildren(drive, folder.value!.uid);
    expect(results.map((result) => result.ok)).toEqual([false]);
  });

  test('failListingOf entries are normalized', async () => {
    drive.putFile('/A/b.txt', 'x');
    drive.failListingOf.add('A/');
    const [folder] = await listChildren(drive, await rootUid(drive));
    const results = await listChildren(drive, folder.value!.uid);
    expect(results.map((result) => result.ok)).toEqual([false]);
  });

  test('a new revision fails if the file was trashed or removed meanwhile', async () => {
    const metadata = { mediaType: 'text/plain', expectedSize: 1 };
    const trashed = drive.putFile('/A/trashed.txt', 'x');
    const removed = drive.putFile('/A/removed.txt', 'x');
    const uploaders = [
      await drive.getFileRevisionUploader(trashed, metadata),
      await drive.getFileRevisionUploader(removed, metadata),
    ];
    for await (const result of drive.trashNodes([trashed])) expect(result.ok).toBe(true);
    drive.removeNode('/A/removed.txt');

    for (const uploader of uploaders) {
      const controller = await uploader.uploadFromStream(new Blob(['y']).stream(), []);
      await expect(controller.completion()).rejects.toThrow('no longer available');
    }
  });

  test('createNode uploads a file, then a new revision of it', async () => {
    const localPath = join(makeTempDir(), 'note.txt');
    writeFileSync(localPath, 'first');
    const created = await createNode(drive, localPath, '/Backup/docs/note.txt');
    expect(created.success).toBe(true);
    expect(drive.listPaths()).toEqual(['/Backup', '/Backup/docs', '/Backup/docs/note.txt']);
    expect(drive.readFile('/Backup/docs/note.txt')).toBe('first');
    const before = (await drive.getNode(created.nodeUid!)).activeRevision!.uid;

    writeFileSync(localPath, 'second version');
    const updated = await createNode(drive, localPath, '/Backup/docs/note.txt');
    expect(updated).toMatchObject({ success: true, nodeUid: created.nodeUid });
    expect(drive.readFile('/Backup/docs/note.txt')).toBe('second version');
    expect((await drive.getNode(created.nodeUid!)).activeRevision!.uid).not.toBe(before);
  });

  test('an upload with a wrong expected size fails and stores nothing', async () => {
    const uploader = await drive.getFileUploader(await rootUid(drive), 'a.txt', {
      mediaType: 'text/plain',
      expectedSize: 99,
    });
    const controller = await uploader.uploadFromStream(new Blob(['x']).stream(), []);
    await expect(controller.completion()).rejects.toThrow('size');
    expect(drive.listPaths()).toEqual([]);
  });

  test('downloads the content of the active revision', async () => {
    const uid = drive.putFile('/A/b.txt', 'old');
    drive.putFile('/A/b.txt', 'héllo');
    expect(await download(drive, uid)).toBe('héllo');
  });

  test('deleteNode trashes, and permanently deletes when asked', async () => {
    drive.putFile('/A/trash.txt', 'x');
    drive.putFile('/A/gone.txt', 'x');
    expect(await deleteNode(drive, '/A/trash.txt')).toMatchObject({ success: true, trashed: true });
    expect(await deleteNode(drive, '/A/gone.txt', false, false)).toMatchObject({ success: true });
    expect(drive.trashedPaths).toEqual(['/A/trash.txt', '/A/gone.txt']);
    expect(drive.deletedPaths).toEqual(['/A/gone.txt']);
    expect(drive.listPaths()).toEqual(['/A']);
  });

  test('renames and moves nodes', async () => {
    const uid = drive.putFile('/A/b.txt', 'x');
    drive.putFile('/C/keep.txt', 'y');
    expect((await drive.renameNode(uid, 'renamed.txt')).ok).toBe(true);
    const target = (await listChildren(drive, await rootUid(drive))).find(
      (result) => result.value?.name === 'C'
    )!;
    for await (const result of drive.moveNodes([uid], target.value!.uid)) {
      expect(result.ok).toBe(true);
    }
    expect(drive.listPaths()).toEqual(['/A', '/C', '/C/keep.txt', '/C/renamed.txt']);
  });

  test('emitEvent reaches only live subscriptions of the event scope', async () => {
    const uid = drive.putFile('/A/b.txt', 'x');
    const scope = (await drive.getNode(uid)).treeEventScopeId!;
    const received: string[] = [];
    const subscribe = (scopeId: string, label: string) =>
      drive.subscribeToTreeEvents(scopeId, async (event: DriveEvent) => {
        received.push(`${label}:${event.eventId}`);
      });
    await subscribe(scope, 'live');
    await subscribe('other-scope', 'other');
    (await subscribe(scope, 'disposed')).dispose();

    await drive.emitEvent({ type: 'tree_refresh', treeEventScopeId: scope, eventId: '1' });
    expect(received).toEqual(['live:1']);
  });

  test('subscribeError is thrown by subscribeToTreeEvents', async () => {
    drive.subscribeError = new Error('no events');
    await expect(drive.subscribeToTreeEvents('scope', async () => {})).rejects.toThrow('no events');
  });

  test('lets the two-way engine download a remote tree', async () => {
    const sourcePath = makeTempDir();
    drive.putFile('/Sync/sub/file.txt', 'remote content');
    const config = useConfig({
      sync_dirs: [{ source_path: sourcePath, remote_root: '/Sync', sync_mode: 'two_way' }],
    });

    const handle = await startTwoWaySync(drive, config, false);
    handle.stop();

    expect(readFileSync(join(sourcePath, 'sub', 'file.txt'), 'utf-8')).toBe('remote content');
    expect(db.select().from(schema.remoteSyncState).all()).toHaveLength(2);
  });
});
