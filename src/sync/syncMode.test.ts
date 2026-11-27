import { describe, expect, test } from 'bun:test';

import { SYNC_MODES, type SyncMode } from '../config.js';
import { makeTempDir, useConfig } from '../test/harness.js';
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
