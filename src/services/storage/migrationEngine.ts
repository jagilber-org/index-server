/**
 * Migration engine — bidirectional JSON ↔ SQLite migration.
 *
 * Uses Node.js built-in node:sqlite. Zero third-party dependencies.
 */

import fs from 'fs';
import path from 'path';
import { JsonFileStore } from './jsonFileStore.js';
import { JsonEmbeddingStore } from './jsonEmbeddingStore.js';
import { SqliteStore } from './sqliteStore.js';
import { listHighWater, readPersisted, recordHighWater, withCatalogLock } from './jsonCasWrite.js';
import { atomicWriteJson } from '../atomicFs.js';
import { isGovernanceDeniedBasename } from '../governanceDenylist.js';
import { CATALOG_STATE_FILES } from '../../config/catalogEvidence.js';
import { assertIdPathSegment, recordFile } from './revisionPaths.js';
import { revisionOf } from './contentRevision.js';
import { JsonRevisionStore } from './jsonRevisionStore.js';
import { copyRevisionHistory } from './revisionMigration.js';
import { copyCaptureStatesToJson, copyCaptureStatesToSqlite, jsonCaptureStates, sqliteCaptureStates } from './revisionCaptureState.js';
import { SqliteUsageStore } from './sqliteUsageStore.js';
import type { IEmbeddingStore } from './types.js';
import type { InstructionEntry } from '../../models/instruction.js';
import { IndexLoader, type IndexLoadResult } from '../indexLoader.js';
import {
  resolveUsageSnapshotPath,
  readUsageSnapshotFile,
  writeUsageSnapshotFile,
  mergeUsageRecord,
  mergeImpressionCount,
  type UsageSnapshotRecord,
} from './usageSnapshotFile.js';
import { ClassificationService } from '../classificationService.js';
import { log } from '../logger.js';

export interface MigrationOptions {
  /** Called after each entry, archived entry and (Epic #668 S9) each id's history. */
  onProgress?: (current: number, total: number) => void;
  /**
   * Path to the usage snapshot file (the authoritative counter store for the
   * JSON backend). Defaults to the process-resolved path. Set to `null` to skip
   * usage merging entirely.
   */
  usageSnapshotPath?: string | null;
  /**
   * #683 resume: write only ids the DB holds in neither table, with plain
   * INSERT, so an existing row is never overwritten; usage is seeded only for
   * the ids inserted. Used to finish an import that died midway.
   */
  insertOnly?: boolean;
}

export interface MigrationResult {
  migrated: number;
  /** Number of archived entries also migrated (Phase B5 / spec 006). */
  archivedMigrated: number;
  /** Number of entries that had usage counters merged from the snapshot. */
  usageMerged: number;
  /**
   * Archived ids whose id is also active. Not an error. These are ids the JSON
   * source holds both active and in `.archive/`, or, under insertOnly
   * (resume), ids the DB already holds as active. The active row is kept and
   * the archived copy is stored in the archive table, unless the archive table
   * already holds the id (insertOnly never overwrites a row).
   */
  collisions: string[];
  /**
   * Active-dir files the JSON runtime (IndexLoader) does not serve, so they are
   * not migrated, each with the loader's own reason. `ids` lists the
   * instruction ids the file holds, if any (e.g. the entries of a bundle
   * file). Not errors.
   */
  skipped: MigrationSkip[];
  /**
   * Active-dir files whose content this run wrote to the active table: for
   * each id written, the file that supplied it. Skipped, unparseable and
   * failed files are never listed, nor is an earlier file with the same id
   * (the runtime serves the last one), so every listed file's content is in
   * the DB. Backup restore removes exactly these (#775).
   */
  migratedFiles: string[];
  errors: { file: string; error: string }[];
  /** insertOnly: entries skipped because the DB already held their id. */
  skippedExisting?: number;
}

export interface MigrationSkip {
  file: string;
  reason: string;
  ids?: string[];
}

/** What a JSON → SQLite migration would write, decided without writing anything. */
export interface JsonMigrationPlan {
  entries: InstructionEntry[];
  /** For each entry id, the active-dir file that supplies its content. */
  sourceFiles: Map<string, string>;
  archived: InstructionEntry[];
  skipped: MigrationSkip[];
  errors: { file: string; error: string }[];
}

export interface ExportResult {
  exported: number;
  /** Number of archived entries also exported (Phase B5 / spec 006). */
  archivedExported: number;
  /** Number of entries written into the exported usage snapshot. */
  usageExported: number;
  errors: { id: string; error: string }[];
}

/**
 * Migrate all instructions from JSON files to a SQLite database.
 *
 * Idempotent: SqliteStore.write upserts (ON CONFLICT DO UPDATE), so re-running is safe.
 * Atomic: all writes happen via SqliteStore (one upsert per entry).
 *
 * Each entry is stored as its raw file except semanticSummary, which gets the
 * value the JSON loader serves (#791 F1), so both backends serve, hash and
 * search the same summary.
 *
 * Archive parity (spec 006-archive-lifecycle B5): archived entries in
 * `<jsonDir>/.archive/` are migrated into the `instructions_archive` table.
 * Archived entries are NEVER reactivated by the migration.
 *
 * Writes only to `dbPath`: `jsonDir` is read, never written (see
 * planJsonMigration). Oversized bodies (over INDEX_SERVER_BODY_WARN_LENGTH)
 * migrate untruncated and unsplit — the stored content is the raw source file,
 * not the loader's truncated in-memory copy, whatever
 * INDEX_SERVER_AUTO_SPLIT_OVERSIZED says.
 */
export function migrateJsonToSqlite(
  jsonDir: string,
  dbPath: string,
  opts?: MigrationOptions,
): MigrationResult {
  const { entries, sourceFiles, archived, skipped, errors } = planJsonMigration(jsonDir);
  const jsonHistory = new JsonRevisionStore(jsonDir);
  const total = entries.length + archived.length + jsonHistory.ids().length;

  // Usage counters live in the usage snapshot, NOT in the entry files —
  // incrementUsage flushes to the snapshot and never rewrites the entry. Reading
  // only the entry files (as this function used to) dropped every counter.
  const snapshotPath = opts?.usageSnapshotPath === undefined
    ? resolveUsageSnapshotPath()
    : opts.usageSnapshotPath;
  const usageSnapshot: Record<string, UsageSnapshotRecord> =
    snapshotPath == null ? {} : readUsageSnapshotFile(snapshotPath);
  let usageMerged = 0;
  for (const entry of [...entries, ...archived]) {
    const rec = Object.prototype.hasOwnProperty.call(usageSnapshot, entry.id)
      ? usageSnapshot[entry.id]
      : undefined;
    if (rec) {
      mergeUsageRecord(entry as unknown as Record<string, unknown>, rec);
      usageMerged++;
    }
  }

  // Ensure DB directory exists
  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const sqliteStore = new SqliteStore(dbPath);
  let migrated = 0;
  let archivedMigrated = 0;
  const collisions: string[] = [];
  const activeIds = new Set(entries.map(e => e.id));
  const insertOnly = opts?.insertOnly === true;
  const inserted = new Set<string>();
  const migratedFiles: string[] = [];
  let skippedExisting = 0;
  const held = (id: string): boolean => insertOnly && (sqliteStore.get(id) !== null || sqliteStore.getArchived(id) !== null);

  try {
    let progress = 0;
    for (const entry of entries) {
      try {
        if (held(entry.id)) { skippedExisting++; continue; }
        // #682: a move between backends keeps each entry's contentRevision.
        sqliteStore.write(withLoaderSummary(entry), { createOnly: insertOnly, preserveRevision: true });
        inserted.add(entry.id);
        const file = sourceFiles.get(entry.id);
        if (file !== undefined) migratedFiles.push(file);
        migrated++;
      } catch (err) {
        errors.push({
          file: entry.id,
          error: err instanceof Error ? err.message : 'Write failed',
        });
      }
      opts?.onProgress?.(++progress, total);
    }

    // Archive parity: each archived entry, with its original archive metadata
    // (reason, source, archivedBy, archivedAt, restoreEligible), goes straight
    // into the archive table via insertArchived(), one transaction per id, so
    // no committed state (no crash point) holds an archive-only id as active
    // (#775). For an archive-only id it also drops any active row, as
    // archive() would. An id that is also active (a collision: active in the
    // JSON source, or under insertOnly already active in the DB) keeps its
    // active row. Under insertOnly (resume) no existing row is ever
    // overwritten or deleted: an archived copy already in the archive table
    // counts as skippedExisting; an empty archive slot is filled, the same as
    // a full import would (#775).
    for (const arc of archived) {
      try {
        if (insertOnly && sqliteStore.getArchived(arc.id) !== null) {
          skippedExisting++;
        } else {
          const collides = activeIds.has(arc.id) || (insertOnly && sqliteStore.get(arc.id) !== null);
          sqliteStore.insertArchived(arc, { dropActive: !collides });
          if (collides) collisions.push(arc.id);
          inserted.add(arc.id);
          archivedMigrated++;
        }
      } catch (err) {
        errors.push({
          file: arc.id,
          error: err instanceof Error ? err.message : 'Archive write failed',
        });
      }
      opts?.onProgress?.(++progress, total);
    }
    // #682 design §5.1: the high-water records move too (MAX), or a purged id
    // re-created after the move would reuse an old contentRevision.
    for (const r of listHighWater(jsonDir)) sqliteStore.raiseHighWater(r.id, r.revision);
    // Epic #668 S9: then each id's revision history (revisionMigration.ts). A rejected id is an error keyed by `file`, as above.
    copyRevisionHistory(jsonHistory, sqliteStore.revisionAccess(), (id, error) => errors.push({ file: id, error }), () => opts?.onProgress?.(++progress, total));
    copyCaptureStatesToSqlite(jsonCaptureStates(jsonDir), sqliteStore); // and the capture-state log (R11); a target with its own keeps it
  } finally {
    sqliteStore.close();
  }

  // With the SQLite backend, the `usage` table — not usage-snapshot.json — is
  // the authoritative counter store at runtime. Seed it from the same merged
  // records so counters are live immediately after migration, not just embedded
  // in the instructions rows.
  if (usageMerged > 0 || Object.keys(usageSnapshot).length > 0) {
    let usageStore: SqliteUsageStore | undefined;
    try {
      usageStore = new SqliteUsageStore(dbPath);
      const existing = usageStore.readAll();
      const merged: Record<string, UsageSnapshotRecord> = { ...existing };
      for (const entry of [...entries, ...archived]) {
        if (insertOnly && !inserted.has(entry.id)) continue;
        const hasUsage =
          entry.usageCount != null || entry.retrievedCount != null ||
          entry.appliedCount != null || entry.firstSeenTs != null || entry.lastUsedAt != null;
        if (!hasUsage) continue;
        const prev = Object.prototype.hasOwnProperty.call(merged, entry.id)
          ? merged[entry.id]
          : undefined;
        const rec: UsageSnapshotRecord = { ...(prev ?? {}) };
        mergeUsageRecord(rec as unknown as Record<string, unknown>, {
          usageCount: entry.usageCount,
          retrievedCount: entry.retrievedCount,
          appliedCount: entry.appliedCount,
          firstSeenTs: entry.firstSeenTs,
          lastUsedAt: entry.lastUsedAt,
          lastRetrievedAt: entry.lastRetrievedAt,
          lastAppliedAt: entry.lastAppliedAt,
        });
        // Carry signal metadata straight across — it has no monotonic ordering.
        const src = usageSnapshot[entry.id];
        mergeImpressionCount(rec, src);
        if (src?.lastAction) rec.lastAction = src.lastAction;
        if (src?.lastSignal) rec.lastSignal = src.lastSignal;
        if (src?.lastComment) rec.lastComment = src.lastComment;
        merged[entry.id] = rec;
      }
      usageStore.writeAll(merged);
    } catch (err) {
      errors.push({
        file: '<usage-table>',
        error: err instanceof Error ? err.message : 'Usage table seed failed',
      });
    } finally {
      try { usageStore?.close(); } catch { /* already closed */ }
    }
  }

  return {
    migrated, archivedMigrated, usageMerged, collisions, skipped, migratedFiles, errors,
    ...(insertOnly ? { skippedExisting } : {}),
  };
}

/**
 * Decide what migrateJsonToSqlite would write from `jsonDir`, reading only.
 *
 * The active set is decided by IndexLoader — the JSON runtime loader — file
 * by file, so SQLite serves exactly what the JSON backend served. The loader
 * runs with `noWrites`, so it never rewrites the source dir: no
 * schema-migration rewrite, no auto-split part files or `.archived` rename, no
 * `_manifest.json` or `_skipped.json`. It also runs with `ignoreMaxFiles`:
 * INDEX_SERVER_MAX_FILES is a JSON-runtime performance cap and SQLite has
 * none, so over-cap files migrate (#775). Stored content is the raw source
 * file the loader accepted, not its normalized in-memory copy, so the
 * migration stays lossless. Archive listing in the JSON runtime applies no
 * extra exclusions, so archived entries come from JsonFileStore.
 */
export function planJsonMigration(jsonDir: string): JsonMigrationPlan {
  const loadResult = new IndexLoader(jsonDir, undefined, { noWrites: true, ignoreMaxFiles: true, fileTrace: true }).load();
  const { entries, sourceFiles, skipped, errors } = selectLoaderAccepted(jsonDir, loadResult);
  const jsonStore = new JsonFileStore(jsonDir);
  try {
    return { entries, sourceFiles, archived: jsonStore.listArchived(), skipped, errors };
  } finally {
    jsonStore.close();
  }
}

// The loader's own transparency artifact. The loader scans it but it is never
// an entry, so it is not reported as skipped.
const LOADER_ARTIFACT_FILES = new Set(['_skipped.json']);

/** Parse one active-dir file as raw source, BOM stripped. */
function readRawFile(jsonDir: string, file: string): { parsed: unknown } | { error: string } {
  try {
    const raw = fs.readFileSync(path.join(jsonDir, file), 'utf-8').replace(/^\uFEFF/, '');
    return { parsed: JSON.parse(raw) as unknown };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unknown parse error' };
  }
}

/** The instruction ids a file holds: a bundle's entries, or a single entry's id. */
function idsIn(parsed: unknown): string[] {
  return (Array.isArray(parsed) ? parsed : [parsed])
    .map(x => (x && typeof x === 'object' ? (x as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === 'string');
}

/**
 * Pick the migrated content by IndexLoader's decision for each file it
 * scanned (its per-file trace): a file the loader accepted supplies its raw
 * source entry, stored under the id the loader accepted; a file it rejected
 * is skipped with the loader's own reason, and an accepted file a later one
 * superseded by id is skipped as `ignored:duplicate-id-superseded`.
 * No rejection rule is re-implemented here. A copy of them, matched by id,
 * once let a `__GOVERNANCE_SEED__` duplicate, which the loader denies, supply
 * a live id's content (#775). Unparseable files are errors.
 */
function selectLoaderAccepted(jsonDir: string, loadResult: IndexLoadResult): {
  entries: InstructionEntry[];
  sourceFiles: Map<string, string>;
  skipped: MigrationSkip[];
  errors: { file: string; error: string }[];
} {
  const decisions = loadResult.debug?.trace ?? [];
  const byId = new Map<string, InstructionEntry>();
  const sourceFiles = new Map<string, string>();
  const skipped: MigrationSkip[] = [];
  const errors: { file: string; error: string }[] = [];

  for (const d of decisions) {
    if (LOADER_ARTIFACT_FILES.has(d.file)) continue;
    const raw = readRawFile(jsonDir, d.file);
    if ('error' in raw) {
      errors.push({ file: d.file, error: raw.error });
      continue;
    }
    if (!d.accepted) {
      const ids = idsIn(raw.parsed);
      skipped.push({ file: d.file, reason: d.reason ?? 'ignored:rejected-by-index-loader', ...(ids.length ? { ids } : {}) });
      continue;
    }
    // Store the raw entry under the id the loader accepted it as, which its id
    // sanitization may have changed (`Mixed.Case` → `mixed-case`), so SQLite
    // serves the same id the JSON runtime does.
    if (!d.id) {
      errors.push({ file: d.file, error: 'IndexLoader accepted the file without reporting its id' });
      continue;
    }
    // Later accepted files win by id, matching the runtime's byId dedup. The
    // superseded file is reported, not silently dropped.
    const superseded = sourceFiles.get(d.id);
    if (superseded !== undefined) {
      skipped.push({ file: superseded, reason: 'ignored:duplicate-id-superseded', ids: [d.id] });
    }
    byId.set(d.id, { ...(raw.parsed as InstructionEntry), id: d.id });
    sourceFiles.set(d.id, d.file);
  }

  // Loader errors outside the scan (e.g. a missing directory).
  const scanned = new Set(decisions.map(d => d.file));
  for (const e of loadResult.errors) {
    if (!scanned.has(e.file)) skipped.push({ file: e.file, reason: e.error });
  }
  return { entries: Array.from(byId.values()), sourceFiles, skipped, errors };
}

/**
 * The JSON schema rejects null for optional fields (`rationale: must be
 * string`) and an empty changeLog (it wants at least one item), and the JSON
 * loader skips an entry that fails it. Unset is an absent key in JSON.
 *
 * Still needed (measured for the 1.50.0 release): SQLite reads now leave unset
 * columns out, so the null half is only a guard, but they still return
 * `changeLog: []` for an entry without one; without this filter every such
 * exported entry is skipped (migrationEngine.export.spec.ts, sparse entries).
 */
function withoutNulls<T extends object>(e: T): T {
  // An empty changeLog is the same: the schema wants at least one item, and the row codec reads a missing one as [].
  return Object.fromEntries(Object.entries(e).filter(([k, v]) => v !== null && !(k === 'changeLog' && Array.isArray(v) && v.length === 0))) as T;
}

/** Ids of entry files (`*.json`, not `_`/`.` prefixed) in `dir`, and of `.archive/*.json`. */
function jsonDirIds(dir: string): string[] {
  const ids: string[] = [];
  const scan = (d: string, all: boolean): void => {
    let names: string[] = [];
    try { names = fs.readdirSync(d); } catch { return; }
    for (const f of names) {
      if (!f.endsWith('.json') || (!all && (f.startsWith('_') || f.startsWith('.')))) continue;
      // Governance seed files (000-bootstrapper, ...) are never imported into
      // SQLite and never served, so they are not ids the export dropped.
      if (isGovernanceDeniedBasename(f)) continue;
      // Bootstrap gating state (bootstrap.confirmed.json, ...) is not an entry; the loader skips it too.
      if (CATALOG_STATE_FILES.includes(f)) continue;
      ids.push(f.slice(0, -'.json'.length));
    }
  };
  scan(dir, false);
  scan(path.join(dir, '.archive'), true);
  return ids;
}

/** Refuse an export target holding ids the export would not overwrite (S3). */
function assertNoStaleJsonIds(jsonDir: string, exportIds: Set<string>): void {
  const stale = [...new Set(jsonDirIds(jsonDir).filter(id => !exportIds.has(id)))].sort();
  if (!stale.length) return;
  const shown = stale.slice(0, 10).join(', ') + (stale.length > 10 ? ', …' : '');
  throw new Error(
    `Export refused: ${jsonDir} holds ${stale.length} id(s) that the export does not contain (${shown}). ` +
    `They were deleted or never existed in SQLite, and the JSON backend would serve them again. ` +
    `Nothing was written or deleted. Export into an empty directory, or move those files out first.`,
  );
}

/**
 * Write one archived entry straight to `<dir>/.archive/<id>.json`, under the
 * id's catalog lock, raising the high-water mark from a copy it replaces (as
 * JsonFileStore.archive does). The active slot is never touched.
 */
function writeArchivedJson(dir: string, arc: InstructionEntry): void {
  assertIdPathSegment(arc.id);
  const file = recordFile(dir, arc.id, 'archive');
  withCatalogLock(dir, arc.id, () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const prior = readPersisted(file, arc.id);
    if (prior) recordHighWater(dir, arc.id, revisionOf(prior));
    atomicWriteJson(file, { ...withoutNulls(arc), archivedAt: arc.archivedAt ?? new Date().toISOString(), restoreEligible: arc.restoreEligible ?? true });
  });
}

/**
 * Export all instructions from a SQLite database to JSON files.
 *
 * Each entry becomes a separate .json file named by ID.
 *
 * Archive parity (spec 006-archive-lifecycle B5): archived entries in the
 * `instructions_archive` table are exported into `<jsonDir>/.archive/<id>.json`.
 * Archived entries are NEVER reactivated by the migration.
 */
export function migrateSqliteToJson(
  dbPath: string,
  jsonDir: string,
  opts?: MigrationOptions,
): ExportResult {
  const sqliteStore = new SqliteStore(dbPath);
  let entries: InstructionEntry[];
  let archived: InstructionEntry[];
  try {
    entries = sqliteStore.load().entries;
    archived = sqliteStore.listArchived();
    // S3: a target holding ids SQLite no longer has (deleted since the import)
    // would serve them again. Refuse before writing anything; never delete them.
    assertNoStaleJsonIds(jsonDir, new Set([...entries, ...archived].map(e => e.id)));
  } catch (err) {
    sqliteStore.close();
    throw err;
  }
  if (!fs.existsSync(jsonDir)) {
    fs.mkdirSync(jsonDir, { recursive: true });
  }
  const sqliteHistory = sqliteStore.revisions();
  const total = entries.length + archived.length + sqliteHistory.ids().length;
  const errors: { id: string; error: string }[] = [];

  const jsonStore = new JsonFileStore(jsonDir);
  let exported = 0;
  let archivedExported = 0;

  try {
    let progress = 0;
    for (const entry of entries) {
      try {
        jsonStore.write(withoutNulls(entry), { preserveRevision: true }); // #682: keep contentRevision
        exported++;
      } catch (err) {
        errors.push({
          id: entry.id,
          error: err instanceof Error ? err.message : 'Write failed',
        });
      }
      opts?.onProgress?.(++progress, total);
    }

    // Archive parity: archived entries go straight into <jsonDir>/.archive/,
    // never through the active slot. #867 F001: routing them through write()
    // + archive() moved an active entry with the same id into the archive and
    // then overwrote it, so the active copy was lost while the counts said 2.
    const exportedActive = new Set(entries.map(e => e.id));
    for (const arc of archived) {
      try {
        // A target ACTIVE copy of an id the export holds only as archived is
        // displaced, as before (the store's archive() moves it out of the active
        // slot; the export's payload then replaces it). An id the export also
        // holds active is never touched here (F001).
        if (!exportedActive.has(arc.id) && fs.existsSync(recordFile(jsonDir, arc.id, 'active'))) jsonStore.archive(arc.id);
        writeArchivedJson(jsonDir, arc);
        archivedExported++;
      } catch (err) {
        errors.push({
          id: arc.id,
          error: err instanceof Error ? err.message : 'Archive export failed',
        });
      }
      opts?.onProgress?.(++progress, total);
    }
    // #682 design §5.1: the high-water records move too (MAX).
    for (const r of sqliteStore.listHighWater()) jsonStore.raiseHighWater(r.id, r.revision);
    // Epic #668 S9: then each id's revision history (revisionMigration.ts). A rejected id is an error keyed by `id`, as above.
    copyRevisionHistory(sqliteHistory, jsonStore.revisionAccess(), (id, error) => errors.push({ id, error }), () => opts?.onProgress?.(++progress, total));
    copyCaptureStatesToJson(sqliteCaptureStates(sqliteStore), jsonDir); // and the capture-state log (R11); a target with its own keeps it
  } finally {
    sqliteStore.close();
    jsonStore.close();
  }

  // The JSON backend reads counters from the usage snapshot, not from the entry
  // files, so exporting entries alone would leave usage invisible at runtime.
  // Merge onto any existing snapshot rather than clobbering it.
  const snapshotPath = opts?.usageSnapshotPath === undefined
    ? resolveUsageSnapshotPath()
    : opts.usageSnapshotPath;
  let usageExported = 0;
  if (snapshotPath != null) {
    const snapshot = readUsageSnapshotFile(snapshotPath);
    const touched = new Set<string>();
    // The SQLite `usage` table is authoritative for that backend and may hold
    // counters (and signal metadata) that never made it onto the instruction
    // rows, so fold it in before writing the JSON snapshot.
    let sqliteUsage: Record<string, UsageSnapshotRecord> = {};
    let usageStore: SqliteUsageStore | undefined;
    try {
      usageStore = new SqliteUsageStore(dbPath);
      sqliteUsage = usageStore.readAll();
    } catch (err) {
      // #867 F008: counters held only in the usage table would be missing from
      // the snapshot. Export the rest, but say so.
      sqliteUsage = {};
      errors.push({ id: '(usage)', error: `could not read the SQLite usage table, so counters held only there were not exported: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      try { usageStore?.close(); } catch { /* already closed */ }
    }
    for (const [id, rec] of Object.entries(sqliteUsage)) {
      const existing = Object.prototype.hasOwnProperty.call(snapshot, id) ? snapshot[id] : undefined;
      const target: UsageSnapshotRecord = { ...(existing ?? {}) };
      mergeUsageRecord(target as unknown as Record<string, unknown>, rec);
      mergeImpressionCount(target, rec);
      if (rec.lastAction) target.lastAction = rec.lastAction;
      if (rec.lastSignal) target.lastSignal = rec.lastSignal;
      if (rec.lastComment) target.lastComment = rec.lastComment;
      snapshot[id] = target;
      touched.add(id);
    }
    for (const entry of [...entries, ...archived]) {
      const hasUsage =
        entry.usageCount != null || entry.retrievedCount != null ||
        entry.appliedCount != null || entry.firstSeenTs != null || entry.lastUsedAt != null;
      if (!hasUsage) continue;
      const existing = Object.prototype.hasOwnProperty.call(snapshot, entry.id)
        ? snapshot[entry.id]
        : undefined;
      const rec: UsageSnapshotRecord = { ...(existing ?? {}) };
      mergeUsageRecord(rec as unknown as Record<string, unknown>, {
        usageCount: entry.usageCount,
        retrievedCount: entry.retrievedCount,
        appliedCount: entry.appliedCount,
        firstSeenTs: entry.firstSeenTs,
        lastUsedAt: entry.lastUsedAt,
        lastRetrievedAt: entry.lastRetrievedAt,
        lastAppliedAt: entry.lastAppliedAt,
      });
      snapshot[entry.id] = rec;
      touched.add(entry.id);
    }
    usageExported = touched.size;
    if (usageExported > 0) writeUsageSnapshotFile(snapshotPath, snapshot);
  }

  return { exported, archivedExported, usageExported, errors };
}

export interface EmbeddingMigrationResult {
  migrated: number;
  skipped: number;
  error?: string;
}

/**
 * Migrate embeddings from a JSON file to an IEmbeddingStore (e.g. SqliteEmbeddingStore).
 *
 * Reads the JSON embedding cache and saves it into the target store.
 * Idempotent: calling again with the same data overwrites safely.
 */
export function migrateJsonEmbeddingsToStore(
  jsonEmbeddingPath: string,
  targetStore: IEmbeddingStore,
): EmbeddingMigrationResult {
  try {
    const jsonStore = new JsonEmbeddingStore(jsonEmbeddingPath);
    const data = jsonStore.load();
    jsonStore.close();

    if (!data) {
      return { migrated: 0, skipped: 0, error: 'No embedding data in JSON file' };
    }

    const count = Object.keys(data.embeddings).length;
    if (count === 0) {
      return { migrated: 0, skipped: 0 };
    }

    targetStore.save(data);
    return { migrated: count, skipped: 0 };
  } catch (err) {
    return {
      migrated: 0,
      skipped: 0,
      error: err instanceof Error ? err.message : 'Migration failed',
    };
  }
}

/**
 * #791 F1: the semanticSummary the JSON loader serves for this entry (ClassificationService.normalize, which
 * derives one from the body when the file has none or an unusable one). Only that field changes: the migration
 * otherwise stores the raw file. Without it, an entry with no summary had none on sqlite and ranked differently.
 */
function withLoaderSummary(entry: InstructionEntry): InstructionEntry {
  let summary: string | undefined;
  try {
    summary = new ClassificationService().normalize(entry).semanticSummary;
  } catch (err) {
    // Keep the pre-F1 behaviour (store the raw file) rather than fail the entry's migration.
    log('WARN', `[migration] ${entry.id}: no loader-derived semanticSummary (${(err as Error).message}); migrated as stored`);
    return entry;
  }
  return summary && summary !== entry.semanticSummary ? { ...entry, semanticSummary: summary } : entry;
}
