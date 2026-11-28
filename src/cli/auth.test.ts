/**
 * Token refreshes during the restoration of a stored session. Only `fetch` and the in-memory
 * keytar of the test preload are used: nothing reaches Proton or the system keychain.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getStoredCredentials, storeCredentials, type StoredCredentials } from '../keychain.js';
import { memoryKeytar } from '../test/memoryKeytar.js';
import { createClientFromTokens } from './auth.js';
import { authenticateWithStatus } from './start.js';

const originalFetch = globalThis.fetch;

const stored: StoredCredentials = {
  UID: 'uid',
  AccessToken: 'old',
  RefreshToken: 'old-refresh',
  SaltedKeyPass: 'pass',
  UserID: 'user',
  username: 'someone',
  passwordMode: 1,
};

/** Requests seen, as "METHOD /path token". */
let calls: string[];

/**
 * A Proton API whose access token "old" has expired. `refresh` rotates the single-use refresh
 * token; `afterRefresh` answers every other request once the client has a new token.
 */
function fakeApi(afterRefresh: (path: string, attempt: number) => Response | Promise<Response>) {
  let attempt = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const headers = new Headers(init?.headers);
    const token = (headers.get('Authorization') ?? '').replace('Bearer ', '');
    if (path.endsWith('/auth/refresh')) {
      const { RefreshToken } = JSON.parse(String(init?.body)) as { RefreshToken: string };
      calls.push(`${init?.method} ${path} ${RefreshToken}`);
      if (RefreshToken !== 'old-refresh') {
        return Response.json({ Code: 10013, Error: 'Invalid refresh token' }, { status: 400 });
      }
      return Response.json({ Code: 1000, AccessToken: 'new', RefreshToken: 'new-refresh' });
    }
    calls.push(`${init?.method} ${path} ${token}`);
    if (token === 'old') return Response.json({ Code: 401 }, { status: 401 });
    if (path.endsWith('/core/v4/users')) attempt++;
    return afterRefresh(path, attempt);
  }) as unknown as typeof fetch;
}

const user = () => Response.json({ Code: 1000, User: { ID: 'user', Name: 'n', Keys: [] } });

beforeEach(async () => {
  calls = [];
  memoryKeytar.entries.clear();
  await storeCredentials(stored);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  memoryKeytar.entries.clear();
});

describe('a 401 while restoring the stored session', () => {
  test('stores the refreshed tokens even if a later restore call fails', async () => {
    fakeApi((path) =>
      path.endsWith('/core/v4/users')
        ? user()
        : Response.json({ Code: 2000, Error: 'Unavailable' }, { status: 500 })
    );

    await expect(createClientFromTokens(stored)).rejects.toThrow('Unavailable');

    expect(await getStoredCredentials()).toEqual({
      ...stored,
      AccessToken: 'new',
      RefreshToken: 'new-refresh',
    });
  });

  test('a retry at startup restores with the stored refreshed tokens', async () => {
    fakeApi((path, attempt) => {
      if (attempt === 1 && path.endsWith('/core/v4/addresses')) {
        throw new TypeError('fetch failed');
      }
      if (attempt === 2) {
        return Response.json({ Code: 2000, Error: 'Stop here' }, { status: 422 });
      }
      return user();
    });

    await expect(authenticateWithStatus()).rejects.toThrow('Stop here');

    expect(calls).toEqual([
      'GET /core/v4/users old',
      'POST /auth/refresh old-refresh',
      'GET /core/v4/users new',
      'GET /core/v4/addresses new',
      'GET /core/v4/users new',
    ]);
  });
});
