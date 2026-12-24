/**
 * One-time JSON → SQLite import on start (#683). Moved out of indexContext.ts,
 * which sits at its CQ-1 line cap.
 *
 * The import used to run on any start where INDEX_SERVER_DIR held more `*.json`
 * files than the DB held active rows. Nothing recorded that it had already
 * run, so once an archive or purge dropped the row count below the file count,
 * the next start re-imported the files with INSERT OR REPLACE: stale bodies
 * overwrote current rows, and archived entries came back as active. It was
 * permanently true whenever a few files failed to load, which is why a
 * per-process latch was added (RCA 2026-05-01: re-import storms, ~1.21 GB of
 * WAL).
 *
 * Now the `migrated_at` metadata row records the decision, made once under the
 * write lock (SqliteStore.claimJsonImport):
 *  - an EMPTY DB with no marker imports, then stamps `migrated_at`;
 *  - a non-empty DB with no marker is already the source of truth (every write
 *    goes to sqlite), so it is marked without importing, and what the dir holds
 *    that sqlite does not is REPORTED (one WARN), never imported;
 *  - an import that died midway (a stale `pending:` claim on a DB with rows) is
 *    RESUMED insert-only: missing ids are added, existing rows never touched;
 *  - with a marker, nothing is imported again, whatever the dir holds.
 * Use index_import to bring JSON files in deliberately after that.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import type { SqliteStore, JsonImportClaim } from './sqliteStore';
import { migrateJsonToSqlite, planJsonMigration, type MigrationResult } from './migrationEngine';
import { log, logInfo } from '../logger';
const logWarn = (msg: string): void => log('WARN', msg); // stackless: each message says what and how to fix
import { SqliteUsageStore, type UsageDelta } from './sqliteUsageStore';
import { readUsageSnapshotFile, resolveUsageSnapshotPath } from './usageSnapshotFile';
import { STATE_ROOT } from '../../config/configUtils';
import { CANONICAL_SEED_IDS } from '../../config/catalogEvidence';
import { usageSnapshotPathOverridden } from '../../config/serviceEnv';

/** N13: canonical seeds are rewritten by every start; the drift report leaves them out. */
const SEED_IDS = new Set(CANONICAL_SEED_IDS);

export const MIGRATED_AT_KEY = 'migrated_at';
/** A `pending:` claim older than this is an import that died, not one in progress. */
export const PENDING_IMPORT_STALE_MS = 10 * 60_000;
/** Example ids listed per category in the drift WARN. */
export const DRIFT_EXAMPLE_LIMIT = 10;

/**
 * What the JSON dir holds that the DB does not: ids in neither table, and ids
 * whose body differs. `collisions`: archived ids the DB holds only as active
 * (the active copy is compared instead). `notServed`: files the JSON runtime
 * does not serve (skipped or unreadable), which no import writes, so they are
 * not compared.
 */
export interface JsonDrift { missing: string[]; differing: string[]; collisions: string[]; notServed: string[] }

const NO_DRIFT = (): JsonDrift => ({ missing: [], differing: [], collisions: [], notServed: [] });

export interface JsonImportOutcome {
  claim: JsonImportClaim;
  /** True when rows were written, so the caller reloads and signals. */
  imported: boolean;
  /** 'adopted' only: the read-only comparison that was logged. */
  drift?: JsonDrift;
  /** 'import' / 'resume' only: what the migration wrote and skipped (#867 S2: the migrate route reports it). */
  result?: MigrationResult;
}

/**
 * Compare what an import would write from the dir with the DB, reading only.
 * Active entries are compared with the active row (else the archived one);
 * archived entries with the archive row, and an archived id the DB holds only
 * as active is a collision, not a missing id.
 */
export function jsonDriftAgainst(store: SqliteStore, jsonDir: string): JsonDrift {
  const plan = planJsonMigration(jsonDir);
  const dbActive = new Map(store.load().entries.map(e => [e.id, e.body] as const));
  const dbArchived = new Map(store.listArchived().map(e => [e.id, e.body] as const));
  const missing: string[] = [], differing: string[] = [], collisions: string[] = [];
  const compare = (id: string, jsonBody: string, dbBody: string | undefined): void => {
    if (SEED_IDS.has(id)) return; // N13: seeds are rewritten by every start, never imported content
    if (dbBody === undefined) missing.push(id);
    else if (dbBody !== jsonBody) differing.push(id);
  };
  for (const e of plan.entries) compare(e.id, e.body, dbActive.get(e.id) ?? dbArchived.get(e.id));
  for (const e of plan.archived) {
    if (!dbArchived.has(e.id) && dbActive.has(e.id)) collisions.push(e.id);
    else compare(e.id, e.body, dbArchived.get(e.id));
  }
  const notServed = [...plan.skipped.map(s => s.file), ...plan.errors.map(e => e.file)];
  return { missing: missing.sort(), differing: differing.sort(), collisions: collisions.sort(), notServed: notServed.sort() };
}

const notCompared = (d: JsonDrift): string =>
  (d.collisions.length ? ` ${d.collisions.length} archived id(s) held as active in sqlite (collisions, not missing)${examples(d.collisions)}.` : '') +
  (d.notServed.length ? ` ${d.notServed.length} file(s) the JSON runtime does not serve were not compared${examples(d.notServed)}.` : '');

const examples = (ids: string[]): string =>
  ids.length ? ` (e.g. ${ids.slice(0, DRIFT_EXAMPLE_LIMIT).join(', ')}${ids.length > DRIFT_EXAMPLE_LIMIT ? ', …' : ''})` : '';

const hasJsonFiles = (dir: string): boolean =>
  fs.existsSync(dir) && fs.readdirSync(dir).some(f => f.endsWith('.json') && !f.startsWith('_'));

/** Metadata: fingerprint of the JSON dir at the last drift report (#867 S6). */
export const JSON_DIR_FINGERPRINT_KEY = 'json_dir_fingerprint';
/** Metadata: how the JSON backend's usage counters were handled (#867 S5): `{ path, at, found }`. */
export const USAGE_IMPORTED_KEY = 'usage_snapshot_imported';
/** Metadata: files of the finished import that failed, retried one by one (#867 review B2). */
export const IMPORT_FAILED_FILES_KEY = 'json_import_failed_files';
/** Metadata: `imported` or `adopted`, so later reports say what happened (#867 review). */
export const IMPORT_MODE_KEY = 'json_import_mode';
/**
 * Name, size and mtime of every record file, top level and `.archive/`: changes when a file does.
 * Bootstrap state files (`bootstrap.*.json`) are not records and are rewritten by ordinary
 * starts, so they are left out: a change to them used to trigger a full drift pass (review L2).
 */
function dirFingerprint(dir: string): string {
  const parts: string[] = [];
  for (const sub of ['', '.archive']) {
    const d = path.join(dir, sub);
    let names: string[] = [];
    try { names = fs.readdirSync(d).filter(f => f.endsWith('.json') && !f.startsWith('_') && !f.startsWith('bootstrap.')).sort(); } catch { continue; }
    for (const f of names) {
      try { const st = fs.statSync(path.join(d, f)); parts.push(`${sub}/${f}:${st.size}:${Math.trunc(st.mtimeMs)}`); } catch { /* raced away */ }
    }
  }
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

/**
 * Where the JSON backend's usage counters are (#867 S5). With
 * INDEX_SERVER_USAGE_SNAPSHOT_PATH set it is the only place; otherwise the
 * working directory, then beside the catalog, then the state root, and the
 * first that holds a counter for one of `ids` wins.
 */
function findUsageSnapshot(jsonDir: string, ids: Set<string>): string | null {
  const configured = resolveUsageSnapshotPath();
  const candidates = usageSnapshotPathOverridden()
    ? [configured]
    : [configured, path.join(path.dirname(path.resolve(jsonDir)), 'data', 'usage-snapshot.json'), path.join(STATE_ROOT, 'data', 'usage-snapshot.json')];
  for (const c of [...new Set(candidates.map(p => path.resolve(p)))]) {
    if (!fs.existsSync(c)) continue;
    if (Object.keys(readUsageSnapshotFile(c)).some(id => ids.has(id))) return c;
  }
  return null;
}

/** Add a JSON usage snapshot's counters to the usage table (additive: the table started without them). */
function mergeUsageLate(dbPath: string, snapshotPath: string): number {
  const snap = readUsageSnapshotFile(snapshotPath);
  const usage = new SqliteUsageStore(dbPath);
  try {
    const have = usage.readAll();
    const deltas: Record<string, UsageDelta> = {};
    for (const [id, r] of Object.entries(snap)) {
      const applied = r.appliedCount ?? 0;
      const retrieved = r.retrievedCount ?? Math.max(0, (r.usageCount ?? 0) - applied);
      if (!retrieved && !applied && !r.impressionCount) continue;
      const mine = have[id];
      deltas[id] = {
        retrieved, applied, impressions: r.impressionCount ?? 0,
        firstSeenTs: r.firstSeenTs, lastUsedAt: r.lastUsedAt, lastRetrievedAt: r.lastRetrievedAt, lastAppliedAt: r.lastAppliedAt,
        // A signal SQLite already recorded is newer than the snapshot's.
        ...(mine?.lastSignal ? {} : { lastSignal: r.lastSignal, lastAction: r.lastAction, lastComment: r.lastComment }),
      };
    }
    usage.applyDeltas(deltas);
    return Object.keys(deltas).length;
  } finally { usage.close(); }
}

function readJsonMeta<T>(store: SqliteStore, key: string): T | null {
  const raw = store.getMeta(key);
  if (raw === undefined) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

/**
 * The record files behind an import's errors. Parse errors name the file;
 * write errors name the id, mapped back to `<id>.json` (active, the file the
 * catalog names after the id) or `.archive/<id>.json`. The usage-table error names neither and is not retried.
 */
function retriableFiles(jsonDir: string, errors: { file: string }[]): string[] {
  const out = new Set<string>();
  for (const e of errors) {
    const f = String(e.file ?? '').replace(/\\/g, '/');
    const candidates = f.endsWith('.json') ? [f] : [`${f}.json`, `.archive/${f}.json`];
    const hit = candidates.find((c): c is string => !!c && fs.existsSync(path.join(jsonDir, c)));
    if (hit) out.add(hit);
  }
  return [...out].sort();
}

/** Ids of the record files (top level and `.archive/`), from their names. */
function recordFileIds(dir: string): Set<string> {
  const ids = new Set<string>();
  for (const sub of ['', '.archive']) {
    try { for (const f of fs.readdirSync(path.join(dir, sub))) if (f.endsWith('.json') && !f.startsWith('_')) ids.add(f.slice(0, -5)); } catch { /* none */ }
  }
  return ids;
}

/** The instruction ids a record file holds (one record or a bundle), or null when it does not parse. */
function idsInFile(file: string): string[] | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return (Array.isArray(v) ? v : [v]).map(x => (x as { id?: unknown })?.id).filter((x): x is string => typeof x === 'string');
  } catch { return null; }
}

/**
 * Retry the files that failed in the finished import, and only those (#867
 * review B2). Each file is imported from a temporary folder holding just that
 * file, insert-only, and only ids the DB has never held (no active, archived
 * or high-water row): an id that was removed or purged since the import is
 * never brought back, even when its file is still on disk.
 */
function retryFailedFiles(store: SqliteStore, jsonDir: string, dbPath: string): number {
  const failed = readJsonMeta<string[]>(store, IMPORT_FAILED_FILES_KEY);
  if (!failed || !failed.length) return 0;
  const known = new Set<string>([
    ...store.load().entries.map(e => e.id), ...store.listArchived().map(e => e.id), ...store.listHighWater().map(h => h.id),
  ]);
  const tmp = fs.mkdtempSync(path.join(path.dirname(path.resolve(dbPath)), '.import-retry-'));
  const stillFailing: string[] = [];
  const copied: Array<{ rel: string; ids: string[] }> = [];
  let added = 0;
  try {
    for (const rel of failed) {
      const src = path.join(jsonDir, rel);
      if (!fs.existsSync(src)) continue; // gone: nothing to retry
      const ids = idsInFile(src);
      if (ids === null) { stillFailing.push(rel); continue; } // still unreadable
      const fresh = ids.filter(id => !known.has(id));
      if (!fresh.length) continue; // already there, or removed or purged since: never re-added
      const sub = rel.startsWith('.archive/') ? path.join(tmp, '.archive') : tmp;
      fs.mkdirSync(sub, { recursive: true });
      fs.copyFileSync(src, path.join(sub, path.basename(rel)));
      copied.push({ rel, ids: fresh });
    }
    if (copied.length) {
      const mr = migrateJsonToSqlite(tmp, dbPath, { insertOnly: true, usageSnapshotPath: null });
      added = mr.migrated + mr.archivedMigrated;
      store.resetCache();
      const nowKnown = new Set([...store.load().entries.map(e => e.id), ...store.listArchived().map(e => e.id)]);
      for (const c of copied) if (!c.ids.every(id => nowKnown.has(id))) stillFailing.push(c.rel);
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ }
  }
  store.setMeta(IMPORT_FAILED_FILES_KEY, JSON.stringify(stillFailing));
  (stillFailing.length ? logWarn : logInfo)(
    `[storage] Retried ${failed.length} file(s) that failed the JSON import: added ${added} instruction(s); ` +
      (stillFailing.length ? `${stillFailing.length} still fail${examples(stillFailing)} and are retried on the next start.` : 'none left to retry.'),
  );
  return added;
}

/**
 * Once the import is done: retry failed files, merge usage not found then, report JSON changed since (B2, S5, S6).
 * Catalog preparation runs it off the event loop on every start of a prepared catalog (catalogPreparation.ts).
 */
export function afterJsonImport(store: SqliteStore, jsonDir: string, dbPath: string): { added: number; drift?: JsonDrift } {
  const added = retryFailedFiles(store, jsonDir, dbPath);
  const usage = readJsonMeta<{ found?: boolean; at?: string }>(store, USAGE_IMPORTED_KEY);
  // Merge late only when the import found no snapshot, and only a snapshot written before it:
  // a later file is this server's own export (review S5), whose counters the table already holds.
  if (usage && usage.found === false) {
    const ids = new Set([...store.load().entries.map(e => e.id), ...store.listArchived().map(e => e.id)]);
    const found = findUsageSnapshot(jsonDir, ids);
    const importedAt = Date.parse(usage.at ?? '') || 0;
    if (found && fs.statSync(found).mtimeMs < importedAt) {
      const n = mergeUsageLate(dbPath, found);
      store.setMeta(USAGE_IMPORTED_KEY, JSON.stringify({ path: found, at: new Date().toISOString(), found: true, late: true, ids: n }));
      logInfo(`[storage] Merged the JSON backend's usage counters for ${n} id(s) from ${found} into ${dbPath} (not found when the catalog was imported).`);
    }
  }
  if (!hasJsonFiles(jsonDir)) return { added };
  const fp = dirFingerprint(jsonDir);
  if (store.getMeta(JSON_DIR_FINGERPRINT_KEY) === fp) return { added };
  store.setMeta(JSON_DIR_FINGERPRINT_KEY, fp);
  const drift = jsonDriftAgainst(store, jsonDir);
  if (!drift.missing.length && !drift.differing.length) return { added };
  const how = store.getMeta(IMPORT_MODE_KEY) === 'imported'
    ? `changed since it was imported into ${dbPath}, and SQLite does not read it again`
    : `differs from the SQLite catalog ${dbPath}, which never imported it (it already held entries) and does not read it`;
  logWarn(
    `[storage] The JSON folder ${jsonDir} ${how}: ` +
      `${drift.missing.length} id(s) not in sqlite${examples(drift.missing)}; ${drift.differing.length} id(s) with a different body${examples(drift.differing)}. ` +
      `Nothing was changed. To bring any of them in, run index_import on those files. Reported once per change.${notCompared(drift)}`,
  );
  return { added, drift };
}

/**
 * Import INDEX_SERVER_DIR into an empty or interrupted DB once; report otherwise.
 *
 * Round 3 (#867): the caller holds the catalog's preparation lock
 * (preparationLock.ts), which the operating system releases when its holder
 * dies. So a `pending:` claim found here is always one whose process is gone,
 * whatever its age, pid or host, and it is taken over at once (`resume`): no
 * waiting, no owner records, no expiry (review S1, N2, L4). A failed import
 * keeps its `pending:` claim, so the next attempt resumes it instead of
 * "adopting" the half-filled DB (review N3); writes are refused until it
 * succeeds (catalogPreparation.ts), so a resume never meets a user's change.
 * The finished import is always marked done, and its failed files are
 * recorded and retried one by one (review B2).
 * @param opts.onProgress - Progress of the import: rows written so far, and the total.
 */
export function importJsonOnce(store: SqliteStore, jsonDir: string, dbPath: string, opts: { onProgress?: (done: number, total: number) => void } = {}): JsonImportOutcome {
  const now = new Date().toISOString();
  // -Infinity: under the lock no pending claim is live, including one stamped in the future (clock moved).
  const claim = store.claimJsonImport(MIGRATED_AT_KEY, now, Number.NEGATIVE_INFINITY);
  if (claim === 'done') {
    const { added, drift } = afterJsonImport(store, jsonDir, dbPath);
    return { claim, imported: added > 0, ...(drift ? { drift } : {}) };
  }
  if (claim === 'adopted') {
    store.setMeta(IMPORT_MODE_KEY, 'adopted');
    const drift = hasJsonFiles(jsonDir) ? jsonDriftAgainst(store, jsonDir) : NO_DRIFT();
    if (hasJsonFiles(jsonDir)) store.setMeta(JSON_DIR_FINGERPRINT_KEY, dirFingerprint(jsonDir));
    if (drift.missing.length || drift.differing.length) {
      logWarn(
        `[storage] ${dbPath} already holds the catalog, so ${jsonDir} was NOT imported (marked migrated_at; sqlite is the source of truth). ` +
          `The dir differs from it: ${drift.missing.length} id(s) not in sqlite${examples(drift.missing)}; ` +
          `${drift.differing.length} id(s) with a different body${examples(drift.differing)}. ` +
          `Nothing was changed. To bring any of them in, run index_import on those files deliberately.${notCompared(drift)}`,
      );
    } else {
      logInfo(`[storage] ${dbPath} already holds the catalog; marked migrated_at without importing ${jsonDir} (no differences)${notCompared(drift)}`);
    }
    return { claim, imported: false, drift };
  }
  if (claim !== 'import' && claim !== 'resume') return { claim, imported: false };
  let mr: MigrationResult;
  let usagePath: string | null = null;
  const t0 = Date.now();
  try {
    if (hasJsonFiles(jsonDir)) {
      // #867 S7: no second loader pass to plan this (it doubled the import's time on large catalogs):
      // record files are named by id, so their names are the ids the usage snapshot is matched against.
      const names = recordFileIds(jsonDir);
      usagePath = findUsageSnapshot(jsonDir, names);
      if (names.size >= 1000) {
        logInfo(`[storage] Importing about ${names.size} record file(s) from ${jsonDir} into ${dbPath}; tool calls wait until it finishes.`);
      }
      mr = migrateJsonToSqlite(jsonDir, dbPath, {
        ...(claim === 'resume' ? { insertOnly: true } : {}),
        usageSnapshotPath: usagePath, // null: no snapshot found, so none is read
        ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      });
    } else {
      mr = { migrated: 0, archivedMigrated: 0, usageMerged: 0, collisions: [], skipped: [], migratedFiles: [], errors: [] };
    }
  } catch (err) {
    // The `pending:` claim stays: the next attempt resumes this import (review N3).
    logWarn(`[storage] The import of ${jsonDir} into ${dbPath} failed (${err instanceof Error ? err.message : String(err)}); it is not marked done, writes are refused, and it is retried.`);
    throw err;
  }
  const failedFiles = retriableFiles(jsonDir, mr.errors);
  store.setMeta(IMPORT_FAILED_FILES_KEY, JSON.stringify(failedFiles));
  store.setMeta(USAGE_IMPORTED_KEY, JSON.stringify({ path: usagePath, at: now, found: !!usagePath }));
  store.setMeta(IMPORT_MODE_KEY, 'imported');
  if (hasJsonFiles(jsonDir)) store.setMeta(JSON_DIR_FINGERPRINT_KEY, dirFingerprint(jsonDir));
  store.setMeta(MIGRATED_AT_KEY, now); // always done: failed files are retried one by one, never by a resume (B2)
  const verb = claim === 'resume' ? 'Resumed an interrupted import: added' : 'Imported';
  const failed = mr.errors.length > 0;
  if (mr.migrated + mr.archivedMigrated > 0 || failed || mr.collisions.length || mr.skipped.length || claim === 'resume') {
    (claim === 'resume' || failed ? logWarn : logInfo)(
      `[storage] ${verb} ${mr.migrated} instruction(s) and ${mr.archivedMigrated} archived from ${jsonDir} into ${dbPath} in ${Date.now() - t0} ms ` +
        `(${mr.errors.length} error(s)${examples(mr.errors.map(e => e.file))}${claim === 'resume' ? `, ${mr.skippedExisting ?? 0} already present and left untouched` : ''}; ` +
        `${mr.collisions.length} archived id(s) also active, active row kept${examples(mr.collisions)}; ` +
        `${mr.skipped.length} file(s) the JSON runtime does not serve, not imported${examples(mr.skipped.map(s => s.file))}); ` +
        (failedFiles.length ? `the next start retries ${failedFiles.length} failed file(s), and only those` : 'it will not be imported again') +
        (usagePath ? `; usage counters from ${usagePath}` : `; no JSON usage snapshot found (${resolveUsageSnapshotPath()}), a later start that finds one written before this import merges it`),
    );
  }
  return { claim, imported: mr.migrated + mr.archivedMigrated > 0, result: mr };
}
