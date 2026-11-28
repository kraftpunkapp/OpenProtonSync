import { beforeEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'fs';

import {
  CONFIG_CHECK_SIGNAL,
  CONFIG_FILE,
  defaultConfig,
  getConfig,
  watchConfig,
} from './config.js';
import { getConfigReloadError } from './configStatus.js';
import { FRAG, renderFragment, snapshot } from './dashboard/app.js';
import { setUiLanguage } from './dashboard/i18n/index.js';
import { sendSignal, startSignalListener, stopSignalListener } from './signals.js';
import { makeTempDir, resetDb, useConfig } from './test/harness.js';

/** Write the file as an editor would, then let the running program reload it. */
async function reloadWith(content: object): Promise<void> {
  writeFileSync(CONFIG_FILE, JSON.stringify({ ...defaultConfig, ...content }, null, 2));
  const before = getConfigReloadError();
  startSignalListener();
  try {
    sendSignal(CONFIG_CHECK_SIGNAL);
    for (let i = 0; i < 300 && getConfigReloadError() === before; i++) await Bun.sleep(10);
  } finally {
    stopSignalListener();
  }
}

describe('a refused configuration reload', () => {
  let photos: string;

  beforeEach(() => {
    resetDb();
    photos = makeTempDir();
    useConfig({
      sync_dirs: [{ source_path: photos, remote_root: '/Photos', sync_mode: 'upload_add' }],
    });
    watchConfig();
  });

  test('is shown on the dashboard, in its language, then cleared by an accepted load', async () => {
    const overlapping = [
      { source_path: photos, remote_root: '/Photos', sync_mode: 'upload_add' },
      { source_path: makeTempDir(), remote_root: '/', sync_mode: 'upload' },
    ];

    await reloadWith({ sync_dirs: overlapping });

    const message = getConfigReloadError();
    expect(message).toContain('Overlapping Drive folders');
    expect(getConfig().sync_dirs).toHaveLength(1);
    setUiLanguage('fr');
    const html = renderFragment(FRAG.twoWayErrors, snapshot());
    expect(html).toContain('Modification de la configuration refusée');
    expect(html).toContain('Overlapping Drive folders');
    setUiLanguage('en');
    expect(renderFragment(FRAG.twoWayErrors, snapshot())).toContain('Configuration change refused');

    await reloadWith({
      sync_dirs: [{ source_path: photos, remote_root: '/Photos2', sync_mode: 'upload_add' }],
    });

    expect(getConfigReloadError()).toBeNull();
    expect(getConfig().sync_dirs[0]!.remote_root).toBe('/Photos2');
    expect(renderFragment(FRAG.twoWayErrors, snapshot())).toBe('');
  });
});
