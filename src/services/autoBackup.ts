/**
 * Automatic periodic backup of the instruction index.
 *
 * JSON backend: zips the .json files of the instructions directory.
 * SQLite backend (#686): a consistent single-file snapshot of index.db and of
 * embeddings.db (sqliteSnapshot.ts, `VACUUM INTO`) into one
 * `auto-backup-<stamp>/` directory. It used to raw-copy index.db, -wal and
 * -shm of the live DB, which is not a snapshot, and skipped embeddings.db.
 *
 * When INDEX_SERVER_BACKUPS_DIR is not set, the backups directory is derived
 * from the instructions directory (a `backups` sibling), so auto-backup targets
 * the right store without any backup-specific configuration. Old auto-backups
 * are pruned when their count exceeds the configured maximum, oldest first by
 * the time in their name (#765, backupNames.ts). embeddings.db is regenerable
 * and large, so its snapshots have their own, smaller retention (#760): only
 * the newest INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT backups keep one. A
 * restore never needs it: it restores index.db and schedules a re-embed.
 *
 * Exactly one process backs up per interval (#686): the timer claims the
 * interval's slot with an O_EXCL claim file in the backups directory (the
 * #723 claim pattern). Every server process runs this timer, so N clients used
 * to write N backups per interval. Never under INDEX_SERVER_MUTATION=0.
 *
 * Env vars (via runtimeConfig.mutation):
 *   INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS — timer interval (default 3600000 = 1h)
 *   INDEX_SERVER_AUTO_BACKUP_MAX_COUNT   — max retained auto-backups (default 10)
 *   INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT — of those, how many keep
 *     their embeddings.db snapshot (default 2)
 *   INDEX_SERVER_AUTO_BACKUP_ALLOW_IMPLICIT_DIR — opt out of the source/target
 *     mismatch guard (see getAutoBackupSourceMismatch)
 */
import fs from 'fs';
import path from 'path';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { isTruthy } from '../utils/envUtils';
import { createZipBackup } from './backupZip';
import { snapshotSqliteDb } from './storage/sqliteSnapshot';
import { quarantineInProgress } from './storage/sqliteQuarantine';
import { embeddingDbPath } from './storage/factory';
import { backupOrder, uniqueBackupPath } from './backupNames';
import { isCatalogReady } from './storage/catalogPreparation';

const AUTO_BACKUP_PREFIX = 'auto-backup-';
const SLOT_CLAIM_PREFIX = '.auto-backup-claim-';
const ALLOW_IMPLICIT_DIR_ENV = 'INDEX_SERVER_AUTO_BACKUP_ALLOW_IMPLICIT_DIR';
let _timer: ReturnType<typeof setInterval> | null = null;

function getInstructionsDir(): string {
  return getRuntimeConfig().index.baseDir;
}

function getBackupsDir(): string {
  return getRuntimeConfig().dashboard.admin.backupsDir;
}

function isEnvSet(name: string): boolean {
  return (process.env[name] ?? '').trim() !== '';
}

const log = (msg: string): void => { try { process.stderr.write(`[auto-backup] ${msg}\n`); } catch { /* ignore */ } };

/**
 * Detects the dangerous configuration where the backup *target* is explicitly
 * configured but the backup *source* is not.
 *
 * By default the target follows the source: when INDEX_SERVER_BACKUPS_DIR is unset,
 * `dashboard.admin.backupsDir` resolves to a `backups` sibling of `index.baseDir`, so
 * neither env var is needed for auto-backup to archive the right directory.
 *
 * The one case that cannot be inferred is an explicit INDEX_SERVER_BACKUPS_DIR with no
 * INDEX_SERVER_DIR: `index.baseDir` then silently falls back to `<cwd>/instructions`,
 * so the real backup store would receive archives of whatever instruction files happen
 * to ship next to the server binary — indistinguishable from real backups by name, and
 * destructive if restored.
 *
 * Returns a human-readable reason string when the mismatch is present, else null.
 */
export function getAutoBackupSourceMismatch(): string | null {
  if (isTruthy(process.env[ALLOW_IMPLICIT_DIR_ENV])) return null;
  if (isEnvSet('INDEX_SERVER_DIR')) return null;
  if (!isEnvSet('INDEX_SERVER_BACKUPS_DIR')) return null;
  return `INDEX_SERVER_DIR is not set, so the auto-backup source falls back to "${getInstructionsDir()}" `
    + `(derived from cwd), while INDEX_SERVER_BACKUPS_DIR explicitly targets "${getBackupsDir()}". `
    + `Refusing to write auto-backups of an unintended source directory. `
    + `Set INDEX_SERVER_DIR to the index being backed up, or set ${ALLOW_IMPLICIT_DIR_ENV}=1 to override.`;
}

/**
 * Snapshot the sqlite catalog DBs into `destDir`: index.db always, embeddings.db
 * when it exists. Only these exact paths are read, so #702's quarantine files
 * (`.corrupt-*`, `.post-close`, `.quarantine-lock`) are never copied, and an
 * embeddings.db whose quarantine is in progress (a live process holds its
 * `.quarantine-lock`) is skipped for this backup rather than snapshotted
 * mid-move. A lock a crashed quarantine left behind does not count (#729).
 */
export function snapshotSqliteCatalog(destDir: string): string[] {
  const indexDb = getRuntimeConfig().storage?.sqlitePath;
  if (!indexDb || !fs.existsSync(indexDb)) return [];
  fs.mkdirSync(destDir, { recursive: true });
  const written = [snapshotSqliteDb(indexDb, path.join(destDir, 'index.db')).path];
  const embDb = embeddingDbPath();
  if (embDb && fs.existsSync(embDb)) {
    if (quarantineInProgress(embDb)) log(`skipped ${embDb}: its quarantine is in progress`);
    else written.push(snapshotSqliteDb(embDb, path.join(destDir, 'embeddings.db')).path);
  }
  return written;
}

/**
 * Run a single auto-backup cycle. Returns the backup path (a zip, or a
 * directory of sqlite snapshots), or null if there is nothing to back up, the
 * source and target directories are mismatched, or mutation is disabled.
 */
export function runAutoBackupOnce(): string | null {
  if (getRuntimeConfig().mutation.enabled === false) {
    log('skipped: INDEX_SERVER_MUTATION=0 never writes backups');
    return null;
  }
  const mismatch = getAutoBackupSourceMismatch();
  if (mismatch) {
    log(`skipped: ${mismatch}`);
    return null;
  }

  const instrDir = getInstructionsDir();
  if (!fs.existsSync(instrDir)) return null;

  const backupsRoot = getBackupsDir();
  fs.mkdirSync(backupsRoot, { recursive: true });

  const zipPath = uniqueBackupPath(backupsRoot, AUTO_BACKUP_PREFIX, '.zip');

  // SQLite: consistent snapshots of the DB files, in a directory.
  if ((getRuntimeConfig().storage?.backend ?? 'json') === 'sqlite') {
    const backupDir = zipPath.replace(/\.zip$/, '');
    const written = snapshotSqliteCatalog(backupDir);
    if (written.length) {
      pruneOldBackups(backupsRoot);
      log(`created ${backupDir} (sqlite snapshot: ${written.map(f => path.basename(f)).join(', ')})`);
      return backupDir;
    }
  }

  // Default: backup JSON files into a zip, with the revision history (#668 S9, revisionBackup.ts)
  const files = fs.readdirSync(instrDir).filter(f => f.endsWith('.json'));
  if (files.length === 0) return null;

  const { zipPath: resultPath, fileCount } = createZipBackup(instrDir, zipPath, { history: true });

  // Prune old auto-backups beyond maxCount
  pruneOldBackups(backupsRoot);

  log(`created ${resultPath} (${fileCount} files from ${instrDir})`);
  return resultPath;
}

/**
 * Claim this interval's backup slot for this process. Every server runs the
 * timer; the first to create `.auto-backup-claim-<intervalMs>-<slot>` with
 * O_EXCL backs up, the rest skip. Slots are `floor(now / intervalMs)`, so they
 * line up across processes with the same interval, and a claim never needs
 * breaking: a crash mid-backup only loses that one slot.
 */
export function claimAutoBackupSlot(backupsRoot: string, intervalMs: number, now = Date.now()): boolean {
  const slot = Math.floor(now / intervalMs);
  fs.mkdirSync(backupsRoot, { recursive: true });
  try {
    fs.closeSync(fs.openSync(path.join(backupsRoot, `${SLOT_CLAIM_PREFIX}${intervalMs}-${slot}`), 'wx'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  // Older claims for this interval are history; keep the directory tidy.
  for (const f of fs.readdirSync(backupsRoot)) {
    const m = f.startsWith(`${SLOT_CLAIM_PREFIX}${intervalMs}-`) ? Number(f.slice(`${SLOT_CLAIM_PREFIX}${intervalMs}-`.length)) : NaN;
    if (Number.isFinite(m) && m < slot - 1) fs.rmSync(path.join(backupsRoot, f), { force: true });
  }
  return true;
}

/** One timer tick: back up only if this process wins the interval's slot. */
export function runScheduledAutoBackup(now = Date.now()): string | null {
  if (getRuntimeConfig().mutation.enabled === false) return null;
  // #867 round 3: never back up a catalog that is still being prepared (a half-imported DB, review N2).
  if (!isCatalogReady()) { log('skipped: the catalog is still being prepared; the next run backs it up'); return null; }
  const intervalMs = getRuntimeConfig().mutation.autoBackupIntervalMs;
  if (!claimAutoBackupSlot(getBackupsDir(), intervalMs, now)) return null;
  return runAutoBackupOnce();
}

/**
 * Oldest first: by the time and `-N` in the name (#765), never the raw name,
 * which put `-0200-1.zip` before `-0200.zip`. A name with no stamp sorts by
 * its mtime.
 */
function byAge(backupsRoot: string, names: string[]): string[] {
  const key = (d: string) => backupOrder(d, AUTO_BACKUP_PREFIX) ?? { at: fs.statSync(path.join(backupsRoot, d)).mtimeMs, n: 0 };
  return names.map(d => ({ d, k: key(d) })).sort((a, b) => a.k.at - b.k.at || a.k.n - b.k.n).map(e => e.d);
}

function pruneOldBackups(backupsRoot: string): void {
  const { autoBackupMaxCount: maxCount, autoBackupEmbeddingsMaxCount: embeddingsMaxCount } = getRuntimeConfig().mutation;
  try {
    const entries = byAge(backupsRoot, fs.readdirSync(backupsRoot)
      .filter(d => {
        if (!d.startsWith(AUTO_BACKUP_PREFIX)) return false;
        const full = path.join(backupsRoot, d);
        // Accept both zip files and legacy directories
        return d.endsWith('.zip') ? fs.statSync(full).isFile() : fs.statSync(full).isDirectory();
      }));
    while (entries.length > maxCount) {
      const oldest = entries.shift()!;
      const full = path.join(backupsRoot, oldest);
      if (oldest.endsWith('.zip')) {
        fs.unlinkSync(full);
      } else {
        fs.rmSync(full, { recursive: true, force: true });
      }
      log(`pruned old backup: ${oldest}`);
    }
    // #760: only the newest embeddingsMaxCount snapshots of embeddings.db are kept; index.db stays in every backup.
    let embeddingsKept = 0;
    for (const d of entries.reverse()) {
      const emb = path.join(backupsRoot, d, 'embeddings.db');
      if (!fs.existsSync(emb) || embeddingsKept++ < embeddingsMaxCount) continue;
      fs.rmSync(emb, { force: true });
      log(`pruned embeddings snapshot: ${d}/embeddings.db`);
    }
  } catch (e) { log(`pruning failed: ${e}`); }
}

/**
 * Start the periodic auto-backup timer. Returns the interval handle.
 * No-op if already running.
 */
export function startAutoBackup(): ReturnType<typeof setInterval> | null {
  if (_timer) return _timer;
  const cfg = getRuntimeConfig().mutation;
  if (cfg.enabled === false) {
    log('not started: INDEX_SERVER_MUTATION=0 never writes backups');
    return null;
  }
  if (!cfg.autoBackupEnabled) {
    log('disabled (INDEX_SERVER_AUTO_BACKUP=0)');
    return null;
  }
  const mismatch = getAutoBackupSourceMismatch();
  if (mismatch) {
    log(`not started: ${mismatch}`);
    return null;
  }
  const intervalMs = cfg.autoBackupIntervalMs;
  if (intervalMs <= 0) return null;
  _timer = setInterval(() => {
    try { runScheduledAutoBackup(); } catch (e) { log(`interval run failed: ${e}`); }
  }, intervalMs);
  // Unref so the timer doesn't keep the process alive
  if (_timer && typeof _timer.unref === 'function') _timer.unref();
  // Run first backup after a short delay (don't block caller)
  setTimeout(() => { try { runScheduledAutoBackup(); } catch (e) { log(`initial run failed: ${e}`); } }, 5000).unref();
  log(`started (interval=${intervalMs}ms, maxCount=${cfg.autoBackupMaxCount}, embeddingsMaxCount=${cfg.autoBackupEmbeddingsMaxCount}, source=${getInstructionsDir()}, target=${getBackupsDir()})`);
  return _timer;
}

/**
 * Stop the periodic auto-backup timer.
 */
export function stopAutoBackup(): void {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}
