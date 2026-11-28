/**
 * Dashboard Subprocess Entry Point
 *
 * This file runs as a separate process, spawned from the main sync process.
 * It communicates with the parent via JSON over stdin/stdout.
 *
 * Uses htmx with SSE - sends HTML fragments for live updates.
 */

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { createReadStream, existsSync, readFileSync, statSync, watch } from 'fs';
import { createInterface } from 'readline';
import { dirname, join } from 'path';
import { xdgState } from 'xdg-basedir';
import { EventEmitter } from 'events';
import { randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import {
  getJobCounts,
  getRecentJobs,
  getBlockedJobs,
  getProcessingJobs,
  getPendingJobs,
  getRetryJobs,
  retryAllNow,
} from '../sync/queue.js';
import { listTwoWayErrors, type TwoWayError } from '../sync/twoWayStatus.js';
import { getConfigReloadError } from '../configStatus.js';
import { FLAGS, ONBOARDING_STATE, setFlag, clearFlag, hasFlag, getFlagData } from '../flags.js';
import { sendSignal } from '../signals.js';
import { logger, enableIpcLogging } from '../logger.js';
import { chownToEffectiveUser } from '../paths.js';
import { CONFIG_FILE, CONFIG_CHECK_SIGNAL, defaultConfig, isUiLanguage } from '../config.js';
import { isDocker } from '../environment.js';
import { ProtonAuth, initCrypto } from '../auth.js';
import { storeCredentials } from '../keychain.js';
import type { ApiError } from '../proton/types.js';
import { findOverlappingSyncDir, normalizeLocalRoot, normalizeRemoteRoot } from '../sync/paths.js';
import {
  ALWAYS_EXCLUDED_DIRECTORY_NAMES,
  APPLE_DOUBLE_PREFIX,
  MAC_METADATA_NAMES,
  validateGlob,
} from '../sync/exclusions.js';
import { purgeStaleTwoWayBaselines } from '../sync/staleBaseline.js';
import { findRemoteRootConflict, isSyncMode } from '../sync/syncMode.js';
import {
  WebAuthRateLimiter,
  accessTokenMatches,
  getWebAuthSettings,
  isSameOriginWebAuthRequest,
  isTransportAllowed,
  webAuthConfigurationError,
  type WebAuthRequestInfo,
} from './web-auth.js';
import {
  type AuthStatusUpdate,
  type DashboardJob,
  type DashboardStatus,
  type SyncStatus,
  type ParentMessage,
  type ChildMessage,
  sendToParent,
  parseMessage,
} from './ipc.js';
import type { Config, SyncMode } from '../config.js';
import type { StorageQuota } from '../proton/quota.js';
import { dictionary, getUiLanguage, setUiLanguage, t, uiLocale } from './i18n/index.js';
import type { TranslationKey } from './i18n/index.js';

/** Maximum number of items to display in each queue (for DOM performance) */
const QUEUE_DISPLAY_LIMIT = 100;

// TSX Fragment Components
import { Stats } from './views/fragments/Stats.js';
import { ProcessingQueue } from './views/fragments/ProcessingQueue.js';
import { BlockedQueue } from './views/fragments/BlockedQueue.js';
import { RecentQueue } from './views/fragments/RecentQueue.js';
import { PendingQueue } from './views/fragments/PendingQueue.js';
import { RetryQueue } from './views/fragments/RetryQueue.js';
import { PauseButton } from './views/fragments/PauseButton.js';
import { ControlsPauseButton } from './views/fragments/ControlsPauseButton.js';
import { AddDirectoryModal } from './views/fragments/AddDirectoryModal.js';
import { NoSyncDirsModal } from './views/fragments/NoSyncDirsModal.js';
import { StartOnLoginSection } from './views/fragments/StartOnLoginSection.js';
import { WelcomeModal } from './views/fragments/WelcomeModal.js';
import { TwoWayErrors } from './views/fragments/TwoWayErrors.js';
import { ConfigReloadError } from './views/fragments/ConfigReloadError.js';
import { StorageBar } from './views/fragments/StorageBar.js';
import { icon } from './views/fragments/Icon.js';
import { createOrderedWriter } from './sse-writer.js';

// Embed HTML templates at compile time as text (required for compiled binaries)
import layoutHtml from './layout.html.txt';
import homeHtml from './home.html.txt';
import controlsHtml from './controls.html.txt';
import aboutHtml from './about.html.txt';

// Embed page scripts at compile time
import layoutScriptsHtml from './scripts/layout.scripts.txt';
import homeScriptsHtml from './scripts/home.scripts.txt';
import controlsScriptsHtml from './scripts/controls.scripts.txt';
import aboutScriptsHtml from './scripts/about.scripts.txt';

// Embed assets at compile time (required for compiled binaries)
import iconSvg from './assets/icon.svg' with { type: 'text' };
import stylesCss from './assets/styles.css' with { type: 'text' };

// Asset map for serving embedded assets
const embeddedAssets: Record<string, { content: string; type: string }> = {
  'icon.svg': { content: iconSvg, type: 'image/svg+xml' },
  'styles.css': { content: stylesCss, type: 'text/css' },
};

// ============================================================================
// Fragment Registry - Single source of truth for all fragment keys
// ============================================================================

export const FRAG = {
  stats: 'stats',
  processingQueue: 'processing-queue',
  blockedQueue: 'blocked-queue',
  pendingQueue: 'pending-queue',
  recentQueue: 'recent-queue',
  retryQueue: 'retry-queue',
  auth: 'auth',
  paused: 'paused',
  syncing: 'syncing',
  stopSection: 'stop-section',
  controlsPauseButton: 'controls-pause-button',
  dryRunBanner: 'dry-run-banner',
  configInfo: 'config-info',
  welcomeModal: 'welcome-modal',
  twoWayErrors: 'two-way-errors',
  storageBar: 'storage-bar',
} as const;

export type FragmentKey = (typeof FRAG)[keyof typeof FRAG];

// ============================================================================
// Dashboard Snapshot - Capture all state once per update
// ============================================================================

export type DashboardSnapshot = {
  counts: ReturnType<typeof getJobCounts>;
  processing: DashboardJob[];
  blocked: DashboardJob[];
  pending: DashboardJob[];
  recent: DashboardJob[];
  retry: DashboardJob[];
  auth: AuthStatusUpdate;
  syncStatus: SyncStatus;
  dryRun: boolean;
  config: Config | null;
  twoWayErrors: TwoWayError[];
  /** Why the last configuration reload was refused, until one is accepted again. */
  configReloadError: string | null;
  quota: StorageQuota | null;
};

export function snapshot(): DashboardSnapshot {
  return {
    counts: getJobCounts(),
    processing: getProcessingJobs(),
    blocked: getBlockedJobs(),
    pending: getPendingJobs(),
    recent: getRecentJobs(),
    retry: getRetryJobs(),
    auth: currentAuthStatus,
    syncStatus: currentSyncStatus,
    dryRun: isDryRun,
    config: currentConfig,
    twoWayErrors: listTwoWayErrors(),
    configReloadError: getConfigReloadError(),
    quota: currentQuota,
  };
}

// ============================================================================
// Constants
// ============================================================================

const LOG_FILE = join(xdgState || '', 'openprotonsync', 'sync.log');

// Store initial log position at subprocess startup (so refreshes get all session logs)
let initialLogPosition = 0;
try {
  initialLogPosition = statSync(LOG_FILE).size;
} catch {
  // File doesn't exist yet
}

// ============================================================================
// IPC Event Bridge
// ============================================================================

// Local event emitter to bridge IPC messages to SSE streams
const stateDiffEvents = new EventEmitter();
const statusEvents = new EventEmitter();
const heartbeatEvents = new EventEmitter();
const quotaEvents = new EventEmitter();

// Current status (for API endpoint)
let currentAuthStatus: AuthStatusUpdate = { status: 'unauthenticated' };
let currentSyncStatus: SyncStatus = 'disconnected';
let currentConfig: Config | null = null;
let currentQuota: StorageQuota | null = null;
let loggedAuthUser: string | null = null; // Track logged auth to avoid duplicate logs

/** Adopt a configuration; the dashboard renders in its language from then on. */
export function applyConfig(config: Config | null): void {
  currentConfig = config;
  setUiLanguage(config?.ui_language);
}

/** Adopt a storage quota and push it to the open pages. */
export function applyQuota(quota: StorageQuota | null): void {
  currentQuota = quota;
  quotaEvents.emit('quota');
}

interface RequestConnection {
  clientAddress: string;
}

type WebAuthStep = 'two_factor' | 'mailbox_password';

interface PendingWebAuth {
  auth: ProtonAuth;
  username: string;
  step: WebAuthStep;
  clientAddress: string;
  expiresAt: number;
}

const WEB_AUTH_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const WEB_AUTH_MAX_CHALLENGES = 20;
const requestConnections = new WeakMap<Request, RequestConnection>();
const webAuthSettings = getWebAuthSettings();
const webAuthRateLimiter = new WebAuthRateLimiter();
const pendingWebAuth = new Map<string, PendingWebAuth>();

/**
 * Read and process messages from parent process via stdin.
 * Messages are newline-delimited JSON.
 */
/**
 * Wait for the initial config message from parent process before starting server.
 * This ensures we have the correct dashboard_host/dashboard_port values.
 */
async function waitForInitialConfig(): Promise<void> {
  const rl = createInterface({ input: process.stdin });

  for await (const line of rl) {
    if (!line.trim()) continue;

    const msg = parseMessage<ParentMessage>(line);
    if (!msg) continue;

    if (msg.type === 'config') {
      if (msg.dryRun !== undefined) isDryRun = msg.dryRun;
      if (msg.config) applyConfig(msg.config);
      rl.close();
      return;
    }
  }
}

async function readParentMessages(): Promise<void> {
  const rl = createInterface({ input: process.stdin });

  for await (const line of rl) {
    if (!line.trim()) continue;

    const msg = parseMessage<ParentMessage>(line);
    if (!msg) continue;

    if (msg.type === 'job_refresh') {
      stateDiffEvents.emit('job_refresh');
    } else if (msg.type === 'config') {
      if (msg.dryRun !== undefined) isDryRun = msg.dryRun;
      if (msg.config) applyConfig(msg.config);
    } else if (msg.type === 'status') {
      if (msg.auth) {
        currentAuthStatus = msg.auth;
      }
      if (msg.syncStatus !== undefined) {
        currentSyncStatus = msg.syncStatus;
      }
      statusEvents.emit('status', {
        auth: currentAuthStatus,
        syncStatus: currentSyncStatus,
      });
    } else if (msg.type === 'heartbeat') {
      heartbeatEvents.emit('heartbeat');
    } else if (msg.type === 'quota') {
      applyQuota(msg.quota);
    }
  }

  // stdin closed - parent exited, shut down
  process.exit(0);
}

// ============================================================================
// HTML Fragment Renderers
// ============================================================================

/** Render stats cards HTML */
function renderStats(counts: {
  pending: number;
  pendingReady: number;
  retry: number;
  processing: number;
  synced: number;
  blocked: number;
}): string {
  return Stats({ counts })!.toString();
}

/** Render processing queue HTML (header with pause button + list) */
function renderProcessingQueue(
  jobs: DashboardJob[],
  count: number,
  deleteBehavior: Config['remote_delete_behavior']
): string {
  return ProcessingQueue({
    jobs,
    count,
    syncStatus: currentSyncStatus,
    authStatus: currentAuthStatus,
    limit: QUEUE_DISPLAY_LIMIT,
    deleteBehavior,
  })!.toString();
}

/** Render blocked queue HTML (header + list) */
function renderBlockedQueue(jobs: DashboardJob[], count: number): string {
  return BlockedQueue({ jobs, count, limit: QUEUE_DISPLAY_LIMIT })!.toString();
}

/** Render recent queue HTML (header + list) */
function renderRecentQueue(jobs: DashboardJob[], count: number): string {
  return RecentQueue({ jobs, count, limit: QUEUE_DISPLAY_LIMIT })!.toString();
}

/** Render pending queue HTML (header + list) */
function renderPendingQueue(jobs: DashboardJob[], count: number): string {
  return PendingQueue({ jobs, count, limit: QUEUE_DISPLAY_LIMIT })!.toString();
}

/** Render retry queue HTML (header with button + list) */
function renderRetryQueue(jobs: DashboardJob[], count: number): string {
  return RetryQueue({ jobs, count, limit: QUEUE_DISPLAY_LIMIT })!.toString();
}

/** Render auth status HTML */
function renderAuthStatus(auth: AuthStatusUpdate): string {
  const statusConfig = {
    unauthenticated: {
      border: 'border-gray-500/30 bg-gray-500/10',
      icon: icon('clock', 'h-3 w-3 text-gray-400'),
      text: 'text-gray-400',
      label: t('auth.unauthenticated'),
    },
    authenticating: {
      border: 'border-amber-500/30 bg-amber-500/10',
      icon: icon('loader-circle', 'animate-spin h-3 w-3 text-amber-400'),
      text: 'text-amber-400',
      label: t('auth.authenticating'),
    },
    authenticated: {
      border: 'border-green-500/30 bg-green-500/10',
      icon: icon('check', 'h-3 w-3 text-green-400'),
      text: 'text-green-400',
      label: '', // Set below after status check
    },
    failed: {
      border: 'border-red-500/30 bg-red-500/10',
      icon: icon('x', 'h-3 w-3 text-red-400'),
      text: 'text-red-400',
      label: t('auth.failed'),
    },
  };

  // Set authenticated label only when status is authenticated (to safely access username)
  if (auth.status === 'authenticated') {
    const account = auth.username
      ? auth.username.includes('@')
        ? auth.username
        : `${auth.username}@proton.me`
      : null;
    statusConfig.authenticated.label = account ?? t('auth.loggedIn');
    const logged = account ?? 'Logged in';
    if (loggedAuthUser !== logged) {
      loggedAuthUser = logged;
      logger.info(`Authenticated as ${logged}`);
    }
  }

  const config = statusConfig[auth.status] || statusConfig.unauthenticated;
  return `
<div class="h-9 flex items-center gap-2 px-3 rounded-full border ${config.border}">
  ${config.icon}
  <span class="text-xs font-medium ${config.text}">${config.label}</span>
</div>`;
}

/** Render stop section HTML - returns empty string when disconnected */
function renderStopSection(syncStatus: string): string {
  if (syncStatus === 'disconnected') return '';

  return `
<div class="bg-gray-800 rounded-xl border border-gray-700 p-6 h-[88px]">
  <div class="flex items-center justify-between">
    <div class="flex items-center gap-3">
      <h3 class="text-lg font-semibold text-white">${th('stop.title')}</h3>
      <div class="relative group flex items-center">
        ${icon('info', 'w-4 h-4 text-gray-500 cursor-help')}
        <div class="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 px-3 py-2 bg-gray-900 border border-gray-600 rounded-lg text-xs text-gray-300 w-96 opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all z-10">
          ${th('stop.help')} <code class="bg-gray-800 px-1 py-0.5 rounded font-mono">openprotonsync start</code>
        </div>
      </div>
    </div>
    <button
      hx-post="/api/signal/stop"
      hx-swap="none"
      hx-disabled-elt="this"
      id="stop-button"
      class="flex items-center gap-2 px-4 py-2 bg-gray-600 hover:bg-gray-700 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
    >
      ${icon('square', 'w-4 h-4')}
      ${th('stop.button')}
    </button>
  </div>
</div>`;
}

/** Render paused badge HTML - only shown when paused */
function renderPausedBadge(isPaused: boolean): string {
  if (!isPaused) return '';
  return `
<div class="flex items-center gap-2 px-3 py-1.5 rounded-full bg-gray-900 border border-amber-500/30 bg-amber-500/10">
  ${icon('circle-pause', 'h-3 w-3 text-amber-400')}
  <span class="text-xs font-medium text-amber-400">${th('status.paused')}</span>
</div>`;
}

/** Render syncing status badge HTML */
function renderSyncingBadge(syncStatus: SyncStatus): string {
  if (syncStatus === 'syncing') {
    return `
<div class="h-9 flex items-center gap-2 px-3 rounded-full border border-green-500/30 bg-green-500/10">
  <div class="relative flex h-2.5 w-2.5">
    <span id="heartbeat-ping" class="absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-0"></span>
    <span class="relative inline-flex rounded-full h-2.5 w-2.5 bg-green-500"></span>
  </div>
  <span class="text-xs font-medium text-green-400">${th('status.connected')}</span>
</div>`;
  }
  if (syncStatus === 'paused') {
    return `
<div class="h-9 flex items-center gap-2 px-3 rounded-full border border-amber-500/30 bg-amber-500/10">
  <div class="relative flex h-2.5 w-2.5">
    <span id="heartbeat-ping" class="absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-0"></span>
    <span class="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-500"></span>
  </div>
  <span class="text-xs font-medium text-amber-400">${th('status.paused')}</span>
</div>`;
  }
  // disconnected
  return `
<div class="h-9 flex items-center gap-2 px-3 rounded-full border border-red-500/30 bg-red-500/10">
  <div class="relative flex h-2.5 w-2.5">
    <span id="heartbeat-ping" class="absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-0"></span>
    <span class="relative inline-flex rounded-full h-2.5 w-2.5 bg-red-500"></span>
  </div>
  <span class="text-xs font-medium text-red-400">${th('status.disconnected')}</span>
</div>`;
}

/** Render pause/resume button (hidden when disconnected) */
function renderPauseButton(syncStatus: SyncStatus): string {
  return PauseButton({ syncStatus })!.toString();
}

/** Render controls page pause/resume card (hidden when disconnected) */
function renderControlsPauseButton(syncStatus: SyncStatus): string {
  return ControlsPauseButton({ syncStatus })!.toString();
}

/** Render dry-run banner HTML */
function renderDryRunBanner(dryRun: boolean): string {
  if (!dryRun) return '';
  return `
<div class="bg-amber-500/90 text-amber-950 px-4 py-2.5 text-center font-medium text-sm shadow-lg">
  <div class="flex items-center justify-center gap-2">
    ${icon('triangle-alert', 'w-5 h-5')}
    <span>${th('dryRun.banner')}</span>
  </div>
</div>`;
}

/** Render a single log line as HTML */
function renderLogLine(line: string): string {
  let level = 20;
  let levelClass = 'border-gray-700 text-gray-500';
  let formattedLine = line;

  if (line.includes('"level":50') || line.includes('"level":"error"')) {
    level = 50;
    levelClass = 'border-red-500/50 bg-red-500/5 text-red-200';
  } else if (line.includes('"level":40') || line.includes('"level":"warn"')) {
    level = 40;
    levelClass = 'border-amber-500/50 bg-amber-500/5 text-amber-200';
  } else if (line.includes('"level":30') || line.includes('"level":"info"')) {
    level = 30;
    levelClass = 'border-blue-500/50 text-blue-200';
  }

  try {
    const json = JSON.parse(line);
    const time = new Date(json.time || json.timestamp).toLocaleTimeString(uiLocale());
    formattedLine = `[${time}] ${json.msg || json.message}`;
  } catch {
    // Use raw line if not valid JSON
  }

  return `<div data-level="${level}" class="break-all border-l-2 pl-3 py-0.5 ${levelClass}">${escapeHtml(formattedLine)}</div>`;
}

/** Escape HTML entities */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/** Translation for an HTML string template. */
function th(key: TranslationKey): string {
  return escapeHtml(t(key));
}

/** Replace the `{{t:key}}` placeholders of a template, before any data is inserted into it. */
function translateTemplate(template: string): string {
  return template.replace(/\{\{t:([\w.]+)\}\}/g, (_match, key: TranslationKey) => th(key));
}

/** Script giving the browser the dictionary of the current language. */
function i18nScript(): string {
  // "<" is escaped so that no string can close the script element.
  const json = JSON.stringify(dictionary()).replace(/</g, '\\u003c');
  return `<script>
  const I18N = ${json};
  function t(key, params = {}) {
    return I18N[key].replace(/\\{(\\w+)\\}/g, (match, name) => (name in params ? params[name] : match));
  }
</script>`;
}

/** HX-Trigger header value. HTTP headers must be ASCII, so other characters are \u escaped. */
function hxTrigger(events: Record<string, unknown>): string {
  return JSON.stringify(events).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

/** Render sync directories HTML for SSR */
function scopedExclusions(config: Config | null, sourcePath: string): string[] {
  return config?.exclude_patterns.find((entry) => entry.path === sourcePath)?.globs ?? [];
}

function renderSyncDirsHtml(
  dirs: Config['sync_dirs'],
  config: Config | null = currentConfig
): string {
  return dirs
    .map(
      (dir, index) => `
      <div class="flex items-center gap-3 p-4 bg-gray-900 border border-gray-700 rounded-lg group">
        <div class="flex-1 grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div>
            <label class="block text-xs text-gray-500 mb-1">${th('mapping.localPath')}</label>
            <input
              type="text"
              value="${escapeHtml(dir.source_path)}"
              onchange="updateSyncDir(${index}, 'source_path', this.value)"
              placeholder="${th('mapping.localPathPlaceholder')}"
              class="w-full px-3 py-2 bg-gray-800 border border-gray-600 rounded-lg text-white font-mono text-sm focus:outline-none focus:border-proton"
            />
          </div>
          <div>
            <label class="block text-xs text-gray-500 mb-1">${th('mapping.direction')}</label>
            <select
              onchange="updateSyncDir(${index}, 'sync_mode', this.value)"
              class="w-full px-3 py-2 bg-gray-800 border border-gray-600 rounded-lg text-white text-sm focus:outline-none focus:border-proton"
            >
              <option value="upload" ${!dir.sync_mode || dir.sync_mode === 'upload' ? 'selected' : ''}>${th('mapping.upload')}</option>
              <option value="upload_add" ${dir.sync_mode === 'upload_add' ? 'selected' : ''}>${th('mapping.uploadAdd')}</option>
              <option value="two_way" ${dir.sync_mode === 'two_way' ? 'selected' : ''}>${th('mapping.twoWay')}</option>
            </select>
          </div>
          <div>
            <div class="flex items-center gap-1 mb-1">
              <label class="block text-xs text-gray-500">${th('mapping.remoteRoot')}</label>
              <div class="relative group">
                ${icon('info', 'w-3 h-3 text-gray-500 cursor-help')}
                <div class="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 px-3 py-2 bg-gray-900 border border-gray-600 rounded-lg text-xs text-gray-300 w-96 opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all z-10">
                  ${th('mapping.remoteRootHelp')}
                </div>
              </div>
            </div>
            <input
              type="text"
              value="${escapeHtml(dir.remote_root || '')}"
              onchange="updateSyncDir(${index}, 'remote_root', this.value)"
              placeholder="/"
              class="w-full px-3 py-2 bg-gray-800 border border-gray-600 rounded-lg text-white font-mono text-sm focus:outline-none focus:border-proton"
            />
          </div>
          <div class="lg:col-span-3">
            <label class="block text-xs text-gray-500 mb-1">${th('mapping.exclude')}</label>
            <textarea
              rows="2"
              oninput="updateSyncDir(${index}, 'exclude_globs', this.value)"
              placeholder="private&#10;*.tmp&#10;**/*.raw"
              class="w-full px-3 py-2 bg-gray-800 border border-gray-600 rounded-lg text-white font-mono text-sm focus:outline-none focus:border-proton"
            >${escapeHtml(scopedExclusions(config, dir.source_path).join('\n'))}</textarea>
            <p class="mt-1 text-xs text-gray-500">${th('mapping.excludeHint')}</p>
            <button type="button" onclick="saveConfig()" class="mt-2 px-4 py-2 bg-proton hover:bg-proton-dark text-white text-sm font-medium rounded-lg transition-colors">${th('mapping.save')}</button>
          </div>
        </div>
        <button
          onclick="removeSyncDir(${index})"
          class="p-2 text-gray-500 hover:text-red-400 hover:bg-red-500/10 rounded-lg transition-colors"
          title="${th('mapping.remove')}"
        >
          ${icon('trash-2', 'w-5 h-5')}
        </button>
      </div>
    `
    )
    .join('');
}

/** Render the refusal of the last configuration reload, if any. */
function renderConfigReloadError(message: string | null): string {
  return ConfigReloadError({ message })?.toString() ?? '';
}

/** Render two-way errors, ignoring mappings that are no longer configured as two-way. */
function renderTwoWayErrors(errors: TwoWayError[], config: Config | null): string {
  const twoWayPaths = new Set(
    config?.sync_dirs.filter((dir) => dir.sync_mode === 'two_way').map((dir) => dir.source_path)
  );
  const current = errors.filter((error) => twoWayPaths.has(error.sourcePath));
  return TwoWayErrors({ errors: current })?.toString() ?? '';
}

/** Render welcome modal */
function renderWelcomeModal(): string {
  return WelcomeModal({})!.toString();
}

/** Icon showing the direction of a mapping. */
function syncModeIcon(mode: SyncMode | undefined): string {
  if (mode === 'two_way') return 'arrow-left-right';
  return mode === 'upload_add' ? 'arrow-up' : 'arrow-right';
}

/** Render config info HTML */
function renderConfigInfo(config: Config | null): string {
  if (!config) return '';

  return `
  <div class="flex flex-wrap gap-3 max-h-24 overflow-y-auto custom-scrollbar p-1">
  ${config.sync_dirs
    .map((dir) => {
      const remotePath = dir.remote_root || '/';
      return `
    <div class="flex items-center gap-2 px-3 py-1.5 bg-gray-900 border border-gray-700 rounded-md shadow-sm group hover:border-gray-600 transition-colors">
      <div class="flex items-center gap-2">
        ${icon('folder', 'w-3.5 h-3.5 text-gray-500 shrink-0')}
        <span class="font-mono text-xs text-gray-300">${escapeHtml(dir.source_path)}</span>
      </div>
      
      ${icon(syncModeIcon(dir.sync_mode), 'w-3 h-3 text-gray-600 shrink-0')}

      <div class="flex items-center gap-2">
        ${icon('cloud', 'w-3.5 h-3.5 text-indigo-400 shrink-0')}
        <span class="font-mono text-xs text-indigo-300">${escapeHtml(remotePath)}</span>
        ${dir.sync_mode === 'two_way' ? `<span class="text-[10px] uppercase tracking-wide text-amber-300">${th('mapping.beta')}</span>` : ''}
      </div>
    </div>`;
    })
    .join('')}
  </div>`;
}

// ============================================================================
// Unified Fragment Renderer
// ============================================================================

/** Single fragment renderer - renders any fragment by key using snapshot state */
export function renderFragment(key: FragmentKey, s: DashboardSnapshot): string {
  switch (key) {
    case FRAG.stats:
      return renderStats(s.counts);
    case FRAG.processingQueue:
      return renderProcessingQueue(
        s.processing,
        s.counts.processing,
        s.config?.remote_delete_behavior ?? defaultConfig.remote_delete_behavior
      );
    case FRAG.blockedQueue:
      return renderBlockedQueue(s.blocked, s.counts.blocked);
    case FRAG.pendingQueue:
      return renderPendingQueue(s.pending, s.counts.pendingReady);
    case FRAG.recentQueue:
      return renderRecentQueue(s.recent, s.counts.synced);
    case FRAG.retryQueue:
      return renderRetryQueue(s.retry, s.counts.retry);
    case FRAG.auth:
      return renderAuthStatus(s.auth);
    case FRAG.paused:
      return renderPausedBadge(s.syncStatus === 'paused');
    case FRAG.syncing:
      return renderSyncingBadge(s.syncStatus);
    case FRAG.stopSection:
      return renderStopSection(s.syncStatus);
    case FRAG.controlsPauseButton:
      return renderControlsPauseButton(s.syncStatus);
    case FRAG.dryRunBanner:
      return renderDryRunBanner(s.dryRun);
    case FRAG.configInfo:
      return renderConfigInfo(s.config);
    case FRAG.welcomeModal:
      return renderWelcomeModal();
    case FRAG.twoWayErrors:
      // The alerts at the top of the home page: a refused configuration, then two-way errors.
      return (
        renderConfigReloadError(s.configReloadError) + renderTwoWayErrors(s.twoWayErrors, s.config)
      );
    case FRAG.storageBar:
      return StorageBar({ quota: s.quota })!.toString();
    default:
      return '';
  }
}

// ============================================================================
// Hono App
// ============================================================================

export const app = new Hono();
let isDryRun = false;

function hashDashboardPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyDashboardPassword(password: string, storedHash: string): boolean {
  const [algorithm, saltHex, hashHex] = storedHash.split('$');
  if (algorithm !== 'scrypt' || !saltHex || !hashHex) return false;
  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
    return expected.length > 0 && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function parseBasicCredentials(
  header: string | undefined
): { username: string; password: string } | null {
  if (!header?.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator < 0) return null;
    return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  } catch {
    return null;
  }
}

app.use('*', async (c, next) => {
  const auth = currentConfig?.dashboard_auth;
  if (!auth) return next();

  const credentials = parseBasicCredentials(c.req.header('Authorization'));
  const usernameMatches = credentials?.username === auth.username;
  const passwordMatches = credentials
    ? verifyDashboardPassword(credentials.password, auth.password_hash)
    : false;
  if (!usernameMatches || !passwordMatches) {
    c.header('WWW-Authenticate', 'Basic realm="OpenProtonSync", charset="UTF-8"');
    c.header('Cache-Control', 'no-store');
    return c.text(t('error.authRequired'), 401);
  }
  return next();
});

function getWebAuthRequestInfo(request: Request): WebAuthRequestInfo {
  const headers = request.headers;
  return {
    url: request.url,
    clientAddress: requestConnections.get(request)?.clientAddress || 'unknown',
    origin: headers.get('origin'),
    host: headers.get('host'),
    forwardedHost: headers.get('x-forwarded-host'),
    forwardedProto: headers.get('x-forwarded-proto'),
    fetchSite: headers.get('sec-fetch-site'),
    marker: headers.get('x-openprotonsync'),
  };
}

function removeExpiredWebAuthChallenges(now = Date.now()): void {
  for (const [id, challenge] of pendingWebAuth) {
    if (challenge.expiresAt <= now) pendingWebAuth.delete(id);
  }
}

function createWebAuthChallenge(
  auth: ProtonAuth,
  username: string,
  step: WebAuthStep,
  clientAddress: string
): string {
  removeExpiredWebAuthChallenges();
  for (const [id, challenge] of pendingWebAuth) {
    if (challenge.clientAddress === clientAddress) pendingWebAuth.delete(id);
  }
  if (pendingWebAuth.size >= WEB_AUTH_MAX_CHALLENGES) {
    const oldest = pendingWebAuth.keys().next().value as string | undefined;
    if (oldest) pendingWebAuth.delete(oldest);
  }

  const id = crypto.randomUUID();
  pendingWebAuth.set(id, {
    auth,
    username,
    step,
    clientAddress,
    expiresAt: Date.now() + WEB_AUTH_CHALLENGE_TTL_MS,
  });
  return id;
}

async function completeWebAuthentication(
  id: string | null,
  challenge: PendingWebAuth
): Promise<void> {
  const credentials = challenge.auth.getReusableCredentials();
  await storeCredentials({ ...credentials, username: challenge.username });
  if (id) pendingWebAuth.delete(id);
  currentAuthStatus = { status: 'authenticating' };
  statusEvents.emit('status', { auth: currentAuthStatus, syncStatus: currentSyncStatus });
}

function webAuthErrorMessage(): string {
  return t('webAuth.error.generic');
}

/** Translation of webAuthConfigurationError, or null when web login is usable. */
function webAuthConfigurationMessage(): string | null {
  if (!webAuthConfigurationError(webAuthSettings)) return null;
  return t(webAuthSettings.enabled ? 'webAuth.error.tokenTooShort' : 'webAuth.error.disabled');
}

/** Get controls scripts with all values injected */
function controlsScriptsWithValues(
  isOnboarding: boolean,
  syncDirs: Config['sync_dirs'],
  excludePatterns: Config['exclude_patterns'],
  syncConcurrency: number
): string {
  const redirectUrl = isOnboarding ? '/about' : '';
  return controlsScriptsHtml
    .replace('{{REDIRECT_AFTER_SAVE}}', redirectUrl)
    .replace(
      '{{SYNC_DIRS_JSON}}',
      JSON.stringify(
        syncDirs.map((dir) => ({
          ...dir,
          exclude_globs:
            excludePatterns.find((entry) => entry.path === dir.source_path)?.globs ?? [],
        }))
      )
    )
    .replace('{{EXCLUDE_PATTERNS_JSON}}', JSON.stringify(excludePatterns))
    .replace('{{SYNC_CONCURRENCY}}', String(syncConcurrency))
    .replace('{{DASHBOARD_AUTH_ENABLED}}', currentConfig?.dashboard_auth ? 'true' : 'false')
    .replace(
      '{{DASHBOARD_AUTH_USERNAME}}',
      JSON.stringify(currentConfig?.dashboard_auth?.username ?? '')
    )
    .replace('{{ICON_INFO_SMALL}}', icon('info', 'w-3 h-3 text-gray-500 cursor-help').toString())
    .replace('{{ICON_TRASH}}', icon('trash-2', 'w-5 h-5').toString());
}

/**
 * Compose a page by injecting content into the layout template
 */
async function composePage(
  layoutHtml: string,
  contentHtml: string,
  options: {
    title: string;
    activeTab: 'home' | 'controls' | 'about';
    pageScripts: string;
  }
): Promise<string> {
  const onboardingState = getFlagData(FLAGS.ONBOARDING);
  const hideTabsDuringOnboarding = !onboardingState;
  const homeTabClass =
    options.activeTab === 'home'
      ? 'bg-white/10 text-white'
      : 'text-slate-400 hover:bg-white/5 hover:text-white';
  const controlsTabClass =
    options.activeTab === 'controls'
      ? 'bg-white/10 text-white'
      : 'text-slate-400 hover:bg-white/5 hover:text-white';
  const aboutTabClass =
    options.activeTab === 'about'
      ? 'bg-white/10 text-white'
      : 'text-slate-400 hover:bg-white/5 hover:text-white';

  // Get current state for server-side rendering of badges
  const s = snapshot();
  const authStatusContent = renderAuthStatus(s.auth);
  const syncingStatusContent = renderSyncingBadge(s.syncStatus);
  const dryRunBannerContent = renderDryRunBanner(s.dryRun);

  return (
    translateTemplate(layoutHtml)
      .replace('{{LANG}}', getUiLanguage())
      .replace('{{I18N_SCRIPT}}', () => i18nScript())
      .replace('{{TITLE}}', options.title)
      .replace('{{HOME_TAB_CLASS}}', homeTabClass)
      .replace('{{CONTROLS_TAB_CLASS}}', controlsTabClass)
      .replace('{{ABOUT_TAB_CLASS}}', aboutTabClass)
      .replaceAll('{{HIDE_TABS_DURING_ONBOARDING}}', hideTabsDuringOnboarding ? 'hidden' : '')
      .replace('{{HIDE_BADGES}}', options.activeTab === 'about' ? 'hidden' : '')
      .replace('{{AUTH_STATUS_CONTENT}}', authStatusContent)
      .replace('{{SYNCING_STATUS_CONTENT}}', syncingStatusContent)
      .replace('{{DRY_RUN_BANNER_CONTENT}}', dryRunBannerContent)
      .replace('{{CONTENT}}', () => contentHtml)
      .replace('{{LAYOUT_SCRIPTS}}', layoutScriptsHtml)
      .replace('{{PAGE_SCRIPTS}}', options.pageScripts)
      // Replace icon placeholders with server-rendered SVGs
      .replace('{{ICON_HOUSE}}', icon('house', 'w-4 h-4 shrink-0').toString())
      .replace('{{ICON_SLIDERS}}', icon('sliders-horizontal', 'w-4 h-4 shrink-0').toString())
      .replace('{{ICON_COMPASS}}', icon('compass', 'w-4 h-4 shrink-0').toString())
      .replaceAll(
        '{{ICON_STAR}}',
        icon('star', 'icon-star w-4 h-4 text-white transition-colors fill-current').toString()
      )
  );
}

// Use embedded layout template
function getLayout(): string {
  return layoutHtml;
}

// Serve dashboard HTML at root
app.get('/', async (c) => {
  // A state reset must not force an already configured installation through
  // onboarding again. Existing mappings are sufficient to open the dashboard.
  const onboardingState = getFlagData(FLAGS.ONBOARDING);
  if (!onboardingState && (currentConfig?.sync_dirs.length ?? 0) === 0) {
    return c.redirect('/controls');
  }
  if (!onboardingState) setFlag(FLAGS.ONBOARDING, ONBOARDING_STATE.COMPLETED);
  const layout = getLayout();
  const s = snapshot();

  // Server-side render all home page fragments
  const homeContent = translateTemplate(homeHtml)
    // A function: error messages may contain '$' replacement patterns.
    .replace('{{TWO_WAY_ERRORS_CONTENT}}', () => renderFragment(FRAG.twoWayErrors, s))
    .replace('{{STORAGE_BAR_CONTENT}}', renderFragment(FRAG.storageBar, s))
    .replace('{{STATS_CONTENT}}', renderFragment(FRAG.stats, s))
    .replace('{{CONFIG_INFO_CONTENT}}', renderFragment(FRAG.configInfo, s))
    .replace('{{PENDING_QUEUE_CONTENT}}', renderFragment(FRAG.pendingQueue, s))
    .replace('{{PROCESSING_QUEUE_CONTENT}}', renderFragment(FRAG.processingQueue, s))
    .replace('{{RECENT_QUEUE_CONTENT}}', renderFragment(FRAG.recentQueue, s))
    .replace('{{RETRY_QUEUE_CONTENT}}', renderFragment(FRAG.retryQueue, s))
    .replace('{{BLOCKED_QUEUE_CONTENT}}', renderFragment(FRAG.blockedQueue, s))
    // Replace icon placeholders
    .replace('{{ICON_ALIGN_LEFT}}', icon('align-left', 'w-4 h-4 text-gray-400').toString())
    .replace(
      '{{ICON_CHEVRON_RIGHT}}',
      icon('chevron-right', 'w-4 h-4 text-gray-500 transition-transform duration-200', undefined)
        .toString()
        .replace('<svg', '<svg id="logs-chevron"')
    );

  const html = await composePage(layout, homeContent, {
    title: 'OpenProtonSync',
    activeTab: 'home',
    pageScripts: homeScriptsHtml,
  });
  return c.html(html);
});

// Serve controls page
app.get('/controls', async (c) => {
  const layout = getLayout();
  const s = snapshot();
  const isOnboarding = !getFlagData(FLAGS.ONBOARDING);

  // Server-side render stop-section fragment
  let content = translateTemplate(controlsHtml)
    .replace('{{STOP_SECTION_CONTENT}}', renderFragment(FRAG.stopSection, s))
    .replace('{{CONTROLS_PAUSE_CONTENT}}', renderFragment(FRAG.controlsPauseButton, s));

  // Server-side render start-on-login section
  const serviceEnabled = hasFlag(FLAGS.SERVICE_LOADED);
  content = content.replace(
    '{{START_ON_LOGIN_SECTION}}',
    StartOnLoginSection({ enabled: serviceEnabled, managedByDocker: isDocker() })!.toString()
  );

  // Server-side render sync concurrency and directories
  const syncConcurrency = currentConfig?.sync_concurrency ?? defaultConfig.sync_concurrency;
  const syncDirs = currentConfig?.sync_dirs ?? defaultConfig.sync_dirs;
  const syncDirsHtml = syncDirs.length > 0 ? renderSyncDirsHtml(syncDirs) : '';
  const showNoDirsMessage = syncDirs.length === 0;

  content = content
    .replace(/\{\{SYNC_CONCURRENCY\}\}/g, String(syncConcurrency))
    .replace('{{SYNC_DIRS_HTML}}', syncDirsHtml)
    .replace(
      '{{GLOBAL_EXCLUSIONS}}',
      escapeHtml(
        (currentConfig?.exclude_patterns ?? defaultConfig.exclude_patterns)
          .filter((entry) => entry.path === '/')
          .flatMap((entry) => entry.globs)
          .join(', ') || t('dirs.noneExcluded')
      )
    )
    .replace(
      '{{ALWAYS_EXCLUSIONS}}',
      escapeHtml(
        [
          ...ALWAYS_EXCLUDED_DIRECTORY_NAMES,
          ...MAC_METADATA_NAMES,
          `${APPLE_DOUBLE_PREFIX}*`,
          '.proton-sync-conflicts',
          '.proton-sync-recovery',
          '.proton-sync-tmp',
        ].join(', ')
      )
    )
    // Replace icon placeholders
    .replace('{{ICON_INFO}}', icon('info', 'w-4 h-4 text-gray-500 cursor-help').toString())
    .replace('{{ICON_PLUS}}', icon('plus', 'w-4 h-4').toString())
    .replace('{{ICON_ARROW_RIGHT}}', icon('arrow-right', 'w-4 h-4').toString());

  content = content
    .replace('{{LANG_EN_SELECTED}}', getUiLanguage() === 'en' ? 'selected' : '')
    .replace('{{LANG_FR_SELECTED}}', getUiLanguage() === 'fr' ? 'selected' : '');

  // Show/hide "no dirs" message based on whether we have sync dirs
  content = content.replace(
    'id="no-dirs-message" class="hidden',
    `id="no-dirs-message" class="${showNoDirsMessage ? '' : 'hidden'}`
  );

  // Replace button text/icons based on onboarding state
  content = content.replace('{{HIDE_NEXT_BUTTON}}', isOnboarding ? '' : 'hidden');

  // Add welcome modal during onboarding
  if (isOnboarding) {
    content += WelcomeModal({})!.toString();
  }

  const html = await composePage(layout, content, {
    title: th('title.controls'),
    activeTab: 'controls',
    pageScripts: controlsScriptsWithValues(
      isOnboarding,
      syncDirs,
      currentConfig?.exclude_patterns ?? defaultConfig.exclude_patterns,
      syncConcurrency
    ),
  });
  return c.html(html);
});

// Serve about page
app.get('/about', async (c) => {
  const layout = getLayout();
  let content = translateTemplate(aboutHtml);
  // Inject version from package.json (embedded at build time)
  const pkg = await import('../../package.json');
  content = content.replace('{{VERSION}}', pkg.default.version);

  // Get current onboarding state
  const onboardingState = getFlagData(FLAGS.ONBOARDING);

  // Show button only in 'about' state (just arrived from controls)
  const showStartButton = onboardingState === ONBOARDING_STATE.ABOUT;
  content = content.replace('{{HIDE_START_BUTTON}}', showStartButton ? '' : 'hidden');

  const html = await composePage(layout, content, {
    title: th('title.about'),
    activeTab: 'about',
    pageScripts: aboutScriptsHtml,
  });
  return c.html(html);
});

// Serve static assets from embedded imports
app.get('/assets/:filename', async (c) => {
  const filename = c.req.param('filename');

  // Check embedded text assets first (SVGs)
  if (filename in embeddedAssets) {
    const asset = embeddedAssets[filename];
    return c.body(asset.content, 200, { 'Content-Type': asset.type });
  }

  return c.notFound();
});

// Serve favicon at root for browsers that request /favicon.ico
app.get('/favicon.ico', (c) => {
  return c.body(embeddedAssets['icon.svg'].content, 200, { 'Content-Type': 'image/svg+xml' });
});

// ============================================================================
// HTML Fragment Endpoints
// ============================================================================

// One generic endpoint serves all fragments (e.g., hx-get="/api/fragments/stats")
app.get('/api/fragments/:key', (c) => {
  const key = c.req.param('key') as FragmentKey;
  const s = snapshot();
  return c.html(renderFragment(key, s));
});

// Serve add directory modal
app.get('/api/modal/add-directory', (c) => {
  return c.html(AddDirectoryModal({})!.toString());
});

// Serve no sync dirs warning modal
app.get('/api/modal/no-sync-dirs', (c) => {
  const redirectUrl = c.req.query('redirect') || '';
  return c.html(NoSyncDirsModal({ redirectUrl })!.toString());
});

// Serve welcome modal (shown during onboarding)
app.get('/api/modal/welcome', (c) => {
  return c.html(WelcomeModal({})!.toString());
});

/** Set onboarded flag */
app.post('/api/onboard', (c) => {
  setFlag(FLAGS.ONBOARDING, ONBOARDING_STATE.COMPLETED);
  return c.html('', 200, {
    'HX-Redirect': '/',
  });
});

/** Complete onboarding controls step (sets state to ABOUT) */
app.post('/api/complete-onboarding-controls', (c) => {
  // Check if there are any sync directories configured
  if (!currentConfig?.sync_dirs || currentConfig.sync_dirs.length === 0) {
    // Return the warning modal via HX-Reswap
    // OK button will call /api/complete-onboarding-controls-force to proceed anyway
    return c.html(
      NoSyncDirsModal({ redirectUrl: '/api/complete-onboarding-controls-force' })!.toString(),
      200,
      {
        'HX-Reswap': 'beforeend',
        'HX-Retarget': 'body',
      }
    );
  }

  // Set onboarding state and redirect to about page
  setFlag(FLAGS.ONBOARDING, ONBOARDING_STATE.ABOUT);
  return c.html('', 200, {
    'HX-Redirect': '/about',
  });
});

/** Force complete onboarding controls (skip empty sync dirs warning) */
app.get('/api/complete-onboarding-controls-force', (c) => {
  setFlag(FLAGS.ONBOARDING, ONBOARDING_STATE.ABOUT);
  return c.redirect('/about');
});

/** Toggle service start-on-login */
app.post('/api/toggle-service', (c) => {
  if (isDocker()) {
    return c.html(StartOnLoginSection({ enabled: true, managedByDocker: true })!.toString(), 200, {
      'HX-Trigger': hxTrigger({
        showToast: {
          message: t('toast.dockerManaged'),
          type: 'info',
          duration: 3500,
        },
      }),
    });
  }

  const isEnabled = hasFlag(FLAGS.SERVICE_LOADED);

  if (isEnabled) {
    sendSignal('start-on-login-disable');
  } else {
    sendSignal('start-on-login-enable');
  }

  // Optimistic UI update - return the expected new state
  return c.html(StartOnLoginSection({ enabled: !isEnabled })!.toString());
});

/** Toggle pause state */
app.post('/api/toggle-pause', (c) => {
  const isPaused = currentSyncStatus === 'paused';
  if (isPaused) {
    clearFlag(FLAGS.PAUSED);
  } else {
    setFlag(FLAGS.PAUSED);
  }
  // Signal sync engine to refresh dashboard status immediately
  sendSignal('refresh-dashboard');
  // Return the new button state (optimistic UI update for button only)
  // The badge will update via the heartbeat path when the engine responds
  // Include both pause buttons with OOB swap for the controls page button
  const newStatus = isPaused ? 'syncing' : 'paused';
  const homePauseButton = renderPauseButton(newStatus);
  const controlsPauseButton = renderControlsPauseButton(newStatus);
  return c.html(`${homePauseButton}${controlsPauseButton}`);
});

/** Handle signals from dashboard */
app.post('/api/signal/:signal', (c) => {
  const signal = c.req.param('signal');

  if (signal === 'retry-all-now') {
    retryAllNow();
    sendSignal('queue-changed');
    // Force a full refresh of UI state (retry-all-now moves jobs between queues)
    const s = snapshot();
    return c.html(renderRetryQueue(s.retry, s.counts.retry));
  }

  if (signal === 'stop') {
    // Set sync status to disconnected before stopping so UI updates
    currentSyncStatus = 'disconnected';
    statusEvents.emit('status', {
      auth: currentAuthStatus,
      syncStatus: 'disconnected',
    });
    sendSignal('stop');
    return c.html('', 200, {
      'HX-Trigger': hxTrigger({
        showToast: { message: t('toast.stopping'), type: 'info', duration: 3000 },
      }),
    });
  }

  return c.text('Unknown signal', 400);
});

// ============================================================================
// JSON API Endpoints (kept for backwards compatibility)
// ============================================================================

app.get('/api/stats', (c) => {
  return c.json(getJobCounts());
});

app.get('/api/jobs/recent', (c) => {
  return c.json(getRecentJobs());
});

app.get('/api/jobs/blocked', (c) => {
  return c.json(getBlockedJobs());
});

app.get('/api/jobs/processing', (c) => {
  return c.json(getProcessingJobs());
});

app.get('/api/config', (c) => {
  return c.json({ dryRun: isDryRun, config: currentConfig });
});

/**
 * Configuration currently saved on disk: the CLI or another page may have changed it since this
 * process last received one. Writes start from it, never from the in-memory copy.
 */
function readSavedConfig(): Partial<Config> {
  if (!existsSync(CONFIG_FILE)) return {};
  return JSON.parse(readFileSync(CONFIG_FILE, 'utf-8')) as Partial<Config>;
}

/** Mappings currently saved on disk. */
function readSavedSyncDirs(): Config['sync_dirs'] {
  return readSavedConfig().sync_dirs ?? [];
}

/** A mapping as posted by the settings page. */
type PostedSyncDir = Config['sync_dirs'][number] & { original_sync_mode?: unknown };

/** Raised when the page saving the settings did not know what is saved now. */
class StaleSettingsError extends Error {}

/**
 * Refuse a save made from an outdated view of the saved mappings: a page loaded earlier must
 * not turn an add-only mapping back into mirroring, nor drop one it never displayed.
 */
function assertCurrentView(posted: PostedSyncDir[], knownSourcePaths: unknown): void {
  const saved = readSavedSyncDirs();
  const known = new Set(
    Array.isArray(knownSourcePaths)
      ? knownSourcePaths.filter((path): path is string => typeof path === 'string')
      : []
  );
  const knownRoots = new Set([...known].map((path) => normalizeLocalRoot(path)));
  const postedRoots = new Set(posted.map((dir) => normalizeLocalRoot(dir.source_path)));

  for (const dir of posted) {
    const sourcePath = normalizeLocalRoot(dir.source_path);
    const existing = saved.find((entry) => normalizeLocalRoot(entry.source_path) === sourcePath);
    const savedMode = existing ? (existing.sync_mode ?? 'upload') : undefined;
    const original = dir.original_sync_mode;
    if (original !== undefined && original !== savedMode) throw new StaleSettingsError();
    if (original === undefined && savedMode && dir.sync_mode && dir.sync_mode !== savedMode) {
      throw new StaleSettingsError();
    }
  }
  for (const entry of saved) {
    const sourcePath = normalizeLocalRoot(entry.source_path);
    if (postedRoots.has(sourcePath) || knownRoots.has(sourcePath)) continue;
    if (entry.sync_mode === 'upload_add') throw new StaleSettingsError();
  }
}

/** Validate and canonicalize dashboard-provided sync directory mappings. */
function normalizeSyncDirs(syncDirs: Config['sync_dirs']): Config['sync_dirs'] {
  const normalized: Config['sync_dirs'] = [];
  const saved = readSavedSyncDirs();

  for (const dir of syncDirs) {
    const sourcePath = normalizeLocalRoot(dir.source_path);
    const remoteRoot = normalizeRemoteRoot(dir.remote_root || '/');
    // An omitted mode keeps the saved one: it must never turn add-only into mirroring.
    // Sources cannot overlap, so the source alone identifies the mapping.
    const existing = saved.find((entry) => normalizeLocalRoot(entry.source_path) === sourcePath);
    const syncMode = dir.sync_mode || existing?.sync_mode || 'upload';
    if (!isSyncMode(syncMode)) {
      throw new Error(t('error.invalidSyncMode', { mode: String(syncMode) }));
    }

    try {
      statSync(sourcePath);
    } catch {
      throw new Error(t('error.localPathMissing', { path: sourcePath }));
    }

    const overlap = findOverlappingSyncDir(sourcePath, normalized);
    if (overlap) {
      throw new Error(
        t('error.localPathOverlaps', { path: sourcePath, other: overlap.source_path })
      );
    }

    normalized.push({ source_path: sourcePath, remote_root: remoteRoot, sync_mode: syncMode });
  }

  const conflict = findRemoteRootConflict(normalized);
  if (conflict) throw new Error(conflict);

  return normalized;
}

/** Save config and trigger reload */
app.post('/api/config', async (c) => {
  try {
    const { known_source_paths: knownSourcePaths, ...body } = (await c.req.json()) as Record<
      string,
      unknown
    >;
    const saved = readSavedConfig();
    const newConfig: Config = {
      ...defaultConfig,
      ...saved,
      ...body,
    } as Config;
    // Dashboard credentials may only be changed through the dedicated validated endpoint.
    newConfig.dashboard_auth = saved.dashboard_auth;
    // The language has its own validated endpoint too.
    newConfig.ui_language = saved.ui_language;

    // Validate
    if (!Array.isArray(newConfig.sync_dirs)) {
      return c.json({ error: t('error.syncDirsArray') }, 400);
    }
    if (typeof newConfig.sync_concurrency !== 'number' || newConfig.sync_concurrency < 1) {
      return c.json({ error: t('error.concurrency') }, 400);
    }
    const postedDirs = newConfig.sync_dirs as PostedSyncDir[];
    newConfig.sync_dirs = normalizeSyncDirs(postedDirs);
    try {
      assertCurrentView(postedDirs, knownSourcePaths);
    } catch (error) {
      if (error instanceof StaleSettingsError) {
        return c.json({ error: t('error.staleSettings') }, 409);
      }
      throw error;
    }
    if (!Array.isArray(newConfig.exclude_patterns)) {
      return c.json({ error: t('error.excludePatternsArray') }, 400);
    }
    for (const entry of newConfig.exclude_patterns) {
      if (!entry || typeof entry.path !== 'string' || !Array.isArray(entry.globs)) {
        return c.json({ error: t('error.invalidExclusionConfig') }, 400);
      }
      entry.path = entry.path === '/' ? '/' : normalizeLocalRoot(entry.path);
      for (const glob of entry.globs) {
        if (typeof glob !== 'string') {
          return c.json({ error: t('error.exclusionStrings') }, 400);
        }
        const result = validateGlob(glob);
        if (!result.valid) {
          throw new Error(t('error.invalidExclusion', { glob, message: String(result.error) }));
        }
      }
    }

    // Forget the two-way baselines this change ends, even if the service is stopped.
    purgeStaleTwoWayBaselines(newConfig.sync_dirs);

    // Write to config file
    await Bun.write(CONFIG_FILE, JSON.stringify(newConfig, null, 2));
    chownToEffectiveUser(CONFIG_FILE);

    // Update local state
    applyConfig(newConfig);

    // Mark as onboarded (shows home tab)
    setFlag(FLAGS.ONBOARDING, ONBOARDING_STATE.COMPLETED);

    // Send signal to trigger config reload in sync process
    sendSignal(CONFIG_CHECK_SIGNAL);

    return c.json({ success: true, config: newConfig });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

/**
 * Change the dashboard language. Only that key of the saved file is rewritten, so that nothing
 * else (sync modes in particular) is normalised or replaced by what this process last received.
 */
app.post('/api/language', async (c) => {
  try {
    const { language } = (await c.req.json()) as { language?: unknown };
    if (!isUiLanguage(language)) return c.json({ error: t('error.unknownLanguage') }, 400);

    const saved: object = existsSync(CONFIG_FILE)
      ? (JSON.parse(readFileSync(CONFIG_FILE, 'utf-8')) as object)
      : (currentConfig ?? defaultConfig);
    await Bun.write(CONFIG_FILE, JSON.stringify({ ...saved, ui_language: language }, null, 2));
    chownToEffectiveUser(CONFIG_FILE);

    if (currentConfig) applyConfig({ ...currentConfig, ui_language: language });
    else setUiLanguage(language);
    sendSignal(CONFIG_CHECK_SIGNAL);
    return c.json({ success: true, language });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.post('/api/dashboard-auth', async (c) => {
  try {
    const body = (await c.req.json()) as {
      enabled?: boolean;
      username?: string;
      password?: string;
    };
    const enabled = body.enabled === true;
    const username = body.username?.trim() ?? '';
    const password = body.password ?? '';

    if (enabled && username.length < 3) {
      return c.json({ error: t('error.usernameTooShort') }, 400);
    }
    const saved = readSavedConfig();
    if (enabled && !saved.dashboard_auth && password.length < 12) {
      return c.json({ error: t('error.passwordTooShort') }, 400);
    }
    if (enabled && password && password.length < 12) {
      return c.json({ error: t('error.newPasswordTooShort') }, 400);
    }

    const newConfig: Config = {
      ...defaultConfig,
      ...saved,
      dashboard_auth: enabled
        ? {
            username,
            password_hash: password
              ? hashDashboardPassword(password)
              : saved.dashboard_auth!.password_hash,
          }
        : undefined,
    };
    await Bun.write(CONFIG_FILE, JSON.stringify(newConfig, null, 2));
    chownToEffectiveUser(CONFIG_FILE);
    applyConfig(newConfig);
    sendSignal(CONFIG_CHECK_SIGNAL);
    return c.json({ success: true, enabled, username });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

/** Add a single directory via modal form and return updated list */
app.post('/api/add-directory', async (c) => {
  try {
    const formData = await c.req.parseBody();
    const sourcePathInput = ((formData.source_path as string) || '').trim();
    const remoteRootInput = ((formData.remote_root as string) || '/').trim();
    const syncModeInput = ((formData.sync_mode as string) || 'upload').trim();
    const excludeGlobs = ((formData.exclude_globs as string) || '')
      .split(/\r?\n/)
      .map((glob) => glob.trim())
      .filter(Boolean);

    // Validate source_path is provided
    if (!sourcePathInput) {
      return c.html('', 400, {
        'HX-Reswap': 'none',
        'HX-Trigger': hxTrigger({
          showToast: { message: t('error.localPathRequired'), type: 'error' },
        }),
      });
    }

    const sourcePath = normalizeLocalRoot(sourcePathInput);
    const remoteRoot = normalizeRemoteRoot(remoteRootInput);
    if (!isSyncMode(syncModeInput)) {
      throw new Error(t('error.invalidSyncMode', { mode: syncModeInput }));
    }
    for (const glob of excludeGlobs) {
      const result = validateGlob(glob);
      if (!result.valid) {
        throw new Error(t('error.invalidExclusion', { glob, message: String(result.error) }));
      }
    }

    // Validate local path exists on filesystem (works for both files and directories)
    let pathExists = false;
    try {
      statSync(sourcePath);
      pathExists = true;
    } catch {
      pathExists = false;
    }
    if (!pathExists) {
      return c.html('', 400, {
        'HX-Reswap': 'none',
        'HX-Trigger': hxTrigger({
          showToast: { message: t('error.localPathMissing', { path: sourcePath }), type: 'error' },
        }),
      });
    }

    const saved = readSavedConfig();
    const existingDirs = saved.sync_dirs ?? [];
    const overlap = findOverlappingSyncDir(sourcePath, existingDirs);
    if (overlap) {
      return c.html('', 400, {
        'HX-Reswap': 'none',
        'HX-Trigger': hxTrigger({
          showToast: {
            message: t('error.pathOverlaps', { path: overlap.source_path }),
            type: 'error',
          },
        }),
      });
    }

    // Add to config
    const newDir = {
      source_path: sourcePath,
      remote_root: remoteRoot,
      sync_mode: syncModeInput,
    } as const;
    const conflict = findRemoteRootConflict([...existingDirs, newDir]);
    if (conflict) {
      return c.html('', 400, {
        'HX-Reswap': 'none',
        'HX-Trigger': hxTrigger({ showToast: { message: conflict, type: 'error' } }),
      });
    }
    const newConfig: Config = {
      ...defaultConfig,
      ...saved,
      sync_dirs: [...existingDirs, newDir],
      exclude_patterns: [
        ...(saved.exclude_patterns ?? defaultConfig.exclude_patterns),
        ...(excludeGlobs.length > 0 ? [{ path: sourcePath, globs: excludeGlobs }] : []),
      ],
    };

    // Write to config file
    await Bun.write(CONFIG_FILE, JSON.stringify(newConfig, null, 2));
    chownToEffectiveUser(CONFIG_FILE);
    applyConfig(newConfig);

    // Signal config reload
    sendSignal(CONFIG_CHECK_SIGNAL);

    // Return updated list HTML + trigger events to close modal, sync JS state, and show toast
    const html = renderSyncDirsHtml(newConfig.sync_dirs, newConfig);
    return c.html(html, 200, {
      'HX-Trigger': hxTrigger({
        'dir-added': {
          dirs: newConfig.sync_dirs.map((dir) => ({
            ...dir,
            exclude_globs: scopedExclusions(newConfig, dir.source_path),
          })),
        },
        'close-modal': true,
        showToast: { message: t('toast.configUpdated'), type: 'success' },
      }),
    });
  } catch (err) {
    return c.html('', 500, {
      'HX-Reswap': 'none',
      'HX-Trigger': hxTrigger({
        showToast: {
          message: t('error.generic', { message: (err as Error).message }),
          type: 'error',
        },
      }),
    });
  }
});

app.use('/api/web-auth/*', async (c, next) => {
  c.header('Cache-Control', 'no-store, max-age=0');
  c.header('Pragma', 'no-cache');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Vary', 'Origin, Sec-Fetch-Site');

  if (c.req.method === 'POST') {
    const configurationError = webAuthConfigurationMessage();
    if (configurationError) return c.json({ error: configurationError }, 503);

    const info = getWebAuthRequestInfo(c.req.raw);
    if (!isTransportAllowed(info, webAuthSettings)) {
      return c.json({ error: t('webAuth.error.https') }, 403);
    }
    if (!isSameOriginWebAuthRequest(info, webAuthSettings)) {
      return c.json({ error: t('webAuth.error.origin') }, 403);
    }
    if (!c.req.header('content-type')?.toLowerCase().startsWith('application/json')) {
      return c.json({ error: t('webAuth.error.jsonOnly') }, 415);
    }
    const contentLength = Number(c.req.header('content-length') || 0);
    if (contentLength > 16_384) return c.json({ error: t('webAuth.error.tooLarge') }, 413);
  }

  await next();
});

app.get('/api/web-auth/capabilities', (c) => {
  const configurationError = webAuthConfigurationMessage();
  const transportAllowed = isTransportAllowed(getWebAuthRequestInfo(c.req.raw), webAuthSettings);
  return c.json({
    enabled: !configurationError,
    available: !configurationError && transportAllowed,
    transportSecure: transportAllowed,
    reason: configurationError || (transportAllowed ? null : t('webAuth.error.openHttps')),
  });
});

app.post('/api/web-auth/login', async (c) => {
  const info = getWebAuthRequestInfo(c.req.raw);
  const limiterKey = info.clientAddress;
  if (!webAuthRateLimiter.isAllowed(limiterKey)) {
    const retryAfter = webAuthRateLimiter.retryAfterSeconds(limiterKey);
    c.header('Retry-After', String(retryAfter));
    return c.json({ error: t('webAuth.error.rateLimited', { seconds: retryAfter }) }, 429);
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    webAuthRateLimiter.recordFailure(limiterKey);
    return c.json({ error: t('webAuth.error.invalidRequest') }, 400);
  }

  const accessToken = typeof body.accessToken === 'string' ? body.accessToken : '';
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (
    !webAuthSettings.accessToken ||
    !accessTokenMatches(webAuthSettings.accessToken, accessToken) ||
    username.length < 1 ||
    username.length > 320 ||
    password.length < 1 ||
    password.length > 1024
  ) {
    webAuthRateLimiter.recordFailure(limiterKey);
    return c.json({ error: webAuthErrorMessage() }, 401);
  }

  const auth = new ProtonAuth();
  try {
    await initCrypto();
    await auth.login(username, password);
    await completeWebAuthentication(null, {
      auth,
      username,
      step: 'two_factor',
      clientAddress: limiterKey,
      expiresAt: 0,
    });
    webAuthRateLimiter.clear(limiterKey);
    return c.json({ step: 'complete' });
  } catch (error) {
    const authError = error as ApiError;
    if (authError.requires2FA || authError.requiresMailboxPassword) {
      const step: WebAuthStep = authError.requires2FA ? 'two_factor' : 'mailbox_password';
      const challengeId = createWebAuthChallenge(auth, username, step, limiterKey);
      return c.json({ step, challengeId });
    }
    webAuthRateLimiter.recordFailure(limiterKey);
    return c.json({ error: webAuthErrorMessage() }, 401);
  }
});

app.post('/api/web-auth/challenge', async (c) => {
  const info = getWebAuthRequestInfo(c.req.raw);
  const limiterKey = info.clientAddress;
  if (!webAuthRateLimiter.isAllowed(limiterKey)) {
    const retryAfter = webAuthRateLimiter.retryAfterSeconds(limiterKey);
    c.header('Retry-After', String(retryAfter));
    return c.json({ error: t('webAuth.error.rateLimited', { seconds: retryAfter }) }, 429);
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    webAuthRateLimiter.recordFailure(limiterKey);
    return c.json({ error: t('webAuth.error.invalidRequest') }, 400);
  }

  const accessToken = typeof body.accessToken === 'string' ? body.accessToken : '';
  const challengeId = typeof body.challengeId === 'string' ? body.challengeId : '';
  if (
    !webAuthSettings.accessToken ||
    !accessTokenMatches(webAuthSettings.accessToken, accessToken)
  ) {
    webAuthRateLimiter.recordFailure(limiterKey);
    return c.json({ error: webAuthErrorMessage() }, 401);
  }

  removeExpiredWebAuthChallenges();
  const challenge = pendingWebAuth.get(challengeId);
  if (!challenge || challenge.clientAddress !== limiterKey) {
    webAuthRateLimiter.recordFailure(limiterKey);
    return c.json({ error: t('webAuth.error.expired') }, 410);
  }

  try {
    if (challenge.step === 'two_factor') {
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (code.length < 4 || code.length > 16) throw new Error('Invalid code');
      try {
        await challenge.auth.submit2FA(code);
      } catch (error) {
        if (!(error as ApiError).requiresMailboxPassword) throw error;
        challenge.step = 'mailbox_password';
        challenge.expiresAt = Date.now() + WEB_AUTH_CHALLENGE_TTL_MS;
        return c.json({ step: 'mailbox_password', challengeId });
      }
    } else {
      const mailboxPassword = typeof body.mailboxPassword === 'string' ? body.mailboxPassword : '';
      if (mailboxPassword.length < 1 || mailboxPassword.length > 1024) {
        throw new Error('Invalid mailbox password');
      }
      await challenge.auth.submitMailboxPassword(mailboxPassword);
    }

    await completeWebAuthentication(challengeId, challenge);
    webAuthRateLimiter.clear(limiterKey);
    return c.json({ step: 'complete' });
  } catch {
    webAuthRateLimiter.recordFailure(limiterKey);
    return c.json({ error: webAuthErrorMessage(), step: challenge.step, challengeId }, 401);
  }
});

app.get('/api/auth', (c) => {
  return c.json(currentAuthStatus);
});

// ============================================================================
// SSE Endpoints - Send HTML Fragments
// ============================================================================

/** Push fragments in order so morph updates cannot overtake one another. */
async function pushFragments(
  stream: { writeSSE: (msg: { event: string; data: string }) => Promise<void> },
  s: DashboardSnapshot,
  keys: FragmentKey[]
): Promise<void> {
  for (const key of keys) {
    await stream.writeSSE({ event: key, data: renderFragment(key, s) });
  }
}

// GET /api/events - SSE stream of HTML fragment updates
app.get('/api/events', async (c) => {
  return streamSSE(c, async (stream) => {
    // Initial full push - get full state from DB
    const initialSnapshot = snapshot();

    await pushFragments(stream, initialSnapshot, [
      FRAG.storageBar,
      FRAG.stats,
      FRAG.auth,
      FRAG.paused,
      FRAG.syncing,
      FRAG.controlsPauseButton,
      FRAG.processingQueue,
      FRAG.blockedQueue,
      FRAG.pendingQueue,
      FRAG.recentQueue,
      FRAG.retryQueue,
      FRAG.stopSection,
      FRAG.dryRunBanner,
      FRAG.configInfo,
      FRAG.welcomeModal,
      FRAG.twoWayErrors,
    ]);

    // Debounce pushing fragments to the SSE stream
    const FRAGMENT_DEBOUNCE_MS = 100;
    let fragmentDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    const orderedWriter = createOrderedWriter();

    // EventEmitter callbacks are synchronous. Keep their async SSE writes on one
    // chain, preserving the order in which status and queue changes occurred.
    const enqueueWrite = (write: () => Promise<void>) => {
      void orderedWriter.enqueue(write);
    };

    const flushFragments = () => {
      fragmentDebounceTimer = null;
      enqueueWrite(async () => {
        // Render both sides of the work queue from the same fresh snapshot.
        // A job moving from pending to processing can no longer leave a stale card.
        const s = snapshot();
        await pushFragments(stream, s, [
          FRAG.stats,
          FRAG.pendingQueue,
          FRAG.processingQueue,
          FRAG.blockedQueue,
          FRAG.recentQueue,
          FRAG.retryQueue,
          FRAG.twoWayErrors,
        ]);
      });
    };

    // Job refresh: debounce fragment push (queries DB fresh each time)
    const onJobRefresh = () => {
      // Debounce the fragment push
      if (!fragmentDebounceTimer) {
        fragmentDebounceTimer = setTimeout(flushFragments, FRAGMENT_DEBOUNCE_MS);
      }
    };

    // Status change: push status-related fragments
    const onStatus = (status: DashboardStatus) => {
      enqueueWrite(async () => {
        const s: DashboardSnapshot = {
          ...snapshot(),
          auth: status.auth,
          syncStatus: status.syncStatus,
        };
        await pushFragments(stream, s, [
          FRAG.auth,
          FRAG.paused,
          FRAG.syncing,
          FRAG.controlsPauseButton,
          FRAG.stopSection,
          FRAG.processingQueue, // Re-render header and spinners as one unit
          FRAG.welcomeModal,
        ]);
        await stream.writeSSE({ event: 'heartbeat', data: '' });
      });
    };

    const onHeartbeat = () => {
      enqueueWrite(() => stream.writeSSE({ event: 'heartbeat', data: '' }));
    };

    const onQuota = () => {
      enqueueWrite(() => pushFragments(stream, snapshot(), [FRAG.storageBar]));
    };

    stateDiffEvents.on('job_refresh', onJobRefresh);
    quotaEvents.on('quota', onQuota);
    statusEvents.on('status', onStatus);
    heartbeatEvents.on('heartbeat', onHeartbeat);

    stream.onAbort(() => {
      orderedWriter.close();
      if (fragmentDebounceTimer) clearTimeout(fragmentDebounceTimer);
      stateDiffEvents.off('job_refresh', onJobRefresh);
      quotaEvents.off('quota', onQuota);
      statusEvents.off('status', onStatus);
      heartbeatEvents.off('heartbeat', onHeartbeat);
    });

    // Keep the stream open
    await new Promise(() => {});
  });
});

// Maximum number of log lines to send on initial connection
const MAX_INITIAL_LOG_LINES = 500;

// GET /api/logs - SSE stream of log lines as HTML
app.get('/api/logs', async (c) => {
  return streamSSE(c, async (stream) => {
    // Start from where the log file was when dashboard subprocess started
    let currentPosition = initialLogPosition;
    let isInitialLoad = true;

    const sendNewLines = async () => {
      try {
        const stats = statSync(LOG_FILE);
        if (stats.size <= currentPosition) {
          if (stats.size < currentPosition) {
            currentPosition = 0; // Reset if truncated (log rotation)
          }
          return;
        }

        const readStream = createReadStream(LOG_FILE, {
          start: currentPosition,
          end: stats.size - 1,
        });

        const rl = createInterface({ input: readStream });

        // Collect lines first if initial load (to limit count and batch into single SSE event)
        if (isInitialLoad) {
          const lines: string[] = [];
          for await (const line of rl) {
            if (line.trim()) {
              lines.push(line);
            }
          }
          // Only send the last MAX_INITIAL_LOG_LINES, batched into a single SSE event
          const startIndex = Math.max(0, lines.length - MAX_INITIAL_LOG_LINES);
          const batchedHtml = lines
            .slice(startIndex)
            .map((line) => renderLogLine(line))
            .join('');
          if (batchedHtml) {
            await stream.writeSSE({
              event: 'log',
              data: batchedHtml,
            });
          }
          isInitialLoad = false;
        } else {
          // Stream new lines directly (one at a time is fine for incremental updates)
          for await (const line of rl) {
            if (line.trim()) {
              await stream.writeSSE({
                event: 'log',
                data: renderLogLine(line),
              });
            }
          }
        }

        currentPosition = stats.size;
      } catch {
        // Ignore errors (file might not exist yet)
      }
    };

    // Send logs from startup (limited to last MAX_INITIAL_LOG_LINES)
    await sendNewLines();

    // Watch the containing directory so log creation and rotation are also
    // detected. Unlike fs.watchFile, this does not stat the log twice a second
    // for every open dashboard.
    let logReadChain = Promise.resolve();
    const scheduleLogRead = (): void => {
      logReadChain = logReadChain.then(sendNewLines).catch(() => undefined);
    };

    const logWatcher = watch(dirname(LOG_FILE), (_eventType, filename) => {
      if (!filename || filename.toString() === 'sync.log') {
        scheduleLogRead();
      }
    });

    const heartbeat = setInterval(() => {
      stream.writeSSE({ event: 'heartbeat', data: '' });
    }, 30000);

    stream.onAbort(() => {
      clearInterval(heartbeat);
      logWatcher.close();
    });

    await new Promise(() => {});
  });
});

// ============================================================================
// Start Server
// ============================================================================

/**
 * Start the dashboard server. Called via 'start --dashboard' command.
 * Communicates with parent process via stdin (receive) and stdout (send).
 */
async function runDashboardServer(): Promise<void> {
  // The dashboard subprocess communicates with the sync client via stdin/stdout:
  // - stdin: receives JSON messages from parent (config, status updates, heartbeats)
  // - stdout: sends JSON messages to parent (ready signal, errors, log messages)
  // Console logging is replaced with IPC logging so logs appear in the main process.
  enableIpcLogging();

  /**
   * Safely send IPC message to parent process via stdout.
   */
  function safeSend(message: ChildMessage): void {
    try {
      sendToParent(message);
    } catch {
      // stdout closed, parent exited - shut down gracefully
      process.exit(0);
    }
  }

  try {
    // Wait for initial config from parent before starting server
    // This ensures we have the correct dashboard_host/dashboard_port values
    await waitForInitialConfig();

    const host = currentConfig?.dashboard_host ?? defaultConfig.dashboard_host;
    const port = currentConfig?.dashboard_port ?? defaultConfig.dashboard_port;

    // Security warning for external interface binding
    if (host === '0.0.0.0' || (host !== '127.0.0.1' && host !== 'localhost')) {
      logger.warn('Dashboard bound to external interface');
      logger.warn('The dashboard allows service control and config changes');
      logger.warn('Ensure your network is secure or use a firewall');
    }

    const server = Bun.serve({
      fetch(request, bunServer) {
        requestConnections.set(request, {
          clientAddress: bunServer.requestIP(request)?.address || 'unknown',
        });
        return app.fetch(request);
      },
      port,
      hostname: host,
      idleTimeout: 0, // Disable timeout - SSE connections stay open indefinitely
    });

    // Bun.serve() is synchronous - if we reach here, server is listening
    safeSend({ type: 'ready', port, host });

    // Start reading messages from parent via stdin
    readParentMessages();

    // Graceful shutdown helper - exit immediately
    // SSE connections keep the server alive, so we can't wait for server.stop()
    function shutdown() {
      server.stop();
      process.exit(0);
    }

    // Graceful shutdown
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (err) {
    const error = err as Error & { code?: string };
    safeSend({ type: 'error', error: error.message, code: error.code });
    process.exit(1);
  }
}

/** Entry point - called when running as dashboard subprocess via 'start --dashboard' */
export function startDashboardMode(): void {
  runDashboardServer().catch((err) => {
    logger.error(`Dashboard server failed: ${err}`);
    process.exit(1);
  });
}
