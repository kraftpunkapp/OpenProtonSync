import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'fs';
import { join } from 'path';

import type { DriveEvent } from '../proton/types.js';
import { FakeDriveClient } from '../test/fakeDrive.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { dbLatestEventIdProvider, getStoredEventId, storeEventId } from './eventCursor.js';
import { startTwoWaySync, type TwoWayHandle } from './twoWay.js';

/** Longer than the two-way debounce, so a scheduled reconciliation has run. */
const SETTLE_MS = 1_900;
const TEST_TIMEOUT_MS = 20_000;

let drive: FakeDriveClient;
let handle: TwoWayHandle | null;

beforeEach(() => {
  drive = new FakeDriveClient();
  handle = null;
  resetDb();
});

afterEach(() => handle?.stop());

function nodeCreated(eventId: string): DriveEvent {
  return {
    type: 'node_created',
    nodeUid: 'some-node',
    treeEventScopeId: drive.treeEventScopeId,
    eventId,
  };
}

function stored(): string | null {
  return getStoredEventId(drive.treeEventScopeId);
}

/** Start two-way sync with one mapping per remote root and return the local roots. */
async function start(remoteRoots: string[], dryRun = false): Promise<string[]> {
  const sources = remoteRoots.map(() => makeTempDir());
  const config = useConfig({
    sync_dirs: remoteRoots.map((remoteRoot, index) => ({
      source_path: sources[index],
      remote_root: remoteRoot,
      sync_mode: 'two_way' as const,
    })),
  });
  handle = await startTwoWaySync(drive, config, dryRun);
  return sources;
}

/** Run `action` once, right after the next complete listing of the folder. */
function afterNextListing(folderName: string, action: () => Promise<void>): void {
  const original = drive.iterateFolderChildren.bind(drive);
  let done = false;
  drive.iterateFolderChildren = async function* (folderUid: string) {
    yield* original(folderUid);
    if (!done && (await drive.getNode(folderUid)).name === folderName) {
      done = true;
      await action();
    }
  };
}

describe('event cursor storage', () => {
  test('resolves null when nothing was stored', async () => {
    expect(await dbLatestEventIdProvider.getLatestEventId('vol1')).toBeNull();
  });

  test('returns the last stored event id', async () => {
    storeEventId('vol1', 'e1');
    storeEventId('vol1', 'e2');
    expect(await dbLatestEventIdProvider.getLatestEventId('vol1')).toBe('e2');
    expect(getStoredEventId('vol1')).toBe('e2');
  });

  test("ignores the 'none' id of tree removal events", () => {
    storeEventId('vol1', 'e2');
    storeEventId('vol1', 'none');
    expect(getStoredEventId('vol1')).toBe('e2');
  });

  test('keeps scopes independent', () => {
    storeEventId('vol1', 'a');
    storeEventId('vol2', 'b');
    expect(getStoredEventId('vol1')).toBe('a');
    expect(getStoredEventId('vol2')).toBe('b');
  });
});

describe('two-way event cursor', () => {
  test(
    'stores the event id once the reconciliation it triggered succeeded',
    async () => {
      drive.putFile('/Sync/a.txt', 'a');
      const [source] = await start(['/Sync']);

      drive.putFile('/Sync/b.txt', 'b');
      await drive.emitEvent(nodeCreated('e5'));
      expect(stored()).toBeNull();
      await Bun.sleep(SETTLE_MS);

      expect(existsSync(join(source, 'b.txt'))).toBe(true);
      expect(stored()).toBe('e5');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'keeps the previous event id when the reconciliation fails',
    async () => {
      drive.putFile('/Sync/a.txt', 'a');
      await start(['/Sync']);
      storeEventId(drive.treeEventScopeId, 'e1');

      drive.failListingOf.add('/Sync');
      await drive.emitEvent(nodeCreated('e5'));
      await Bun.sleep(SETTLE_MS);

      expect(stored()).toBe('e1');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'does not mark an event received during a reconciliation as processed by it',
    async () => {
      drive.putFile('/Sync/a.txt', 'a');
      await start(['/Sync']);
      // e2 arrives while the run for e1 is in progress, then the run for e2 fails.
      afterNextListing('Sync', async () => {
        await drive.emitEvent(nodeCreated('e2'));
        drive.failListingOf.add('/Sync');
      });

      await drive.emitEvent(nodeCreated('e1'));
      await Bun.sleep(SETTLE_MS * 2);

      expect(stored()).toBe('e1');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'waits for every mapping of a shared scope before storing the event id',
    async () => {
      drive.putFile('/A/a.txt', 'a');
      drive.putFile('/B/b.txt', 'b');
      await start(['/A', '/B']);

      drive.failListingOf.add('/B');
      await drive.emitEvent(nodeCreated('e1'));
      await Bun.sleep(SETTLE_MS);
      expect(stored()).toBeNull();

      drive.failListingOf.clear();
      await drive.emitEvent(nodeCreated('e2'));
      await Bun.sleep(SETTLE_MS);
      expect(stored()).toBe('e2');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'reconciles again a mapping that was still starting when an event arrived',
    async () => {
      drive.putFile('/A/a.txt', 'a');
      drive.putFile('/B/b.txt', 'b');
      // Mapping A is already subscribed; B has listed its folder but is not registered yet.
      afterNextListing('B', async () => {
        drive.putFile('/B/late.txt', 'late');
        await drive.emitEvent(nodeCreated('e1'));
      });

      const [, sourceB] = await start(['/A', '/B']);
      expect(stored()).toBeNull();
      await Bun.sleep(SETTLE_MS);

      expect(existsSync(join(sourceB, 'late.txt'))).toBe(true);
      expect(stored()).toBe('e1');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'does not store the event id when the remote root has disappeared',
    async () => {
      drive.putFile('/Sync/a.txt', 'a');
      await start(['/Sync']);

      drive.removeNode('/Sync');
      await drive.emitEvent(nodeCreated('e1'));
      await Bun.sleep(SETTLE_MS);

      expect(stored()).toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  test(
    'stores nothing during a dry run',
    async () => {
      drive.putFile('/Sync/a.txt', 'a');
      await start(['/Sync'], true);

      await drive.emitEvent(nodeCreated('e1'));
      await Bun.sleep(SETTLE_MS);

      expect(stored()).toBeNull();
    },
    TEST_TIMEOUT_MS
  );
});
