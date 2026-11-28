import { beforeEach, describe, expect, test } from 'bun:test';
import { writeFileSync, rmSync } from 'fs';

import { CONFIG_FILE, ensureConfigDir } from '../config.js';
import { db, schema } from '../db/index.js';
import { acquireRunLock, releaseRunLock } from '../flags.js';
import { beginDownload, clearRuntimeState, setRuntimeAuth } from '../runtimeState.js';
import { resetDb } from '../test/harness.js';
import { decideState, readPreferences, readSnapshot, type MenuSnapshot } from './status.js';

const idle: MenuSnapshot = {
  running: true,
  paused: false,
  auth: 'authenticated',
  processing: 0,
  pendingReady: 0,
  retry: 0,
  blocked: 0,
  downloading: false,
  twoWayErrors: 0,
  configError: false,
  quota: null,
  recent: [],
};

const state = (changes: Partial<MenuSnapshot>) => decideState({ ...idle, ...changes });

describe('decideState', () => {
  test.each([
    [{}, 'ok'],
    [{ running: false }, 'stopped'],
    [{ running: false, auth: 'failed' as const }, 'signed_out'],
    [{ running: false, processing: 3, downloading: true, blocked: 2 }, 'stopped'],
    [{ auth: 'failed' as const, paused: true }, 'signed_out'],
    [{ blocked: 1, processing: 2 }, 'blocked'],
    [{ paused: true, pendingReady: 4 }, 'paused'],
    [{ processing: 1, retry: 1 }, 'syncing'],
    [{ pendingReady: 1 }, 'syncing'],
    [{ downloading: true }, 'syncing'],
    [{ auth: 'authenticating' as const }, 'connecting'],
    [{ auth: null }, 'connecting'],
    [{ retry: 1 }, 'attention'],
    [{ twoWayErrors: 1 }, 'attention'],
    [{ configError: true }, 'attention'],
  ])('%j is %s', (changes, expected) => {
    expect(state(changes)).toBe(expected as ReturnType<typeof decideState>);
  });
});

const now = new Date('2026-11-28T12:00:00Z');
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

type JobRow = typeof schema.syncJobs.$inferInsert;

function addJob(name: string, changes: Partial<JobRow>): void {
  db.insert(schema.syncJobs)
    .values({
      eventType: 'CREATE_FILE',
      localPath: `/tmp/src/${name}`,
      remotePath: `/remote/${name}`,
      status: 'SYNCED',
      ...changes,
    })
    .run();
}

describe('readSnapshot', () => {
  beforeEach(() => {
    resetDb();
    clearRuntimeState();
  });

  test('lists the five latest uploads and removes nothing', () => {
    for (let i = 1; i <= 6; i++) addJob(`f${i}`, { finishedAt: hoursAgo(7 - i) });
    addJob('gone', { eventType: 'DELETE', finishedAt: hoursAgo(0.1) });
    addJob('old', { finishedAt: hoursAgo(25) });
    addJob('ancient-block', { status: 'BLOCKED', finishedAt: hoursAgo(24 * 8) });
    const before = db.select().from(schema.syncJobs).all().length;

    const snapshot = readSnapshot(now);

    expect(snapshot.recent.map((file) => file.name)).toEqual(['f6', 'f5', 'f4', 'f3', 'f2']);
    expect(snapshot.blocked).toBe(0);
    expect(db.select().from(schema.syncJobs).all().length).toBe(before);
  });

  test('counts the queue of a running process', () => {
    acquireRunLock();
    setRuntimeAuth('authenticated');
    addJob('a', { status: 'PROCESSING' });
    addJob('b', { status: 'PENDING', retryAt: hoursAgo(1) });
    addJob('c', { status: 'PENDING', retryAt: hoursAgo(-1) });
    addJob('d', { status: 'BLOCKED', finishedAt: hoursAgo(1) });
    beginDownload();

    expect(readSnapshot(now)).toMatchObject({
      running: true,
      auth: 'authenticated',
      processing: 1,
      pendingReady: 1,
      retry: 1,
      blocked: 1,
      downloading: true,
    });
    releaseRunLock();
  });

  test('ignores what a stopped process left behind', () => {
    addJob('a', { status: 'PROCESSING' });
    beginDownload();

    expect(readSnapshot(now)).toMatchObject({
      running: false,
      processing: 0,
      downloading: false,
      quota: null,
    });
  });
});

describe('readPreferences', () => {
  const fallback = { language: 'fr' as const, port: 4242 };
  const write = (content: string) => {
    ensureConfigDir();
    writeFileSync(CONFIG_FILE, content);
  };

  test('falls back without a configuration, with broken JSON or with bad values', () => {
    rmSync(CONFIG_FILE, { force: true });
    expect(readPreferences()).toEqual(fallback);
    write('{broken');
    expect(readPreferences()).toEqual(fallback);
    write('{"dashboard_port": "x", "ui_language": "de"}');
    expect(readPreferences()).toEqual(fallback);
    write('null');
    expect(readPreferences()).toEqual(fallback);
  });

  test('reads the language and port', () => {
    write('{"dashboard_port": 5000, "ui_language": "en"}');
    expect(readPreferences()).toEqual({ language: 'en', port: 5000 });
  });
});
