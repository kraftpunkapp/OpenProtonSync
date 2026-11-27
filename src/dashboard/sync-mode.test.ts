import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';

import { CONFIG_FILE, type Config, type SyncDir } from '../config.js';
import { makeTempDir, resetDb, useConfig } from '../test/harness.js';
import { app, applyConfig, FRAG, renderFragment, snapshot } from './app.js';
import { AddDirectoryModal } from './views/fragments/AddDirectoryModal.js';

const SELECTED_ADD_ONLY =
  /<option value="upload_add" selected>\s*Local → Drive \(add only\)\s*<\/option>/;

function savedDirs(): SyncDir[] {
  return (JSON.parse(readFileSync(CONFIG_FILE, 'utf-8')) as Config).sync_dirs;
}

/** Run the script served with the controls page against a minimal fake DOM. */
async function saveFromBrowser(page: string): Promise<{ posted: SyncDir[]; list: string }> {
  const script = /<script>(\s*let syncDirs = [\s\S]*?)<\/script>/.exec(page)![1];
  const elements = new Map<string, Record<string, unknown>>();
  const i18n = /<script>(\s*const I18N = [\s\S]*?)<\/script>/.exec(page)![1];
  const element = (): Record<string, unknown> => ({
    value: '',
    innerHTML: '',
    addEventListener: () => {},
    classList: { add: () => {}, remove: () => {} },
  });
  const document = {
    body: element(),
    getElementById: (id: string) => {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    createElement: () => ({
      innerHTML: '',
      set textContent(value: string) {
        this.innerHTML = value;
      },
    }),
  };
  let posted: SyncDir[] = [];
  const fetch = async (url: string, init?: { body?: string }) => {
    if (url !== '/api/config') return { json: async () => ({ enabled: false }) };
    const body = JSON.parse(init!.body!) as Config;
    posted = body.sync_dirs;
    return { json: async () => ({ success: true, config: body }) };
  };
  const load = new Function(
    'document',
    'fetch',
    'showToast',
    `${i18n}\n${script}\nreturn saveConfig;`
  );
  const saveConfig = load(document, fetch, () => {}) as () => Promise<void>;
  await saveConfig();
  return { posted, list: elements.get('sync-dirs-list')!.innerHTML as string };
}

describe('add-only mappings in the dashboard', () => {
  let sourcePath: string;

  beforeAll(() => {
    applyConfig(useConfig({ ui_language: 'en' }));
    resetDb();
    sourcePath = makeTempDir();
  });

  test('the add-directory modal offers add-only', () => {
    const html = AddDirectoryModal({})!.toString();

    expect(html).toContain('<option value="upload_add">Local → Drive (add only)</option>');
  });

  test('keeps the add-only mode of a mapping added from the modal', async () => {
    const response = await app.request('/api/add-directory', {
      method: 'POST',
      body: new URLSearchParams({
        source_path: sourcePath,
        remote_root: '/Backup',
        sync_mode: 'upload_add',
      }),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(SELECTED_ADD_ONLY);
    expect(savedDirs().map((dir) => dir.sync_mode)).toEqual(['upload_add']);
  });

  test('still selects add-only after reloading the controls page', async () => {
    const page = await (await app.request('/controls')).text();

    expect(page).toMatch(SELECTED_ADD_ONLY);
  });

  test('the browser script renders and saves add-only unchanged', async () => {
    const page = await (await app.request('/controls')).text();

    const { posted, list } = await saveFromBrowser(page);

    expect(posted.map((dir) => dir.sync_mode)).toEqual(['upload_add']);
    expect(list).toMatch(SELECTED_ADD_ONLY);
  });

  test('accepts add-only when saving the settings', async () => {
    const response = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_dirs: savedDirs() }),
    });

    expect(response.status).toBe(200);
    expect(savedDirs().map((dir) => dir.sync_mode)).toEqual(['upload_add']);
  });

  function saveSettings(syncDirs: object[]) {
    return app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_dirs: syncDirs }),
    });
  }

  test('keeps add-only when the saved entry omits the mode', async () => {
    const response = await saveSettings([{ source_path: sourcePath, remote_root: 'Backup/' }]);

    expect(response.status).toBe(200);
    expect(savedDirs().map((dir) => dir.sync_mode)).toEqual(['upload_add']);
  });

  test('keeps add-only on a mapping the dashboard has not loaded yet', async () => {
    const added = makeTempDir();
    const mapping = { source_path: added, remote_root: '/Photos' };
    useConfig({ sync_dirs: [{ ...mapping, sync_mode: 'upload_add' }] });

    const response = await saveSettings([mapping]);

    expect(response.status).toBe(200);
    expect(savedDirs().map((dir) => dir.sync_mode)).toEqual(['upload_add']);
  });

  test('keeps add-only when the remote root changes and the mode is omitted', async () => {
    await saveSettings([
      { source_path: sourcePath, remote_root: '/Backup', sync_mode: 'upload_add' },
    ]);

    const response = await saveSettings([{ source_path: sourcePath, remote_root: '/Elsewhere' }]);

    expect(response.status).toBe(200);
    expect(savedDirs()).toEqual([
      { source_path: sourcePath, remote_root: '/Elsewhere', sync_mode: 'upload_add' },
    ]);
  });

  describe('overlapping Drive folders', () => {
    async function prepare() {
      await saveSettings([
        { source_path: sourcePath, remote_root: '/Backup', sync_mode: 'upload_add' },
      ]);
      return { before: readFileSync(CONFIG_FILE, 'utf-8'), added: makeTempDir() };
    }

    test('saving the settings is refused and writes nothing', async () => {
      const { before, added } = await prepare();

      const response = await saveSettings([
        ...savedDirs(),
        { source_path: added, remote_root: '/', sync_mode: 'upload' },
      ]);

      expect(response.status).toBe(500);
      const { error } = (await response.json()) as { error: string };
      expect(error).toContain(`${sourcePath} -> /Backup`);
      expect(error).toContain(`${added} -> /`);
      expect(readFileSync(CONFIG_FILE, 'utf-8')).toBe(before);
    });

    test('adding a directory is refused and writes nothing', async () => {
      const { before, added } = await prepare();

      const response = await app.request('/api/add-directory', {
        method: 'POST',
        body: new URLSearchParams({
          source_path: added,
          remote_root: '/Backup/sub',
          sync_mode: 'upload',
        }),
      });

      expect(response.status).toBe(400);
      const trigger = response.headers.get('HX-Trigger')!;
      expect(trigger).toContain(`${sourcePath} -> /Backup`);
      expect(trigger).toContain(`${added} -> /Backup/sub`);
      expect(readFileSync(CONFIG_FILE, 'utf-8')).toBe(before);
    });
  });

  test('the browser script sends an unknown mode as is, and the server rejects it', async () => {
    await saveSettings([
      { source_path: sourcePath, remote_root: '/Backup', sync_mode: 'upload_add' },
    ]);
    const page = await (await app.request('/controls')).text();
    expect(page).toContain('"sync_mode":"upload_add"');

    const { posted } = await saveFromBrowser(
      page.replace('"sync_mode":"upload_add"', '"sync_mode":"mirror"')
    );
    const response = await saveSettings(posted);

    expect(posted.map((dir) => String(dir.sync_mode))).toEqual(['mirror']);
    expect(await response.json()).toEqual({ error: 'Invalid sync mode: mirror' });
    expect(savedDirs().map((dir) => dir.sync_mode)).toEqual(['upload_add']);
  });

  test('shows add-only mappings with an upward arrow', () => {
    const html = renderFragment(FRAG.configInfo, snapshot());

    expect(html).toContain('lucide-arrow-up"');
    expect(html).not.toContain('lucide-arrow-right');
  });
});
