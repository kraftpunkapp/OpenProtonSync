/**
 * Menu Bar Command
 *
 * Prints the SwiftBar menu and, unless `--once`, keeps running to update it and make the dot
 * blink while syncing ("streamable" plugin). Read-only.
 */

import { setUiLanguage } from '../dashboard/i18n/index.js';
import { disableConsoleLogging } from '../logger.js';
import { renderMenu } from '../menubar/render.js';
import {
  decideState,
  readPreferences,
  readSnapshot,
  type MenuSnapshot,
} from '../menubar/status.js';

const TICK_MS = 700;
const READ_INTERVAL_MS = 2000;

/** Write a menu only when it differs from the last one. A failed read keeps the last one. */
export function createMenuStream(deps: { read: () => string; write: (chunk: string) => void }): {
  tick(): void;
} {
  let last: string | null = null;
  return {
    tick() {
      let menu: string;
      try {
        menu = deps.read();
      } catch {
        return;
      }
      if (menu === last) return;
      last = menu;
      deps.write(`~~~\n${menu}`);
    },
  };
}

function createReader(): (blinkOn: boolean) => string {
  let cached: { snapshot: MenuSnapshot; port: number; at: number } | null = null;
  return (blinkOn) => {
    if (!cached || Date.now() - cached.at >= READ_INTERVAL_MS) {
      const { language, port } = readPreferences();
      setUiLanguage(language);
      cached = { snapshot: readSnapshot(), port, at: Date.now() };
    }
    const { snapshot, port } = cached;
    return renderMenu(snapshot, decideState(snapshot), {
      binary: process.execPath,
      port,
      blinkOn,
    });
  };
}

export async function menubarCommand(options: { once?: boolean }): Promise<void> {
  // Anything but the menu on the output would show up in the menu bar.
  disableConsoleLogging();
  const read = createReader();

  if (options.once) {
    process.stdout.write(read(true));
    return;
  }

  const parent = process.ppid;
  let blinkOn = false;
  const stream = createMenuStream({
    read: () => read((blinkOn = !blinkOn)),
    write: (chunk) => process.stdout.write(chunk),
  });
  // SwiftBar closed or the plugin restarted: leave no orphan behind.
  process.stdout.on('error', () => process.exit(0));
  stream.tick();
  setInterval(() => {
    if (process.ppid !== parent) process.exit(0);
    stream.tick();
  }, TICK_MS);
}
