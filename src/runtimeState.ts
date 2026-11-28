/**
 * What the running process knows and other processes (the menu bar) need: Proton connection,
 * storage quota and downloads in progress. Stored as flags. No user name is ever stored.
 *
 * Recording a state must never make a transfer or the sync fail: write errors are only logged.
 */

import { ALL_VARIANTS, clearFlag, getFlagData, hasFlag, setFlag } from './flags.js';
import { logger } from './logger.js';
import type { StorageQuota } from './proton/quota.js';

const AUTH_FLAG = 'runtime_auth';
const QUOTA_FLAG = 'runtime_quota';
const DOWNLOAD_FLAG = 'runtime_download';

export type RuntimeAuth = 'authenticating' | 'authenticated' | 'failed';

let downloads = new Set<symbol>();

function record(write: () => void): void {
  try {
    write();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(`Could not record the runtime state: ${message}`);
  }
}

export function setRuntimeAuth(status: RuntimeAuth | 'unauthenticated'): void {
  record(() => {
    if (status === 'unauthenticated') clearFlag(AUTH_FLAG, ALL_VARIANTS);
    else setFlag(AUTH_FLAG, status);
  });
}

export function getRuntimeAuth(): RuntimeAuth | null {
  const status = getFlagData(AUTH_FLAG);
  return status === 'authenticating' || status === 'authenticated' || status === 'failed'
    ? status
    : null;
}

export function setRuntimeQuota(quota: StorageQuota): void {
  record(() => setFlag(QUOTA_FLAG, JSON.stringify(quota)));
}

export function getRuntimeQuota(): StorageQuota | null {
  const data = getFlagData(QUOTA_FLAG);
  if (!data) return null;
  try {
    const { usedBytes, totalBytes, checkedAt } = JSON.parse(data) as StorageQuota;
    if (!Number.isFinite(usedBytes) || !(totalBytes > 0)) return null;
    return { usedBytes, totalBytes, checkedAt };
  } catch {
    return null;
  }
}

/** Mark a download as in progress. Call the returned function once it has ended. */
export function beginDownload(): () => void {
  const token = Symbol();
  downloads.add(token);
  record(() => setFlag(DOWNLOAD_FLAG));
  return () => {
    if (downloads.delete(token) && downloads.size === 0) record(() => clearFlag(DOWNLOAD_FLAG));
  };
}

export function isDownloading(): boolean {
  return hasFlag(DOWNLOAD_FLAG);
}

/** Forget what an earlier run left behind. */
export function clearRuntimeState(): void {
  downloads = new Set();
  record(() => {
    clearFlag(AUTH_FLAG, ALL_VARIANTS);
    clearFlag(QUOTA_FLAG, ALL_VARIANTS);
    clearFlag(DOWNLOAD_FLAG);
  });
}
