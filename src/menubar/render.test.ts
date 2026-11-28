import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

import { setUiLanguage } from '../dashboard/i18n/index.js';
import { icon } from './icon.js';
import { renderMenu } from './render.js';
import type { MenuSnapshot, MenuState } from './status.js';

const idle: MenuSnapshot = {
  running: true,
  paused: false,
  auth: 'authenticated',
  processing: 0,
  pendingReady: 0,
  retry: 0,
  blocked: 0,
  downloading: false,
  twoWayErrors: 0,
  configError: false,
  quota: null,
  recent: [],
};
const options = { binary: '/Users/me/.local/bin/openprotonsync', port: 4242, blinkOn: true };

const lines = (state: MenuState, changes: Partial<MenuSnapshot> = {}, blinkOn = true) =>
  renderMenu({ ...idle, ...changes }, state, { ...options, blinkOn })
    .trimEnd()
    .split('\n');

beforeEach(() => setUiLanguage('fr'));
afterAll(() => setUiLanguage(undefined));

describe('icon', () => {
  test('is a 36 pixel PNG whose dot has the requested color', () => {
    const png = Buffer.from(icon('#22d35e'), 'base64');
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(png.readUInt32BE(16)).toBe(36);
    expect(png.readUInt32BE(20)).toBe(36);
    expect(icon('#22d35e')).not.toBe(icon('#ff3b30'));
  });
});

describe('renderMenu', () => {
  test.each([
    ['ok', {}, 'Tout va bien', 'All good'],
    ['stopped', { running: false }, 'Programme arrêté', 'Program stopped'],
    ['signed_out', {}, 'Connexion à Proton impossible', 'Proton connection failed'],
    ['blocked', { blocked: 2 }, 'Fichiers bloqués : 2', 'Blocked files: 2'],
    ['paused', {}, 'Synchro en pause', 'Sync paused'],
    ['syncing', { processing: 1, pendingReady: 2 }, 'Synchro en cours : 3', 'Syncing: 3'],
    ['syncing', { downloading: true }, 'Synchro en cours', 'Sync in progress'],
    ['connecting', {}, 'Connexion à Proton…', 'Connecting to Proton…'],
    ['attention', { retry: 4 }, 'Nouvelles tentatives en attente : 4', 'Retries pending: 4'],
    ['attention', { twoWayErrors: 1 }, 'Erreur de synchro double sens', 'Two-way sync error'],
    ['attention', { configError: true }, 'Réglages refusés', 'Settings rejected'],
  ] as const)('says what %s means', (state, changes, french, english) => {
    expect(lines(state, changes)[2]).toStartWith(french);
    setUiLanguage('en');
    expect(lines(state, changes)[2]).toStartWith(english);
  });

  test('blinks while syncing only', () => {
    expect(lines('syncing', {}, true)[0]).not.toBe(lines('syncing', {}, false)[0]);
    expect(lines('ok', {}, true)[0]).toBe(lines('ok', {}, false)[0]);
    expect(lines('ok')[0]).toStartWith('| image=');
  });

  test('offers pause or resume only to a running process', () => {
    const action = (all: string[]) => all.find((line) => /param1=(pause|resume)/.test(line));
    expect(action(lines('ok'))).toBe(
      "Mettre en pause | bash='/Users/me/.local/bin/openprotonsync' param1=pause terminal=false"
    );
    expect(action(lines('paused', { paused: true }))).toStartWith('Reprendre |');
    expect(action(lines('stopped', { running: false }))).toBeUndefined();
    expect(lines('stopped', { running: false })).toContain(
      'Ouvrir la page de suivi | href=http://localhost:4242'
    );
  });

  test('shows the storage', () => {
    const quota = { usedBytes: 3 * 1024 ** 3, totalBytes: 30 * 1024 ** 3, checkedAt: 0 };
    const shown = lines('ok', { quota });
    expect(shown).toContain('Espace Proton Drive');
    expect(shown).toContain('█░░░░░░░░░░░  3 Go / 30 Go');
    expect(lines('ok')).toContain('Non disponible');
  });

  test('shows file names as plain text', () => {
    const at = new Date(2026, 10, 28, 14, 19);
    const shown = lines('ok', { recent: [{ name: '-a|b\n:sun.max:', at }] });
    const line = shown.find((entry) => entry.includes(':sun.max:'));
    expect(line).toBe('a¦b :sun.max: — 14:19 | symbolize=false emojize=false');
    expect(lines('ok')).toContain('Aucun envoi depuis 24 h');
  });

  test.each([' ', ' ', '\u0085', '\v', '\f', '\x1c'])(
    'never lets %j in a name start a new line',
    (separator) => {
      const name = ['a', '---', '~~~', ':sun.max:'].join(separator);
      const recent = [{ name, at: new Date(2026, 10, 28, 14, 19) }];
      const line = lines('ok', { recent }).find((entry) => entry.includes(':sun.max:'));
      expect(line).toBe('a --- ~~~ :sun.max: — 14:19 | symbolize=false emojize=false');
    }
  );

  test('shortens a long name', () => {
    const recent = [{ name: 'x'.repeat(200), at: new Date(2026, 10, 28, 9, 0) }];
    const line = lines('ok', { recent }).find((entry) => entry.startsWith('xxx'))!;
    expect(line.split(' — ')[0]).toHaveLength(60);
  });
});
