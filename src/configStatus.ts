/**
 * OpenProtonSync - Configuration Reload Status
 *
 * The reason the last configuration reload was refused (the previous configuration is then
 * kept), until a configuration is accepted again. Stored as a flag so that the dashboard
 * subprocess can read it.
 */

import { EventEmitter } from 'events';
import { ALL_VARIANTS, clearFlag, getFlagData, setFlag } from './flags.js';

const FLAG_NAME = 'config_reload_error';

/** Emits 'change' when the stored error changes, so that the dashboard can be refreshed. */
export const configStatusEvents = new EventEmitter();

export function setConfigReloadError(message: string): void {
  if (getConfigReloadError() === message) return;
  setFlag(FLAG_NAME, message);
  configStatusEvents.emit('change');
}

export function clearConfigReloadError(): void {
  if (getConfigReloadError() === null) return;
  clearFlag(FLAG_NAME, ALL_VARIANTS);
  configStatusEvents.emit('change');
}

export function getConfigReloadError(): string | null {
  return getFlagData(FLAG_NAME);
}
