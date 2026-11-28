import { beforeEach, describe, expect, test } from 'bun:test';

import { sendQuotaToDashboard, sendStatusToDashboard } from './dashboard/server.js';
import { setFlag } from './flags.js';
import {
  beginDownload,
  clearRuntimeState,
  getRuntimeAuth,
  getRuntimeQuota,
  isDownloading,
  setRuntimeAuth,
  setRuntimeQuota,
} from './runtimeState.js';
import { resetDb } from './test/harness.js';

const quota = { usedBytes: 3, totalBytes: 30, checkedAt: 1000 };

beforeEach(() => {
  resetDb();
  clearRuntimeState();
});

describe('runtime state', () => {
  test('keeps only the last auth status', () => {
    setRuntimeAuth('authenticating');
    setRuntimeAuth('failed');
    expect(getRuntimeAuth()).toBe('failed');
    setRuntimeAuth('unauthenticated');
    expect(getRuntimeAuth()).toBeNull();
  });

  test('round-trips the quota and ignores a damaged value', () => {
    setRuntimeQuota(quota);
    expect(getRuntimeQuota()).toEqual(quota);
    setFlag('runtime_quota', '{broken');
    expect(getRuntimeQuota()).toBeNull();
  });

  test('stays downloading until the last download ends', () => {
    const first = beginDownload();
    const second = beginDownload();
    first();
    first();
    expect(isDownloading()).toBe(true);
    second();
    expect(isDownloading()).toBe(false);
  });

  test('records the auth status and the quota even without a dashboard', () => {
    sendStatusToDashboard({ auth: { status: 'authenticated', username: 'someone' } });
    sendQuotaToDashboard(quota);
    expect(getRuntimeAuth()).toBe('authenticated');
    expect(getRuntimeQuota()).toEqual(quota);
  });

  test('clearRuntimeState removes everything', () => {
    setRuntimeAuth('failed');
    setRuntimeQuota(quota);
    beginDownload();
    clearRuntimeState();
    expect(getRuntimeAuth()).toBeNull();
    expect(getRuntimeQuota()).toBeNull();
    expect(isDownloading()).toBe(false);
  });
});
