/**
 * Sync Engine
 *
 * Orchestrates the sync process: coordinates watcher, queue, and processor.
 */

import { existsSync, lstatSync } from 'fs';
import { db } from '../db/index.js';
import { SyncEventType } from '../db/schema.js';
import { logger } from '../logger.js';
import { registerSignalHandler, unregisterSignalHandler } from '../signals.js';
import { isPaused, setFlag, FLAGS } from '../flags.js';
import { sendConfigToDashboard, sendStatusToDashboard } from '../dashboard/server.js';
import { getConfig, onConfigChange } from '../config.js';

import type { Config, SyncDir } from '../config.js';
import type { ProtonDriveClient } from '../proton/types.js';
import {
  initializeWatcher,
  closeWatcher,
  queryAllChanges,
  setupWatchSubscriptions,
  triggerFullReconciliation,
  scanDirectory,
  getAllStoredChangeTokens,
  compareWithStoredChangeTokens,
  type FileChange,
} from './watcher.js';
import {
  enqueueJob,
  cleanupOrphanedJobs,
  getPendingJobCount,
  jobEvents,
  type JobEvent,
} from './queue.js';
import {
  processAvailableJobs,
  waitForActiveTasks,
  getActiveTaskCount,
  drainQueue,
  setSyncConcurrency,
} from './processor.js';
import {
  getFileState,
  deleteChangeToken,
  deleteChangeTokensUnderPath,
  cleanupOrphanedChangeTokens,
  computeFileSha1,
  updateChangeToken,
} from './fileState.js';
import {
  getNodeMapping,
  deleteNodeMapping,
  deleteNodeMappingsUnderPath,
  cleanupOrphanedNodeMappings,
} from './nodes.js';
import { isPathExcluded } from './exclusions.js';
import { buildRemotePath, normalizeLocalRoot } from './paths.js';
import { allowsRemoteDelete } from './syncMode.js';
import { purgeStaleTwoWayBaselines } from './staleBaseline.js';
import { createTwoWayController, forgetRemoteStatesUnder, startTwoWaySync } from './twoWay.js';
import { isRemoteApplication } from './remoteEcho.js';
import {
  JOB_IDLE_POLL_INTERVAL_MS,
  JOB_STATUS_HEARTBEAT_INTERVAL_MS,
  SHUTDOWN_TIMEOUT_MS,
  BACKGROUND_RECONCILIATION_INTERVAL_MS,
  BACKGROUND_RECONCILIATION_THROTTLE_MS,
  BACKGROUND_RECONCILIATION_SKIP_THRESHOLD,
} from './constants.js';

// ============================================================================
// Types
// ============================================================================

export interface SyncOptions {
  config: Config;
  client: ProtonDriveClient;
  dryRun: boolean;
  watch: boolean;
}

// ============================================================================
// Path Helpers
// ============================================================================

/**
 * Resolve the sync target for a file change event.
 * Each watcher event is tied to a specific sync_dir via its watchRoot.
 */
function resolveSyncTarget(
  file: FileChange,
  config: Config
): { localPath: string; remotePath: string; syncDir: SyncDir } | null {
  const localPath = normalizeLocalRoot(`${file.watchRoot}/${file.name}`);

  // Find the sync_dir that matches this watcher's root
  const syncDir = config.sync_dirs.find(
    (dir) => normalizeLocalRoot(dir.source_path) === normalizeLocalRoot(file.watchRoot)
  );

  if (!syncDir) return null;

  const remotePath = buildRemotePath(syncDir, localPath);
  if (!remotePath) return null;

  // syncDir owns both paths: remotePath was built from it
  return { localPath, remotePath, syncDir };
}

/** Whether a path still resolves to an entry, without following a final symlink. */
function resolvesToEntry(localPath: string): boolean {
  try {
    lstatSync(localPath);
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// File Change Handler
// ============================================================================

/**
 * Check whether a file change should be enqueued or can be skipped.
 *
 * Performs a single DB read to get both the change token and stored SHA1.
 * - If mtime:size matches the stored token, skip (no change).
 * - If mtime:size differs but a stored SHA1 exists and matches the local file,
 *   update the stored token and skip (mtime shifted but content unchanged).
 * - Otherwise, enqueue the job.
 *
 * Returns the stored change token (for logging) and whether to enqueue.
 */
async function shouldEnqueueFileChange(
  localPath: string,
  newHash: string,
  fileName: string,
  dryRun: boolean
): Promise<{ enqueue: boolean; storedToken: string | null }> {
  const state = db.transaction((tx) => getFileState(localPath, tx));

  // Token matches — nothing changed
  if (state && state.changeToken === newHash) {
    logger.debug(`[skip] mtime+size unchanged: ${fileName}`);
    return { enqueue: false, storedToken: state.changeToken };
  }

  // SHA1 fallback: mtime:size changed but content may be the same
  if (state?.contentSha1) {
    const localSha1 = await computeFileSha1(localPath);
    if (localSha1 && localSha1.toLowerCase() === state.contentSha1.toLowerCase()) {
      logger.debug(`[skip] SHA1 unchanged after mtime shift: ${fileName}`);
      db.transaction((tx) => {
        updateChangeToken(localPath, newHash, dryRun, tx);
      });
      return { enqueue: false, storedToken: state.changeToken };
    }
  }

  return { enqueue: true, storedToken: state?.changeToken ?? null };
}

/**
 * Process a single file change event.
 * Each watcher event creates one sync job for its corresponding sync_dir.
 *
 * When mtime:size differs but a stored SHA1 exists, computes local SHA1
 * and skips enqueueing if the content hasn't actually changed (e.g. after
 * macOS reboot shifts mtimes).
 */
async function handleFileChange(file: FileChange, config: Config, dryRun: boolean): Promise<void> {
  const target = resolveSyncTarget(file, config);

  if (!target) {
    logger.warn(`[watcher] No matching sync_dir for: ${file.name}`);
    return;
  }

  const { localPath, remotePath, syncDir } = target;
  const twoWay = syncDir.sync_mode === 'two_way';

  if (isRemoteApplication(localPath)) {
    logger.debug(`[two-way beta] Suppressed local echo: ${file.name}`);
    return;
  }

  // Check if path is excluded
  const excludePatterns = getConfig().exclude_patterns;
  if (isPathExcluded(localPath, file.watchRoot, excludePatterns)) {
    logger.debug(`[watcher] Skipping excluded path: ${file.name}`);
    return;
  }

  if (!file.exists && twoWay && resolvesToEntry(localPath)) {
    // Another spelling of a present entry (a case-only rename on a case-insensitive volume),
    // or an unavailable one (a broken symlink): its state is kept, nothing is deleted.
    logger.debug(`[watcher] [skip] delete of a path that still resolves: ${file.name}`);
    return;
  }

  if (!file.exists) {
    // DELETE event
    const propagate = allowsRemoteDelete(syncDir.sync_mode);
    if (!propagate) logger.info(`[add-only] Local delete not propagated: ${localPath}`);

    db.transaction((tx) => {
      const typeLabel = file.type === 'd' ? 'dir' : 'file';
      logger.debug(`[watcher] [delete] ${file.name} (type: ${typeLabel})`);

      if (propagate) {
        enqueueJob(
          {
            eventType: SyncEventType.DELETE,
            localPath,
            remotePath,
            changeToken: null,
          },
          dryRun,
          tx
        );
      }

      // Local state is forgotten in every mode
      deleteChangeToken(localPath, dryRun, tx);
      deleteNodeMapping(localPath, remotePath, dryRun, tx);
      if (file.type === 'd') {
        deleteChangeTokensUnderPath(localPath, tx);
        deleteNodeMappingsUnderPath(localPath, remotePath, tx);
      }
      // Outside two-way, the delete is final: no later two-way pass may propagate it.
      if (!twoWay && !dryRun) forgetRemoteStatesUnder(syncDir.source_path, localPath, tx);
    });
    return;
  }

  // File/directory exists - check if it's new or updated
  const isDirectory = file.type === 'd';
  const newHash = `${file.mtime_ms}:${file.size}`;

  if (file.new) {
    // CREATE event
    if (isDirectory) {
      db.transaction((tx) => {
        // Check if directory already synced for this remote target
        const existingMapping = getNodeMapping(localPath, remotePath, tx);
        if (existingMapping) {
          logger.debug(`[skip] create directory already synced: ${file.name} -> ${remotePath}`);
          return;
        }
        logger.debug(`[watcher] [create_dir] ${file.name}`);
        enqueueJob(
          {
            eventType: SyncEventType.CREATE_DIR,
            localPath,
            remotePath,
            changeToken: newHash,
          },
          dryRun,
          tx
        );
      });
    } else {
      // File — token check + SHA1 fallback (single DB read)
      const { enqueue } = await shouldEnqueueFileChange(localPath, newHash, file.name, dryRun);
      if (enqueue) {
        logger.debug(`[watcher] [create] ${file.name}`);
        db.transaction((tx) => {
          enqueueJob(
            {
              eventType: SyncEventType.CREATE_FILE,
              localPath,
              remotePath,
              changeToken: newHash,
            },
            dryRun,
            tx
          );
        });
      }
    }
    return;
  }

  // UPDATE event (file only - directory metadata changes are skipped)
  if (isDirectory) {
    logger.debug(`[skip] directory metadata change: ${file.name}`);
    return;
  }

  // File — token check + SHA1 fallback (single DB read)
  const { enqueue, storedToken } = await shouldEnqueueFileChange(
    localPath,
    newHash,
    file.name,
    dryRun
  );
  if (enqueue) {
    logger.debug(
      `[watcher] [update] ${file.name} (mtime+size: ${storedToken || 'none'} -> ${newHash})`
    );
    db.transaction((tx) => {
      enqueueJob(
        {
          eventType: SyncEventType.UPDATE,
          localPath,
          remotePath,
          changeToken: newHash,
        },
        dryRun,
        tx
      );
    });
  }
}

/**
 * Process a batch of file change events (from startup scan or reconciliation).
 */
export async function handleFileChangeBatch(
  files: FileChange[],
  config: Config,
  dryRun: boolean
): Promise<void> {
  for (const file of files) {
    await handleFileChange(file, config, dryRun);
  }
}

// ============================================================================
// One-Shot Sync
// ============================================================================

/**
 * Run a one-shot sync: query all changes and process them.
 */
export async function runOneShotSync(options: SyncOptions): Promise<void> {
  const { config, client, dryRun } = options;

  await initializeWatcher();

  // Clean up stale/orphaned data from previous run
  db.transaction((tx) => {
    cleanupOrphanedJobs(dryRun, tx);
    cleanupOrphanedNodeMappings(tx);
    cleanupOrphanedChangeTokens(tx);
    // Before any queued job runs: a stale baseline would let a two-way DELETE trash.
    if (!dryRun) purgeStaleTwoWayBaselines(config.sync_dirs, tx);
  });

  // Pull remote changes first so the local scan observes the new baseline and
  // does not echo downloaded files straight back as uploads.
  const twoWayHandle = await startTwoWaySync(client, config, dryRun, { subscribe: false });
  await twoWayHandle.stop();

  // Query all changes and enqueue jobs
  const totalChanges = await queryAllChanges(config, (files) =>
    handleFileChangeBatch(files, config, dryRun)
  );

  // The two-way pass may have queued jobs too, such as the propagation of a local delete.
  if (totalChanges === 0 && getPendingJobCount() === 0) {
    logger.info('No changes to sync');
    return;
  }

  logger.info(`Found ${totalChanges} changes to sync`);

  // Process all jobs until queue is empty
  await drainQueue(client, dryRun);
  logger.info('Sync complete');

  closeWatcher();
}

// ============================================================================
// Watch Mode
// ============================================================================

/**
 * Run in watch mode: continuously watch for changes and process them.
 */
export async function runWatchMode(options: SyncOptions): Promise<void> {
  const { config, client, dryRun } = options;

  await initializeWatcher();

  // Initialize concurrency from config
  setSyncConcurrency(config.sync_concurrency);

  // Helper to create file change handler with current config
  const createChangeHandler = () => (files: FileChange[]) =>
    handleFileChangeBatch(files, getConfig(), dryRun);

  // Clean up stale/orphaned data from previous run
  db.transaction((tx) => {
    cleanupOrphanedJobs(dryRun, tx);
    cleanupOrphanedNodeMappings(tx);
    cleanupOrphanedChangeTokens(tx);
    // Before any queued job runs: a stale baseline would let a two-way DELETE trash.
    if (!dryRun) purgeStaleTwoWayBaselines(config.sync_dirs, tx);
  });

  // Start watching and processing before the initial scan. Batches can then drain
  // while discovery continues, and live changes cannot fall into a startup gap.
  await setupWatchSubscriptions(config, createChangeHandler());
  const processorHandle = startJobProcessorLoop(client, dryRun);

  // Establish the remote baseline before the local startup scan. Downloaded
  // files are recorded in file_state, suppressing watcher echo uploads.
  const twoWay = createTwoWayController((current, signal) =>
    startTwoWaySync(client, current, dryRun, { signal })
  );
  await twoWay.restart(config);

  // Scan for changes that happened while we were offline
  logger.info('Checking for changes since last run...');
  const totalChanges = await queryAllChanges(config, createChangeHandler());
  if (totalChanges > 0) {
    logger.info(`Found ${totalChanges} changes since last run`);
  } else {
    logger.info('No changes since last run');
  }

  // Signal that startup is complete (daemon is ready)
  setFlag(FLAGS.STARTUP_READY);

  // Wire up config change handlers
  onConfigChange('sync_concurrency', () => {
    setSyncConcurrency(getConfig().sync_concurrency);
  });

  // The dashboard renders in the language of the configuration it was last sent.
  onConfigChange('ui_language', () => {
    sendConfigToDashboard(getConfig(), dryRun);
  });

  let configReloadChain = Promise.resolve();
  const reloadMappings = (): void => {
    // At once, not after the previous reload: a dashboard page rendered meanwhile from the
    // older mappings could otherwise save them back.
    sendConfigToDashboard(getConfig(), dryRun);
    configReloadChain = configReloadChain
      .then(async () => {
        logger.info('Sync mappings or exclusions changed; rebuilding safe queue...');
        const newConfig = getConfig();
        db.transaction((tx) => {
          cleanupOrphanedJobs(dryRun, tx);
          cleanupOrphanedNodeMappings(tx);
          cleanupOrphanedChangeTokens(tx);
          if (!dryRun) purgeStaleTwoWayBaselines(newConfig.sync_dirs, tx);
        });

        await setupWatchSubscriptions(newConfig, createChangeHandler());
        // Waits for the reconciliation of the previous sync: never two on one folder.
        await twoWay.restart(newConfig);
        logger.info('Checking configured directories in bounded batches...');
        const totalChanges = await queryAllChanges(newConfig, createChangeHandler());
        if (totalChanges > 0) logger.info(`Queued ${totalChanges} current changes`);
      })
      .catch((error: unknown) => {
        logger.error(
          `Failed to apply sync configuration: ${error instanceof Error ? error.message : String(error)}`
        );
      });
  };

  onConfigChange('sync_dirs', reloadMappings);
  onConfigChange('exclude_patterns', reloadMappings);

  // Start background reconciliation (safety net for missed watcher events)
  const reconciliationHandle = startBackgroundReconciliation(dryRun, createChangeHandler());

  // Register reconcile signal handler
  const handleReconcile = async (): Promise<void> => {
    logger.info('Reconcile signal received, starting full filesystem scan...');
    const currentConfig = getConfig();
    await triggerFullReconciliation(currentConfig, createChangeHandler());
  };
  registerSignalHandler('reconcile', handleReconcile);

  // Wait for stop signal
  await new Promise<void>((resolve) => {
    const handleStop = (): void => {
      logger.info('Stop signal received, shutting down...');
      resolve();
    };

    const handleSigint = (): void => {
      logger.info('Ctrl+C received, shutting down...');
      resolve();
    };

    registerSignalHandler('stop', handleStop);
    process.once('SIGINT', handleSigint);
  });

  // Cleanup
  reconciliationHandle.stop();
  // Also stops a sync that a config reload in progress is starting.
  let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  const twoWayStopped = await Promise.race([
    twoWay.shutdown().then(() => true),
    new Promise<false>((resolve) => {
      shutdownTimer = setTimeout(() => resolve(false), SHUTDOWN_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(shutdownTimer);
  if (!twoWayStopped) logger.warn('Shutdown timeout: two-way reconciliation abandoned');
  await processorHandle.stop();
}

// ============================================================================
// Background Reconciliation
// ============================================================================

interface BackgroundReconciliationHandle {
  stop: () => void;
}

/**
 * Start background reconciliation that runs periodically.
 * Slowly walks the filesystem to catch any missed watcher events.
 */
function startBackgroundReconciliation(
  dryRun: boolean,
  onFileChangeBatch: (files: FileChange[]) => void | Promise<void>
): BackgroundReconciliationHandle {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let running = true;

  const runReconciliation = async (): Promise<void> => {
    if (!running) return;

    // Skip if queue is busy
    const pendingJobs = getPendingJobCount();
    if (pendingJobs > BACKGROUND_RECONCILIATION_SKIP_THRESHOLD) {
      logger.debug(
        `Skipping background reconciliation: ${pendingJobs} jobs pending (threshold: ${BACKGROUND_RECONCILIATION_SKIP_THRESHOLD})`
      );
      if (running) {
        timeoutId = setTimeout(runReconciliation, BACKGROUND_RECONCILIATION_INTERVAL_MS);
      }
      return;
    }

    logger.debug('Starting background reconciliation...');
    let totalChanges = 0;
    const currentConfig = getConfig();
    const excludePatterns = currentConfig.exclude_patterns;

    for (const dir of currentConfig.sync_dirs) {
      if (!running) break;

      const watchDir = dir.source_path;
      if (!existsSync(watchDir)) continue;

      // Use throttled scan to minimize CPU/memory impact
      const fsState = await scanDirectory(
        watchDir,
        excludePatterns,
        BACKGROUND_RECONCILIATION_THROTTLE_MS
      );

      const storedTokens = getAllStoredChangeTokens(watchDir);
      for (const storedPath of storedTokens.keys()) {
        if (isPathExcluded(storedPath, watchDir, excludePatterns)) {
          storedTokens.delete(storedPath);
        }
      }
      const changes = compareWithStoredChangeTokens(watchDir, fsState, storedTokens);

      if (changes.length > 0) {
        for (const change of changes) {
          logger.debug(
            `[reconcile] Found missed change: ${change.name} (${change.exists ? 'exists' : 'deleted'})`
          );
        }
        await onFileChangeBatch(changes);
        totalChanges += changes.length;
      }
    }

    logger.debug(`Background reconciliation complete: ${totalChanges} changes found`);

    // Schedule next run
    if (running) {
      timeoutId = setTimeout(runReconciliation, BACKGROUND_RECONCILIATION_INTERVAL_MS);
    }
  };

  // Schedule first run after interval (not immediately on startup)
  timeoutId = setTimeout(runReconciliation, BACKGROUND_RECONCILIATION_INTERVAL_MS);

  return {
    stop: () => {
      running = false;
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    },
  };
}

// ============================================================================
// Job Processor Loop
// ============================================================================

interface ProcessorHandle {
  stop: () => Promise<void>;
}

/**
 * Start the job processor loop.
 *
 * Queue events wake the processor immediately. A slow safety poll remains for
 * jobs written by another process and retry deadlines, without querying SQLite
 * every few seconds while the service is idle.
 */
function startJobProcessorLoop(client: ProtonDriveClient, dryRun: boolean): ProcessorHandle {
  let running = true;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let statusHeartbeatId: ReturnType<typeof setInterval> | null = null;
  let scheduledAt = 0;

  const scheduleProcess = (delayMs: number): void => {
    if (!running) return;
    const targetTime = Date.now() + delayMs;
    if (timeoutId && scheduledAt <= targetTime) return;
    if (timeoutId) clearTimeout(timeoutId);
    scheduledAt = targetTime;
    timeoutId = setTimeout(processLoop, delayMs);
  };

  const processLoop = (): void => {
    timeoutId = null;
    scheduledAt = 0;
    if (!running) return;

    const paused = isPaused();
    sendStatusToDashboard({ paused });

    if (!paused) {
      processAvailableJobs(client, dryRun);
    }

    scheduleProcess(JOB_IDLE_POLL_INTERVAL_MS);
  };

  const handleJobEvent = (event: JobEvent): void => {
    if (event.type === 'retry' && event.retryAt) {
      scheduleProcess(Math.max(0, event.retryAt.getTime() - Date.now()));
      return;
    }
    scheduleProcess(0);
  };

  jobEvents.on('job', handleJobEvent);
  const handleQueueChanged = (): void => scheduleProcess(0);
  registerSignalHandler('queue-changed', handleQueueChanged);
  registerSignalHandler('refresh-dashboard', handleQueueChanged);
  statusHeartbeatId = setInterval(() => {
    sendStatusToDashboard({ paused: isPaused() });
  }, JOB_STATUS_HEARTBEAT_INTERVAL_MS);
  processLoop();

  return {
    stop: async () => {
      running = false;
      jobEvents.off('job', handleJobEvent);
      unregisterSignalHandler('queue-changed', handleQueueChanged);
      unregisterSignalHandler('refresh-dashboard', handleQueueChanged);
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (statusHeartbeatId) {
        clearInterval(statusHeartbeatId);
        statusHeartbeatId = null;
      }
      // Wait for active tasks to complete (with timeout)
      const timeoutPromise = new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), SHUTDOWN_TIMEOUT_MS)
      );
      const result = await Promise.race([
        waitForActiveTasks().then(() => 'done' as const),
        timeoutPromise,
      ]);
      if (result === 'timeout') {
        logger.warn(`Shutdown timeout: ${getActiveTaskCount()} tasks abandoned`);
      }
    },
  };
}
