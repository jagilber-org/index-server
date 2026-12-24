/**
 * Revision-history configuration (Epic #668 S2; design §13).
 *
 * Unlike most numeric settings, an invalid value here is REJECTED, not
 * replaced by the default: these values decide how long removed or edited
 * content is kept (§3, §11.1), and a typo silently falling back would keep it
 * for a different time than the operator set. The throw fails config load, so
 * startup fails with a message naming the values; a bad value persisted from
 * the dashboard is caught by the boot overlay recovery in index-server.ts.
 *
 * Validated whether or not capture is on: retention and purge run whenever
 * history exists, independent of the capture flag (§8.3).
 */
import { FALSY_VALUES, TRUTHY_VALUES } from '../utils/envUtils';
import { DEFAULT_REVISION } from './defaultValues';

export interface RevisionConfig {
  /** Capture revisions on content-changing writes. On by default since S11; an explicit falsy value turns it off. */
  enabled: boolean;
  /** Count floor: the newest N revisions of a live or archived id are kept with no time limit. */
  maxPerEntry: number;
  /** Revisions outside the newest maxPerEntry are pruned once older than this. */
  retentionDays: number;
  /** Per-id ceiling, pruned oldest-first even inside the window. Always >= maxPerEntry. */
  hardCapPerEntry: number;
  /** Retention scheduler period, at most 2^31-1 ms (the Node timer limit). */
  cleanupIntervalMs: number;
}

const ENABLED = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const MAX_PER_ENTRY = 'INDEX_SERVER_REVISION_MAX_PER_ENTRY';
const RETENTION_DAYS = 'INDEX_SERVER_REVISION_RETENTION_DAYS';
const HARD_CAP = 'INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY';
const CLEANUP_INTERVAL_MS = 'INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS';

/** The raw value, trimmed; undefined when unset or blank. */
function raw(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

function invalid(name: string, value: string, rule: string): Error {
  return new Error(`[config] ${name}="${value}" is invalid: ${rule}. Fix or unset it (Epic #668 revision history, docs/configuration.md).`);
}

function parseEnabled(): boolean {
  const v = raw(ENABLED);
  if (v === undefined) return true; // S11 (design §13 phase 3): on unless explicitly turned off
  const lower = v.toLowerCase();
  if ((TRUTHY_VALUES as readonly string[]).includes(lower)) return true;
  if ((FALSY_VALUES as readonly string[]).includes(lower)) return false;
  throw invalid(ENABLED, v, `must be one of ${[...TRUTHY_VALUES, ...FALSY_VALUES].join(', ')}`);
}

/** A decimal integer in [min, max]; digits only, so "1.5", "1e3" and "-5" are rejected. */
function intInRange(name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const v = raw(name);
  if (v === undefined) return fallback;
  const n = /^[0-9]+$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw invalid(name, v, max === Number.MAX_SAFE_INTEGER ? `must be an integer >= ${min}` : `must be an integer from ${min} to ${max}`);
  }
  return n;
}

/**
 * Parse and validate the five revision-history variables.
 * @returns The validated configuration.
 * @throws Error naming the variable and value when one is not valid, or naming
 *   both values when the hard cap is below max-per-entry.
 */
export function parseRevisionConfig(): RevisionConfig {
  const enabled = parseEnabled();
  const maxPerEntry = intInRange(MAX_PER_ENTRY, DEFAULT_REVISION.MAX_PER_ENTRY, 1);
  const retentionDays = intInRange(RETENTION_DAYS, DEFAULT_REVISION.RETENTION_DAYS, 1);
  const hardCapPerEntry = intInRange(HARD_CAP, DEFAULT_REVISION.HARD_CAP_PER_ENTRY, 1);
  const cleanupIntervalMs = intInRange(
    CLEANUP_INTERVAL_MS, DEFAULT_REVISION.CLEANUP_INTERVAL_MS, DEFAULT_REVISION.CLEANUP_INTERVAL_MIN_MS, DEFAULT_REVISION.CLEANUP_INTERVAL_MAX_MS,
  );
  if (hardCapPerEntry < maxPerEntry) {
    const capSrc = raw(HARD_CAP) === undefined ? ', default' : '';
    const maxSrc = raw(MAX_PER_ENTRY) === undefined ? ', default' : '';
    throw new Error(
      `[config] ${HARD_CAP} (${hardCapPerEntry}${capSrc}) must be >= ${MAX_PER_ENTRY} (${maxPerEntry}${maxSrc}): ` +
      'the hard cap prunes inside the count floor, so it cannot be the smaller of the two. Raise the cap or lower the floor.',
    );
  }
  return { enabled, maxPerEntry, retentionDays, hardCapPerEntry, cleanupIntervalMs };
}
