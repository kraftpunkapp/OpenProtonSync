import { beforeEach, describe, expect, test } from 'bun:test';

import { defaultConfig } from '../../../config.js';
import homeHtml from '../../home.html.txt';
import { setTwoWayError } from '../../../sync/twoWayStatus.js';
import { resetDb } from '../../../test/harness.js';
import { FRAG, renderFragment, snapshot, type DashboardSnapshot } from '../../app.js';
import { setUiLanguage } from '../../i18n/index.js';

beforeEach(() => {
  resetDb();
  setUiLanguage('en');
});

function render(sourcePaths: string[]): string {
  const s: DashboardSnapshot = {
    ...snapshot(),
    config: {
      ...defaultConfig,
      sync_dirs: sourcePaths.map((path) => ({
        source_path: path,
        remote_root: '/Remote',
        sync_mode: 'two_way' as const,
      })),
    },
  };
  return renderFragment(FRAG.twoWayErrors, s);
}

describe('two-way errors on the dashboard', () => {
  test('has a live target at the top of the home page', () => {
    const target = homeHtml.indexOf(`sse-swap="${FRAG.twoWayErrors}"`);

    expect(target).toBeGreaterThan(-1);
    expect(target).toBeLessThan(homeHtml.indexOf('<section'));
    expect(homeHtml).toContain('{{TWO_WAY_ERRORS_CONTENT}}');
  });

  test('renders nothing without errors', () => {
    expect(render(['/a'])).toBe('');
  });

  test('renders one escaped red line per error', () => {
    setTwoWayError('/a', 'Listing failed: <script>alert(1)</script>');
    setTwoWayError('/b&c', 'offline');

    const html = render(['/a', '/b&c']);

    expect(html.match(/Two-way sync error — /g)).toHaveLength(2);
    expect(html).toContain(
      'Two-way sync error — /a: Listing failed: &lt;script&gt;alert(1)&lt;/script&gt;'
    );
    expect(html).toContain('Two-way sync error — /b&amp;c: offline');
    expect(html).toContain('text-red-200');
    expect(html).not.toContain('<script>');
  });

  test('hides the errors of mappings removed from the configuration', () => {
    setTwoWayError('/removed', 'old failure');

    expect(render(['/a'])).toBe('');
  });
});
