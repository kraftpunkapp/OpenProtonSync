/**
 * Opt-in two-way sync beta.
 *
 * Remote changes are reconciled against a persisted baseline. Downloads are
 * atomic, remote deletes are recoverable, and simultaneous edits keep both
 * versions. Upload-only mappings never enter this module.
 */

import { existsSync, lstatSync, statSync, writeFileSync } from 'fs';
import { mkdir, open, readdir, rename, rm, rmdir, stat, utimes } from 'fs/promises';
import { dirname, join, relative, resolve, sep } from 'path';
import { and, eq, like, or } from 'drizzle-orm';
import { db, type Tx } from '../db/index.js';
import { fileState, nodeMapping, remoteSyncState, SyncEventType } from '../db/schema.js';
import { logger } from '../logger.js';
import { beginDownload } from '../runtimeState.js';
import type { Config, SyncDir } from '../config.js';
import type { NodeData, ProtonDriveClient } from '../proton/types.js';
import { traverseRemotePath } from '../proton/utils.js';
import { createEventCursorTracker, type MappingCursor } from './eventCursor.js';
import { computeFileSha1, deleteChangeToken, getFileState, storeFileState } from './fileState.js';
import {
  APPLE_DOUBLE_PREFIX,
  isMacMetadataName,
  isMacMetadataPath,
  isPathExcluded,
} from './exclusions.js';
import { buildRemotePath, isLocalPathInside, normalizeRemoteRoot } from './paths.js';
import { deleteNodeMapping, setNodeMapping } from './nodes.js';
import { enqueueJob, hasQueuedUpload, requeueBlockedJobs } from './queue.js';
import { allowsRemoteDelete } from './syncMode.js';
import { markRemoteApplication } from './remoteEcho.js';
import { purgeStaleTwoWayBaselines } from './staleBaseline.js';
import { clearTwoWayError, listTwoWayErrors, setTwoWayError } from './twoWayStatus.js';

const REMOTE_RECONCILE_INTERVAL_MS = 15 * 60 * 1000;
const RECONCILIATION_ABORTED = 'Reconciliation aborted: two-way sync stopped';

type StoredRemoteState = typeof remoteSyncState.$inferSelect;

export interface TwoWayHandle {
  /**
   * Stop checking, and resolve once the reconciliations in progress have finished or aborted.
   * Must not be awaited from inside a reconciliation.
   */
  stop(): Promise<void>;
}

export interface TwoWayOptions {
  /** False for a one-shot pass: reconcile once, without event subscription or periodic timer. */
  subscribe?: boolean;
  /** Delay between two periodic checks; overridden by tests. */
  intervalMs?: number;
  /** Aborting it stops the sync, even before the handle is returned. */
  signal?: AbortSignal;
}

export type TwoWayFileAction = 'baseline' | 'download' | 'conflict' | 'keep_local';

export function decideTwoWayFileAction(input: {
  hasPrevious: boolean;
  hashesMatch: boolean;
  remoteChanged: boolean;
  localChanged: boolean;
}): TwoWayFileAction {
  if (input.hashesMatch) return 'baseline';
  if (!input.hasPrevious) return 'conflict';
  if (input.remoteChanged && input.localChanged) return 'conflict';
  if (input.remoteChanged) return 'download';
  return 'keep_local';
}

export type MissingLocalAction = 'download' | 'propagate_local_delete';

/** A file known to the last pass and missing locally was deleted locally, unless the remote changed. */
export function decideMissingLocalAction(input: {
  hasPrevious: boolean;
  remoteChanged: boolean;
}): MissingLocalAction {
  return !input.hasPrevious || input.remoteChanged ? 'download' : 'propagate_local_delete';
}

export type RemoteGoneAction = 'recover' | 'keep_and_reupload';

/** Deleted on one side and modified on the other: the modified version is kept. */
export function decideRemoteGoneAction(input: { localModified: boolean }): RemoteGoneAction {
  return input.localModified ? 'keep_and_reupload' : 'recover';
}

/** Same path once Unicode-normalized: macOS may return decomposed (NFD) names. */
function samePath(a: string, b: string): boolean {
  return a.normalize('NFC') === b.normalize('NFC');
}

/** Identity of an existing local entry (device and inode), without following a final symlink. */
function entryKey(path: string): string | null {
  try {
    const { dev, ino } = lstatSync(path);
    return `${dev}:${ino}`;
  } catch {
    return null;
  }
}

/**
 * Same local entry: the same path once Unicode-normalized, or two spellings the volume
 * resolves to one entry (case-insensitive APFS). The filesystem answers, nothing is guessed.
 */
function sameLocalEntry(a: string, b: string): boolean {
  if (samePath(a, b)) return true;
  const key = entryKey(a);
  return key !== null && key === entryKey(b);
}

function isSameOrInside(path: string, parent: string): boolean {
  const normalized = path.normalize('NFC');
  const normalizedParent = parent.normalize('NFC');
  return normalized === normalizedParent || normalized.startsWith(`${normalizedParent}${sep}`);
}

type LocalEntryState = 'missing' | 'available' | 'unavailable';

/**
 * Whether a local entry exists, without following a final symlink first: a symlink to an
 * unmounted volume is `unavailable`, not missing, and must never pass for a local delete.
 */
function localEntryState(path: string): LocalEntryState {
  try {
    lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unavailable';
  }
  try {
    statSync(path);
    return 'available';
  } catch {
    return 'unavailable';
  }
}

/**
 * True when a local path is present, or cannot be told missing because it or one of its
 * parents up to the sync root is unavailable (for example a broken symlink).
 */
export function hasLocalEntry(sourcePath: string, localPath: string): boolean {
  let current = localPath;
  while (isLocalPathInside(current, sourcePath)) {
    const state = localEntryState(current);
    if (state === 'unavailable') return true;
    if (state === 'available') return current === localPath;
    if (current === dirname(current)) break;
    current = dirname(current);
  }
  return false;
}

// ============================================================================
// Names that collide on the local volume
// ============================================================================

/** How the volume of a local folder compares names. */
export interface VolumeNaming {
  caseInsensitive: boolean;
  normalizationInsensitive: boolean;
}

/** Assumed when the volume cannot be probed: the most collisions, so the least syncing. */
const CONSERVATIVE_NAMING: VolumeNaming = { caseInsensitive: true, normalizationInsensitive: true };
const volumeNamings = new Map<string, VolumeNaming>();

/** Key under which the volume stores a name: two names with one key are one entry. */
function namingKey(name: string, naming: VolumeNaming): string {
  const normalized = naming.normalizationInsensitive ? name.normalize('NFC') : name;
  return naming.caseInsensitive ? normalized.toLowerCase() : normalized;
}

/**
 * Ask the volume of a sync folder how it compares names, by creating a probe file in its
 * temporary folder. The filesystem answers; a dry run, or a failed probe, assumes the worst.
 */
async function probeVolumeNaming(syncDir: SyncDir, dryRun: boolean): Promise<VolumeNaming> {
  const cached = volumeNamings.get(syncDir.source_path);
  if (cached) return cached;
  if (dryRun) return CONSERVATIVE_NAMING;
  const directory = join(syncDir.source_path, '.proton-sync-tmp');
  const name = `naming-probe-${crypto.randomUUID()}-É`.normalize('NFC');
  const probe = join(directory, name);
  try {
    await mkdir(directory, { recursive: true });
    writeFileSync(probe, '', { flag: 'wx' });
    const naming = {
      caseInsensitive: localEntryState(join(directory, name.toLowerCase())) !== 'missing',
      normalizationInsensitive:
        localEntryState(join(directory, name.normalize('NFD'))) !== 'missing',
    };
    volumeNamings.set(syncDir.source_path, naming);
    return naming;
  } catch (error) {
    logger.warn(`[two-way beta] Could not probe ${syncDir.source_path}: ${errorMessage(error)}`);
    return CONSERVATIVE_NAMING;
  } finally {
    await rm(probe, { force: true }).catch(() => undefined);
  }
}

/**
 * The names of a listing that the local volume cannot hold apart (case, or NFC/NFD): such
 * siblings would share one local entry. The volume is probed only when some may collide.
 */
async function collidingNames(
  names: string[],
  syncDir: SyncDir,
  dryRun: boolean
): Promise<Set<string>> {
  const group = (naming: VolumeNaming) => {
    const byKey = new Map<string, string[]>();
    for (const name of names) {
      const key = namingKey(name, naming);
      byKey.set(key, [...(byKey.get(key) ?? []), name]);
    }
    return new Set([...byKey.values()].filter((same) => same.length > 1).flat());
  };
  if (group(CONSERVATIVE_NAMING).size === 0) return new Set();
  return group(await probeVolumeNaming(syncDir, dryRun));
}

/** A remote name that the local volume cannot tell apart from the spelling wanted. */
export interface TwoWayNameVariant {
  /** Remote path as spelled by the job (from the disk). */
  wanted: string;
  /** Remote path of the existing sibling that the volume stores under the same name. */
  existing: string;
}

interface ResolvedTwoWayPath {
  node: NodeData | null;
  collision: string | null;
  /** Set when no node has the wanted name, but a sibling has it under the volume's naming. */
  variant?: TwoWayNameVariant;
}

/**
 * Resolve a remote path of a two-way mapping below its root, refusing names that collide
 * locally on the way: `collision` is then the first colliding remote path.
 */
async function resolveTwoWayRemotePath(
  client: ProtonDriveClient,
  syncDir: SyncDir,
  remotePath: string,
  dryRun: boolean
): Promise<ResolvedTwoWayPath> {
  const rootResult = await client.getMyFilesRootFolder();
  if (!rootResult.ok || !rootResult.value) throw rootResult.error;
  const rootParts = normalizeRemoteRoot(syncDir.remote_root).split('/').filter(Boolean);
  const parts = normalizeRemoteRoot(remotePath).split('/').filter(Boolean);
  const relativeParts = parts.slice(rootParts.length);
  let currentUid = await traverseRemotePath(client, rootResult.value.uid, rootParts);
  let node: NodeData | null = null;
  for (const [index, name] of relativeParts.entries()) {
    if (!currentUid) return { node: null, collision: null };
    const children: NodeData[] = [];
    for await (const result of client.iterateFolderChildren(currentUid)) {
      if (!result.ok || !result.value) {
        throw new Error(`Could not read a remote node: ${String(result.error)}`);
      }
      children.push(result.value);
    }
    const colliding = await collidingNames(
      children.map((child) => child.name),
      syncDir,
      dryRun
    );
    if (colliding.has(name) || [...colliding].some((other) => samePath(other, name))) {
      return { node: null, collision: remotePathFor(syncDir, relativeParts.slice(0, index + 1)) };
    }
    node =
      children.find((child) => child.name === name) ??
      children.find((child) => samePath(child.name, name)) ??
      null;
    if (!node) {
      const variant = await findNameVariant(children, name, syncDir, dryRun);
      if (!variant) return { node: null, collision: null };
      const parents = relativeParts.slice(0, index);
      return {
        node: null,
        collision: null,
        variant: {
          wanted: remotePathFor(syncDir, [...parents, name]),
          existing: remotePathFor(syncDir, [...parents, variant.name]),
        },
      };
    }
    currentUid = node.type === 'folder' ? node.uid : null;
    if (!currentUid && index < relativeParts.length - 1) return { node: null, collision: null };
  }
  return { node, collision: null };
}

/** The sibling that the local volume stores under the same name as `name`, if any. */
async function findNameVariant(
  children: NodeData[],
  name: string,
  syncDir: SyncDir,
  dryRun: boolean
): Promise<NodeData | null> {
  const loose = (other: string) =>
    namingKey(other, CONSERVATIVE_NAMING) === namingKey(name, CONSERVATIVE_NAMING);
  const candidates = children.filter((child) => loose(child.name));
  if (candidates.length === 0) return null;
  const naming = await probeVolumeNaming(syncDir, dryRun);
  const key = namingKey(name, naming);
  return candidates.find((child) => namingKey(child.name, naming) === key) ?? null;
}

/** Start of the error of an upload job blocked by names the local volume cannot hold apart. */
export const TWO_WAY_COLLISION_BLOCK =
  'Names collide on this disk (case or accents), not uploaded: ';

/** Why an upload of a two-way mapping must not run as it is. */
export type TwoWayUploadConflict =
  | { kind: 'collision'; path: string }
  | ({ kind: 'variant' } & TwoWayNameVariant);

/**
 * For an upload of a two-way mapping:
 * - `collision`: a remote path on its way collides locally with a sibling. The upload would
 *   land in one of the siblings at random.
 * - `variant`: a name on its way has no remote match, but a remote sibling has the same name
 *   for the local volume (for example a local case-only rename). The upload would create a
 *   remote sibling that collides with it.
 */
export async function findTwoWayUploadConflict(
  client: ProtonDriveClient,
  syncDir: SyncDir,
  remotePath: string,
  dryRun: boolean
): Promise<TwoWayUploadConflict | null> {
  const resolved = await resolveTwoWayRemotePath(client, syncDir, remotePath, dryRun);
  if (resolved.collision) return { kind: 'collision', path: resolved.collision };
  if (resolved.variant) return { kind: 'variant', ...resolved.variant };
  return null;
}

/**
 * The spelling on disk of a local path below the sync root: each name as the directory
 * lists it, the entry being the one the given name resolves to. Null when it cannot be read.
 */
export async function localPathOnDisk(
  sourcePath: string,
  localPath: string
): Promise<string | null> {
  if (!isLocalPathInside(localPath, sourcePath)) return null;
  let current = sourcePath;
  for (const part of relative(sourcePath, localPath).split(sep).filter(Boolean)) {
    let names: string[];
    try {
      names = await readdir(current);
    } catch {
      return null;
    }
    const directory = current;
    const name = names.includes(part)
      ? part
      : names.find((other) => sameLocalEntry(join(directory, other), join(directory, part)));
    if (!name) return null;
    current = join(current, name);
  }
  return current;
}

function safeRelativePath(parts: string[]): string {
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\0')) {
      throw new Error(`Unsafe remote path component: ${JSON.stringify(part)}`);
    }
  }
  return parts.join(sep);
}

function localPathFor(syncDir: SyncDir, parts: string[]): string {
  const candidate = resolve(syncDir.source_path, safeRelativePath(parts));
  if (!isLocalPathInside(candidate, syncDir.source_path)) {
    throw new Error(`Remote path escapes local sync root: ${parts.join('/')}`);
  }
  return candidate;
}

function remotePathFor(syncDir: SyncDir, parts: string[]): string {
  const suffix = parts.join('/');
  const root = normalizeRemoteRoot(syncDir.remote_root);
  return suffix ? (root === '/' ? `/${suffix}` : `${root}/${suffix}`) : root;
}

function getStates(sourcePath: string): Map<string, StoredRemoteState> {
  return new Map(
    db
      .select()
      .from(remoteSyncState)
      .where(eq(remoteSyncState.sourcePath, sourcePath))
      .all()
      .map((state) => [state.nodeUid, state])
  );
}

function storeRemoteState(
  syncDir: SyncDir,
  node: NodeData,
  localPath: string,
  remotePath: string,
  dryRun: boolean
): void {
  if (dryRun) return;
  db.insert(remoteSyncState)
    .values({
      sourcePath: syncDir.source_path,
      nodeUid: node.uid,
      localPath,
      remotePath,
      parentNodeUid: node.parentUid ?? '',
      isDirectory: node.type === 'folder',
      revisionUid: node.activeRevision?.uid,
      contentSha1: node.activeRevision?.claimedDigests?.sha1,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [remoteSyncState.sourcePath, remoteSyncState.nodeUid],
      set: {
        localPath,
        remotePath,
        parentNodeUid: node.parentUid ?? '',
        isDirectory: node.type === 'folder',
        revisionUid: node.activeRevision?.uid,
        contentSha1: node.activeRevision?.claimedDigests?.sha1,
        updatedAt: new Date(),
      },
    })
    .run();
}

function forgetRemoteState(sourcePath: string, nodeUid: string, dryRun: boolean): void {
  if (dryRun) return;
  db.delete(remoteSyncState)
    .where(and(eq(remoteSyncState.sourcePath, sourcePath), eq(remoteSyncState.nodeUid, nodeUid)))
    .run();
}

/** Forget the baseline of a local path and of everything under it. */
export function forgetRemoteStatesUnder(sourcePath: string, localPath: string, tx: Tx): void {
  const states = tx
    .select()
    .from(remoteSyncState)
    .where(eq(remoteSyncState.sourcePath, sourcePath))
    .all();
  for (const state of states) {
    if (isSameOrInside(state.localPath, localPath)) {
      tx.delete(remoteSyncState)
        .where(
          and(
            eq(remoteSyncState.sourcePath, sourcePath),
            eq(remoteSyncState.nodeUid, state.nodeUid)
          )
        )
        .run();
    }
  }
}

/**
 * Queue a job as the watcher does: its remote path spells names as on disk, so that it
 * replaces the job the watcher queues for the same change.
 */
function queueJob(
  syncDir: SyncDir,
  eventType: SyncEventType,
  localPath: string,
  changeToken: string | null,
  tx: Tx
): void {
  const remotePath = buildRemotePath(syncDir, localPath);
  if (!remotePath) throw new Error(`Local path outside its sync root: ${localPath}`);
  enqueueJob({ eventType, localPath, remotePath, changeToken }, false, tx);
}

/**
 * Queue the propagation of a local delete. The processor checks again, just before
 * trashing, that the remote node still matches the baseline.
 */
function queueLocalDelete(syncDir: SyncDir, localPath: string, dryRun: boolean): void {
  if (!allowsRemoteDelete(syncDir.sync_mode)) {
    // Add-only mappings never delete on Drive, whichever path queues the delete.
    logger.info(`[add-only] Local delete not propagated: ${localPath}`);
    return;
  }
  logger.info(`[two-way beta] Local delete to propagate: ${localPath}`);
  if (dryRun) return;
  db.transaction((tx) => queueJob(syncDir, SyncEventType.DELETE, localPath, null, tx));
}

/**
 * True when a remote node and its whole subtree are exactly what the last pass recorded at
 * this local path: nothing new, edited, moved or excluded. Throws when a listing cannot be
 * read. The UIDs checked are appended to `visited`.
 */
async function matchesBaseline(
  client: ProtonDriveClient,
  syncDir: SyncDir,
  config: Config,
  node: NodeData,
  localPath: string,
  states: Map<string, StoredRemoteState>,
  visited: string[]
): Promise<boolean> {
  const state = states.get(node.uid);
  if (!state || !samePath(state.localPath, localPath)) return false;
  if (state.isDirectory !== (node.type === 'folder')) return false;
  if (isPathExcluded(localPath, syncDir.source_path, config.exclude_patterns)) return false;
  visited.push(node.uid);
  if (node.type === 'file') return state.revisionUid === (node.activeRevision?.uid ?? null);
  if (node.type !== 'folder') return false;

  const children: NodeData[] = [];
  for await (const result of client.iterateFolderChildren(node.uid)) {
    if (!result.ok || !result.value) {
      throw new Error(`Could not read a remote node: ${String(result.error)}`);
    }
    children.push(result.value);
  }
  const names = new Set(children.map((child) => child.name));
  for (const child of children) {
    if (isMacMetadataName(child.name)) {
      // macOS metadata goes along with its folder, whether synced or not. A `._name` file
      // without `name` beside it may be a user file instead: the folder is kept.
      const appleDouble = child.name.startsWith(APPLE_DOUBLE_PREFIX);
      if (appleDouble && !names.has(child.name.slice(APPLE_DOUBLE_PREFIX.length))) return false;
      visited.push(child.uid);
      continue;
    }
    let childPath: string;
    try {
      childPath = join(localPath, safeRelativePath([child.name]));
    } catch {
      return false;
    }
    if (!(await matchesBaseline(client, syncDir, config, child, childPath, states, visited))) {
      return false;
    }
  }
  return true;
}

export type TwoWayDeleteCheck =
  | { action: 'keep'; reason: string }
  | { action: 'already_gone' }
  | { action: 'trash'; nodeUid: string; isDirectory: boolean };

/**
 * Whether the propagation of the local delete of `localPath` may trash `remotePath`. Only a
 * remote node identical to the last pass may be trashed, by the UID verified here: a node
 * never synced, edited, moved, or containing such a node is kept, and so is a path that is
 * present, or unavailable, locally.
 */
export async function checkTwoWayDelete(
  client: ProtonDriveClient,
  syncDir: SyncDir,
  config: Config,
  localPath: string,
  remotePath: string
): Promise<TwoWayDeleteCheck> {
  if (!existsSync(syncDir.source_path)) {
    return { action: 'keep', reason: 'local folder missing' };
  }
  if (hasLocalEntry(syncDir.source_path, localPath)) {
    return { action: 'keep', reason: 'present or unavailable locally' };
  }
  if (samePath(normalizeRemoteRoot(remotePath), normalizeRemoteRoot(syncDir.remote_root))) {
    return { action: 'keep', reason: 'sync root' };
  }
  const resolved = await resolveTwoWayRemotePath(client, syncDir, remotePath, false);
  if (resolved.collision) {
    return { action: 'keep', reason: `names collide locally at ${resolved.collision}` };
  }
  if (!resolved.node) return { action: 'already_gone' };
  const node = await client.getNode(resolved.node.uid);
  const states = getStates(syncDir.source_path);
  if (!(await matchesBaseline(client, syncDir, config, node, localPath, states, []))) {
    return { action: 'keep', reason: 'changed remotely or never synced' };
  }
  return { action: 'trash', nodeUid: node.uid, isDirectory: node.type === 'folder' };
}

/**
 * Record what the processor just uploaded as the baseline, so that a local delete that
 * follows can be propagated. Skipped when the remote node no longer holds that content.
 */
export async function recordUploadedBaseline(
  client: ProtonDriveClient,
  syncDir: SyncDir,
  localPath: string,
  remotePath: string,
  nodeUid: string,
  contentSha1: string | null,
  dryRun: boolean
): Promise<void> {
  if (dryRun) return;
  try {
    const node = await client.getNode(nodeUid);
    const remoteSha1 = node.activeRevision?.claimedDigests?.sha1?.toLowerCase();
    const uploaded =
      node.type === 'folder' ||
      (node.type === 'file' && Boolean(contentSha1) && remoteSha1 === contentSha1?.toLowerCase());
    if (uploaded) storeRemoteState(syncDir, node, localPath, remotePath, false);
  } catch (error) {
    // Without a baseline, the next pass compares contents: nothing is lost.
    logger.debug(`[two-way beta] No baseline recorded for ${localPath}: ${errorMessage(error)}`);
  }
}

/** `suffix` sets apart the dated folder of two copies made at the same instant. */
function datedSafetyPath(
  syncDir: SyncDir,
  kind: 'conflicts' | 'recovery',
  localPath: string,
  suffix = ''
) {
  const relativePath = relative(syncDir.source_path, localPath);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(syncDir.source_path, `.proton-sync-${kind}`, `${stamp}${suffix}`, relativePath);
}

async function moveToRecovery(syncDir: SyncDir, localPath: string, dryRun: boolean): Promise<void> {
  let recoveryPath = datedSafetyPath(syncDir, 'recovery', localPath);
  // Never merge into, or replace, what an earlier move of the same instant recovered.
  if (existsSync(recoveryPath)) recoveryPath = `${recoveryPath}-${crypto.randomUUID()}`;
  logger.warn(`[two-way beta] Remote delete preserved locally: ${localPath} -> ${recoveryPath}`);
  if (dryRun || !existsSync(localPath)) return;
  markRemoteApplication(localPath);
  await mkdir(dirname(recoveryPath), { recursive: true });
  await rename(localPath, recoveryPath);
}

async function downloadAtomic(
  client: ProtonDriveClient,
  node: NodeData,
  destination: string,
  syncDir: SyncDir,
  dryRun: boolean
): Promise<void> {
  logger.info(`[two-way beta] Downloading ${destination}`);
  if (dryRun) return;

  const done = beginDownload();
  try {
    await writeDownload(client, node, destination, syncDir);
  } finally {
    done();
  }
}

async function writeDownload(
  client: ProtonDriveClient,
  node: NodeData,
  destination: string,
  syncDir: SyncDir
): Promise<void> {
  const tempDir = join(syncDir.source_path, '.proton-sync-tmp');
  await mkdir(tempDir, { recursive: true });
  await mkdir(dirname(destination), { recursive: true });
  const tempPath = join(
    tempDir,
    `${node.uid.replace(/[^a-zA-Z0-9_-]/g, '_')}-${crypto.randomUUID()}`
  );
  const handle = await open(tempPath, 'wx');
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await handle.close();
    }
  };

  try {
    const stream = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        await handle.write(Buffer.from(chunk));
      },
      close,
      abort: close,
    });
    const downloader = await client.getFileDownloader(node.uid);
    const controller = downloader.downloadToStream(stream);
    await controller.completion();
    await close();
    markRemoteApplication(destination);
    await rename(tempPath, destination);
    const modificationTime = node.activeRevision?.claimedModificationTime;
    if (modificationTime) await utimes(destination, new Date(), modificationTime);
  } catch (error) {
    await close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readLocalFileState(
  localPath: string
): Promise<{ changeToken: string; sha1: string | null }> {
  const fileStat = await stat(localPath);
  return {
    changeToken: `${fileStat.mtimeMs}:${fileStat.size}`,
    sha1: await computeFileSha1(localPath),
  };
}

async function storeDownloadedFileBaseline(
  syncDir: SyncDir,
  node: NodeData,
  localPath: string,
  remotePath: string,
  dryRun: boolean,
  known?: { changeToken: string; sha1: string | null }
): Promise<void> {
  if (!dryRun) {
    // A state already read for the file on disk spares hashing it again on every pass.
    const { changeToken, sha1 } = known ?? (await readLocalFileState(localPath));
    db.transaction((tx) => {
      storeFileState(localPath, changeToken, sha1, false, tx);
      setNodeMapping(localPath, remotePath, node.uid, node.parentUid ?? '', false, false, tx);
    });
  }
  storeRemoteState(syncDir, node, localPath, remotePath, dryRun);
}

/** What the last pass knew about the path of a remote file. */
interface FileBaseline {
  /** State of this node at the last pass. */
  previous?: StoredRemoteState;
  /** State of another node the last pass saw at this path: this node replaced it. */
  replaced?: StoredRemoteState;
  /** The local file was renamed along with the remote move of this node. */
  followedMove: boolean;
}

async function reconcileFile(
  client: ProtonDriveClient,
  syncDir: SyncDir,
  node: NodeData,
  localPath: string,
  remotePath: string,
  { previous, replaced, followedMove }: FileBaseline,
  dryRun: boolean
): Promise<void> {
  const localEntry = localEntryState(localPath);
  if (localEntry === 'unavailable') {
    logger.warn(`[two-way beta] Local entry unavailable, left untouched: ${localPath}`);
    return;
  }

  const remoteSha1 = node.activeRevision?.claimedDigests?.sha1?.toLowerCase() ?? null;
  // A remote move or rename the local file did not follow is a remote change too.
  const moved = Boolean(
    previous && !sameLocalEntry(previous.localPath, localPath) && !followedMove
  );
  // A node that replaced another one at this path is a remote change of that path.
  const remoteChanged = previous
    ? previous.revisionUid !== (node.activeRevision?.uid ?? null) || moved
    : true;
  const baseline = previous ?? replaced;

  if (localEntry === 'missing') {
    const action = decideMissingLocalAction({ hasPrevious: Boolean(baseline), remoteChanged });
    if (action === 'propagate_local_delete') {
      queueLocalDelete(syncDir, localPath, dryRun);
      return;
    }
    await downloadAtomic(client, node, localPath, syncDir, dryRun);
    await storeDownloadedFileBaseline(syncDir, node, localPath, remotePath, dryRun);
    return;
  }

  const localStat = await stat(localPath);
  if (!localStat.isFile()) {
    await moveToRecovery(syncDir, localPath, dryRun);
    await downloadAtomic(client, node, localPath, syncDir, dryRun);
    await storeDownloadedFileBaseline(syncDir, node, localPath, remotePath, dryRun);
    return;
  }

  const localBaseline = db.transaction((tx) => getFileState(localPath, tx));
  const currentToken = `${localStat.mtimeMs}:${localStat.size}`;
  const localSha1 =
    localBaseline?.changeToken === currentToken && localBaseline.contentSha1
      ? localBaseline.contentSha1.toLowerCase()
      : ((await computeFileSha1(localPath))?.toLowerCase() ?? null);
  const hashesMatch = Boolean(remoteSha1 && localSha1 === remoteSha1);
  if (hashesMatch) {
    await storeDownloadedFileBaseline(syncDir, node, localPath, remotePath, dryRun, {
      changeToken: currentToken,
      sha1: localSha1,
    });
    return;
  }

  const contentChanged =
    !localBaseline?.contentSha1 || localBaseline.contentSha1.toLowerCase() !== localSha1;
  // A local version is synced only once uploaded: while its upload is queued (pending, retried
  // or blocked), it is a local change, whatever state an earlier version may have stored.
  const uploadQueued = db.transaction((tx) => hasQueuedUpload(localPath, tx));
  const localChanged = baseline ? contentChanged || uploadQueued : true;
  const action = decideTwoWayFileAction({
    hasPrevious: Boolean(baseline),
    hashesMatch,
    remoteChanged,
    localChanged,
  });

  if (action === 'keep_local') {
    if (contentChanged && !uploadQueued) {
      // Nothing uploads this local version any more (a purged or dropped job, a move the
      // watcher did not report): queue it, over a remote file unchanged since the baseline.
      logger.info(`[two-way beta] Local change not queued, queued for upload: ${localPath}`);
      if (!dryRun) {
        db.transaction((tx) =>
          queueJob(syncDir, SyncEventType.UPDATE, localPath, currentToken, tx)
        );
      }
    }
    storeRemoteState(syncDir, node, localPath, remotePath, dryRun);
    return;
  }

  if (action === 'download') {
    await downloadAtomic(client, node, localPath, syncDir, dryRun);
    await storeDownloadedFileBaseline(syncDir, node, localPath, remotePath, dryRun);
    return;
  }

  if (action === 'conflict') {
    let conflictPath = datedSafetyPath(syncDir, 'conflicts', localPath);
    // Never replace a conflict copy an earlier pass of the same instant kept.
    if (existsSync(conflictPath)) {
      conflictPath = datedSafetyPath(syncDir, 'conflicts', localPath, `-${crypto.randomUUID()}`);
    }
    logger.warn(`[two-way beta] Conflict preserved: remote copy -> ${conflictPath}`);
    await downloadAtomic(client, node, conflictPath, syncDir, dryRun);
    if (!dryRun) {
      // The remote copy is safe (conflict folder, and the Drive history): the local version
      // is now uploaded over it. The job is stored, so it survives a restart. The local state
      // is left as it was: the local version counts as synced only once the upload stores
      // it, so a remote edit meanwhile is another conflict, never a download over it. The
      // stored remote state makes the next passes see no remote change: nothing is copied again.
      const current = await stat(localPath);
      const token = `${current.mtimeMs}:${current.size}`;
      logger.info(`[two-way beta] Conflict: local version queued for upload: ${localPath}`);
      db.transaction((tx) => queueJob(syncDir, SyncEventType.UPDATE, localPath, token, tx));
    }
  }

  storeRemoteState(syncDir, node, localPath, remotePath, dryRun);
}

interface LocalName {
  /** Name to use locally. */
  name: string;
  /** Name on disk of the same entry, differing only by case: to rename to `name`. */
  caseAlias?: string;
}

/**
 * Names of a local directory. A remote name that differs only by Unicode normalization
 * reuses the on-disk spelling (the watcher and the stored state use it). One that differs by
 * case, and that the volume resolves to the same entry, is reported as a case alias.
 */
async function localNamesOf(directory: string): Promise<(remoteName: string) => LocalName> {
  let names: string[] = [];
  try {
    names = await readdir(directory);
  } catch {
    // Missing directory: remote names are used as they are.
  }
  const exact = new Set(names);
  const normalized = new Map(names.map((name) => [name.normalize('NFC'), name]));
  const folded = (name: string) => name.normalize('NFC').toLowerCase();
  return (remoteName) => {
    if (exact.has(remoteName)) return { name: remoteName };
    const sameNormalization = normalized.get(remoteName.normalize('NFC'));
    if (sameNormalization) return { name: sameNormalization };
    const alias = names.find(
      (name) =>
        folded(name) === folded(remoteName) &&
        sameLocalEntry(join(directory, name), join(directory, remoteName))
    );
    return alias ? { name: remoteName, caseAlias: alias } : { name: remoteName };
  };
}

/** Move the stored local state of a path, and of everything under it, to a new path. */
function migrateLocalState(syncDir: SyncDir, oldPath: string, newPath: string, tx: Tx): void {
  const isUnder = (path: string) => path === oldPath || path.startsWith(`${oldPath}${sep}`);
  const moved = (path: string) => `${newPath}${path.slice(oldPath.length)}`;
  // LIKE only narrows the rows (its wildcards and case folding select a superset).
  const tokens = tx
    .select()
    .from(fileState)
    .where(or(eq(fileState.localPath, oldPath), like(fileState.localPath, `${oldPath}${sep}%`)))
    .all()
    .filter((row) => isUnder(row.localPath));
  for (const row of tokens) {
    tx.delete(fileState)
      .where(eq(fileState.localPath, moved(row.localPath)))
      .run();
    tx.update(fileState)
      .set({ localPath: moved(row.localPath), updatedAt: new Date() })
      .where(eq(fileState.localPath, row.localPath))
      .run();
  }
  const mappings = tx
    .select()
    .from(nodeMapping)
    .where(or(eq(nodeMapping.localPath, oldPath), like(nodeMapping.localPath, `${oldPath}${sep}%`)))
    .all()
    .filter((row) => isUnder(row.localPath));
  for (const row of mappings) {
    tx.delete(nodeMapping)
      .where(
        and(eq(nodeMapping.localPath, row.localPath), eq(nodeMapping.remotePath, row.remotePath))
      )
      .run();
    const localPath = moved(row.localPath);
    setNodeMapping(
      localPath,
      buildRemotePath(syncDir, localPath) ?? row.remotePath,
      row.nodeUid,
      row.parentNodeUid,
      row.isDirectory,
      false,
      tx
    );
  }
}

/** True when a local folder still holds something that is not excluded. */
async function holdsSyncedContent(
  directory: string,
  syncDir: SyncDir,
  config: Config
): Promise<boolean> {
  const entries = await readdir(directory);
  return entries.some(
    (entry) => !isPathExcluded(join(directory, entry), syncDir.source_path, config.exclude_patterns)
  );
}

function forgetLocalMapping(state: StoredRemoteState, dryRun: boolean): void {
  if (dryRun) return;
  db.transaction((tx) => {
    deleteChangeToken(state.localPath, false, tx);
    deleteNodeMapping(state.localPath, state.remotePath, false, tx);
  });
}

/** A file known to the last pass is gone remotely: keep a local edit, recover the rest. */
async function reconcileRemoteFileGone(
  syncDir: SyncDir,
  state: StoredRemoteState,
  dryRun: boolean
): Promise<void> {
  const localStat = existsSync(state.localPath) ? await stat(state.localPath) : null;
  let localModified = false;
  if (localStat?.isFile()) {
    const localSha1 = (await computeFileSha1(state.localPath))?.toLowerCase() ?? null;
    localModified = !state.contentSha1 || localSha1 !== state.contentSha1.toLowerCase();
  } else if (localStat) {
    // Replaced by a folder: a local change.
    localModified = true;
  }

  if (localStat && decideRemoteGoneAction({ localModified }) === 'keep_and_reupload') {
    logger.warn(
      `[two-way beta] Remote delete of a locally modified file, kept: ${state.localPath}`
    );
    forgetRemoteState(syncDir.source_path, state.nodeUid, dryRun);
    if (!dryRun) {
      db.transaction((tx) => {
        deleteNodeMapping(state.localPath, state.remotePath, false, tx);
        queueJob(
          syncDir,
          localStat.isFile() ? SyncEventType.CREATE_FILE : SyncEventType.CREATE_DIR,
          state.localPath,
          localStat.isFile() ? `${localStat.mtimeMs}:${localStat.size}` : null,
          tx
        );
      });
    }
    return;
  }

  await moveToRecovery(syncDir, state.localPath, dryRun);
  forgetLocalMapping(state, dryRun);
  forgetRemoteState(syncDir.source_path, state.nodeUid, dryRun);
}

/**
 * A folder known to the last pass is gone remotely. Its files were handled first: the folder
 * is kept, and recreated remotely, when it still holds something; otherwise it is recovered.
 */
async function reconcileRemoteFolderGone(
  syncDir: SyncDir,
  config: Config,
  state: StoredRemoteState,
  dryRun: boolean
): Promise<void> {
  const localStat = existsSync(state.localPath) ? await stat(state.localPath) : null;
  if (localStat?.isDirectory() && (await holdsSyncedContent(state.localPath, syncDir, config))) {
    logger.warn(
      `[two-way beta] Remote delete of a folder with local content, kept: ${state.localPath}`
    );
    forgetRemoteState(syncDir.source_path, state.nodeUid, dryRun);
    if (!dryRun) {
      db.transaction((tx) => {
        deleteChangeToken(state.localPath, false, tx);
        deleteNodeMapping(state.localPath, state.remotePath, false, tx);
        queueJob(syncDir, SyncEventType.CREATE_DIR, state.localPath, null, tx);
      });
    }
    return;
  }

  if (localStat?.isDirectory() && (await readdir(state.localPath)).length === 0) {
    // Nothing to preserve; rmdir refuses a folder that is no longer empty.
    if (!dryRun) {
      markRemoteApplication(state.localPath);
      await rmdir(state.localPath);
    }
  } else {
    await moveToRecovery(syncDir, state.localPath, dryRun);
  }
  forgetLocalMapping(state, dryRun);
  forgetRemoteState(syncDir.source_path, state.nodeUid, dryRun);
}

interface ReconcileResult {
  /** False when the remote root does not exist yet. */
  reconciled: boolean;
  /** Remote paths left alone because their names collide on the local volume. */
  collisions: string[];
}

async function reconcileMapping(
  client: ProtonDriveClient,
  syncDir: SyncDir,
  config: Config,
  dryRun: boolean,
  isStopped: () => boolean
): Promise<ReconcileResult> {
  const rootResult = await client.getMyFilesRootFolder();
  if (!rootResult.ok || !rootResult.value) throw rootResult.error;
  const remoteParts = normalizeRemoteRoot(syncDir.remote_root).split('/').filter(Boolean);
  const remoteRootUid = await traverseRemotePath(client, rootResult.value.uid, remoteParts);
  if (!remoteRootUid) {
    logger.info(`[two-way beta] Remote root does not exist yet: ${syncDir.remote_root}`);
    return { reconciled: false, collisions: [] };
  }

  const previousStates = getStates(syncDir.source_path);
  if (previousStates.size > 0 && !existsSync(syncDir.source_path)) {
    // An unmounted volume or a moved folder, not the local delete of every file.
    throw new Error(`Local folder is missing: ${syncDir.source_path}`);
  }
  const seen = new Set<string>();
  const collisions: string[] = [];
  // Under the colliding name, by any spelling the volume may resolve to it.
  const sameEntryName = (path: string, collidingPath: string) => {
    const key = namingKey(path, CONSERVATIVE_NAMING);
    const collidingKey = namingKey(collidingPath, CONSERVATIVE_NAMING);
    return key === collidingKey || key.startsWith(`${collidingKey}${sep}`);
  };
  // Local paths (NFC) that a remote node of this pass occupies: a state left at one of them
  // belongs to a node that was replaced, and its path must not be recovered or deleted.
  const occupied = new Set<string>();
  // Their local entries too, for spellings the volume resolves to the same entry.
  const occupiedEntries = new Set<string>();
  const occupy = (localPath: string) => {
    const key = entryKey(localPath);
    if (key) occupiedEntries.add(key);
  };
  const isOccupied = (localPath: string) => {
    if (occupied.has(localPath.normalize('NFC'))) return true;
    const key = entryKey(localPath);
    return key !== null && occupiedEntries.has(key);
  };
  const statesByPath = new Map(
    [...previousStates.values()].map((state) => [state.localPath.normalize('NFC'), state])
  );
  const markSeenUnder = (localPath: string) => {
    for (const state of previousStates.values()) {
      if (isSameOrInside(state.localPath, localPath)) seen.add(state.nodeUid);
    }
  };

  /** `oldLocalDir`: where the last pass knew this folder, when it was renamed since by case. */
  const walk = async (
    parentUid: string,
    parts: string[],
    localParts: string[],
    oldLocalDir?: string
  ): Promise<void> => {
    const localDir = localPathFor(syncDir, localParts);
    const localNameFor = await localNamesOf(localDir);
    const children: NodeData[] = [];
    for await (const result of client.iterateFolderChildren(parentUid)) {
      // Abort between two nodes: the unseen nodes must not be taken for remote deletes.
      if (isStopped()) throw new Error(RECONCILIATION_ABORTED);
      if (!result.ok || !result.value) {
        // Abort the complete pass: treating a partially unreadable listing as
        // authoritative could mistake unavailable nodes for remote deletes.
        throw new Error(`Could not read a remote node: ${String(result.error)}`);
      }
      children.push(result.value);
    }
    const colliding = await collidingNames(
      children.map((child) => child.name),
      syncDir,
      dryRun
    );
    for (const node of children) {
      if (isStopped()) throw new Error(RECONCILIATION_ABORTED);
      seen.add(node.uid);
      const nodeParts = [...parts, node.name];
      safeRelativePath(nodeParts);
      if (colliding.has(node.name)) {
        // Siblings the volume cannot hold apart: neither is synced, the local entry stays.
        const collidingPath = join(localDir, node.name);
        collisions.push(remotePathFor(syncDir, nodeParts));
        for (const state of previousStates.values()) {
          if (sameEntryName(state.localPath, collidingPath)) seen.add(state.nodeUid);
        }
        if (node.type === 'folder') await markRemoteSubtreeSeen(node.uid);
        continue;
      }
      const { name: localName, caseAlias } = localNameFor(node.name);
      const aliasPath = caseAlias ? join(localDir, caseAlias) : undefined;
      // Without renaming (dry run), the entry keeps its spelling on disk.
      const nodeLocalParts = [...localParts, aliasPath && dryRun ? (caseAlias ?? '') : localName];
      const localPath = localPathFor(syncDir, nodeLocalParts);
      const remotePath = remotePathFor(syncDir, nodeParts);
      const oldPath = aliasPath ?? (oldLocalDir ? join(oldLocalDir, localName) : undefined);

      if (isPathExcluded(localPath, syncDir.source_path, config.exclude_patterns)) {
        markSeenUnder(localPath);
        continue;
      }
      if (aliasPath && !dryRun && !isOccupied(aliasPath)) {
        // The remote name differs only by case: rename the local entry, keeping its content.
        // Not marked as a remote application: a local edit it holds must still be uploaded,
        // and the delete the watcher may report for the old spelling is never propagated
        // while that spelling still resolves to an entry.
        logger.info(`[two-way beta] Case-only rename: ${aliasPath} -> ${localPath}`);
        await rename(aliasPath, localPath);
        db.transaction((tx) => migrateLocalState(syncDir, aliasPath, localPath, tx));
      }
      occupied.add(localPath.normalize('NFC'));

      const previous = previousStates.get(node.uid);
      const atPath =
        statesByPath.get(localPath.normalize('NFC')) ??
        (oldPath ? statesByPath.get(oldPath.normalize('NFC')) : undefined);
      const replaced =
        !previous &&
        atPath &&
        atPath.nodeUid !== node.uid &&
        atPath.isDirectory === (node.type === 'folder')
          ? atPath
          : undefined;
      let followedMove = false;
      // The old path may already hold the node that replaced this one there: leave it alone.
      if (
        previous &&
        !sameLocalEntry(previous.localPath, localPath) &&
        !isOccupied(previous.localPath)
      ) {
        if (localEntryState(previous.localPath) === 'available') {
          markRemoteApplication(previous.localPath);
          markRemoteApplication(localPath);
          if (localEntryState(localPath) === 'missing') {
            if (!dryRun) {
              await mkdir(dirname(localPath), { recursive: true });
              await rename(previous.localPath, localPath);
            }
            followedMove = true;
          } else {
            await moveToRecovery(syncDir, previous.localPath, dryRun);
          }
        }
        if (!dryRun) {
          db.transaction((tx) => {
            deleteChangeToken(previous.localPath, false, tx);
            deleteNodeMapping(previous.localPath, previous.remotePath, false, tx);
          });
        }
      }
      if (localEntryState(localPath) === 'unavailable') {
        // For example a symlink to an unmounted volume: neither a local delete nor a target.
        logger.warn(`[two-way beta] Local entry unavailable, left untouched: ${localPath}`);
        markSeenUnder(localPath);
        if (node.type === 'folder') await markRemoteSubtreeSeen(node.uid);
        continue;
      }
      if (node.type === 'folder') {
        if (!existsSync(localPath) && previous) {
          // Known folder missing locally: deleted locally, unless something inside it is
          // new, changed or moved remotely. Then the folder is recreated around them.
          const visited: string[] = [];
          if (
            await matchesBaseline(client, syncDir, config, node, localPath, previousStates, visited)
          ) {
            visited.forEach((uid) => seen.add(uid));
            queueLocalDelete(syncDir, localPath, dryRun);
            continue;
          }
        }
        if (existsSync(localPath) && !(await stat(localPath)).isDirectory()) {
          await moveToRecovery(syncDir, localPath, dryRun);
        }
        if (!dryRun) {
          markRemoteApplication(localPath);
          await mkdir(localPath, { recursive: true });
        }
        if (!dryRun) {
          db.transaction((tx) =>
            setNodeMapping(localPath, remotePath, node.uid, node.parentUid ?? '', true, false, tx)
          );
        }
        storeRemoteState(syncDir, node, localPath, remotePath, dryRun);
        occupy(localPath);
        await walk(node.uid, nodeParts, nodeLocalParts, oldPath);
      } else if (node.type === 'file') {
        await reconcileFile(
          client,
          syncDir,
          node,
          localPath,
          remotePath,
          { previous, replaced, followedMove },
          dryRun
        );
        occupy(localPath);
      }
    }
  };

  /** Remote nodes under an unavailable local folder are neither deleted nor recovered. */
  const markRemoteSubtreeSeen = async (folderUid: string): Promise<void> => {
    for await (const result of client.iterateFolderChildren(folderUid)) {
      if (!result.ok || !result.value) {
        throw new Error(`Could not read a remote node: ${String(result.error)}`);
      }
      seen.add(result.value.uid);
      if (result.value.type === 'folder') await markRemoteSubtreeSeen(result.value.uid);
    }
  };

  await walk(remoteRootUid, [], []);

  // Files first, so that a folder holding a kept file is kept; then the deepest folders.
  const gone = [...previousStates.values()]
    .filter((state) => !seen.has(state.nodeUid))
    .sort(
      (a, b) =>
        Number(a.isDirectory) - Number(b.isDirectory) || b.localPath.length - a.localPath.length
    );
  for (const state of gone) {
    if (isMacMetadataPath(state.localPath, syncDir.source_path)) {
      // Synced before it was excluded: the local copy stays, and goes along with its folder.
      forgetLocalMapping(state, dryRun);
      forgetRemoteState(syncDir.source_path, state.nodeUid, dryRun);
      continue;
    }
    if (isOccupied(state.localPath)) {
      // Replaced remotely by another node, which this pass already reconciled at that path.
      forgetRemoteState(syncDir.source_path, state.nodeUid, dryRun);
      continue;
    }
    if (state.isDirectory) {
      await reconcileRemoteFolderGone(syncDir, config, state, dryRun);
    } else {
      await reconcileRemoteFileGone(syncDir, state, dryRun);
    }
  }
  return { reconciled: true, collisions };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function startTwoWaySync(
  client: ProtonDriveClient,
  config: Config,
  dryRun: boolean,
  { subscribe = true, intervalMs = REMOTE_RECONCILE_INTERVAL_MS, signal }: TwoWayOptions = {}
): Promise<TwoWayHandle> {
  const subscriptions: Array<{ dispose(): void }> = [];
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const scopeSchedules = new Map<string, Set<() => void>>();
  const cursors = createEventCursorTracker();
  const chains: Array<() => Promise<void>> = [];
  const eventTimers = new Set<ReturnType<typeof setTimeout>>();
  let allMappingsRegistered = true;
  let stopped = false;
  const isStopped = () => stopped || Boolean(signal?.aborted);

  // A baseline kept from before a mode or Drive folder change would turn local deletes made
  // meanwhile into remote deletes.
  if (!dryRun) purgeStaleTwoWayBaselines(config.sync_dirs);
  const mappings = config.sync_dirs.filter((dir) => dir.sync_mode === 'two_way');
  const mappedPaths = new Set(mappings.map((dir) => dir.source_path));
  for (const { sourcePath } of listTwoWayErrors()) {
    if (!mappedPaths.has(sourcePath)) clearTwoWayError(sourcePath);
  }

  for (const syncDir of mappings) {
    let chain = Promise.resolve();
    let eventTimer: ReturnType<typeof setTimeout> | null = null;
    let cursor: MappingCursor | null = null;
    chains.push(() => chain);
    const run = () => {
      chain = chain
        .then(async () => {
          if (isStopped()) return;
          const succeeded = cursor?.beginRun();
          const result = await reconcileMapping(client, syncDir, config, dryRun, isStopped);
          if (!result.reconciled) return;
          if (result.collisions.length > 0) {
            // As for a failed pass: an error is shown and the event cursor does not move.
            const listed = result.collisions.slice(0, 10).join(', ');
            const more =
              result.collisions.length > 10 ? ` (+${result.collisions.length - 10})` : '';
            const message = `Names that collide on this disk (case or accents), not synced: ${listed}${more}`;
            logger.warn(`[two-way beta] ${syncDir.source_path}: ${message}`);
            if (!isStopped()) setTwoWayError(syncDir.source_path, message);
            return;
          }
          succeeded?.();
          // A stopped sync may have been replaced: its outcome is outdated.
          if (!isStopped()) {
            clearTwoWayError(syncDir.source_path);
            // No collision left: the uploads it blocked are checked again by the processor.
            if (!dryRun) requeueBlockedJobs(syncDir.source_path, TWO_WAY_COLLISION_BLOCK);
          }
        })
        .catch((error: unknown) => {
          // A stopped sync may have been replaced: its outcome is outdated.
          if (isStopped()) {
            logger.info(`[two-way beta] Reconciliation stopped for ${syncDir.source_path}`);
            return;
          }
          logger.error(
            `[two-way beta] Reconciliation failed for ${syncDir.source_path}: ${errorMessage(error)}`
          );
          setTwoWayError(syncDir.source_path, errorMessage(error));
        });
      return chain;
    };
    const scheduleRun = () => {
      if (stopped) return;
      if (eventTimer) {
        clearTimeout(eventTimer);
        eventTimers.delete(eventTimer);
      }
      const timer = setTimeout(() => {
        eventTimers.delete(timer);
        eventTimer = null;
        void run();
      }, 1500);
      eventTimer = timer;
      eventTimers.add(timer);
    };

    /** Reconcile on the Drive events of the mapping. False when they cannot be followed. */
    const subscribeToRemoteRoot = async (): Promise<boolean> => {
      const rootResult = await client.getMyFilesRootFolder();
      if (!rootResult.ok || !rootResult.value) throw rootResult.error;
      const remoteRootUid = await traverseRemotePath(
        client,
        rootResult.value.uid,
        normalizeRemoteRoot(syncDir.remote_root).split('/').filter(Boolean)
      );
      // A remote root not created yet (for example by the first upload) will belong to the
      // My Files volume: its events, including that creation, are followed from there. Until
      // the mapping reconciles, it covers no event and the cursor of the scope does not move.
      const { treeEventScopeId } = await client.getNode(remoteRootUid ?? rootResult.value.uid);
      if (!treeEventScopeId) return false;

      let schedules = scopeSchedules.get(treeEventScopeId);
      if (!schedules) {
        schedules = new Set();
        subscriptions.push(
          // Must never reject: the SDK would stop polling this scope.
          await client.subscribeToTreeEvents(treeEventScopeId, async (event) => {
            cursors.received(event.treeEventScopeId, event.eventId);
            // Event bursts (for example a directory upload) collapse into
            // one bounded reconciliation per affected mapping.
            if (event.type !== 'fast_forward') {
              scopeSchedules.get(event.treeEventScopeId)?.forEach((schedule) => schedule());
            }
          })
        );
        // Only once subscribed, so that the next mapping of the scope retries after a failure.
        scopeSchedules.set(treeEventScopeId, schedules);
      }
      schedules.add(scheduleRun);
      cursor = cursors.addMapping(treeEventScopeId);
      // The initial run may predate that event, and it did not schedule this mapping.
      if (cursor.hasEarlierEvent) scheduleRun();
      return true;
    };

    await run();
    if (isStopped()) {
      allMappingsRegistered = false;
      break;
    }
    // The SDK keeps polling after dispose(), which would keep a one-shot process alive.
    if (!subscribe) continue;

    // Armed first: whatever happens to the subscription, the mapping keeps being checked.
    timers.push(setInterval(() => void run(), intervalMs));
    try {
      // An unfollowed mapping has an unknown event scope: no cursor can safely move past it.
      if (!(await subscribeToRemoteRoot())) allMappingsRegistered = false;
    } catch (error) {
      allMappingsRegistered = false;
      const message = `Live updates unavailable, periodic checks only: ${errorMessage(error)}`;
      logger.error(`[two-way beta] ${syncDir.source_path}: ${message}`);
      setTwoWayError(syncDir.source_path, message);
    }
    logger.info(`[two-way beta] Watching ${syncDir.source_path} <-> ${syncDir.remote_root}`);
  }
  if (allMappingsRegistered && !dryRun) cursors.enable();

  return {
    async stop() {
      // The SDK's dispose() removes another listener when called a second time.
      if (!stopped) {
        stopped = true;
        subscriptions.forEach((subscription) => subscription.dispose());
        timers.forEach(clearInterval);
        eventTimers.forEach(clearTimeout);
        eventTimers.clear();
      }
      // A reconciliation in progress aborts at its next node; never run two on one folder.
      await Promise.all(chains.map((current) => current()));
    },
  };
}

// ============================================================================
// Restart and shutdown
// ============================================================================

export interface TwoWayController {
  /** Replace the running two-way sync, once the previous one has fully stopped. */
  restart(config: Config): Promise<void>;
  /** Stop for good, including a sync that a restart in progress is starting. */
  shutdown(): Promise<void>;
}

/**
 * Serializes the restarts of the two-way sync (for example on a config reload), so that two
 * reconciliations of the same folder never run at once, and so that a shutdown during a
 * restart also stops the sync that restart was starting.
 */
export function createTwoWayController(
  start: (config: Config, signal: AbortSignal) => Promise<TwoWayHandle>
): TwoWayController {
  const shutdownSignal = new AbortController();
  let handle: TwoWayHandle | null = null;
  let chain: Promise<void> = Promise.resolve();

  return {
    restart(config) {
      const next = chain.then(async () => {
        if (shutdownSignal.signal.aborted) return;
        const previous = handle;
        handle = null;
        await previous?.stop();
        if (shutdownSignal.signal.aborted) return;
        const started = await start(config, shutdownSignal.signal);
        if (shutdownSignal.signal.aborted) {
          await started.stop();
          return;
        }
        handle = started;
      });
      chain = next.catch(() => undefined);
      return next;
    },
    async shutdown() {
      shutdownSignal.abort();
      await handle?.stop();
      await chain;
      await handle?.stop();
    },
  };
}
