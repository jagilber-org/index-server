/**
 * The process's in-memory counters (`incrementCounter` / `getCounters`, exposed
 * by metrics_snapshot through features.ts).
 *
 * Its own module because features.ts reads runtime config when it loads: a
 * storage module that needs a counter (the capture-time hard cap, S12 R-A)
 * imports this one, and stays loadable under a partial config mock (the
 * reason S10's revision counters live in revisionMetrics.ts, 4699b7ae).
 */
const counters: Record<string, number> = {};

export function incrementCounter(name: string, by = 1): void { counters[name] = (counters[name] || 0) + by; }

export function getCounters(): Record<string, number> { return { ...counters }; }
