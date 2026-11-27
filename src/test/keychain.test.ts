import { afterEach, describe, expect, mock, test } from 'bun:test';

import { deleteStoredCredentials, getStoredCredentials, storeCredentials } from '../keychain.js';
import type { StoredCredentials } from '../keychain.js';
import { keytarModule, memoryKeytar } from './memoryKeytar.js';

const credentials: StoredCredentials = {
  UID: 'test-uid',
  AccessToken: 'test-access',
  RefreshToken: 'test-refresh',
  SaltedKeyPass: 'test-keypass',
  UserID: 'test-user',
  username: 'test@example.test',
  passwordMode: 1,
};

async function installedKeytar(): Promise<unknown> {
  return (await import('keytar')).default;
}

// Captured before this file mocks anything: only the preload can make it true.
const preloaded = (await installedKeytar()) === memoryKeytar;

/**
 * Every test must check this before calling a keychain function: without the preload,
 * the installed module is the real keytar and nothing may be called.
 */
async function requireMemoryKeytar(): Promise<void> {
  if (!preloaded || (await installedKeytar()) !== memoryKeytar) {
    throw new Error('keytar is not mocked: run "bun test" from the repo root');
  }
}

// On Linux the application stores credentials in a file and never calls keytar.
describe.skipIf(process.platform === 'linux')('keychain isolation', () => {
  afterEach(() => {
    // Without the preload, installing the double here would defeat requireMemoryKeytar.
    if (!preloaded) return;
    mock.module('keytar', () => keytarModule(memoryKeytar));
    memoryKeytar.entries.clear();
  });

  test('the preload keeps credentials in memory', async () => {
    await requireMemoryKeytar();
    await storeCredentials(credentials);
    expect(memoryKeytar.entries.size).toBe(1);
    expect(await getStoredCredentials()).toEqual(credentials);
    await deleteStoredCredentials();
    expect(await getStoredCredentials()).toBeNull();
  });

  test('refuses any keytar that is not a test double', async () => {
    await requireMemoryKeytar();
    // Stands for the real keytar: same shape, no marker.
    const calls: string[] = [];
    const unmarked = {
      getPassword: async () => {
        calls.push('get');
        return null;
      },
      setPassword: async () => {
        calls.push('set');
      },
      deletePassword: async () => {
        calls.push('delete');
        return false;
      },
    };
    mock.module('keytar', () => keytarModule(unmarked));
    expect(await installedKeytar()).toBe(unmarked);

    await expect(getStoredCredentials()).rejects.toThrow('real keychain');
    await expect(storeCredentials(credentials)).rejects.toThrow('real keychain');
    await expect(deleteStoredCredentials()).rejects.toThrow('real keychain');
    expect(calls).toEqual([]);
  });
});
