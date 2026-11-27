import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'fs';

import {
  CONFIG_CHECK_SIGNAL,
  CONFIG_FILE,
  getConfig,
  SYNC_MODES,
  watchConfig,
  type SyncDir,
  type SyncMode,
} from '../config.js';
import { hasSignal, sendSignal, startSignalListener, stopSignalListener } from '../signals.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { allowsRemoteDelete, isSyncMode } from './syncMode.js';

describe('sync modes', () => {
  test('only add-only mappings forbid remote deletes', () => {
    expect(allowsRemoteDelete('upload_add')).toBe(false);
    expect(allowsRemoteDelete('upload')).toBe(true);
    expect(allowsRemoteDelete('two_way')).toBe(true);
    expect(allowsRemoteDelete(undefined)).toBe(true);
  });

  test('recognizes the known modes only', () => {
    expect(SYNC_MODES).toEqual(['upload', 'upload_add', 'two_way']);
    expect(isSyncMode('upload_add')).toBe(true);
    expect(isSyncMode('bogus')).toBe(false);
    expect(isSyncMode(undefined)).toBe(false);
  });

  test('loads an add-only mapping unchanged from the configuration', () => {
    const sourcePath = makeTempDir();
    const config = useConfig({
      sync_dirs: [{ source_path: sourcePath, remote_root: '/Backup', sync_mode: 'upload_add' }],
    });

    expect(config.sync_dirs).toEqual([
      { source_path: sourcePath, remote_root: '/Backup', sync_mode: 'upload_add' },
    ]);
  });

  test('rejects an unknown mode in the configuration', () => {
    const sourcePath = makeTempDir();

    expect(() =>
      useConfig({
        sync_dirs: [
          { source_path: sourcePath, remote_root: '/Backup', sync_mode: 'bogus' as SyncMode },
        ],
      })
    ).toThrow('Invalid sync mode');
  });
});

/** Two mappings of distinct local folders to the given Drive folders. */
function pair(
  first: [string, SyncMode | undefined],
  second: [string, SyncMode | undefined]
): SyncDir[] {
  return [first, second].map(([remote_root, sync_mode]) => ({
    source_path: makeTempDir(),
    remote_root,
    sync_mode,
  }));
}

describe('Drive folders of add-only mappings', () => {
  const refused = 'Overlapping Drive folders';

  test.each([
    ['equal', '/Photos', '/Photos'],
    ['equal once normalized', '/Photos', 'Photos/'],
    ['the other contains it', '/Photos/2026', '/Photos'],
    ['the other is inside it', '/Photos', '/Photos/2026'],
    ['the other is the Drive root', '/Photos', '/'],
    ['it is the Drive root', '/', '/Photos'],
  ])('refuses a deleting mapping when %s', (_label, addOnly, other) => {
    for (const mode of ['upload', 'two_way', undefined] as const) {
      expect(() => useConfig({ sync_dirs: pair([addOnly, 'upload_add'], [other, mode]) })).toThrow(
        refused
      );
      expect(() => useConfig({ sync_dirs: pair([other, mode], [addOnly, 'upload_add']) })).toThrow(
        refused
      );
    }
  });

  test('names both mappings', () => {
    const [kept, mirrored] = pair(['/Photos', 'upload_add'], ['/', 'upload']);

    expect(() => useConfig({ sync_dirs: [kept, mirrored] })).toThrow(
      `add-only mapping ${kept.source_path} -> /Photos overlaps ${mirrored.source_path} -> / [upload]`
    );
  });

  test.each<[string, [string, SyncMode], [string, SyncMode]]>([
    ['a sibling sharing a prefix', ['/Photos', 'upload_add'], ['/Photos2', 'upload']],
    ['a shorter prefix', ['/Photos2', 'upload_add'], ['/Photos', 'upload']],
    ['two add-only mappings', ['/Photos', 'upload_add'], ['/Photos/2026', 'upload_add']],
    ['two deleting mappings', ['/Photos', 'upload'], ['/Photos', 'two_way']],
  ])('allows %s', (_label, first, second) => {
    expect(useConfig({ sync_dirs: pair(first, second) }).sync_dirs).toHaveLength(2);
  });

  test('a running daemon keeps its previous configuration on a refused reload', async () => {
    resetDb();
    const previous = useConfig({ sync_dirs: pair(['/Photos', 'upload_add'], ['/Docs', 'upload']) });
    const [kept, mirrored] = previous.sync_dirs;
    writeFileSync(
      CONFIG_FILE,
      JSON.stringify({ ...previous, sync_dirs: [kept, { ...mirrored, remote_root: '/Photos' }] })
    );

    watchConfig();
    startSignalListener();
    try {
      sendSignal(CONFIG_CHECK_SIGNAL);
      for (let i = 0; i < 300 && hasSignal(CONFIG_CHECK_SIGNAL); i++) await Bun.sleep(10);
    } finally {
      stopSignalListener();
    }

    expect(hasSignal(CONFIG_CHECK_SIGNAL)).toBe(false);
    expect(getConfig()).toBe(previous);
  });
});
