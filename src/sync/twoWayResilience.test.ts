import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'fs';
import { join } from 'path';

import { db } from '../db/index.js';
import { remoteSyncState } from '../db/schema.js';
import type { Config } from '../config.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { getStoredEventId } from './eventCursor.js';
import { startTwoWaySync, type TwoWayHandle, type TwoWayOptions } from './twoWay.js';
import {
  clearTwoWayError,
  listTwoWayErrors,
  setTwoWayError,
  twoWayStatusEvents,
} from './twoWayStatus.js';

const INTERVAL_MS = 50;
const WAIT_TIMEOUT_MS = 3_000;

let drive: FakeDriveClient;
let handles: TwoWayHandle[];

beforeEach(() => {
  drive = new FakeDriveClient();
  handles = [];
  resetDb();
});

afterEach(() => handles.forEach((handle) => handle.stop()));

/** Two-way config with one mapping per remote root, and the local roots. */
function configure(remoteRoots: string[]): { config: Config; sources: string[] } {
  const sources = remoteRoots.map(() => makeTempDir());
  const config = useConfig({
    sync_dirs: remoteRoots.map((remoteRoot, index) => ({
      source_path: sources[index],
      remote_root: remoteRoot,
      sync_mode: 'two_way' as const,
    })),
  });
  return { config, sources };
}

async function start(config: Config, options?: TwoWayOptions): Promise<TwoWayHandle> {
  const handle = await startTwoWaySync(drive, config, false, options);
  handles.push(handle);
  return handle;
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Condition not met in time');
    await Bun.sleep(10);
  }
}

describe('two-way resilience', () => {
  test('subscribe failure keeps periodic check', async () => {
    drive.putFile('/X/x.txt', 'x');
    drive.putFile('/Y/y.txt', 'y');
    drive.subscribeError = new Error('no events today');
    const { config, sources } = configure(['/X', '/Y']);

    await start(config, { intervalMs: INTERVAL_MS });

    expect(existsSync(join(sources[0], 'x.txt'))).toBe(true);
    expect(existsSync(join(sources[1], 'y.txt'))).toBe(true);
    expect(listTwoWayErrors().map((error) => error.sourcePath)).toEqual(
      expect.arrayContaining(sources)
    );
    expect(listTwoWayErrors()[0].message).toContain('no events today');

    drive.putFile('/X/later-x.txt', 'x2');
    drive.putFile('/Y/later-y.txt', 'y2');
    await waitFor(
      () =>
        existsSync(join(sources[0], 'later-x.txt')) && existsSync(join(sources[1], 'later-y.txt'))
    );
  });

  test('subscribes the next mapping of a scope after a failed subscription', async () => {
    drive.putFile('/X/x.txt', 'x');
    drive.putFile('/Y/y.txt', 'y');
    const original = drive.subscribeToTreeEvents.bind(drive);
    let attempts = 0;
    drive.subscribeToTreeEvents = async (scopeId, callback) => {
      if (++attempts === 1) throw new Error('first attempt fails');
      return original(scopeId, callback);
    };
    const { config, sources } = configure(['/X', '/Y']);

    await start(config);

    expect(attempts).toBe(2);
    expect(listTwoWayErrors().map((error) => error.sourcePath)).toEqual([sources[0]]);

    // Mapping X is not registered: the cursor of the shared scope must not move.
    await drive.emitEvent({
      type: 'node_created',
      nodeUid: 'some-node',
      treeEventScopeId: drive.treeEventScopeId,
      eventId: 'e1',
    });
    await Bun.sleep(1_900);
    expect(getStoredEventId(drive.treeEventScopeId)).toBeNull();
  });

  test('keeps checking a remote root that does not exist yet', async () => {
    const { config, sources } = configure(['/X']);

    await start(config, { intervalMs: INTERVAL_MS });
    drive.putFile('/X/x.txt', 'x');

    await waitFor(() => existsSync(join(sources[0], 'x.txt')));
    expect(listTwoWayErrors()).toEqual([]);
  });

  test('keeps checking a remote root that cannot be resolved at startup', async () => {
    drive.putFile('/X/x.txt', 'x');
    const original = drive.getMyFilesRootFolder.bind(drive);
    drive.getMyFilesRootFolder = async () => ({ ok: false, error: new Error('offline') });
    const { config, sources } = configure(['/X']);

    await start(config, { intervalMs: INTERVAL_MS });
    expect(listTwoWayErrors()[0].message).toContain('offline');

    drive.getMyFilesRootFolder = original;
    await waitFor(() => existsSync(join(sources[0], 'x.txt')) && listTwoWayErrors().length === 0);
  });

  test('failing mapping does not stop the next one', async () => {
    drive.putFile('/X/x.txt', 'x');
    drive.putFile('/Y/y.txt', 'y');
    drive.failListingOf.add('/X');
    const { config, sources } = configure(['/X', '/Y']);

    await start(config);

    expect(existsSync(join(sources[1], 'y.txt'))).toBe(true);
    expect(listTwoWayErrors()).toEqual([
      { sourcePath: sources[0], message: expect.stringContaining('Listing failed: /X') },
    ]);
  });

  test('unreadable node changes nothing', async () => {
    drive.putFile('/X/gone.txt', 'gone');
    drive.putFile('/X/sub/deep.txt', 'deep');
    const { config, sources } = configure(['/X']);
    await start(config, { subscribe: false });
    const before = db.select().from(remoteSyncState).all().length;
    expect(before).toBe(3);

    drive.removeNode('/X/gone.txt');
    drive.failListingOf.add('/X/sub');
    await start(config, { subscribe: false });

    expect(existsSync(join(sources[0], '.proton-sync-recovery'))).toBe(false);
    expect(existsSync(join(sources[0], 'gone.txt'))).toBe(true);
    expect(existsSync(join(sources[0], 'sub', 'deep.txt'))).toBe(true);
    expect(db.select().from(remoteSyncState).all()).toHaveLength(before);
  });

  test('error cleared after success', async () => {
    drive.putFile('/X/x.txt', 'x');
    drive.failListingOf.add('/X');
    const { config } = configure(['/X']);
    await start(config, { subscribe: false });
    expect(listTwoWayErrors()).toHaveLength(1);

    drive.failListingOf.clear();
    await start(config, { subscribe: false });

    expect(listTwoWayErrors()).toEqual([]);
  });

  test('forgets the errors of mappings that are no longer two-way', async () => {
    drive.putFile('/X/x.txt', 'x');
    setTwoWayError('/removed/mapping', 'old failure');
    const { config } = configure(['/X']);

    await start(config, { subscribe: false });

    expect(listTwoWayErrors()).toEqual([]);
  });

  test('a stopped sync no longer reports errors', async () => {
    drive.putFile('/X/x.txt', 'x');
    const { config } = configure(['/X']);
    const handle = await start(config, { intervalMs: INTERVAL_MS });
    const original = drive.iterateFolderChildren.bind(drive);
    let listing = false;
    drive.iterateFolderChildren = async function* (folderUid: string) {
      listing = true;
      handle.stop();
      yield* original(folderUid);
      throw new Error('failed after stop');
    };

    await waitFor(() => listing);
    await Bun.sleep(INTERVAL_MS);

    expect(listTwoWayErrors()).toEqual([]);
  });
});

describe('two-way error storage', () => {
  test('keeps one message per path, including separators and SQL wildcards', () => {
    const paths = ['/a/docs', '/other/a/docs', '/a/Docs', '/a/100%_done: yes'];
    paths.forEach((path) => setTwoWayError(path, 'first'));
    setTwoWayError('/a/docs', 'second: with colon');

    expect(listTwoWayErrors()).toHaveLength(paths.length);
    expect(listTwoWayErrors()).toContainEqual({
      sourcePath: '/a/docs',
      message: 'second: with colon',
    });

    clearTwoWayError('/a/docs');
    expect(
      listTwoWayErrors()
        .map((error) => error.sourcePath)
        .sort()
    ).toEqual(['/a/100%_done: yes', '/a/Docs', '/other/a/docs']);
  });

  test('emits a change only when the stored errors change', () => {
    let changes = 0;
    const count = () => changes++;
    twoWayStatusEvents.on('change', count);

    try {
      clearTwoWayError('/a');
      setTwoWayError('/a', 'boom');
      setTwoWayError('/a', 'boom');
      clearTwoWayError('/a');
      expect(changes).toBe(2);
    } finally {
      twoWayStatusEvents.off('change', count);
    }
  });
});
