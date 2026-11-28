/** The SwiftBar text of one menu bar state: the title line is the icon, then the menu. */

import { t, uiLocale, getUiLanguage } from '../dashboard/i18n/index.js';
import { formatBytes, type StorageQuota } from '../proton/quota.js';
import { icon } from './icon.js';
import type { MenuSnapshot, MenuState } from './status.js';

const BAR_LENGTH = 12;
const NAME_LENGTH = 60;

const RED = '#ff3b30';
const ORANGE = '#ffa200';
const COLORS: Record<MenuState, string> = {
  ok: '#22d35e',
  signed_out: RED,
  blocked: RED,
  paused: ORANGE,
  connecting: ORANGE,
  attention: ORANGE,
  syncing: '#00c8ff',
  stopped: '#9a9a9a',
};
const BLINK_OFF = '#ffffff';

export interface RenderOptions {
  binary: string;
  port: number;
  blinkOn: boolean;
}

function sentence(s: MenuSnapshot, state: MenuState): string {
  switch (state) {
    case 'blocked':
      return t('menubar.blocked', { count: s.blocked });
    case 'syncing': {
      const count = s.processing + s.pendingReady;
      return count > 0 ? t('menubar.syncingCount', { count }) : t('menubar.syncing');
    }
    case 'attention':
      if (s.retry > 0) return t('menubar.retry', { count: s.retry });
      return t(s.twoWayErrors > 0 ? 'menubar.twoWayError' : 'menubar.configError');
    default:
      return t(`menubar.${state}`);
  }
}

function storage(quota: StorageQuota | null): string {
  if (!quota) return t('menubar.unavailable');
  const ratio = Math.min(1, quota.usedBytes / quota.totalBytes);
  const filled = Math.max(quota.usedBytes > 0 ? 1 : 0, Math.round(ratio * BAR_LENGTH));
  const language = getUiLanguage();
  const bar = '█'.repeat(filled) + '░'.repeat(BAR_LENGTH - filled);
  return `${bar}  ${formatBytes(quota.usedBytes, language)} / ${formatBytes(quota.totalBytes, language)}`;
}

/** A file name must never be read as parameters, a submenu, a separator or a symbol. */
function plainName(name: string): string {
  const clean = name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\|/g, '¦')
    .replace(/^[-\s]+/, '');
  return clean.length > NAME_LENGTH ? `${clean.slice(0, NAME_LENGTH - 1)}…` : clean;
}

export function renderMenu(s: MenuSnapshot, state: MenuState, options: RenderOptions): string {
  const color = state === 'syncing' && !options.blinkOn ? BLINK_OFF : COLORS[state];
  const time = new Intl.DateTimeFormat(uiLocale(), { hour: '2-digit', minute: '2-digit' });
  const lines = [
    `| image=${icon(color)}`,
    '---',
    sentence(s, state),
    '---',
    t('menubar.storage'),
    storage(s.quota),
    '---',
    t('menubar.recent'),
  ];
  if (s.recent.length === 0) lines.push(t('menubar.noRecent'));
  for (const file of s.recent) {
    lines.push(`${plainName(file.name)} — ${time.format(file.at)} | symbolize=false emojize=false`);
  }
  lines.push('---');
  if (s.running) {
    const command = s.paused ? 'resume' : 'pause';
    const label = t(s.paused ? 'menubar.resume' : 'menubar.pause');
    lines.push(`${label} | bash='${options.binary}' param1=${command} terminal=false`);
  }
  lines.push(`${t('menubar.openDashboard')} | href=http://localhost:${options.port}`);
  return `${lines.join('\n')}\n`;
}
