import { describe, expect, test } from 'bun:test';
import {
  decideMissingLocalAction,
  decideRemoteGoneAction,
  decideTwoWayFileAction,
} from './twoWay.js';

describe('two-way beta conflict policy', () => {
  const decide = (
    hasPrevious: boolean,
    hashesMatch: boolean,
    remoteChanged: boolean,
    localChanged: boolean
  ) => decideTwoWayFileAction({ hasPrevious, hashesMatch, remoteChanged, localChanged });

  test('baselines identical content', () =>
    expect(decide(false, true, true, true)).toBe('baseline'));
  test('keeps both versions on first contact', () =>
    expect(decide(false, false, true, true)).toBe('conflict'));
  test('downloads a remote-only change', () =>
    expect(decide(true, false, true, false)).toBe('download'));
  test('preserves simultaneous edits', () =>
    expect(decide(true, false, true, true)).toBe('conflict'));
  test('leaves a local-only edit for upload', () =>
    expect(decide(true, false, false, true)).toBe('keep_local'));
});

describe('two-way delete policy', () => {
  test('downloads a file never seen before', () =>
    expect(decideMissingLocalAction({ hasPrevious: false, remoteChanged: true })).toBe('download'));
  test('propagates a local delete of an unchanged file', () =>
    expect(decideMissingLocalAction({ hasPrevious: true, remoteChanged: false })).toBe(
      'propagate_local_delete'
    ));
  test('keeps a remote edit over a local delete', () =>
    expect(decideMissingLocalAction({ hasPrevious: true, remoteChanged: true })).toBe('download'));
  test('keeps a local edit over a remote delete', () =>
    expect(decideRemoteGoneAction({ localModified: true })).toBe('keep_and_reupload'));
  test('recovers an unmodified file deleted remotely', () =>
    expect(decideRemoteGoneAction({ localModified: false })).toBe('recover'));
});
