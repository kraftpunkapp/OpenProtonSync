/**
 * What the menu bar shows, read from the database and the configuration file. Strictly
 * read-only: the queue helpers of `sync/queue.ts` purge finished jobs, so they are not used.
 */

import { readFileSync } from 'fs';
import { basename } from 'path';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';

import { CONFIG_FILE, DEFAULT_DASHBOARD_PORT, isUiLanguage, type UiLanguage } from '../config.js';
import { getConfigReloadError } from '../configStatus.js';
import { db, schema } from '../db/index.js';
import { SyncEventType, SyncJobStatus } from '../db/schema.js';
import { isAlreadyRunning, isPaused } from '../flags.js';
import type { StorageQuota } from '../proton/quota.js';
import {
  getRuntimeAuth,
  getRuntimeQuota,
  isDownloading,
  type RuntimeAuth,
} from '../runtimeState.js';
import { BLOCKED_RETENTION_MS, SYNCED_RETENTION_MS } from '../sync/queue.js';
import { listTwoWayErrors } from '../sync/twoWayStatus.js';

const RECENT_LIMIT = 5;

export type MenuState =
  | 'stopped'
  | 'signed_out'
  | 'blocked'
  | 'paused'
  | 'syncing'
  | 'connecting'
  | 'attention'
  | 'ok';

export interface MenuSnapshot {
  running: boolean;
  paused: boolean;
  auth: RuntimeAuth | null;
  processing: number;
  pendingReady: number;
  retry: number;
  blocked: number;
  downloading: boolean;
  twoWayErrors: number;
  configError: boolean;
  quota: StorageQuota | null;
  recent: { name: string; at: Date }[];
}

/** The first matching rule wins. */
export function decideState(s: MenuSnapshot): MenuState {
  // The process exits when the sign-in fails: say why instead of just "stopped".
  if (!s.running) return s.auth === 'failed' ? 'signed_out' : 'stopped';
  if (s.auth === 'failed') return 'signed_out';
  if (s.blocked > 0) return 'blocked';
  if (s.paused) return 'paused';
  if (s.processing + s.pendingReady > 0 || s.downloading) return 'syncing';
  if (s.auth !== 'authenticated') return 'connecting';
  if (s.retry > 0 || s.twoWayErrors > 0 || s.configError) return 'attention';
  return 'ok';
}

export function readSnapshot(now = new Date()): MenuSnapshot {
  const running = isAlreadyRunning();
  const jobs = schema.syncJobs;
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const blockedCutoff = Math.floor((now.getTime() - BLOCKED_RETENTION_MS) / 1000);
  const counts = db
    .select({
      processing: sql<number>`SUM(CASE WHEN ${jobs.status} = ${SyncJobStatus.PROCESSING} THEN 1 ELSE 0 END)`,
      pendingReady: sql<number>`SUM(CASE WHEN ${jobs.status} = ${SyncJobStatus.PENDING} AND ${jobs.retryAt} <= ${nowSeconds} THEN 1 ELSE 0 END)`,
      retry: sql<number>`SUM(CASE WHEN ${jobs.status} = ${SyncJobStatus.PENDING} AND ${jobs.retryAt} > ${nowSeconds} THEN 1 ELSE 0 END)`,
      blocked: sql<number>`SUM(CASE WHEN ${jobs.status} = ${SyncJobStatus.BLOCKED} AND ${jobs.finishedAt} >= ${blockedCutoff} THEN 1 ELSE 0 END)`,
    })
    .from(jobs)
    .get();

  const recent = db
    .select({ localPath: jobs.localPath, finishedAt: jobs.finishedAt })
    .from(jobs)
    .where(
      and(
        eq(jobs.status, SyncJobStatus.SYNCED),
        inArray(jobs.eventType, [SyncEventType.CREATE_FILE, SyncEventType.UPDATE]),
        gte(jobs.finishedAt, new Date(now.getTime() - SYNCED_RETENTION_MS))
      )
    )
    .orderBy(desc(jobs.finishedAt), desc(jobs.id))
    .limit(RECENT_LIMIT)
    .all();

  return {
    running,
    paused: running && isPaused(),
    auth: getRuntimeAuth(),
    processing: running ? (counts?.processing ?? 0) : 0,
    pendingReady: counts?.pendingReady ?? 0,
    retry: counts?.retry ?? 0,
    blocked: counts?.blocked ?? 0,
    downloading: running && isDownloading(),
    twoWayErrors: listTwoWayErrors().length,
    configError: getConfigReloadError() !== null,
    quota: running ? getRuntimeQuota() : null,
    recent: recent.map((job) => ({ name: basename(job.localPath), at: job.finishedAt! })),
  };
}

/** Read directly: loading the configuration validates it, logs and may reject it. */
export function readPreferences(): { language: UiLanguage; port: number } {
  let raw: { ui_language?: unknown; dashboard_port?: unknown } = {};
  try {
    raw = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) ?? {};
  } catch {
    // Missing or damaged: the defaults.
  }
  const { ui_language: language, dashboard_port: port } = raw;
  const validPort =
    typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
  return {
    language: isUiLanguage(language) ? language : 'fr',
    port: validPort ? port : DEFAULT_DASHBOARD_PORT,
  };
}
