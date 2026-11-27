/**
 * Two-way sync errors, one per mapping.
 *
 * Stored as flags ("two_way_error:<encoded source path>:<message>") so that the dashboard
 * subprocess can read them. Names are compared here rather than with SQL LIKE, whose wildcards
 * and case folding would mix up the errors of different paths.
 */

import { EventEmitter } from 'events';
import { like } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { clearFlag, setFlag } from '../flags.js';

const FLAG_PREFIX = 'two_way_error:';

/** Emits 'change' when the stored errors change, so that the dashboard can be refreshed. */
export const twoWayStatusEvents = new EventEmitter();

export interface TwoWayError {
  sourcePath: string;
  message: string;
}

function errorFlagNames(): string[] {
  return db
    .select()
    .from(schema.flags)
    .where(like(schema.flags.name, `${FLAG_PREFIX}%`))
    .all()
    .map((row) => row.name);
}

/** Make `next` the only flag of the mapping, or remove its flag when null. */
function replaceErrorFlag(sourcePath: string, next: string | null): void {
  const prefix = `${FLAG_PREFIX}${encodeURIComponent(sourcePath)}:`;
  const current = errorFlagNames().filter((name) => name.startsWith(prefix));
  const wanted = next === null ? null : `${prefix}${next}`;
  if (wanted === null ? current.length === 0 : current.includes(wanted)) return;

  db.transaction((tx) => {
    current.forEach((name) => clearFlag(name, undefined, tx));
    if (wanted !== null) setFlag(wanted, undefined, tx);
  });
  twoWayStatusEvents.emit('change');
}

export function setTwoWayError(sourcePath: string, message: string): void {
  replaceErrorFlag(sourcePath, message);
}

export function clearTwoWayError(sourcePath: string): void {
  replaceErrorFlag(sourcePath, null);
}

export function listTwoWayErrors(): TwoWayError[] {
  return errorFlagNames().map((name) => {
    // The encoded path contains no ':', the message may.
    const rest = name.slice(FLAG_PREFIX.length);
    const separator = rest.indexOf(':');
    return {
      sourcePath: decodeURIComponent(rest.slice(0, separator)),
      message: rest.slice(separator + 1),
    };
  });
}
