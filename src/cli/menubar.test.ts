import { describe, expect, test } from 'bun:test';
import { mkdirSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';

import { makeTempDir } from '../test/harness.js';
import { createMenuStream } from './menubar.js';

describe('createMenuStream', () => {
  test('writes only what changed and survives a failed read', () => {
    let text: string | null = 'first';
    const written: string[] = [];
    const stream = createMenuStream({
      read: () => {
        if (text === null) throw new Error('database is locked');
        return text;
      },
      write: (chunk) => written.push(chunk),
    });

    stream.tick();
    stream.tick();
    text = null;
    stream.tick();
    text = 'second';
    stream.tick();

    expect(written).toEqual(['~~~\nfirst', '~~~\nsecond']);
  });
});

describe('menubar --once', () => {
  test('prints only the menu, even with a damaged configuration', () => {
    const home = makeTempDir();
    mkdirSync(join(home, 'openprotonsync'));
    writeFileSync(join(home, 'openprotonsync', 'config.json'), '{broken');

    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, '..', 'index.ts'), 'menubar', '--once'],
      { env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home } }
    );
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(output).toStartWith('| image=');
    expect(output).not.toContain('~~~');
    expect(output).not.toContain('info');
    expect(output).toContain('Programme arrêté');
    expect(output).toContain('href=http://localhost:4242');
  });

  test('ships an executable plugin', () => {
    const plugin = join(import.meta.dir, '..', '..', 'swiftbar', 'openprotonsync.sh');
    expect(statSync(plugin).mode & 0o111).not.toBe(0);
  });
});
