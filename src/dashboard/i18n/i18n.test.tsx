import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'fs';

import {
  CONFIG_CHECK_SIGNAL,
  CONFIG_FILE,
  getConfig,
  onConfigChange,
  watchConfig,
  type Config,
  type UiLanguage,
} from '../../config.js';
import { SyncEventType } from '../../db/schema.js';
import { sendSignal, startSignalListener, stopSignalListener } from '../../signals.js';
import { setTwoWayError } from '../../sync/twoWayStatus.js';
import { makeTempDir, resetDb, useConfig } from '../../test/harness.js';
import { app, applyConfig, FRAG, renderFragment, snapshot } from '../app.js';
import layoutHtml from '../layout.html.txt';
import homeHtml from '../home.html.txt';
import controlsHtml from '../controls.html.txt';
import aboutHtml from '../about.html.txt';
import { AddDirectoryModal } from '../views/fragments/AddDirectoryModal.js';
import { BlockedQueue } from '../views/fragments/BlockedQueue.js';
import { en } from './en.js';
import { fr } from './fr.js';
import { setUiLanguage, t } from './index.js';

function useLanguage(language: UiLanguage | undefined): void {
  applyConfig(useConfig({ ui_language: language }));
}

function modal(): string {
  return AddDirectoryModal({})!.toString();
}

async function page(path: string): Promise<string> {
  const response = await app.request(path);
  expect(response.status).toBe(200);
  return response.text();
}

function postLanguage(language: string) {
  return app.request('/api/language', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language }),
  });
}

/** Run the injected dictionary script and return its `t`. */
function browserTranslator(html: string): (key: string, params?: object) => string {
  const script = /<script>(\s*const I18N = [\s\S]*?)<\/script>/.exec(html)![1];
  return new Function(`${script}\nreturn t;`)() as (key: string, params?: object) => string;
}

beforeEach(() => resetDb());

afterAll(() => {
  applyConfig(null);
  setUiLanguage('en');
});

describe('dictionaries', () => {
  const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();

  test('both languages use the same parameters', () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect([key, placeholders(fr[key])]).toEqual([key, placeholders(en[key])]);
    }
  });

  test('every template key exists', () => {
    for (const template of [layoutHtml, homeHtml, controlsHtml, aboutHtml]) {
      for (const [, key] of String(template).matchAll(/\{\{t:([^}]*)\}\}/g)) {
        expect(Object.keys(en)).toContain(key);
      }
    }
  });

  test('t replaces parameters literally', () => {
    setUiLanguage('en');

    expect(t('queue.items', { count: 3 })).toBe('3 items');
    expect(t('error.generic', { message: "$& $' {count}" })).toBe("Error: $& $' {count}");
  });
});

describe('add-directory modal', () => {
  const values = ['value="upload"', 'value="upload_add"', 'value="two_way"'];

  test('is in French', () => {
    useLanguage('fr');
    const html = modal();

    expect(html).toContain('Envoi Mac → Drive');
    expect(html).toContain('Ajout seul (jamais de suppression sur le Drive)');
    expect(html).toContain('Double sens (bêta)');
    for (const value of values) expect(html).toContain(value);
  });

  test('keeps the English labels', () => {
    useLanguage('en');
    const html = modal();

    expect(html).toContain('Local → Drive (recommended)');
    expect(html).toContain('Local → Drive (add only)');
    expect(html).toContain('Two-way sync (beta)');
    for (const value of values) expect(html).toContain(value);
  });
});

describe('pages', () => {
  const ENGLISH =
    /Settings|Pause Sync|Add Directory|Remote Root|Recently Synced|Waiting for|Community project/;

  test.each<[UiLanguage, string]>([
    ['fr', 'Réglages'],
    ['en', 'Settings'],
  ])('are rendered in %s', async (language, settings) => {
    useLanguage(language);
    for (const path of ['/', '/controls', '/about']) {
      // The home page redirects to the settings until a first visit has completed onboarding.
      await app.request('/api/onboard', { method: 'POST' });
      const html = await page(path);

      expect(html).toContain(`<html lang="${language}"`);
      expect(html).toContain(settings);
      expect(html).not.toMatch(/\{\{[A-Za-z_]/);
      if (language === 'fr') {
        expect(html.replace(/<script[\s\S]*?<\/script>|<!--[\s\S]*?-->/g, '')).not.toMatch(ENGLISH);
      }
    }
  });

  test('French is the default', async () => {
    useLanguage(undefined);

    expect(await page('/controls')).toContain('<html lang="fr"');
  });

  test('inject the current dictionary into the browser scripts', async () => {
    useLanguage('fr');

    const translate = browserTranslator(await page('/controls'));

    expect(translate('toast.configUpdated')).toBe(fr['toast.configUpdated']);
    expect(translate('countdown.in', { duration: '3 s' })).toBe('dans 3 s');
  });

  test('SSE fragments follow a configuration sent by the daemon', () => {
    useLanguage('en');
    expect(renderFragment(FRAG.recentQueue, snapshot())).toContain('Recently Synced');

    useLanguage('fr');
    expect(renderFragment(FRAG.recentQueue, snapshot())).toContain('Synchronisés récemment');
  });

  test('leave the errors of the sync engine untouched', () => {
    useLanguage('fr');
    const html = BlockedQueue({
      jobs: [
        {
          id: 1,
          eventType: SyncEventType.UPDATE,
          localPath: '/a/b',
          lastError: 'Two-way collision: keep me',
        },
      ],
      count: 1,
      limit: 10,
    })!.toString();

    expect(html).toContain('Two-way collision: keep me');
  });

  test('send translated toasts as ASCII headers', async () => {
    useLanguage('fr');

    const response = await app.request('/api/add-directory', {
      method: 'POST',
      body: new URLSearchParams({ source_path: '/nulle/part/été <x>' }),
    });
    const header = response.headers.get('HX-Trigger')!;

    expect(header).toMatch(/^[\x20-\x7e]*$/);
    expect(JSON.parse(header).showToast.message).toBe(
      'Le chemin local n’existe pas : /nulle/part/été <x>'
    );
  });
});

describe('two-way errors', () => {
  function render(language: UiLanguage, sourcePath: string): string {
    useLanguage(language);
    setTwoWayError(sourcePath, 'hors <ligne>');
    return renderFragment(FRAG.twoWayErrors, {
      ...snapshot(),
      config: {
        ...getConfig(),
        sync_dirs: [{ source_path: sourcePath, remote_root: '/R', sync_mode: 'two_way' }],
      },
    });
  }

  test('are labelled in French, with escaped parameters', () => {
    expect(render('fr', '/a<b')).toContain(
      'Erreur de synchronisation double sens — /a&lt;b : hors &lt;ligne&gt;'
    );
  });

  test('keep the English text', () => {
    expect(render('en', '/a')).toContain('Two-way sync error — /a: hors &lt;ligne&gt;');
  });
});

describe('language setting', () => {
  function writeRaw(extra: object): string {
    // No sync_mode and an unknown key: neither may be rewritten by the language route.
    const raw = {
      sync_dirs: [{ source_path: makeTempDir(), remote_root: 'Backup/' }],
      sync_concurrency: 2,
      custom_key: { kept: true },
      ...extra,
    };
    writeFileSync(CONFIG_FILE, JSON.stringify(raw, null, 2));
    return readFileSync(CONFIG_FILE, 'utf-8');
  }

  test('the settings page offers both languages and selects the current one', async () => {
    useLanguage('fr');
    const html = await page('/controls');

    expect(html).toContain('<option value="en" >English</option>');
    expect(html).toContain('<option value="fr" selected>Français</option>');
  });

  test('saves ui_language without touching the rest', async () => {
    useLanguage('fr');
    const before = JSON.parse(writeRaw({})) as object;

    const response = await postLanguage('en');

    expect(response.status).toBe(200);
    expect(JSON.parse(readFileSync(CONFIG_FILE, 'utf-8'))).toEqual({
      ...before,
      ui_language: 'en',
    });
    expect(await page('/controls')).toContain('<html lang="en"');
  });

  test('refuses an unknown language and writes nothing', async () => {
    useLanguage('fr');
    const before = writeRaw({});

    expect((await postLanguage('de')).status).toBe(400);
    expect(readFileSync(CONFIG_FILE, 'utf-8')).toBe(before);
  });

  test('does not overwrite an unreadable configuration', async () => {
    useLanguage('fr');
    writeFileSync(CONFIG_FILE, '{ broken');

    expect((await postLanguage('en')).status).toBe(500);
    expect(readFileSync(CONFIG_FILE, 'utf-8')).toBe('{ broken');
  });

  test('saving the settings ignores a posted ui_language', async () => {
    useLanguage('fr');
    writeRaw({ ui_language: 'fr', sync_dirs: [] });

    const response = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_dirs: [], ui_language: 'de' }),
    });

    expect(response.status).toBe(200);
    expect((JSON.parse(readFileSync(CONFIG_FILE, 'utf-8')) as Config).ui_language).toBe('fr');
    expect(await page('/controls')).toContain('<html lang="fr"');
  });

  test('an unknown language set at runtime falls back to English', () => {
    try {
      setUiLanguage('de' as UiLanguage);
      expect(t('error.unknownLanguage')).toBe(en['error.unknownLanguage']);
    } finally {
      setUiLanguage('en');
    }
  });

  test('an unknown value falls back to English without failing the load', () => {
    expect(useConfig({ ui_language: 'de' as UiLanguage }).ui_language).toBe('en');
  });

  test('a reloaded language is signalled to the daemon', async () => {
    useConfig({ ui_language: 'fr' });
    let calls = 0;
    onConfigChange('ui_language', () => calls++);
    watchConfig();
    writeFileSync(CONFIG_FILE, JSON.stringify({ ...getConfig(), ui_language: 'en' }));

    startSignalListener();
    try {
      sendSignal(CONFIG_CHECK_SIGNAL);
      for (let i = 0; i < 300 && calls === 0; i++) await Bun.sleep(10);
    } finally {
      stopSignalListener();
    }

    expect(calls).toBe(1);
    expect(getConfig().ui_language).toBe('en');
  });
});
