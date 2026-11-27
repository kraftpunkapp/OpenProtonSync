/**
 * Proton Drive storage quota, read from the user information. Strictly read-only.
 */

import type { UiLanguage } from '../config.js';
import { logger } from '../logger.js';

// ============================================================================
// Types
// ============================================================================

export interface StorageQuota {
  usedBytes: number;
  totalBytes: number;
  checkedAt: number;
}

/** The space fields of the Proton user information. */
export interface UserSpace {
  UsedSpace?: number;
  MaxSpace?: number;
  UsedDriveSpace?: number;
  MaxDriveSpace?: number;
}

export interface QuotaMonitor {
  /** Stop reading. Resolves once the read in progress, if any, has finished. */
  stop: () => Promise<void>;
}

// ============================================================================
// Constants
// ============================================================================

const QUOTA_INTERVAL_MS = 60 * 60 * 1000;

const UNITS: Record<UiLanguage, string[]> = {
  en: ['B', 'KB', 'MB', 'GB', 'TB'],
  fr: ['o', 'Ko', 'Mo', 'Go', 'To'],
};

// ============================================================================
// Functions
// ============================================================================

/** The Drive quota when the account has one, otherwise the global one. */
export function parseStorageQuota(user: UserSpace, now: number): StorageQuota | null {
  const drive = (user.MaxDriveSpace ?? 0) > 0;
  const totalBytes = (drive ? user.MaxDriveSpace : user.MaxSpace) ?? 0;
  if (!(totalBytes > 0)) return null;
  const usedBytes = (drive ? user.UsedDriveSpace : user.UsedSpace) ?? 0;
  return { usedBytes, totalBytes, checkedAt: now };
}

/** Format a size in base 1024, with at most one decimal. */
export function formatBytes(bytes: number, language: UiLanguage): string {
  const units = UNITS[language];
  const round = (value: number) => Math.round(value * 10) / 10;
  let value = bytes;
  let unit = 0;
  while (round(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const number = String(round(value));
  return `${language === 'fr' ? number.replace('.', ',') : number} ${units[unit]}`;
}

/**
 * Read the quota now and then every hour. A failed or empty read publishes nothing, so that the
 * last value stays; it is only logged.
 */
export function startQuotaMonitor(
  read: () => Promise<UserSpace>,
  publish: (quota: StorageQuota) => void,
  intervalMs = QUOTA_INTERVAL_MS
): QuotaMonitor {
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const refresh = (): void => {
    if (inFlight) return;
    inFlight = (async () => {
      try {
        const quota = parseStorageQuota(await read(), Date.now());
        if (stopped) return;
        if (quota) publish(quota);
        else logger.debug('Proton Drive storage quota not provided');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`Could not read the Proton Drive storage quota: ${message}`);
      } finally {
        inFlight = null;
      }
    })();
  };

  refresh();
  const timer = setInterval(refresh, intervalMs);
  timer.unref();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}
