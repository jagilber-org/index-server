/**
 * Capture-state windows (Epic #668 S9; design §6.1, §8.3, §9 revisionStatus).
 *
 * When the catalog is loaded, the capture flag is compared with the last state
 * recorded for the catalog, and a change is recorded as `{ enabled, at }`.
 * revisionStatus turns the states into windows when capture was off:
 * `[{ from, to | null }]`, `to` null while capture is still off.
 *
 *  - The baseline is "off" (R7): with no log, a flag-off load writes nothing
 *    and a flag-on load writes one `{enabled: true}` line. A catalog that never
 *    captured has no history for a window to explain. So a catalog first
 *    loaded after S11 turned capture on by default (§13) starts its log with
 *    `{enabled: true}`. A window opens at an `enabled: false` line after
 *    an `enabled: true` one, and closes at the next `true`.
 *  - A load with no flag change records nothing.
 *  - A read-only load (INDEX_SERVER_MUTATION=0, or the SQLite fallback that
 *    never writes) records nothing, as recovery does (§6.2).
 *
 * JSON appends `{enabled, at}` lines to `.revisions/_capture-state.jsonl`
 * (§6.1); SQLite keeps the same list under one `metadata` key, rewritten in
 * the catalog's write transaction (design §7), never as a bound number. Two
 * processes that load at once may both record the same state; readers
 * collapse repeats. A JSON <-> SQLite migration carries the log (R11).
 */
import fs from 'fs';
import path from 'path';
import { getRuntimeConfig } from '../../config/runtimeConfig.js';
import { log } from '../logger.js';
import { revisionsRoot } from './revisionPaths.js';
import { getCatalogSqliteStore } from './storeHandles.js';
import type { SqliteStore } from './sqliteStore.js';

/** One recorded capture state. */
export interface CaptureState { enabled: boolean; at: string }

/** A window when capture was off; `to` is null while it is still off. */
export interface CaptureStateWindow { from: string; to: string | null }

const STATE_FILE = '_capture-state.jsonl';
const META_KEY = 'revision_capture_state';

const stateFile = (dir: string): string => path.join(revisionsRoot(dir), STATE_FILE);
const isSqlite = (): boolean => getRuntimeConfig().storage?.backend === 'sqlite';

function parseState(v: unknown): CaptureState | null {
  const s = v as Partial<CaptureState> | null;
  return s && typeof s.enabled === 'boolean' && typeof s.at === 'string' && Number.isFinite(Date.parse(s.at)) ? { enabled: s.enabled, at: s.at } : null;
}

function parseList(raw: string | undefined): CaptureState[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.map(parseState).filter((s): s is CaptureState => s !== null) : [];
  } catch { return []; } // an unreadable value is treated as no record, never as a reason to fail a load
}

/** The recorded states of the catalog at `dir`, oldest first. */
function readStates(dir: string): CaptureState[] {
  if (isSqlite()) return parseList(getCatalogSqliteStore(dir, { open: true })?.getMeta(META_KEY));
  return jsonCaptureStates(dir);
}

/** A JSON catalog's capture-state log, oldest first (also for migration). */
export function jsonCaptureStates(dir: string): CaptureState[] {
  let raw: string;
  try { raw = fs.readFileSync(stateFile(dir), 'utf8'); } catch { return []; } // none recorded
  const out: CaptureState[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const s = parseState(JSON.parse(line)); if (s) out.push(s); } catch { /* torn line from a crashed append */ }
  }
  return out;
}

/**
 * Record the capture flag for the catalog at `dir` when it differs from the
 * last recorded state. Called on every catalog load (ensureLoaded). Never
 * throws: a failure is logged and the load goes on.
 * @param dir - Instructions dir of the catalog just loaded.
 */
export function recordCaptureStateAtLoad(dir: string): void {
  const cfg = getRuntimeConfig();
  if (cfg.mutation?.enabled === false) return;
  const enabled = cfg.revision.enabled;
  try {
    if (isSqlite()) {
      const store = getCatalogSqliteStore(dir, { open: true });
      if (!store) return; // the load already logged why the DB is unavailable
      // Read first: a load with no change (nearly every one) takes no write lock.
      if (!needsRecord(parseList(store.getMeta(META_KEY)), enabled)) return;
      // Then re-check and write in the catalog's BEGIN IMMEDIATE (the id is ignored on SQLite).
      store.revisionAccess().inIdSection('', () => {
        const states = parseList(store.getMeta(META_KEY));
        if (!needsRecord(states, enabled)) return;
        store.setMeta(META_KEY, JSON.stringify([...states, { enabled, at: new Date().toISOString() }]));
      });
      return;
    }
    if (!needsRecord(readStates(dir), enabled)) return;
    fs.mkdirSync(revisionsRoot(dir), { recursive: true });
    fs.appendFileSync(stateFile(dir), `${JSON.stringify({ enabled, at: new Date().toISOString() })}\n`, 'utf8');
  } catch (err) {
    log('WARN', `[revisions] capture state not recorded at load: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A SQLite catalog's capture-state log, oldest first (migration). */
export function sqliteCaptureStates(store: SqliteStore): CaptureState[] {
  return parseList(store.getMeta(META_KEY));
}

/**
 * Migration (R11): give a SQLite target the source's log, in one BEGIN
 * IMMEDIATE. A target with a log of its own keeps it: it records its own flag history.
 * @returns Whether the log was written.
 */
export function copyCaptureStatesToSqlite(states: CaptureState[], store: SqliteStore): boolean {
  if (!states.length) return false;
  return store.revisionAccess().inIdSection('', () => {
    if (parseList(store.getMeta(META_KEY)).length) return false;
    store.setMeta(META_KEY, JSON.stringify(states));
    return true;
  });
}

/** Migration (R11): the same, for a JSON target dir. */
export function copyCaptureStatesToJson(states: CaptureState[], dir: string): boolean {
  if (!states.length || jsonCaptureStates(dir).length) return false;
  fs.mkdirSync(revisionsRoot(dir), { recursive: true });
  fs.writeFileSync(stateFile(dir), states.map(s => JSON.stringify(s)).join('\n') + '\n', { encoding: 'utf8', flag: 'wx' });
  return true;
}

/** Absent a record, capture counts as never on: only turning it on starts the record. */
function needsRecord(states: CaptureState[], enabled: boolean): boolean {
  const last = states.length ? states[states.length - 1].enabled : false;
  return last !== enabled;
}

/**
 * The windows when capture was off, after it had first been on.
 * @param dir - Instructions dir.
 * @returns Oldest first; the last window's `to` is null while capture is still off.
 */
export function captureStateWindows(dir: string): CaptureStateWindow[] {
  const out: CaptureStateWindow[] = [];
  let seenOn = false;
  for (const s of readStates(dir)) {
    const open = out.length > 0 && out[out.length - 1].to === null;
    if (s.enabled) {
      if (open) out[out.length - 1].to = s.at;
      seenOn = true;
    } else if (seenOn && !open) {
      out.push({ from: s.at, to: null });
    }
  }
  return out;
}
