/**
 * Drive event cursors.
 *
 * The SDK never persists event ids: it asks the application where to resume. An id is stored
 * only once every two-way mapping of its scope has reconciled the changes it covers.
 */

import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { eventCursor } from '../db/schema.js';

export function getStoredEventId(scopeId: string): string | null {
  const row = db.select().from(eventCursor).where(eq(eventCursor.scopeId, scopeId)).get();
  return row?.eventId ?? null;
}

export function storeEventId(scopeId: string, eventId: string): void {
  // Tree removal events carry no resumable id.
  if (eventId === 'none') return;
  db.insert(eventCursor)
    .values({ scopeId, eventId, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: eventCursor.scopeId,
      set: { eventId, updatedAt: new Date() },
    })
    .run();
}

/** `latestEventIdProvider` option of the SDK client. */
export const dbLatestEventIdProvider = {
  async getLatestEventId(treeEventScopeId: string): Promise<string | null> {
    return getStoredEventId(treeEventScopeId);
  },
};

// ============================================================================
// Reconciliation tracking
// ============================================================================

interface EventPosition {
  /** Reception order, as event ids are opaque. */
  order: number;
  eventId: string;
}

interface TrackedMapping {
  /** Latest event received before the last successful reconciliation started. */
  covered: EventPosition | null;
}

interface TrackedScope {
  latest: EventPosition | null;
  mappings: TrackedMapping[];
}

export interface MappingCursor {
  /** True when the scope received an event before this mapping was registered. */
  readonly hasEarlierEvent: boolean;
  /** Call before reconciling; call the returned function only if it succeeded. */
  beginRun(): () => void;
}

export interface EventCursorTracker {
  received(scopeId: string, eventId: string): void;
  addMapping(scopeId: string): MappingCursor;
  /** Allow storing, once every mapping of every scope has been registered. */
  enable(): void;
}

export function createEventCursorTracker(): EventCursorTracker {
  const scopes = new Map<string, TrackedScope>();
  let order = 0;
  let enabled = false;

  const scopeFor = (scopeId: string): TrackedScope => {
    let scope = scopes.get(scopeId);
    if (!scope) {
      scope = { latest: null, mappings: [] };
      scopes.set(scopeId, scope);
    }
    return scope;
  };

  /** Store the newest event covered by all mappings of the scope. */
  const persist = (scopeId: string): void => {
    if (!enabled) return;
    let oldest: EventPosition | null = null;
    for (const { covered } of scopeFor(scopeId).mappings) {
      if (!covered) return;
      if (!oldest || covered.order < oldest.order) oldest = covered;
    }
    if (oldest) storeEventId(scopeId, oldest.eventId);
  };

  return {
    received(scopeId, eventId) {
      if (eventId === 'none') return;
      scopeFor(scopeId).latest = { order: ++order, eventId };
    },
    addMapping(scopeId) {
      const scope = scopeFor(scopeId);
      const mapping: TrackedMapping = { covered: null };
      scope.mappings.push(mapping);
      return {
        hasEarlierEvent: scope.latest !== null,
        beginRun() {
          const captured = scope.latest;
          return () => {
            if (!captured) return;
            mapping.covered = captured;
            persist(scopeId);
          };
        },
      };
    },
    enable() {
      enabled = true;
      for (const scopeId of scopes.keys()) persist(scopeId);
    },
  };
}
