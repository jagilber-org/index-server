/**
 * One-time snapshot of a catalog before this version first changes it (#867 R1).
 *
 * 1.50.0 changes an older catalog on its first start, before any tool call:
 *  - JSON: the loader rewrites every record with `contentRevision` and
 *    schemaVersion 10. 1.42.4 then skips every record it reads (measured:
 *    `accepted 0, skipped 4 {schema:4}`), so a JSON catalog cannot be rolled
 *    back by reinstalling the old version.
 *  - SQLite: opening `index.db` upgrades its schema (1.42.4 writes 3; this
 *    version 5).
 *  - SQLite backend over a JSON catalog: the one-time import (#683).
 * The snapshot is the first step of catalog preparation (catalogPreparation.ts),
 * before seeding, the loader or any store touches the catalog.
 *
 * What it holds, under `<backups>/pre-upgrade-<version>-<stamp>-<source>/`:
 * the records and `.archive/` exactly as they were (so the folder is itself a
 * catalog the older version reads), `data/usage-snapshot.json`, a `VACUUM
 * INTO` copy of an older `index.db`, `manifest.json` and `RESTORE.txt`.
 * Written to `.partial` and renamed; auto-backup rotation never prunes it.
 *
 * Round 3 (#867), the design:
 *  - **One process prepares a catalog at a time.** The caller holds the
 *    catalog's preparation lock (preparationLock.ts), which the operating
 *    system releases when the holder dies. There are no claim files, owner
 *    pids, wait limits or expiry rules any more: a process that cannot take
 *    the lock does not change the catalog at all; it waits and refuses
 *    writes (review N1). A dead holder never delays anyone (B1, L4).
 *  - **One snapshot per older state** (round 4, review R3-2). A snapshot is
 *    taken whenever an older catalog is about to be upgraded and no snapshot
 *    of that exact state exists: each snapshot's manifest records a
 *    fingerprint of the state it holds (the record files' contents, the
 *    database's bytes). A rollback to 1.42.4 followed by work there and a
 *    second upgrade gets a second snapshot; the same state again gets none.
 *    Earlier snapshots are kept, each with its own RESTORE.txt. An upgrade
 *    that stopped half way is covered by the snapshot it began from (the
 *    upgrade-begun mark beside the catalog), never by a copy of its half-
 *    upgraded records. "Needs upgrade" looks only at files the loader
 *    rewrites (review B1, S2). That the whole preparation finished is
 *    recorded beside the catalog (preparedMarkerPath).
 *  - **Names cannot collide.** Folder and marker carry a 12-hex hash of the
 *    source; the folder also carries a seconds stamp (F6). Any `.partial`
 *    folder of the same source is removed before a new copy (S4).
 *  - **A torn copy is never kept.** If a record that needed the upgrade was
 *    rewritten while it was copied (a process that does not share the lock,
 *    for example one configured with another backups folder), the snapshot is
 *    dropped, not renamed into place.
 *
 * A failure to WRITE the snapshot (a full disk, a folder that is not
 * writable) stops the upgrade (round 4, review R3-3): the preparation fails
 * with a retryable error that names the backups folder, the reason, and the
 * two ways forward (fix the folder, or set
 * INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1 to upgrade without a way back).
 * Nothing is changed until one of them is taken. Another process holding the
 * lock is never such a failure: that process is preparing the catalog.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import { snapshotSqliteDb } from './sqliteSnapshot';
import { SCHEMA_VERSION as SQLITE_SCHEMA_VERSION } from './sqliteSchema';
import { SCHEMA_VERSION as RECORD_SCHEMA_VERSION } from '../../versioning/schemaVersion';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { resolveUsageSnapshotPath } from './usageSnapshotFile';
import { findPackageVersion } from '../../utils/version';
import { isGovernanceDeniedBasename } from '../governanceDenylist';
import { log } from '../logger';

export const PRE_UPGRADE_PREFIX = 'pre-upgrade-';
const ARCHIVE = '.archive';
const MIGRATED_AT_KEY = 'migrated_at'; // jsonImportOnce.ts; not imported, to keep this module free of the store graph

export interface PreUpgradeInputs {
  instructionsDir: string;
  backend: 'json' | 'sqlite';
  sqlitePath: string;
  backupsDir: string;
  usageSnapshotPath: string;
  mutationEnabled: boolean;
  toVersion: string;
  /** INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT: upgrade an older catalog even when no snapshot can be written (R3-3). */
  upgradeWithoutSnapshot?: boolean;
  /** The preparation lock the caller holds (device and inode), checked before each change (preparationLock.ts). */
  lockIdentity?: { dev: string; ino: string };
}

export interface PreUpgradeOutcome {
  /** The snapshot directory, when one was taken by this call. */
  path: string | null;
  /** Why a snapshot was needed (empty: nothing needs an upgrade, or it was decided on an earlier start). */
  reasons: string[];
  /** Why none was taken although one was needed (a real failure to write it). */
  error?: string;
  /** A snapshot taken earlier that already holds this exact state (or the state this half-done upgrade began from). */
  existing?: string;
  /** The catalog could not even be read to decide (not a failure to write the snapshot). */
  inspectFailed?: boolean;
}

/**
 * An older catalog needs an upgrade and no snapshot of it can be written
 * (R3-3): the upgrade does not happen. Retryable; the message names the
 * backups folder, the reason, and the two ways forward.
 */
export class SnapshotUnwritableError extends Error {
  readonly code = 'snapshot_unwritable';
  constructor(readonly folder: string, readonly reason: string, reasons: string[]) {
    super(`This catalog needs an upgrade (${reasons.join('; ')}), and no snapshot of it could be written to ${folder} (${reason}). Nothing was changed. To go on, either fix that folder (free space, permissions, or point INDEX_SERVER_BACKUPS_DIR at a writable folder), or set INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1 to upgrade without a way back to the older version. The setting goes in the "env" of this server's entry in the MCP client configuration (or the server's environment) and takes effect only after the MCP client or the server is restarted`);
    this.name = 'SnapshotUnwritableError';
  }
}

/** What the backups-folder marker records: the snapshot decision. */
export interface PreUpgradeMarker {
  source?: string;
  toVersion?: string;
  at?: string;
  snapshot: string | null;
  error?: string;
}

/** Record files (top level, not `_*`) in a catalog dir. */
function recordFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isFile() && d.name.endsWith('.json') && !d.name.startsWith('_'))
      .map(d => d.name);
  } catch { return []; }
}

/**
 * Whether the loader will rewrite this file on first load: an instruction
 * record (string id, title and body, as the loader's looksLikeInstruction),
 * not governance-denylisted, without `contentRevision` or at an older schema.
 * Bootstrap files, seeds and config files are never rewritten, so they never
 * count (they kept the old check true forever: review B1, S2).
 */
export function recordNeedsUpgrade(file: string): boolean {
  if (isGovernanceDeniedBasename(path.basename(file))) return false;
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const r = v as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.title !== 'string' || typeof r.body !== 'string') return false;
    return r.contentRevision === undefined || String(r.schemaVersion ?? '') !== RECORD_SCHEMA_VERSION;
  } catch { return false; }
}

/** Whether any record file in `dir` (top level or `.archive/`) still needs the loader's upgrade. */
export function jsonCatalogNeedsUpgrade(dir: string): boolean {
  return recordFiles(dir).some(f => recordNeedsUpgrade(path.join(dir, f)));
}

/** The DB's stamped schema and import marker, or null when there is no DB. */
export function sqliteState(dbPath: string): { schema: number | null; migrated: boolean; pending: boolean; rows: number } | null {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 } as Record<string, unknown>);
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name));
    const meta = (key: string): string | undefined => tables.has('metadata')
      ? (db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value?: string } | undefined)?.value
      : undefined;
    const schema = meta('schema_version');
    let rows = 0;
    for (const t of ['instructions', 'instructions_archive']) {
      if (tables.has(t)) rows += (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    }
    const marker = meta(MIGRATED_AT_KEY);
    const pending = marker !== undefined && marker.startsWith('pending:');
    return { schema: schema === undefined ? null : Number(schema), migrated: marker !== undefined && !pending, pending, rows };
  } finally { db.close(); }
}

/** What would change on this start, so needs a snapshot first; `upgrading`: the record files to keep untorn. */
export function preUpgradeReasons(i: PreUpgradeInputs): { reasons: string[]; json: boolean; sqlite: boolean; upgrading: string[] } {
  const reasons: string[] = [];
  let json = false, sqlite = false, upgrading: string[] = [];
  if (i.backend === 'json') {
    // Stops at the first record that needs it: parsing every file doubled the snapshot's cost on large catalogs (S7).
    const files = recordFiles(i.instructionsDir);
    if (files.some(f => recordNeedsUpgrade(path.join(i.instructionsDir, f)))) {
      json = true;
      // Records only: bootstrap state files and denylisted seeds are rewritten by every start, even
      // while another process prepares (bootstrap auto-confirm), and the loader never upgrades them.
      upgrading = files.filter(f => !f.startsWith('bootstrap.') && !isGovernanceDeniedBasename(f));
      reasons.push(`JSON records will be rewritten with contentRevision (schema ${RECORD_SCHEMA_VERSION})`);
    }
  } else {
    const st = sqliteState(i.sqlitePath);
    if (st && st.rows > 0 && (st.schema === null || st.schema < Number(SQLITE_SCHEMA_VERSION))) {
      sqlite = true;
      reasons.push(`index.db schema ${st.schema ?? '(unstamped)'} will be upgraded to ${SQLITE_SCHEMA_VERSION}`);
    }
    // The import runs only into an empty or interrupted DB (jsonImportOnce.ts); a DB with rows and no marker is adopted.
    if ((!st || (!st.migrated && (st.rows === 0 || st.pending))) && recordFiles(i.instructionsDir).some(f => looksLikeRecord(path.join(i.instructionsDir, f)))) {
      json = true;
      reasons.push('the JSON catalog will be imported into SQLite');
    }
  }
  return { reasons, json, sqlite, upgrading };
}

/** Whether the JSON folder holds any instruction record (top level), seeds included. */
export function jsonFolderHasRecords(dir: string): boolean {
  return recordFiles(dir).some(f => looksLikeRecord(path.join(dir, f)));
}

function looksLikeRecord(file: string): boolean {
  if (isGovernanceDeniedBasename(path.basename(file))) return false;
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    return !!r && typeof r.id === 'string' && typeof r.body === 'string';
  } catch { return false; }
}

const sourceKey = (i: PreUpgradeInputs): string => JSON.stringify({ dir: path.resolve(i.instructionsDir), db: i.backend === 'sqlite' ? path.resolve(i.sqlitePath) : null });
/** 12 hex characters of the source: in every name, so two catalogs sharing a backups folder never collide (F6). */
export const preUpgradeSourceId = (i: PreUpgradeInputs): string => createHash('sha256').update(sourceKey(i)).digest('hex').slice(0, 12);

/** The marker that records the decision for one source, once. */
export function preUpgradeMarkerPath(i: PreUpgradeInputs): string {
  return path.join(i.backupsDir, `${PRE_UPGRADE_PREFIX}${preUpgradeSourceId(i)}.done`);
}

/**
 * Where the catalog's preparation state lives: beside what the catalog IS, so
 * every process using the catalog finds it whatever its backups folder, and a
 * backups folder that cannot be written never blocks the catalog. SQLite:
 * beside the database. JSON: in the catalog folder, as dot files that no
 * loader, import, snapshot or drift check reads (they read only *.json).
 */
function preparationBase(i: PreUpgradeInputs): string {
  return i.backend === 'sqlite' ? `${path.resolve(i.sqlitePath)}.` : path.join(path.resolve(i.instructionsDir), '.index-server-');
}

/** The catalog's preparation lock file (preparationLock.ts). */
export function preparationLockPath(i: PreUpgradeInputs): string {
  return `${preparationBase(i)}prepare.lock`;
}

/** Where the lock holder reports its progress for other processes ("N of M"). */
export function preparationProgressPath(i: PreUpgradeInputs): string {
  return `${preparationBase(i)}prepare-progress`;
}

/** The mark that the whole preparation finished (catalogPreparationSteps.ts). */
export function preparedMarkerPath(i: PreUpgradeInputs): string {
  return `${preparationBase(i)}prepared`;
}

/** The mark that an upgrade began from a snapshot and has not finished (R3-2): its snapshot covers it. */
export function upgradeBegunPath(i: PreUpgradeInputs): string {
  return `${preparationBase(i)}upgrading`;
}

/** Record that the upgrade of this catalog begins now, from `snapshot` (the caller holds the lock). */
export function markUpgradeBegun(i: PreUpgradeInputs, snapshot: string): void {
  const file = upgradeBegunPath(i);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify({ snapshot, at: new Date().toISOString() }) + '\n');
  fs.renameSync(`${file}.${process.pid}.tmp`, file);
}

function readUpgradeBegun(i: PreUpgradeInputs): { snapshot?: string } | null {
  try { return JSON.parse(fs.readFileSync(upgradeBegunPath(i), 'utf8')) as { snapshot?: string }; } catch { return null; }
}

export interface PreparedMarker { at: string; version: string; snapshot: string | null; snapshotError?: string }

/** The prepared mark, or null. */
export function readPreparedMarker(i: PreUpgradeInputs): PreparedMarker | null {
  try { return JSON.parse(fs.readFileSync(preparedMarkerPath(i), 'utf8')) as PreparedMarker; } catch { return null; }
}

/** The marker, or null when this source was never decided. */
export function readPreUpgradeMarker(i: PreUpgradeInputs): PreUpgradeMarker | null {
  try { return JSON.parse(fs.readFileSync(preUpgradeMarkerPath(i), 'utf8')) as PreUpgradeMarker; } catch { return null; }
}

function writeMarker(i: PreUpgradeInputs, m: PreUpgradeMarker): void {
  fs.mkdirSync(i.backupsDir, { recursive: true });
  const file = preUpgradeMarkerPath(i);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/**
 * Record that the whole preparation of this catalog finished (the caller holds
 * the lock). Written beside the catalog (preparedMarkerPath); a snapshot error
 * is also recorded in the backups-folder marker when that folder can be written.
 * @throws When the mark cannot be written: the preparation is then not done.
 */
export function markCatalogPrepared(i: PreUpgradeInputs, now: Date = new Date(), snapshot: { path: string | null; error?: string } = { path: null }): void {
  if (snapshot.error && !readPreUpgradeMarker(i)) {
    try { writeMarker(i, { source: sourceKey(i), toVersion: i.toVersion, at: now.toISOString(), snapshot: null, error: snapshot.error }); } catch { /* the backups folder is the problem; the mark below still records it */ }
  }
  const file = preparedMarkerPath(i);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const body: PreparedMarker = { at: now.toISOString(), version: i.toVersion, snapshot: snapshot.path, ...(snapshot.error ? { snapshotError: snapshot.error } : {}) };
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n');
  fs.renameSync(tmp, file);
  try { fs.rmSync(upgradeBegunPath(i), { force: true }); } catch { /* a stale mark only makes the next upgrade reuse a snapshot that still exists */ }
}

function copyRecords(from: string, to: string, onCopied?: (done: number) => void): number {
  let n = 0;
  for (const f of recordFiles(from)) { fs.copyFileSync(path.join(from, f), path.join(to, f)); if (++n % 250 === 0) onCopied?.(n); }
  const arch = path.join(from, ARCHIVE);
  if (fs.existsSync(arch)) {
    fs.mkdirSync(path.join(to, ARCHIVE), { recursive: true });
    for (const f of recordFiles(arch)) { fs.copyFileSync(path.join(arch, f), path.join(to, ARCHIVE, f)); n++; }
  }
  return n;
}

function restoreText(i: PreUpgradeInputs, name: string, now: Date, hasJson: boolean, hasDb: boolean, hasUsage: boolean): string {
  const lines = [
    `Snapshot taken by index-server ${i.toVersion} before it upgraded this catalog. It holds the catalog as it was at ${now.toISOString()}.`,
    `A new snapshot is taken each time an older catalog is upgraded again (for example after going back and working in the older version). If there are several ${PRE_UPGRADE_PREFIX}* folders for this catalog in ${i.backupsDir}, the newest one holds the latest state; this file restores the state in ${name}.`,
    'To go back to the version you ran before:',
    '1. Stop every index-server process that uses this catalog.',
  ];
  let n = 2;
  if (hasJson) {
    lines.push(`${n++}. Move the instructions folder aside: ${i.instructionsDir}`);
    lines.push(`${n++}. Create it again and copy into it every *.json file except manifest.json, and the .archive folder, from ${name}.`);
  }
  if (hasUsage) lines.push(`${n++}. Copy data/usage-snapshot.json from ${name} to ${i.usageSnapshotPath} (the working directory the older version starts in, plus data/usage-snapshot.json, unless INDEX_SERVER_USAGE_SNAPSHOT_PATH is set).`);
  if (hasDb) lines.push(`${n++}. SQLite: delete ${i.sqlitePath} and its -wal and -shm files, then copy index.db from ${name} to ${i.sqlitePath}.`);
  if (hasJson && i.backend === 'sqlite') lines.push(`${n++}. SQLite backend: also delete ${i.sqlitePath} and its -wal and -shm files (they hold the imported copy), or set INDEX_SERVER_STORAGE_BACKEND=json for the older version.`);
  lines.push(`${n}. Install and start the older version (for example @jagilber-org/index-server@1.42.4).`);
  lines.push('Changes made while running this version are not in this snapshot.');
  return lines.join('\n') + '\n';
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15); // YYYYMMDD-HHMMSS
}

/** Remove `.partial` folders of this source left by a process that was killed mid-copy (S4). Only the lock holder calls this. */
function removeStalePartials(i: PreUpgradeInputs): void {
  const id = preUpgradeSourceId(i);
  let names: string[] = [];
  try { names = fs.readdirSync(i.backupsDir); } catch { return; }
  for (const n of names) {
    if (n.startsWith(PRE_UPGRADE_PREFIX) && n.endsWith(`-${id}.partial`)) {
      try { fs.rmSync(path.join(i.backupsDir, n), { recursive: true, force: true }); } catch (err) {
        log('WARN', `[storage] could not remove the unfinished snapshot ${n}: ${err instanceof Error ? err.message : String(err)}; the next preparation retries`);
      }
    }
  }
}

/** sha256 of a file's bytes, streamed in chunks (a database can be large). */
function hashFile(h: ReturnType<typeof createHash>, file: string): void {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
}

/**
 * A fingerprint of the older state that is about to be upgraded (R3-2): the
 * contents of the record files that will change (and `.archive/`), and the
 * database's bytes (with its WAL) when its schema will be upgraded.
 * Contents, not times: files copied back from a snapshot have new times.
 * @param dbFile - The database file to hash in place of the live one (a snapshot's copy).
 */
function stateFingerprint(i: PreUpgradeInputs, plan: ReturnType<typeof preUpgradeReasons>, dbFile?: string): string {
  const h = createHash('sha256');
  if (plan.json) {
    const arch = path.join(i.instructionsDir, ARCHIVE);
    const files = [...plan.upgrading.map(f => [f, path.join(i.instructionsDir, f)] as const), ...recordFiles(arch).map(f => [`${ARCHIVE}/${f}`, path.join(arch, f)] as const)]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [name, full] of files) { h.update(`\0${name}\0`); try { hashFile(h, full); } catch { h.update('(unreadable)'); } }
  }
  if (plan.sqlite) {
    h.update('\0index.db\0');
    hashFile(h, dbFile ?? i.sqlitePath);
    const wal = `${dbFile ?? i.sqlitePath}-wal`;
    if (!dbFile && fs.existsSync(wal) && fs.statSync(wal).size > 0) { h.update('\0wal\0'); hashFile(h, wal); }
  }
  return h.digest('hex');
}

/** The snapshot of this source whose manifest records `fingerprint`, if one exists. */
function snapshotHolding(i: PreUpgradeInputs, fingerprint: string): string | null {
  const id = preUpgradeSourceId(i);
  let names: string[] = [];
  try { names = fs.readdirSync(i.backupsDir); } catch { return null; }
  for (const n of names.sort().reverse()) {
    if (!n.startsWith(PRE_UPGRADE_PREFIX) || !n.endsWith(`-${id}`)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(i.backupsDir, n, 'manifest.json'), 'utf8')) as { fingerprints?: string[] };
      if (m.fingerprints?.includes(fingerprint)) return path.join(i.backupsDir, n);
    } catch { /* not a finished snapshot */ }
  }
  return null;
}

/**
 * Take the snapshot if this start would change an older catalog and no
 * snapshot of that exact state exists (see file comment). The caller holds the
 * catalog's preparation lock. Never throws: a failure to write it is returned
 * as `error` (the caller decides whether the upgrade may go on).
 * @param onCopied - Progress: files copied so far, and the total.
 */
export function takePreUpgradeSnapshot(i: PreUpgradeInputs, now: Date = new Date(), onCopied?: (done: number, total: number) => void): PreUpgradeOutcome {
  if (!i.mutationEnabled) return { path: null, reasons: [] }; // #705: a read-only server changes nothing
  let plan: ReturnType<typeof preUpgradeReasons>;
  try { plan = preUpgradeReasons(i); } catch (err) {
    return { path: null, reasons: ['could not inspect the catalog'], error: err instanceof Error ? err.message : String(err), inspectFailed: true };
  }
  if (!plan.reasons.length) return { path: null, reasons: [] };
  // An upgrade that began from a snapshot and stopped: the catalog is part-upgraded now, and that snapshot holds the state before it.
  const begun = readUpgradeBegun(i)?.snapshot;
  if (begun && fs.existsSync(begun)) return { path: null, reasons: plan.reasons, existing: begun };
  let fingerprint: string;
  try { fingerprint = stateFingerprint(i, plan); } catch (err) {
    return { path: null, reasons: plan.reasons, error: `could not read the catalog to snapshot it: ${err instanceof Error ? err.message : String(err)}` };
  }
  const existing = snapshotHolding(i, fingerprint);
  if (existing) return { path: null, reasons: plan.reasons, existing };
  let final = path.join(i.backupsDir, `${PRE_UPGRADE_PREFIX}${i.toVersion}-${stamp(now)}-${preUpgradeSourceId(i)}`);
  for (let n = 2; fs.existsSync(final); n++) final = path.join(i.backupsDir, `${PRE_UPGRADE_PREFIX}${i.toVersion}-${stamp(now)}.${n}-${preUpgradeSourceId(i)}`);
  const partial = `${final}.partial`;
  try { fs.mkdirSync(i.backupsDir, { recursive: true }); } catch (err) {
    return { path: null, reasons: plan.reasons, error: `cannot create the backups folder ${i.backupsDir}: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    removeStalePartials(i);
    if (plan.upgrading.length >= 1000) log('INFO', `[storage] Taking the pre-upgrade snapshot of ${plan.upgrading.length} record files into ${final}; tool calls wait until it finishes.`);
    fs.mkdirSync(partial, { recursive: true });
    let records = 0, hasUsage = false;
    if (plan.json) {
      // A torn copy is never kept: every record file must be unchanged (size and mtime) across the copy.
      const statOf = (f: string): string => { try { const s = fs.statSync(path.join(i.instructionsDir, f)); return `${s.size}:${s.mtimeMs}`; } catch { return 'gone'; } };
      const before = new Map(plan.upgrading.map(f => [f, statOf(f)] as const));
      onCopied?.(0, plan.upgrading.length);
      records = copyRecords(i.instructionsDir, partial, done => onCopied?.(done, Math.max(done, plan.upgrading.length)));
      onCopied?.(records, records);
      const torn = plan.upgrading.filter(f => statOf(f) !== before.get(f));
      if (torn.length) throw new Error(`${torn.length} record(s) were rewritten while the snapshot was taken (e.g. ${torn.slice(0, 3).join(', ')}); a process that does not share this catalog's preparation lock upgraded the catalog`);
      if (i.usageSnapshotPath && fs.existsSync(i.usageSnapshotPath)) {
        fs.mkdirSync(path.join(partial, 'data'), { recursive: true });
        fs.copyFileSync(i.usageSnapshotPath, path.join(partial, 'data', 'usage-snapshot.json'));
        hasUsage = true;
      }
    }
    if (plan.sqlite) snapshotSqliteDb(i.sqlitePath, path.join(partial, 'index.db'));
    // The live state, and the state of this copy: a rollback copies the snapshot's index.db back byte for byte.
    const fingerprints = [...new Set([fingerprint, ...(plan.sqlite ? [stateFingerprint(i, plan, path.join(partial, 'index.db'))] : [])])];
    fs.writeFileSync(path.join(partial, 'RESTORE.txt'), restoreText(i, final, now, plan.json, plan.sqlite, hasUsage));
    fs.writeFileSync(path.join(partial, 'manifest.json'), JSON.stringify({
      type: 'pre-upgrade', createdAt: now.toISOString(), toVersion: i.toVersion, source: sourceKey(i),
      reasons: plan.reasons, instructionCount: records, usageSnapshot: hasUsage, indexDb: plan.sqlite,
      instructionsDir: path.resolve(i.instructionsDir), sqlitePath: i.backend === 'sqlite' ? path.resolve(i.sqlitePath) : null,
      usageSnapshotPath: hasUsage ? path.resolve(i.usageSnapshotPath) : null, fingerprints,
    }, null, 2));
    fs.renameSync(partial, final);
    try { writeMarker(i, { source: sourceKey(i), toVersion: i.toVersion, at: now.toISOString(), snapshot: final }); } catch { /* informational: the latest snapshot */ }
    return { path: final, reasons: plan.reasons };
  } catch (err) {
    try { fs.rmSync(partial, { recursive: true, force: true }); } catch { /* removed by the next preparation (S4) */ }
    return { path: null, reasons: plan.reasons, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The inputs for this process's configured catalog. */
export function preUpgradeInputs(): PreUpgradeInputs {
  const cfg = getRuntimeConfig();
  return {
    instructionsDir: cfg.index.baseDir,
    backend: (cfg.storage?.backend ?? 'json') === 'sqlite' ? 'sqlite' : 'json',
    sqlitePath: cfg.storage?.sqlitePath ?? '',
    backupsDir: cfg.dashboard.admin.backupsDir,
    usageSnapshotPath: resolveUsageSnapshotPath(),
    mutationEnabled: cfg.mutation?.enabled !== false,
    toVersion: findPackageVersion(__dirname),
    upgradeWithoutSnapshot: cfg.storage?.upgradeWithoutSnapshot === true,
  };
}

/**
 * Take the snapshot if this start would change an older catalog, and log one
 * line saying where it is, or one WARN saying why there is none. The caller
 * holds the catalog's preparation lock.
 */
export function ensurePreUpgradeSnapshot(inputs: PreUpgradeInputs = preUpgradeInputs(), onCopied?: (done: number, total: number) => void): PreUpgradeOutcome {
  const out = takePreUpgradeSnapshot(inputs, new Date(), onCopied);
  if (out.path) {
    log('INFO', `[storage] Pre-upgrade snapshot taken before ${inputs.toVersion} changes this catalog (${out.reasons.join('; ')}): ${out.path}. RESTORE.txt there says how to go back.`);
  } else if (out.existing) {
    log('INFO', `[storage] The catalog is upgraded from a state already kept in ${out.existing} (${out.reasons.join('; ')}); no second snapshot of it.`);
  } else if (out.error && out.inspectFailed) {
    throw new Error(`the catalog could not be read to decide whether it needs an upgrade (${out.error})`);
  } else if (out.error) {
    if (!inputs.upgradeWithoutSnapshot) throw new SnapshotUnwritableError(inputs.backupsDir, out.error, out.reasons);
    log('WARN', `[storage] No pre-upgrade snapshot could be written to ${inputs.backupsDir} (${out.error}); upgrading anyway because INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1. ${out.reasons.join('; ')}. There is no way back to the older version from this upgrade.`);
  }
  return out;
}
