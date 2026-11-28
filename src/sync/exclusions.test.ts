import { describe, expect, test } from 'bun:test';

import { isMacMetadataPath, isPathExcluded, validateGlob } from './exclusions.js';

describe('exclusions', () => {
  const patterns = [{ path: '/', globs: ['node_modules', '.npm', '__pycache__'] }];

  test('excludes generated directories at every depth', () => {
    expect(
      isPathExcluded(
        '/data/Projects/app/frontend/node_modules/pkg/index.js',
        '/data/Projects',
        patterns
      )
    ).toBe(true);
    expect(
      isPathExcluded('/data/Projects/api/__pycache__/module.pyc', '/data/Projects', patterns)
    ).toBe(true);
  });

  test('does not exclude project source or git history', () => {
    expect(isPathExcluded('/data/Projects/app/src/index.ts', '/data/Projects', patterns)).toBe(
      false
    );
    expect(isPathExcluded('/data/Projects/app/.git/HEAD', '/data/Projects', patterns)).toBe(false);
  });

  test('rejects absolute globs', () => {
    expect(validateGlob('/node_modules').valid).toBe(false);
  });

  test('applies exclusions only to the selected backup mapping', () => {
    const scoped = [{ path: '/data/photos', globs: ['private', '*.tmp'] }];

    expect(isPathExcluded('/data/photos/private/image.jpg', '/data/photos', scoped)).toBe(true);
    expect(isPathExcluded('/data/photos/upload.tmp', '/data/photos', scoped)).toBe(true);
    expect(isPathExcluded('/data/documents/private/notes.txt', '/data/documents', scoped)).toBe(
      false
    );
  });

  test('handles mapping-specific exclusions with Windows paths', () => {
    const scoped = [{ path: 'C:\\Backups\\Photos', globs: ['private'] }];

    expect(
      isPathExcluded('C:\\Backups\\Photos\\private\\image.jpg', 'C:\\Backups\\Photos', scoped)
    ).toBe(true);
    expect(
      isPathExcluded('C:\\Backups\\Documents\\private\\notes.txt', 'C:\\Backups\\Documents', scoped)
    ).toBe(false);
  });

  test('always excludes two-way safety folders', () => {
    expect(
      isPathExcluded('/data/Projects/.proton-sync-conflicts/2026/file.txt', '/data/Projects', [])
    ).toBe(true);
    expect(
      isPathExcluded('/data/Projects/.proton-sync-recovery/file.txt', '/data/Projects', [])
    ).toBe(true);
  });

  test('always excludes platform recycle folders even with an empty config', () => {
    expect(isPathExcluded('/data/robin/#recycle/file.txt', '/data/robin', [])).toBe(true);
    expect(isPathExcluded('/data/robin/archive/$RECYCLE.BIN/file.txt', '/data/robin', [])).toBe(
      true
    );
    expect(isPathExcluded('/data/robin/.Trashes/file.txt', '/data/robin', [])).toBe(true);
  });

  test('always excludes macOS metadata even with an empty config', () => {
    for (const path of [
      '.DS_Store',
      'a/b/.DS_Store',
      'a/.ds_store',
      'a/._photo.jpg',
      '._notes',
      '.Spotlight-V100/Store-V2/x',
      '.fseventsd/0000001',
      'a/.TemporaryItems/folders.501/x',
    ]) {
      expect(isPathExcluded(`/data/robin/${path}`, '/data/robin', [])).toBe(true);
    }
    for (const path of ['notes._txt', 'my.DS_Store.txt', '.DS_Store_old']) {
      expect(isPathExcluded(`/data/robin/${path}`, '/data/robin', [])).toBe(false);
    }
  });

  test('tells built-in macOS metadata from user exclusions', () => {
    expect(isMacMetadataPath('/data/robin/a/.DS_Store', '/data/robin')).toBe(true);
    expect(isMacMetadataPath('/data/robin/.Spotlight-V100/x', '/data/robin')).toBe(true);
    expect(isMacMetadataPath('/data/robin/a/._x', '/data/robin')).toBe(true);
    expect(isMacMetadataPath('/data/robin/a/x.log', '/data/robin')).toBe(false);
    expect(isMacMetadataPath('/data/robin/.Trashes/x', '/data/robin')).toBe(false);
  });
});
