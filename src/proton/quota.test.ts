import { afterEach, describe, expect, test } from 'bun:test';

import { ProtonAuth } from '../auth.js';
import { formatBytes, parseStorageQuota, startQuotaMonitor, type StorageQuota } from './quota.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('parseStorageQuota', () => {
  test('prefers the Drive fields', () => {
    const user = { UsedSpace: 5, MaxSpace: 50, UsedDriveSpace: 3, MaxDriveSpace: 30 };

    expect(parseStorageQuota(user, 1000)).toEqual({
      usedBytes: 3,
      totalBytes: 30,
      checkedAt: 1000,
    });
  });

  test('falls back to the global fields', () => {
    const user = { UsedSpace: 5, MaxSpace: 50, UsedDriveSpace: 3, MaxDriveSpace: 0 };

    expect(parseStorageQuota(user, 1000)).toEqual({
      usedBytes: 5,
      totalBytes: 50,
      checkedAt: 1000,
    });
  });

  test('is null without a positive total', () => {
    expect(parseStorageQuota({}, 1000)).toBeNull();
    expect(parseStorageQuota({ UsedSpace: 5, MaxSpace: 0 }, 1000)).toBeNull();
  });
});

describe('formatBytes', () => {
  test('uses French units and a decimal comma', () => {
    expect(formatBytes(0, 'fr')).toBe('0 o');
    expect(formatBytes(1536, 'fr')).toBe('1,5 Ko');
    expect(formatBytes(3 * 1024 ** 3, 'fr')).toBe('3 Go');
    expect(formatBytes(2 * 1024 ** 4, 'fr')).toBe('2 To');
  });

  test('uses English units and a decimal point', () => {
    expect(formatBytes(0, 'en')).toBe('0 B');
    expect(formatBytes(1536, 'en')).toBe('1.5 KB');
    expect(formatBytes(5.25 * 1024 ** 2, 'en')).toBe('5.3 MB');
  });

  test('never shows 1024 of a unit', () => {
    expect(formatBytes(1024 ** 2 - 1, 'en')).toBe('1 MB');
  });
});

describe('startQuotaMonitor', () => {
  test('reads at once then periodically, keeping the last value on failure', async () => {
    const published: number[] = [];
    let reads = 0;
    const monitor = startQuotaMonitor(
      async () => {
        reads++;
        if (reads === 2) throw new Error('offline');
        if (reads === 3) return {};
        return { UsedSpace: reads, MaxSpace: 100 };
      },
      (quota: StorageQuota) => published.push(quota.usedBytes),
      5
    );

    while (reads < 4) await Bun.sleep(5);
    await monitor.stop();

    expect(published.slice(0, 2)).toEqual([1, 4]);
  });

  test('stops reading once stopped, after the read in progress', async () => {
    let reads = 0;
    let finished = false;
    const monitor = startQuotaMonitor(
      async () => {
        reads++;
        await Bun.sleep(20);
        finished = true;
        return {};
      },
      () => {},
      5
    );

    await monitor.stop();
    expect(finished).toBe(true);
    await Bun.sleep(20);
    expect(reads).toBe(1);
  });
});

describe('ProtonAuth.fetchUser', () => {
  test('is a GET whose token refresh goes through the persisting callback', async () => {
    let expired = false;
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method} ${new URL(url).pathname}`);
      if (url.endsWith('/auth/refresh')) {
        return Response.json({ Code: 1000, AccessToken: 'new', RefreshToken: 'new-refresh' });
      }
      if (url.endsWith('/core/v4/addresses')) return Response.json({ Code: 1000, Addresses: [] });
      if (expired) {
        expired = false;
        return Response.json({ Code: 401 }, { status: 401 });
      }
      return Response.json({ Code: 1000, User: { ID: 'user', Name: 'n', MaxSpace: 10 } });
    }) as unknown as typeof fetch;

    const auth = new ProtonAuth();
    await auth.restoreSession({
      UID: 'uid',
      AccessToken: 'old',
      RefreshToken: 'old-refresh',
      SaltedKeyPass: 'pass',
      UserID: 'user',
      passwordMode: 1,
    });
    const persisted: string[] = [];
    auth.onTokenRefresh = async () => {
      await auth.refreshToken();
      persisted.push(auth.getReusableCredentials().RefreshToken);
    };
    calls.length = 0;
    expired = true;

    expect((await auth.fetchUser()).MaxSpace).toBe(10);
    expect(persisted).toEqual(['new-refresh']);
    expect(calls).toEqual(['GET /core/v4/users', 'POST /auth/refresh', 'GET /core/v4/users']);
  });
});
