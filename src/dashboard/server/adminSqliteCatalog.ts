/**
 * AdminPanel backup and restore under the sqlite backend (#759). Moved out of
 * AdminPanel.ts, which sits at its CQ-1 line cap.
 *
 * - Create Backup used to zip the JSON dir, which holds nothing under sqlite,
 *   while the manifest counted the DB's rows. It now adds consistent snapshots
 *   of index.db (and embeddings.db, as auto-backup) and counts the snapshot.
 * - Restore of a zip or directory carrying index.db goes through the shared
 *   sqlite restore primitive (storage/sqliteRestore.ts): staged, snapshot
 *   safety copy, high-water carried, new index_version, one publish. Under the
 *   JSON backend such a backup is refused, never silently restored as zero
 *   rows. Backups of JSON files keep the re-ingest path (reingestRestoredJson).
 */
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { readEntryBounded } from '../../services/backupZip';
import { DatabaseSync } from 'node:sqlite';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { snapshotSqliteCatalog } from '../../services/autoBackup';
import { restoreSqliteCatalog, CatalogBusyError } from '../../services/storage/sqliteRestore';
import { migrateJsonToSqlite, type MigrationSkip } from '../../services/storage/migrationEngine';
import { scheduleEmbeddingComputeAfterImport } from '../../services/embeddingTrigger';
import { uniqueBackupPath } from '../../services/backupNames';
import { logInfo, logWarn, logError } from '../../services/logger';

/** Restore's SQLite re-ingest. `skipped`: restored files not ingested, so kept on disk (#775). */
export type RestoreSqliteIngest = { migrated: number; errors: number; skipped: MigrationSkip[]; cleanedJson?: number };

const CATALOG_DB = 'index.db';

function countInstructions(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return Number((db.prepare('SELECT COUNT(*) AS n FROM instructions').get() as { n: number }).n); } finally { db.close(); }
}

/** Unreadable snapshots already logged by this process (OB-6: one WARN per path, not one per listing). */
const warnedSnapshots = new Set<string>();

/**
 * Describe a backup directory that has no manifest (#867). Under SQLite, auto-
 * and manual backups are directories holding an index.db snapshot: count its
 * entries and read their schema version, instead of counting *.json files (0).
 * A directory of JSON files is still counted by its files.
 * @param dir - The backup directory.
 * @param warnings - Receives a message when the snapshot cannot be read.
 * @returns The entry count and, when recorded, the schema version.
 */
export function describeBackupDir(dir: string, warnings: string[]): { instructionCount: number; schemaVersion?: string } {
  const dbPath = path.join(dir, CATALOG_DB);
  if (!fs.existsSync(dbPath)) return { instructionCount: fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.json')).length };
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const instructionCount = Number((db.prepare('SELECT COUNT(*) AS n FROM instructions').get() as { n: number }).n);
      // The entries' schema (instructions.schema_version), as a manifest records it;
      // metadata.schema_version is the database layout version and means something else.
      let schemaVersion: string | undefined;
      try {
        const rows = db.prepare('SELECT DISTINCT schema_version AS v FROM instructions').all() as Array<{ v: string | null }>;
        const vs = rows.map((r) => r.v).filter((v): v is string => !!v).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        schemaVersion = vs.length === 0 ? undefined : (vs.length === 1 ? vs[0] : `mixed(${vs.join(',')})`);
      } catch { schemaVersion = undefined; /* a snapshot without the column */ }
      return { instructionCount, schemaVersion };
    } finally { db.close(); }
  } catch (err) {
    const msg = `${CATALOG_DB} in backup '${path.basename(dir)}' could not be read: ${err instanceof Error ? err.message : String(err)}`;
    if (!warnedSnapshots.has(dbPath)) { warnedSnapshots.add(dbPath); logWarn(`[admin] ${msg}`); }
    warnings.push(msg);
    return { instructionCount: 0 };
  }
}

/**
 * Under the sqlite backend: snapshot the catalog DBs for a backup zip. Returns
 * the files to add, the row count of the index.db snapshot (what the zip
 * holds), and a cleanup for the temporary directory. Null under JSON.
 */
export function snapshotCatalogForBackup(zipPath: string): { files: string[]; instructionCount: number; cleanup: () => void } | null {
  if ((getRuntimeConfig().storage?.backend ?? 'json') !== 'sqlite') return null;
  const dir = `${zipPath}.snapshot`;
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const files = snapshotSqliteCatalog(dir);
    if (!files.length) { cleanup(); return null; }
    return { files, instructionCount: countInstructions(path.join(dir, CATALOG_DB)), cleanup };
  } catch (err) { cleanup(); throw err; }
}

/**
 * Whether a backup (a zip, or a directory: auto-, manual-, pre-restore-,
 * pre-reset-) carries a sqlite catalog DB. A directory used to fall through to
 * the panel's JSON-file copy, which restored 0 rows and reported success.
 */
export function backupCarriesCatalogDb(backupPath: string, isZip: boolean): boolean {
  return isZip ? new AdmZip(backupPath).getEntry(CATALOG_DB) !== null : fs.existsSync(path.join(backupPath, CATALOG_DB));
}

/** Restore a zip or directory carrying index.db through the shared sqlite restore primitive. */
export async function restoreCatalogDb(backupPath: string, isZip: boolean, safeId: string, backupRoot: string): Promise<{ success: boolean; message: string; restored: number }> {
  if ((getRuntimeConfig().storage?.backend ?? 'json') !== 'sqlite') {
    throw new Error(`backup ${safeId} holds a sqlite catalog (index.db), which the JSON backend cannot restore. Nothing was changed. Restore it with INDEX_SERVER_STORAGE_BACKEND=sqlite, or pick a backup of JSON files.`);
  }
  // A directory's index.db is read in place, as POST /sqlite/restore does: the primitive stages a snapshot of it.
  const extracted = isZip ? path.join(backupRoot, `${safeId}.restore-source.db`) : null;
  const source = extracted ?? path.join(backupPath, CATALOG_DB);
  try {
    if (extracted) {
      // #867: bounded, like every other entry a restore reads (backupZip.ts): a crafted entry cannot inflate past its limit.
      const entry = new AdmZip(backupPath).getEntry(CATALOG_DB);
      if (!entry) throw new Error(`backup ${safeId} has no ${CATALOG_DB}`);
      fs.writeFileSync(extracted, readEntryBounded(entry));
    }
    const restored = countInstructions(source);
    const result = await restoreSqliteCatalog({
      livePath: getRuntimeConfig().storage?.sqlitePath ?? path.join(process.cwd(), 'data', 'index.db'),
      sourcePath: source,
      safetyPath: path.join(uniqueBackupPath(backupRoot, 'pre-restore-'), CATALOG_DB), // #765: never over an earlier safety copy
      stagingDir: backupRoot,
      auditAction: 'sqlite/restore',
      auditIds: [safeId],
    });
    logInfo('[admin] backup restored', { backupId: safeId, restored, source: isZip ? 'zip' : 'dir', backend: 'sqlite', catalogDb: true, preRestoreSnapshot: result.preRestoreSnapshot, idsCarried: result.idsCarried });
    try { scheduleEmbeddingComputeAfterImport(`restore:${safeId}`); } catch { /* never block restore */ }
    return { success: true, message: `Backup ${safeId} restored`, restored };
  } catch (err) {
    // R7: the refusal's own message, unprefixed; the primitive already audited sqlite/restore_failed.
    if (err instanceof CatalogBusyError) return { success: false, message: err.message, restored: 0 };
    throw err;
  } finally {
    if (extracted) fs.rmSync(extracted, { force: true });
  }
}

/**
 * After a restore wrote JSON files to instructionsDir under the sqlite backend,
 * ingest them into the DB, the source of truth (RCA 2026-05-01: 702-file zip
 * restored, Overview kept showing 2 seed-bootstrap entries).
 */
export function reingestRestoredJson(instructionsDir: string, safeId: string): RestoreSqliteIngest | undefined {
  let sqliteIngest: RestoreSqliteIngest | undefined;
  try {
    const dbPath = getRuntimeConfig().storage?.sqlitePath
      ?? path.join(process.cwd(), 'data', 'index.db');
    const mr = migrateJsonToSqlite(instructionsDir, dbPath);
    sqliteIngest = { migrated: mr.migrated, errors: mr.errors.length, skipped: mr.skipped };
    // RCA 2026-05-08: in sqlite mode the .db is the source of truth, so
    // the per-instruction JSON files extracted from the zip are dead
    // weight after a clean ingest. Leaving them on disk caused the
    // ensureLoaded() auto-migration latch to detect jsonFiles >
    // result.entries forever and bloated `instructions/` to 700+ files.
    // Only clean up when ingest had zero errors — preserve files for
    // operator triage when something failed. #775: delete only files whose
    // content is now in the DB; skipped files stay on disk (else lost).
    if (mr.errors.length === 0) {
      let cleaned = 0;
      try {
        for (const f of mr.migratedFiles) {
          try { fs.unlinkSync(path.join(instructionsDir, f)); cleaned++; }
          catch (unlinkErr) {
            logWarn('[admin] post-restore sqlite cleanup unlink failed', {
              backupId: safeId, file: f,
              error: unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr),
            });
          }
        }
        sqliteIngest.cleanedJson = cleaned;
        logInfo('[admin] post-restore sqlite cleanup', { backupId: safeId, cleanedJson: cleaned });
      } catch (cleanupErr) {
        logWarn('[admin] post-restore sqlite cleanup scan failed', {
          backupId: safeId,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      }
    }
    logInfo('[admin] post-restore sqlite re-ingest', { backupId: safeId, ...sqliteIngest });
  } catch (err) {
    logError('[admin] post-restore sqlite re-ingest failed', {
      backupId: safeId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return sqliteIngest;
}

/**
 * Files the index loader skips by design (#867): support files such as
 * _manifest.json and _skipped.json, the bootstrap denylist and templates. Their
 * reason keys start with "ignored:" (indexLoader.ts). The Overview counts them
 * as neither Files nor Skipped, so a clean catalog shows Skipped 0.
 * @param reasons - loadSummary.reasons, when the loader reported them.
 * @returns How many scanned files were ignored by design.
 */
export function ignoredByDesign(reasons: Record<string, number> | undefined): number {
  return Object.entries(reasons ?? {}).reduce((n, [k, v]) => (k.startsWith('ignored:') ? n + (Number(v) || 0) : n), 0);
}
