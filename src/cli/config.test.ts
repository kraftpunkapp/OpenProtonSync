import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'fs';

import { CONFIG_FILE, type Config } from '../config.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { SYNC_MODE_CHOICES, syncDirCommand } from './config.js';

function savedConfig(): Config {
  return JSON.parse(readFileSync(CONFIG_FILE, 'utf-8')) as Config;
}

describe('config sync-dir modes', () => {
  const spies: { mockRestore: () => void }[] = [];

  beforeEach(() => {
    useConfig({});
    resetDb();
    spies.push(spyOn(console, 'log').mockImplementation(() => {}));
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test('--add-only creates an add-only mapping', async () => {
    const sourcePath = makeTempDir();

    await syncDirCommand({ add: sourcePath, remote: '/Backup', addOnly: true });

    expect(savedConfig().sync_dirs).toEqual([
      { source_path: sourcePath, remote_root: '/Backup', sync_mode: 'upload_add' },
    ]);
  });

  test('--add-only cannot be combined with --two-way', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    const exit = spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit');
    });
    spies.push(errors, exit);

    await expect(
      syncDirCommand({ add: makeTempDir(), addOnly: true, twoWay: true })
    ).rejects.toThrow('exit');

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toHaveBeenCalledWith('--add-only and --two-way cannot be used together');
    expect(savedConfig().sync_dirs).toEqual([]);
  });

  test('--add-only requires --add', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    const exit = spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit');
    });
    spies.push(errors, exit);

    await expect(syncDirCommand({ addOnly: true })).rejects.toThrow('exit');

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toHaveBeenCalledWith('--add-only requires --add <path>');
    expect(savedConfig().sync_dirs).toEqual([]);
  });

  test('offers the three modes interactively, upload first', () => {
    expect(SYNC_MODE_CHOICES).toEqual([
      { name: 'Local → Drive', value: 'upload' },
      { name: 'Local → Drive, add only (never delete on Drive)', value: 'upload_add' },
      { name: 'Two-way (beta)', value: 'two_way' },
    ]);
  });
});
