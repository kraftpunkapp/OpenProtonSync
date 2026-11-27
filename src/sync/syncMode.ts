/**
 * Sync mode helpers.
 */

import { SYNC_MODES, type SyncMode } from '../config.js';

/** Return true when value is one of the supported sync modes. */
export function isSyncMode(value: unknown): value is SyncMode {
  return (SYNC_MODES as readonly unknown[]).includes(value);
}

/** Add-only mappings never delete anything on Proton Drive. */
export function allowsRemoteDelete(mode: SyncMode | undefined): boolean {
  return mode !== 'upload_add';
}
