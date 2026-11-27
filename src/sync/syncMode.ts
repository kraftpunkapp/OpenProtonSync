/**
 * Sync mode helpers.
 */

import { SYNC_MODES, type SyncDir, type SyncMode } from '../config.js';
import { normalizeRemoteRoot } from './paths.js';

/** Return true when value is one of the supported sync modes. */
export function isSyncMode(value: unknown): value is SyncMode {
  return (SYNC_MODES as readonly unknown[]).includes(value);
}

/** Add-only mappings never delete anything on Proton Drive. */
export function allowsRemoteDelete(mode: SyncMode | undefined): boolean {
  return mode !== 'upload_add';
}

/**
 * True when one Drive folder is the other or contains it, compared by path segments.
 * Segments are compared once Unicode-normalized, as the Drive name lookup resolves them
 * (proton/utils.ts): NFC and NFD spellings reach the same folder.
 */
function remoteRootsOverlap(first: string, second: string): boolean {
  const segments = (path: string) =>
    normalizeRemoteRoot(path)
      .split('/')
      .filter(Boolean)
      .map((segment) => segment.normalize('NFC'));
  const a = segments(first);
  const b = segments(second);
  const length = Math.min(a.length, b.length);
  return a.slice(0, length).every((segment, i) => segment === b[i]);
}

/**
 * An add-only Drive folder must be out of reach of every mapping that can delete.
 * Return the error describing the first offending pair, or null.
 */
export function findRemoteRootConflict(syncDirs: SyncDir[]): string | null {
  const describe = (dir: SyncDir) =>
    `${dir.source_path} -> ${normalizeRemoteRoot(dir.remote_root || '/')}`;

  for (const kept of syncDirs.filter((dir) => !allowsRemoteDelete(dir.sync_mode))) {
    const other = syncDirs.find(
      (dir) =>
        allowsRemoteDelete(dir.sync_mode) &&
        remoteRootsOverlap(kept.remote_root || '/', dir.remote_root || '/')
    );
    if (other) {
      return (
        `Overlapping Drive folders: add-only mapping ${describe(kept)} overlaps ` +
        `${describe(other)} [${other.sync_mode || 'upload'}], which can delete on Drive. ` +
        'Use separate Drive folders.'
      );
    }
  }
  return null;
}
