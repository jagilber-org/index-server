/**
 * Unit tests for events ring hygiene fixes.
 *
 * Covers:
 *  - tracing.emitTrace() no longer routes through logError() (so trace records
 *    do not appear as ERROR rows in the dashboard events buffer).
 *
 * The SQLite EXPERIMENTAL warn-once row lived here; the backend is stable and
 * the notice is gone, so storage/sqliteStable.spec.ts now pins that it is
 * never emitted.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

describe('tracing emits as DEBUG (not ERROR) — events ring hygiene', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.INDEX_SERVER_TRACE = '2';
  });

  it('emitTrace pushes via logDebug, leaving WARN/ERROR ring untouched', async () => {
    const { clearEvents, listEvents } = await import('../../services/eventBuffer.js');
    clearEvents();
    const tracing = await import('../../services/tracing.js');
    tracing.emitTrace('[trace:test]', { hello: 'world' }, 1);
    const events = listEvents({});
    // No WARN/ERROR records should have been added by a routine trace.
    expect(events.length).toBe(0);
  });
});
