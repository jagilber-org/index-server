/**
 * Epic #668 S9: the both-backend harness for the integrity, backup, export,
 * import and migration rows (revisionIntegrity.spec.ts,
 * revisionBackupExportMigration.spec.ts).
 *
 * A row may use more than one catalog (export from one, import into another;
 * migrate from one backend to the other), so a catalog is entered by name
 * under the row's sandbox, on either backend, and every handle is closed on
 * the way out. Ground truth is read straight from the stores and files; the
 * rows themselves act only through the server's own surfaces.
 */
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import Ajv, { type ValidateFunction } from 'ajv';
import { expect } from 'vitest';
import { getHandler } from '../../server/registry.js';
import { getToolRegistry } from '../../services/toolRegistry.js';
import { reloadRuntimeConfig } from '../../config/runtimeConfig.js';
import { invalidate, ensureLoaded, touchIndexVersion, _resetIndexContextProcessLatches } from '../../services/indexContext.js';
import { closeUsagePersistence } from '../../services/usagePersistence.js';
import { JsonRevisionStore } from '../../services/storage/jsonRevisionStore.js';
import { closeStoreHandles } from '../../services/storage/storeHandles.js';
import { readHighWater } from '../../services/storage/jsonCasWrite.js';
import { revisionFile, revisionsRoot } from '../../services/storage/revisionPaths.js';
import { SqliteStore } from '../../services/storage/sqliteStore.js';
import type { RevisionEvent, RevisionRecord } from '../../services/storage/revisionTypes.js';

export type Rec = Record<string, unknown>;
export type BackendName = 'json' | 'sqlite';

export const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
export const ENV_KEYS = [
  FLAG, 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_STORAGE_BACKEND',
  'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_BACKUPS_DIR',
  'INDEX_SERVER_REVISION_MAX_PER_ENTRY', 'INDEX_SERVER_REVISION_RETENTION_DAYS', 'INDEX_SERVER_AUDIT_LOG', 'CI',
];
// Under the repo's tmp/ (as the S5-S8 specs): fewer Windows EPERM renames than %TEMP%.
export const TMP = path.join(process.cwd(), 'tmp');

/** One catalog: its instructions dir, and on SQLite its DB file. */
export interface Catalog { backend: BackendName; dir: string; dbPath: string | null }

export function setFlag(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }

/** Close every handle on any catalog DB (Windows holds open files) and drop the loaded index. */
export function closeAll(): void {
  invalidate();
  _resetIndexContextProcessLatches();
  closeStoreHandles();
  closeUsagePersistence();
}

/** Point the server at `<sandbox>/<name>` on `backend`; the DB (SQLite) is `<sandbox>/<name>.db`. */
export function enterCatalog(sandbox: string, name: string, backend: BackendName): Catalog {
  closeAll();
  const dir = path.join(sandbox, name);
  fs.mkdirSync(dir, { recursive: true });
  process.env.INDEX_SERVER_DIR = dir;
  let dbPath: string | null = null;
  if (backend === 'sqlite') {
    dbPath = path.join(sandbox, `${name}.db`);
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
    process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
    process.env.INDEX_SERVER_SQLITE_MIGRATE_ON_START = '0';
  } else {
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json'; // 1.50: unset now means the new-install default
    delete process.env.INDEX_SERVER_SQLITE_PATH;
  }
  reloadRuntimeConfig();
  invalidate();
  return { backend, dir, dbPath };
}

export async function call(tool: string, params: Rec = {}): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

/** The agent's surface (Q-8): one index_dispatch call. */
export const dispatch = (action: string, params: Rec = {}): Promise<Rec> => call('index_dispatch', { action, ...params });

export function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

/** A dispatcher mutation, then a reload so the next read sees it. */
export async function mut(action: string, params: Rec): Promise<Rec> {
  const r = await dispatch(action, params);
  refresh();
  return r;
}

const AUTHOR = (id: string, extra: Rec = {}): Rec => ({ id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'], ...extra });

export async function create(id: string, extra: Rec = {}): Promise<void> {
  const r = await call('index_add', { entry: AUTHOR(id, extra), lax: true });
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  refresh();
}

/** A material change through add-overwrite: captures the displaced revision when the flag is on. */
export async function overwrite(id: string, extra: Rec): Promise<void> {
  const r = await call('index_add', { entry: AUTHOR(id, extra), overwrite: true, lax: true });
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  refresh();
}

/** create + `n` add-overwrites: history 1..n, current at n + 1. */
export async function withHistory(id: string, n: number, tag = id): Promise<void> {
  await create(id, { body: `${tag} v0` });
  for (let i = 1; i <= n; i++) await overwrite(id, { body: `${tag} v${i}` });
}

// ── ground truth, read from the stores and files of a catalog ─────────────

interface Opened {
  revisions: { ids(): string[]; list(id: string): { items: { revision: number }[] }; get(id: string, r: number): RevisionRecord | null; listEvents(id: string): RevisionEvent[] };
  hwm(id: string): number;
  hwmIds(): string[];
  active(id: string): Rec | null;
  archived(id: string): Rec | null;
  close(): void;
}

function readJson(file: string): Rec | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Rec; } catch { return null; }
}

function open(c: Catalog): Opened {
  if (c.backend === 'json') {
    const revisions = new JsonRevisionStore(c.dir);
    const hwmDir = path.join(revisionsRoot(c.dir), '_hwm');
    return {
      revisions,
      hwm: id => readHighWater(c.dir, id),
      hwmIds: () => (fs.existsSync(hwmDir) ? fs.readdirSync(hwmDir) : []),
      active: id => readJson(path.join(c.dir, `${id}.json`)),
      archived: id => readJson(path.join(c.dir, '.archive', `${id}.json`)),
      close: () => {},
    };
  }
  const store = new SqliteStore(c.dbPath!);
  const marks = new Map(store.listHighWater().map(r => [r.id, r.revision] as const));
  return {
    revisions: store.revisions(),
    hwm: id => marks.get(id) ?? 0,
    hwmIds: () => [...marks.keys()],
    active: id => store.get(id) as Rec | null,
    archived: id => store.getArchived(id) as Rec | null,
    close: () => store.close(),
  };
}

/** Everything S9 promises to carry across a backup, export or migration, per id. */
export interface IdHistory {
  revisions: RevisionRecord[];
  /** Events without `seq` (a store assigns it), in seq order. */
  events: Omit<RevisionEvent, 'seq'>[];
  /** max(high-water record, active, archived, newest kept): the number a re-add must exceed. */
  highWater: number;
  activeRevision: number | null;
  archivedRevision: number | null;
}

const revOf = (r: Rec | null): number | null => (r && typeof r.contentRevision === 'number' ? r.contentRevision : null);

/**
 * Ground truth of exactly `ids`. Pass the ids explicitly: SQLite raises the
 * high-water record on every allocation and JSON only on deletion (design
 * §5.1), so "every id with a record" differs by backend for the same catalog.
 */
export function truth(c: Catalog, ids: string[]): Map<string, IdHistory> {
  if (c.backend === 'sqlite') closeAll(); // the server's own handle must not hold the DB while it is read
  const o = open(c);
  try {
    const out = new Map<string, IdHistory>();
    for (const id of ids) {
      const nums = o.revisions.list(id).items.map(i => i.revision).sort((a, z) => a - z);
      const revisions = nums.map(n => o.revisions.get(id, n)!);
      const events = o.revisions.listEvents(id).map(({ seq: _seq, ...e }) => e);
      const activeRevision = revOf(o.active(id));
      const archivedRevision = revOf(o.archived(id));
      const highWater = Math.max(o.hwm(id), activeRevision ?? 0, archivedRevision ?? 0, nums[nums.length - 1] ?? 0);
      out.set(id, { revisions, events, highWater, activeRevision, archivedRevision });
    }
    return out;
  } finally { o.close(); }
}

/** The id's high-water RECORD only (0 when there is none), not the derived mark. */
export function hwmRecord(c: Catalog, id: string): number {
  if (c.backend === 'sqlite') closeAll();
  const o = open(c);
  try { return o.hwm(id); } finally { o.close(); }
}

/** The id's persisted active record, or null. */
export function activeEntry(c: Catalog, id: string): Rec | null {
  if (c.backend === 'sqlite') closeAll();
  const o = open(c);
  try { return o.active(id); } finally { o.close(); }
}

/** The id's persisted archived record, or null. */
export function archivedEntry(c: Catalog, id: string): Rec | null {
  if (c.backend === 'sqlite') closeAll();
  const o = open(c);
  try { return o.archived(id); } finally { o.close(); }
}

/** One line of the capture-state log (design §6.1, §7; Morpheus R7). */
export interface CaptureState { enabled: boolean; at: string }

/**
 * The capture-state log as stored, or null when there is none: JSON
 * `.revisions/_capture-state.jsonl`, SQLite the `metadata` key
 * `revision_capture_state` (a JSON array held as TEXT).
 */
export function captureStateLog(c: Catalog): CaptureState[] | null {
  if (c.backend === 'json') {
    const file = path.join(revisionsRoot(c.dir), '_capture-state.jsonl');
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as CaptureState);
  }
  if (!fs.existsSync(c.dbPath!)) return null;
  return withRawDb(c, db => {
    const row = db.prepare("SELECT value, typeof(value) AS t FROM metadata WHERE key = 'revision_capture_state'").get() as { value: unknown; t: string } | undefined;
    if (!row) return null;
    expect(row.t, 'R7: the capture-state log is TEXT, never a bound number').toBe('text');
    return JSON.parse(String(row.value)) as CaptureState[];
  });
}

/** A catalog's location without pointing the server at it (a migration target, a backup copy). */
export function catalogAt(sandbox: string, name: string, backend: BackendName): Catalog {
  return { backend, dir: path.join(sandbox, name), dbPath: backend === 'sqlite' ? path.join(sandbox, `${name}.db`) : null };
}

/** Plain-object form of {@link truth} for toEqual diffs. */
export const asObject = (m: Map<string, IdHistory>): Record<string, IdHistory> => Object.fromEntries(m);

// ── raw edits that bypass the store: corruption and tampering ─────────────

/** Run `fn` on a second, raw connection to the catalog DB, with the server's handles closed. */
export function withRawDb<T>(c: Catalog, fn: (db: DatabaseSync) => T): T {
  closeAll();
  const db = new DatabaseSync(c.dbPath!);
  try { return fn(db); } finally { db.close(); }
}

/** Overwrite (or create) one revision exactly as given, with no checks: JSON file, or SQLite row. */
export function rawPut(c: Catalog, rec: RevisionRecord): void {
  if (c.backend === 'json') {
    const file = revisionFile(c.dir, rec.id, rec.revision);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(rec));
    return;
  }
  withRawDb(c, db => {
    db.prepare('DELETE FROM instruction_revisions WHERE instruction_id = ? AND revision = ?').run(rec.id, rec.revision);
    db.prepare(`INSERT INTO instruction_revisions (instruction_id, revision, op_id, captured_at, mutation_type, actor, summary,
      semantic_version, source_hash, projection_hash, snapshot_hash, prev_hash, gap_from, gap_to, snapshot_bytes, snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      rec.id, rec.revision, rec.opId, rec.capturedAt, rec.mutationType, rec.actor, rec.summary, rec.semanticVersion,
      rec.sourceHash, rec.projectionHash, rec.snapshotHash, rec.prevHash, rec.gap?.from ?? null, rec.gap?.to ?? null,
      rec.snapshotBytes, JSON.stringify(rec.snapshot),
    );
  });
}

/** Delete one revision with no checks and no high-water raise. */
export function rawDelete(c: Catalog, id: string, revision: number): void {
  if (c.backend === 'json') { fs.unlinkSync(revisionFile(c.dir, id, revision)); return; }
  withRawDb(c, db => { db.prepare('DELETE FROM instruction_revisions WHERE instruction_id = ? AND revision = ?').run(id, revision); });
}

/** Set the id's high-water RECORD to exactly `revision`, lowering it if need be (no MAX): a lost or damaged mark. */
export function rawSetHighWater(c: Catalog, id: string, revision: number): void {
  if (c.backend === 'json') {
    const file = path.join(revisionsRoot(c.dir), '_hwm', id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(revision));
    return;
  }
  withRawDb(c, db => {
    db.prepare('DELETE FROM instruction_revision_hwm WHERE instruction_id = ?').run(id);
    db.prepare('INSERT INTO instruction_revision_hwm (instruction_id, max_revision) VALUES (?, ?)').run(id, revision);
  });
}

/** Replace one stored revision with bytes that do not parse: the JSON file, or the SQLite `snapshot` column. */
export function rawGarbage(c: Catalog, id: string, revision: number): void {
  if (c.backend === 'json') { fs.writeFileSync(revisionFile(c.dir, id, revision), '{"id": not json'); return; }
  withRawDb(c, db => {
    const r = db.prepare("UPDATE instruction_revisions SET snapshot = '{not json' WHERE instruction_id = ? AND revision = ?").run(id, revision);
    expect(Number(r.changes), 'fixture: the revision row exists').toBe(1);
  });
}

/**
 * SQLite only: rebuild `instruction_revisions` without `UNIQUE(op_id)`, as a DB
 * edited outside the store could be, so a duplicate opId can be planted at
 * all. JSON enforces opId uniqueness only per id (design §5.2), and a raw file
 * write bypasses even that, so JSON needs nothing.
 */
export function allowDuplicateOpIds(c: Catalog): void {
  if (c.backend === 'json') return;
  withRawDb(c, db => {
    const ddl = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'instruction_revisions'").get() as { sql: string }).sql;
    const relaxed = ddl.replace(/(op_id\s+TEXT\s+NOT NULL)\s+UNIQUE/i, '$1');
    expect(relaxed, 'fixture: the op_id UNIQUE constraint was found and removed').not.toBe(ddl);
    db.exec('BEGIN');
    db.exec('ALTER TABLE instruction_revisions RENAME TO instruction_revisions_s9_old');
    db.exec(relaxed);
    db.exec('INSERT INTO instruction_revisions SELECT * FROM instruction_revisions_s9_old');
    db.exec('DROP TABLE instruction_revisions_s9_old');
    db.exec('CREATE INDEX IF NOT EXISTS idx_instruction_revisions_captured_at ON instruction_revisions(captured_at)');
    db.exec('COMMIT');
  });
}

// ── the S9 surfaces ───────────────────────────────────────────────────────

/** The finding kinds integrity_verify reports for history (Morpheus R2 on #813 adds the last two). */
export const FINDING_KINDS = ['undeclared_gap', 'snapshot_hash_mismatch', 'chain_break', 'orphan', 'duplicate_op_id', 'current_inconsistent',
  'high_water_behind', 'unreadable_revision'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/**
 * One finding per (kind, id, revision). `duplicate_op_id` has no `id`: it is
 * `{ kind, opId, ids, holders }`, ids distinct and sorted, holders sorted.
 */
export interface IntegrityFinding {
  kind: FindingKind; id?: string; revision?: number; from?: number; to?: number; opId?: string; ids?: string[];
  holders?: Array<{ id: string; revision: number }>; highWater?: number; newest?: number;
}

/** integrity_verify's separate revision section (S9). */
export interface RevisionIntegrity {
  digest: string;
  findings: IntegrityFinding[];
  declaredGaps: Array<{ id: string; from: number; to: number }>;
}

let integrityOutput: ValidateFunction | undefined;

/**
 * Run integrity_verify and return its revision section; fails the row while there
 * is none, or while the response breaks integrity_verify's published outputSchema
 * (closed, so every finding kind a row provokes must be declared; #828 lane on #834).
 */
export async function verifyRevisions(): Promise<{ raw: Rec; revisions: RevisionIntegrity }> {
  refresh();
  const raw = await call('integrity_verify');
  integrityOutput ??= new Ajv({ strict: false }).compile(getToolRegistry({ tier: 'admin' }).find(t => t.name === 'integrity_verify')!.outputSchema as object);
  const wire = JSON.parse(JSON.stringify(raw)) as Rec;
  expect(integrityOutput(wire), `integrity_verify broke its published outputSchema: ${JSON.stringify(integrityOutput.errors)}\nrevisions: ${JSON.stringify(wire.revisions).slice(0, 800)}`).toBe(true);
  const revisions = raw.revisions as RevisionIntegrity | undefined;
  expect(revisions, `integrity_verify has no separate revision section: ${JSON.stringify(raw).slice(0, 300)}`).toBeDefined();
  expect(revisions!.digest, 'the revision digest is a sha256 hex string').toMatch(/^[0-9a-f]{64}$/);
  expect(Array.isArray(revisions!.findings), 'findings is an array').toBe(true);
  expect(Array.isArray(revisions!.declaredGaps), 'declaredGaps is an array').toBe(true);
  return { raw, revisions: revisions! };
}
