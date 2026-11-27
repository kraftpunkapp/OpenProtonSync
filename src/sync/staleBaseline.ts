/**
 * Two-way baselines that no longer apply.
 *
 * A remote_sync_state row means "this node was in sync at this path during two-way sync". It
 * stays trustworthy only while its mapping remains two-way on the same Drive folder. Once the
 * mapping is removed, switched to upload or upload_add, or pointed at another Drive folder,
 * local deletes are no longer tracked against it: a row left behind would turn a file deleted
 * meanwhile into a remote delete when two-way sync resumes. Purging only ever makes the next
 * pass more conservative (download or keep both copies), never destructive.
 */

import { and, eq } from 'drizzle-orm';
import { db, run, type Tx } from '../db/index.js';
import { remoteSyncState } from '../db/schema.js';
import { logger } from '../logger.js';
import type { SyncDir } from '../config.js';
import { buildRemotePath, normalizeLocalRoot, normalizeRemoteRoot } from './paths.js';

/** Each two-way mapping, by normalized local folder. Unreadable entries are left out. */
function twoWayMappings(syncDirs: unknown): Map<string, SyncDir> {
  const mappings = new Map<string, SyncDir>();
  if (!Array.isArray(syncDirs)) return mappings;
  for (const dir of syncDirs as unknown[]) {
    if (typeof dir !== 'object' || dir === null) continue;
    const {
      source_path: sourcePath,
      remote_root: remoteRoot,
      sync_mode: mode,
    } = dir as Record<string, unknown>;
    if (mode !== 'two_way' || typeof sourcePath !== 'string' || !sourcePath) continue;
    try {
      const source = normalizeLocalRoot(sourcePath);
      const root = normalizeRemoteRoot(typeof remoteRoot === 'string' ? remoteRoot : '/');
      mappings.set(source, { source_path: source, remote_root: root, sync_mode: 'two_way' });
    } catch {
      // An invalid Drive folder keeps no baseline.
    }
  }
  return mappings;
}

/** True when the mapping still pairs the local path of a row with its remote path. */
function stillPaired(mapping: SyncDir, localPath: string, remotePath: string): boolean {
  return buildRemotePath(mapping, localPath)?.normalize('NFC') === remotePath.normalize('NFC');
}

function purge(syncDirs: unknown, tx: Tx): number {
  const mappings = twoWayMappings(syncDirs);
  const rows = tx
    .select({
      sourcePath: remoteSyncState.sourcePath,
      nodeUid: remoteSyncState.nodeUid,
      localPath: remoteSyncState.localPath,
      remotePath: remoteSyncState.remotePath,
    })
    .from(remoteSyncState)
    .all();
  const stalePaths = new Set<string>();
  const staleRows: typeof rows = [];
  for (const row of rows) {
    const mapping = mappings.get(row.sourcePath);
    if (!mapping) stalePaths.add(row.sourcePath);
    else if (!stillPaired(mapping, row.localPath, row.remotePath)) staleRows.push(row);
  }
  let purged = 0;
  for (const sourcePath of stalePaths) {
    purged += run(
      tx.delete(remoteSyncState).where(eq(remoteSyncState.sourcePath, sourcePath))
    ).changes;
  }
  for (const row of staleRows) {
    purged += run(
      tx
        .delete(remoteSyncState)
        .where(
          and(
            eq(remoteSyncState.sourcePath, row.sourcePath),
            eq(remoteSyncState.nodeUid, row.nodeUid)
          )
        )
    ).changes;
  }
  return purged;
}

/**
 * Forget the two-way baseline of every local folder that is not a two-way mapping of
 * `syncDirs`, and every entry whose local and remote paths the mapping no longer pairs (another Drive
 * folder). `syncDirs` may come
 * unvalidated from a configuration about to be saved: whatever cannot be read keeps nothing.
 */
export function purgeStaleTwoWayBaselines(syncDirs: unknown, tx?: Tx): number {
  const purged = tx ? purge(syncDirs, tx) : db.transaction((inner) => purge(syncDirs, inner));
  if (purged > 0) {
    logger.info(`[two-way beta] Forgot ${purged} baseline entries of mappings no longer two-way`);
  }
  return purged;
}
