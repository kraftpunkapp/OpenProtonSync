import { afterAll, describe, expect, test } from 'bun:test';

import type { StorageQuota } from '../../../proton/quota.js';
import { useConfig } from '../../../test/harness.js';
import { app, applyConfig, applyQuota, FRAG, renderFragment, snapshot } from '../../app.js';
import { setUiLanguage } from '../../i18n/index.js';
import { StorageBar } from './StorageBar.js';

const GB = 1024 ** 3;

function quota(used: number, total: number): StorageQuota {
  return { usedBytes: used * GB, totalBytes: total * GB, checkedAt: 0 };
}

function render(value: StorageQuota | null): string {
  return StorageBar({ quota: value })!.toString();
}

afterAll(() => {
  applyQuota(null);
  applyConfig(null);
  setUiLanguage('en');
});

describe('StorageBar', () => {
  test('shows used, total and free space in French', () => {
    setUiLanguage('fr');
    const html = render(quota(1.5, 6));

    expect(html).toContain('Espace Proton Drive');
    expect(html).toContain('1,5 Go utilisés sur 6 Go');
    expect(html).toContain('4,5 Go libres');
    expect(html).toContain('width: 25%');
  });

  test('shows the same in English', () => {
    setUiLanguage('en');
    const html = render(quota(1.5, 6));

    expect(html).toContain('Proton Drive storage');
    expect(html).toContain('1.5 GB used of 6 GB');
    expect(html).toContain('4.5 GB free');
  });

  test('caps the bar at 100% and the free space at zero', () => {
    setUiLanguage('fr');
    const html = render(quota(8, 6));

    expect(html).toContain('width: 100%');
    expect(html).toContain('0 o libres');
  });

  test('says when the quota is not known yet', () => {
    setUiLanguage('fr');
    expect(render(null)).toContain('Pas encore disponible');

    setUiLanguage('en');
    expect(render(null)).toContain('Not available yet');
  });
});

describe('home page storage bar', () => {
  test('is at the top of the page and follows the last quota received', async () => {
    applyConfig(useConfig({ ui_language: 'fr' }));
    applyQuota(null);
    await app.request('/api/onboard', { method: 'POST' });
    const before = await (await app.request('/')).text();
    expect(before).toContain('sse-swap="storage-bar"');
    expect(before).toContain('Pas encore disponible');
    expect(before.indexOf('sse-swap="storage-bar"')).toBeLessThan(before.indexOf('id="stats"'));

    applyQuota(quota(1, 4));

    expect(renderFragment(FRAG.storageBar, snapshot())).toContain('3 Go libres');
    expect(await (await app.request('/')).text()).toContain('1 Go utilisés sur 4 Go');
  });

  test('is pushed to the open pages when a quota arrives', async () => {
    applyConfig(useConfig({ ui_language: 'fr' }));
    applyQuota(null);
    const response = await app.request('/api/events');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    const readUntil = async (text: string) => {
      while (!received.includes(text)) {
        const { done, value } = await reader.read();
        if (done) throw new Error('stream closed');
        received += decoder.decode(value, { stream: true });
      }
    };

    await readUntil('event: storage-bar');
    await readUntil('event: two-way-errors');
    await Bun.sleep(20); // the stream subscribes after its initial push
    applyQuota(quota(1, 4));
    await readUntil('3 Go libres');
    await reader.cancel();
  });
});
