/**
 * #759 (Tank's red rows; Trinity implements on the same branch): the SQLite
 * dashboard restore and the backups around it, through the REAL routes and the
 * REAL registered handlers, on an on-disk catalog DB.
 *
 *  1. POST /sqlite/restore replaces index.db under the cached SqliteStore
 *     handle (#705) without closing it, without dropping the in-memory catalog
 *     and without bumping the index_version signal (#683).
 *     1a. The next read in this process returns the restored rows.
 *     1b. A write after the restore does not resurrect pre-restore rows: the
 *         DB and this process both hold the restored rows plus the new one.
 *     1c. The restore bumps the change signal: index_version afterwards is a
 *         token neither the pre-restore DB nor the backup carried.
 *     1d. design_668 §5.1, "one monotonic sequence per id": a restore of an
 *         older DB must not wind an id's revision back. The next write takes a
 *         number above every revision the id had before the restore, an id the
 *         restore removed is never re-created at a number it already had, and a
 *         CAS token from before the restore never matches post-restore content.
 *         (Morpheus R1: the high-water is carried forward.)
 *     1e. Morpheus R2: the restore writes no per-id event, so the hole it leaves
 *         in an id's history must be a DECLARED gap: after two writes,
 *         integrity_verify has no findings and lists the gap.
 *     The second-process half of item 1 is in
 *     concurrent/issue759RestoreSecondProcess.spec.ts.
 *  2. The pre-restore and pre-reset safety copies are consistent snapshots
 *     (snapshotSqliteDb, #757), not raw copies of a live WAL DB: with a writer
 *     holding committed rows in its -wal, the safety directory holds index.db
 *     alone, and that file holds every committed row (#686 row 3's pattern).
 *  3. AdminPanel's "Create Backup" (POST /api/admin/maintenance/backup ->
 *     performBackup) under the sqlite backend: the backup holds index.db with
 *     every row. It used to zip the JSON dir, which holds nothing under sqlite.
 *     3b. Morpheus R4: the panel restores its own sqlite backup.
 *  4. Morpheus R5: POST /sqlite/reset is "restore from an empty catalog": this
 *     process serves 0 rows (4a), the signal moves (4b), and the revision
 *     sequence continues past every pre-reset revision (4c).
 *  5. Morpheus R7: node:sqlite backup() rejects at once ("not an error") while
 *     another connection holds the live DB's write lock. The primitive retries
 *     for publishBudgetMs, re-reading the marks before every attempt, then
 *     refuses with code 'catalog_busy' and leaves the live DB unchanged.
 *     Unit rows on the primitive; the lock is a second connection's BEGIN IMMEDIATE.
 *     5a. The lock outlasts the budget: a clean refusal (restore and reset).
 *     5b. The lock is released within the budget: the restore lands, with the
 *         marks the lock holder committed during the wait.
 *     5a-restore-loaded, 5b-loaded: the same rows with every attempt slowed to a
 *         loaded CI runner's cost, through the backupProbe seam (#759 R7 flakes).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import AdmZip from 'adm-zip';
import { createHash } from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { getHandler } from '../../server/registry';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';
import { ensureLoaded, invalidate, _resetIndexContextProcessLatches } from '../../services/indexContext';
import { closeStoreHandles } from '../../services/storage/storeHandles';
import { closeUsagePersistence } from '../../services/usagePersistence';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { raiseSqliteHighWater } from '../../services/storage/sqliteCasWrite';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';
import { AdminPanel } from '../../dashboard/server/AdminPanel';
import type { InstructionEntry } from '../../models/instruction';

type Rec = Record<string, unknown>;

/**
 * Row 5's clock: node:sqlite backup() passed through unchanged, counting the attempts dispatched,
 * in flight and settled. An attempt's marks and bake are synchronous, so a timer that falls due
 * during them fires just after its backup() is dispatched, and a commit there is R6's accepted
 * per-attempt window, not the wait the row measures. The holder commits only while no attempt is in flight.
 *
 * `attemptCostMs` is the loaded-host seam: a synchronous busy-wait before each dispatch, standing in
 * for marks and bake slowed by a CPU-pinned runner. As there, no timer can fire during it.
 */
const backupProbe = vi.hoisted(() => ({ calls: 0, inFlight: 0, settled: 0, attemptCostMs: 0 }));
vi.mock('node:sqlite', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:sqlite')>();
  const realBackup = (real as unknown as { backup?: (...a: unknown[]) => Promise<number> }).backup;
  const backup = realBackup && ((...a: unknown[]): Promise<number> => {
    const until = Date.now() + backupProbe.attemptCostMs;
    while (Date.now() < until) { /* a loaded host: the attempt's synchronous part, before its dispatch */ }
    backupProbe.calls++;
    backupProbe.inFlight++;
    return realBackup(...a).finally(() => { backupProbe.inFlight--; backupProbe.settled++; });
  });
  return { ...real, backup };
});

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_ADMIN_API_KEY', 'INDEX_SERVER_AUTO_SEED',
  'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_AUDIT_LOG'] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

// Under the repo's tmp/ (as the S5/S6 specs): fewer Windows EPERM renames than %TEMP%.
const TMP = path.join(process.cwd(), 'tmp');
let sandbox = '';
let dbPath = '';
let backups = '';
let catalogDir = '';
let server: http.Server | null = null;
let base = '';
const cleanup: Array<() => void> = [];

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}
const dispatch = (action: string, params: Rec = {}): Promise<Rec> => call('index_dispatch', { action, ...params });

const AUTHOR = (id: string, extra: Rec = {}): Rec => ({ id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['issue759'], ...extra });

async function add(id: string, extra: Rec = {}): Promise<Rec> {
  const r = await call('index_add', { entry: AUTHOR(id, extra), overwrite: true, lax: true });
  expect(r.error, `add ${id}: ${JSON.stringify(r)}`).toBeUndefined();
  return r;
}

/** What this process serves: the ids of the catalog it would answer a read from. */
const servedIds = (): string[] => ensureLoaded().list.map(e => e.id).filter(id => id.startsWith('r759-')).sort();

/** Ground truth: a fresh connection to the DB file, opened and closed here. */
function dbIds(p = dbPath): string[] {
  const db = new DatabaseSync(p, { readOnly: true });
  try {
    return (db.prepare("SELECT id FROM instructions WHERE id LIKE 'r759-%' ORDER BY id").all() as { id: string }[]).map(r => r.id);
  } finally { db.close(); }
}
/** dbIds, or why the file cannot answer it (a raw copy of a WAL DB can lack even the schema). */
function idsOrReason(p: string): string[] | string {
  try { return dbIds(p); } catch (e) { return `unreadable: ${(e as Error).message}`; }
}
function dbRevision(id: string): number | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return (db.prepare('SELECT content_revision AS r FROM instructions WHERE id = ?').get(id) as { r?: number } | undefined)?.r; } finally { db.close(); }
}
function dbMeta(key: string, p = dbPath): string | undefined {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return (db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value?: string } | undefined)?.value; } finally { db.close(); }
}
/** The live DB's journal mode, read by a fresh read-only connection (which never changes it). */
function journalMode(p = dbPath): string {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return String((db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined)?.journal_mode); } finally { db.close(); }
}

/** integrity_verify's revision section (S9). */
async function revisionIntegrity(): Promise<{ findings: Rec[]; declaredGaps: Rec[] }> {
  const raw = await call('integrity_verify', {});
  const rev = raw.revisions as { findings?: Rec[]; declaredGaps?: Rec[] } | undefined;
  expect(Array.isArray(rev?.findings) && Array.isArray(rev?.declaredGaps), `integrity_verify has no revision section: ${JSON.stringify(raw).slice(0, 300)}`).toBe(true);
  return { findings: rev!.findings!, declaredGaps: rev!.declaredGaps! };
}

/** A patch that must be applied; returns the revision it took. */
async function patch(id: string, text: string): Promise<number> {
  const r = await call('index_patch', { id, op: 'append', text });
  expect(r.error, `patch ${id}: ${JSON.stringify(r)}`).toBeUndefined();
  return Number(r.contentRevision);
}

async function post(route: string, body?: Rec): Promise<{ status: number; body: Rec }> {
  const res = await fetch(`${base}/api${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() as Rec };
}

/** POST /sqlite/backup; returns the backup's directory name (what /sqlite/restore takes). */
async function backup(): Promise<string> {
  const r = await post('/sqlite/backup');
  expect({ status: r.status, success: r.body.success }, `POST /sqlite/backup failed: ${JSON.stringify(r.body)}`).toEqual({ status: 200, success: true });
  return path.basename(String(r.body.backupDir));
}

async function restore(backupName: string): Promise<void> {
  const r = await post('/sqlite/restore', { backupName });
  expect({ status: r.status, success: r.body.success }, `POST /sqlite/restore failed: ${JSON.stringify(r.body)}`).toEqual({ status: 200, success: true });
}

/** The pre-<kind>-* safety directories the route wrote. */
const safetyDirs = (kind: 'pre-restore' | 'pre-reset'): string[] =>
  fs.existsSync(backups) ? fs.readdirSync(backups).filter(d => d.startsWith(`${kind}-`)).map(d => path.join(backups, d)) : [];

beforeAll(async () => {
  await import('../../services/handlers.instructions.js');
  await import('../../services/instructions.dispatcher.js');
  await import('../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('issue759-sqlite-restore');
});

beforeEach(async () => {
  fs.mkdirSync(TMP, { recursive: true });
  sandbox = fs.mkdtempSync(path.join(TMP, 'issue759-'));
  catalogDir = path.join(sandbox, 'catalog');
  backups = path.join(sandbox, 'backups');
  dbPath = path.join(sandbox, 'db', 'index.db');
  fs.mkdirSync(catalogDir, { recursive: true });
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  Object.assign(process.env, {
    INDEX_SERVER_DIR: catalogDir, INDEX_SERVER_BACKUPS_DIR: backups, INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
    INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_SQLITE_VEC_PATH: path.join(sandbox, 'db', 'embeddings.db'),
    INDEX_SERVER_MUTATION: '1', INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0',
  });
  // Loopback with no admin key configured: dashboardAdminAuth lets the request through.
  delete process.env.INDEX_SERVER_ADMIN_API_KEY;
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();

  const app = express();
  app.use(express.json());
  app.use('/api', createSqliteRoutes());
  server = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) { try { c(); } catch { /* best effort */ } }
  if (server) await new Promise<void>(r => server!.close(() => r()));
  server = null;
  // Close every handle on the DB before the sandbox is removed (Windows holds open files).
  _resetIndexContextProcessLatches();
  closeStoreHandles();
  closeUsagePersistence();
  invalidate();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows: a handle the product leaked; the dir is under tmp/ */ }
});

afterAll(() => { invalidate(); });

describe('#759 item 1: POST /sqlite/restore and this process', { timeout: 30_000 }, () => {
  it('1a. the next read in this process returns the restored rows, not the pre-restore catalog', async () => {
    await add('r759-a');
    await add('r759-b');
    const name = await backup();
    await add('r759-c');
    expect(servedIds(), 'precondition: this process serves the post-backup row').toEqual(['r759-a', 'r759-b', 'r759-c']);

    await restore(name);
    // Read before anything in this process reopens the DB (a store open sets WAL again).
    const modeAfterRestore = journalMode();

    expect(dbIds(), 'precondition: the DB file holds the backup\'s rows').toEqual(['r759-a', 'r759-b']);
    const got = await dispatch('get', { id: 'r759-c' });
    expect(got.notFound, `this process still serves r759-c, a row the restore removed: ${JSON.stringify(got).slice(0, 200)}`).toBe(true);
    expect(servedIds(), 'this process serves the pre-restore catalog after the restore').toEqual(['r759-a', 'r759-b']);
    // R6: the backup snapshot / staged copy is a VACUUM INTO file in rollback mode; the live DB must not inherit it.
    expect(modeAfterRestore, 'the live DB left WAL mode after the restore: it inherited the restored file\'s rollback journal').toBe('wal');
  });

  it('1b. a write after the restore does not resurrect pre-restore rows (DB and this process)', async () => {
    await add('r759-a');
    await add('r759-b', { body: 'b as backed up' });
    const name = await backup();
    await add('r759-b', { body: 'b edited after the backup' });
    await add('r759-c');
    expect(servedIds(), 'precondition').toEqual(['r759-a', 'r759-b', 'r759-c']);

    await restore(name);
    await add('r759-d');

    expect(dbIds(), 'the DB after restore + one write: a pre-restore row came back, or the write was lost').toEqual(['r759-a', 'r759-b', 'r759-d']);
    expect(servedIds(), 'this process after restore + one write').toEqual(['r759-a', 'r759-b', 'r759-d']);
    const b = await dispatch('get', { id: 'r759-b' });
    expect((b.item as Rec | undefined)?.body, 'r759-b is served with its pre-restore body').toBe('b as backed up');
  });

  it('1c. the restore bumps the change signal: index_version is a token neither the pre-restore DB nor the backup carried', async () => {
    await add('r759-a');
    const name = await backup();
    const backupToken = dbMeta('index_version', path.join(backups, name, 'index.db'));
    await add('r759-c');
    const preRestoreToken = dbMeta('index_version');
    expect(backupToken, 'precondition: the backup carries a signal token').toBeTruthy();
    expect(preRestoreToken, 'precondition: a write after the backup moved the token').not.toBe(backupToken);

    await restore(name);

    const after = dbMeta('index_version');
    expect(after, 'index_version after the restore is the pre-restore token: a reader that cached it never reloads').not.toBe(preRestoreToken);
    expect(after, 'index_version after the restore is the backup\'s own token: the restore did not bump the signal').not.toBe(backupToken);
  });

  describe('1d. design_668 §5.1 one monotonic sequence per id, across a restore (R1: the high-water is carried forward)', () => {
    /**
     * r759-h at r1 in the backup, r3 live before the restore. Returns the pre-restore revision.
     * The handles are closed before the restore and the catalog dropped after it, so this row
     * measures the revision sequence alone: with item 1's stale handle open, the old -wal
     * survives the restore on Windows and the DB is never wound back at all (rows 1a/1b).
     */
    async function windBack(): Promise<number> {
      const first = await add('r759-h', { body: 'v1' });
      expect(first.contentRevision, `fixture: ${JSON.stringify(first)}`).toBe(1);
      const name = await backup();
      await add('r759-h', { body: 'v2' });
      const v3 = await add('r759-h', { body: 'v3' });
      expect(v3.contentRevision, 'fixture: the live revision before the restore').toBe(3);
      closeStoreHandles();
      closeUsagePersistence();
      await restore(name);
      invalidate();
      expect(dbRevision('r759-h'), 'fixture: the restore put the backup\'s r1 back in the DB').toBe(1);
      return 3;
    }

    it('1d-i. the next write after restoring an older DB takes a revision above every revision the id had before the restore', async () => {
      const preRestoreHigh = await windBack();
      const next = await call('index_patch', { id: 'r759-h', op: 'append', text: ' after restore' });
      expect(next.error, JSON.stringify(next)).toBeUndefined();
      expect(next.contentRevision, `the restore wound r759-h's revision back: the next write reused a number <= ${preRestoreHigh}`).toBeGreaterThan(preRestoreHigh);
    });

    it('1d-ii. an id the restore removed, re-created afterwards, does not reuse a revision it had before the restore', async () => {
      await add('r759-a');
      const name = await backup();
      await add('r759-gone', { body: 'v1' });
      const v2 = await add('r759-gone', { body: 'v2' });
      expect(v2.contentRevision, 'fixture').toBe(2);
      closeStoreHandles();
      closeUsagePersistence();
      await restore(name);
      invalidate();
      expect(dbIds(), 'fixture: the restore removed r759-gone').toEqual(['r759-a']);
      const again = await add('r759-gone', { body: 'different content' });
      expect(again.contentRevision, 'r759-gone was re-created at a revision it already had before the restore').toBeGreaterThan(2);
    });

    it('1d-iii. a CAS token from before the restore never matches post-restore content (no ABA)', async () => {
      const staleToken = await windBack();
      // Two ordinary writes after the restore: with the sequence wound back to 1, they land on 2 and 3.
      await call('index_patch', { id: 'r759-h', op: 'append', text: ' w1' });
      await call('index_patch', { id: 'r759-h', op: 'append', text: ' w2' });
      const bodyBefore = ((await dispatch('get', { id: 'r759-h' })).item as Rec).body;
      // A client that read v3 at revision 3 before the restore, writing now.
      const stale = await call('index_patch', { id: 'r759-h', op: 'append', text: ' LOST UPDATE', expectedRevision: staleToken });
      expect(stale.error, `a pre-restore token (r${staleToken}) was accepted against content it never read: ${JSON.stringify(stale)}`).toBe('precondition_failed');
      expect(((await dispatch('get', { id: 'r759-h' })).item as Rec).body).toBe(bodyBefore);
    });

    it('1e. the hole the restore leaves in history is a declared gap: integrity_verify has no findings (R2)', async () => {
      await windBack();
      // The backup holds r759-h at r1 with no history; the high-water carried is 3. The first write takes r4
      // and captures r1; the second captures r4, whose record must declare the hole 2..3 (revisionRecord.ts gap).
      const w1 = await patch('r759-h', ' w1');
      const w2 = await patch('r759-h', ' w2');
      const { findings, declaredGaps } = await revisionIntegrity();
      expect(findings, `integrity_verify reports the restore's hole in r759-h's history as a finding (writes took r${w1}, r${w2})`).toEqual([]);
      expect(declaredGaps, `the hole the restore left (r2..r3, held only by the safety copy) is not a declared gap (writes took r${w1}, r${w2})`).toContainEqual({ id: 'r759-h', from: 2, to: 3 });
    });
  });
});

describe('#759 item 2: the safety copies are consistent snapshots', { timeout: 30_000 }, () => {
  /** A second connection commits rows that stay in its -wal (no checkpoint), as another live server would. */
  function writerHoldingWal(ids: string[]): void {
    const writer = new SqliteStore(dbPath);
    cleanup.push(() => writer.close());
    const now = '2026-11-20T00:00:00.000Z';
    for (const id of ids) {
      writer.write({ id, title: `T ${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['issue759'],
        contentType: 'instruction', sourceHash: '', schemaVersion: '4', createdAt: now, updatedAt: now } as InstructionEntry);
    }
    expect(fs.statSync(`${dbPath}-wal`).size, 'precondition: the rows are still in the writer\'s -wal').toBeGreaterThan(0);
  }
  const committed = Array.from({ length: 30 }, (_, i) => `r759-w${String(i).padStart(2, '0')}`);

  /** The safety dir holds index.db alone, and it holds every committed row. Listed before anything opens it. */
  function expectSnapshot(dir: string): void {
    expect(fs.readdirSync(dir).sort(), `${path.basename(dir)} is a raw copy of a live WAL DB, not a single self-contained index.db`).toEqual(['index.db']);
    expect(idsOrReason(path.join(dir, 'index.db')), `${path.basename(dir)}/index.db is missing rows committed before it was taken`).toEqual(committed);
    const db = new DatabaseSync(path.join(dir, 'index.db'), { readOnly: true });
    try { expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok'); } finally { db.close(); }
  }

  it('2a. POST /sqlite/restore: the pre-restore copy is index.db alone, holding every committed row', async () => {
    // The backup to restore: an empty catalog DB with the full schema, closed (so checkpointed).
    fs.mkdirSync(path.join(backups, 'manual-backup-empty'), { recursive: true });
    new SqliteStore(path.join(backups, 'manual-backup-empty', 'index.db')).close();
    writerHoldingWal(committed);

    await restore('manual-backup-empty');

    const dirs = safetyDirs('pre-restore');
    expect(dirs.length, 'no pre-restore safety copy was written').toBe(1);
    expectSnapshot(dirs[0]);
  });

  it('2b. POST /sqlite/reset: the pre-reset copy is index.db alone, holding every committed row', async () => {
    writerHoldingWal(committed);

    const r = await post('/sqlite/reset');
    expect(r.body.success, `POST /sqlite/reset failed: ${JSON.stringify(r.body)}`).toBe(true);

    const dirs = safetyDirs('pre-reset');
    expect(dirs.length, 'no pre-reset safety copy was written').toBe(1);
    expectSnapshot(dirs[0]);
  });
});

describe('#759 item 3: AdminPanel "Create Backup" under the sqlite backend', { timeout: 30_000 }, () => {
  it('3. the backup holds index.db with every row of the catalog', async () => {
    const ids = ['r759-p', 'r759-q', 'r759-r'];
    for (const id of ids) await add(id);
    expect(dbIds(), 'precondition: the rows are in the DB').toEqual(ids);

    const result = await new AdminPanel().performBackup();
    expect(result.success, `performBackup failed: ${result.message}`).toBe(true);

    const zipPath = path.join(backups, `${result.backupId}.zip`);
    expect(fs.existsSync(zipPath), `no backup zip at ${zipPath}`).toBe(true);
    const zip = new AdmZip(zipPath);
    const names = zip.getEntries().map(e => e.entryName).sort();
    const entry = zip.getEntry('index.db');
    expect(entry, `the sqlite backup holds no index.db, only [${names.join(', ')}]`).toBeTruthy();
    const out = path.join(sandbox, 'from-zip.db');
    fs.writeFileSync(out, entry!.getData());
    expect(dbIds(out), 'the backup\'s index.db is missing catalog rows').toEqual(ids);
  });

  it('3b. restoring the panel\'s own sqlite backup serves exactly its rows, and a pre-restore CAS token is refused (R4)', async () => {
    await add('r759-p', { body: 'p as backed up' });
    await add('r759-q');
    const panel = new AdminPanel();
    const made = await panel.performBackup();
    expect(made.success, `performBackup failed: ${made.message}`).toBe(true);
    // After the backup: r759-p moves to r2 (a client holds that token) and r759-d is added.
    const held = await patch('r759-p', ' edited after the backup');
    expect(held, 'fixture: r759-p after the backup').toBe(2);
    await add('r759-d');

    // Sync on main, async once it goes through the publish primitive: await covers both.
    const restored = await panel.restoreBackup(made.backupId!);
    expect(restored.success, `restoreBackup failed: ${restored.message}`).toBe(true);

    expect(dbIds(), 'the DB after restoring the panel\'s own backup does not hold exactly the backup\'s rows').toEqual(['r759-p', 'r759-q']);
    expect(servedIds(), 'this process after restoring the panel\'s own backup').toEqual(['r759-p', 'r759-q']);
    expect(((await dispatch('get', { id: 'r759-p' })).item as Rec | undefined)?.body, 'r759-p is not served with its backed-up body').toBe('p as backed up');
    // One ordinary write after the restore. With the sequence wound back it lands on r2 again, and the held token matches it.
    await patch('r759-p', ' after the restore');
    const stale = await call('index_patch', { id: 'r759-p', op: 'append', text: ' LOST UPDATE', expectedRevision: held });
    expect(stale.error, `a token from before the restore (r${held}) was accepted against content it never read: ${JSON.stringify(stale)}`).toBe('precondition_failed');
  });
});

describe('#759 R5: POST /sqlite/reset is a restore from an empty catalog', { timeout: 30_000 }, () => {
  async function reset(): Promise<void> {
    const r = await post('/sqlite/reset');
    expect({ status: r.status, success: r.body.success }, `POST /sqlite/reset failed: ${JSON.stringify(r.body)}`).toEqual({ status: 200, success: true });
  }

  it('4a. after a reset this process serves 0 rows, and a write that follows is served and on disk', async () => {
    await add('r759-a');
    await add('r759-b');
    expect(servedIds(), 'precondition').toEqual(['r759-a', 'r759-b']);

    await reset();

    expect(dbIds(), 'the DB still holds pre-reset rows after the reset reported success').toEqual([]);
    expect(servedIds(), 'this process still serves pre-reset rows after the reset').toEqual([]);
    await add('r759-n');
    expect(servedIds(), 'this process after the reset and one write').toEqual(['r759-n']);
    expect(dbIds(), 'the DB after the reset and one write: the write was lost, or a pre-reset row came back').toEqual(['r759-n']);
  });

  it('4b. the reset publishes a new index_version token', async () => {
    await add('r759-a');
    const before = dbMeta('index_version');
    expect(before, 'precondition: the catalog carries a signal token').toBeTruthy();

    await reset();

    const after = dbMeta('index_version');
    expect(after, 'the reset left no index_version token: nothing tells a reader the catalog changed').toBeTruthy();
    expect(after, 'index_version after the reset is the pre-reset token: a reader that cached it never reloads').not.toBe(before);
  });

  it('4c. a re-added pre-reset id continues past its pre-reset revision, and a pre-reset CAS token is refused', async () => {
    await add('r759-h', { body: 'v1' });
    await patch('r759-h', ' v2');
    const held = await patch('r759-h', ' v3');
    expect(held, 'fixture: the revision before the reset').toBe(3);
    // As 1d: close this process's handles first, so the row measures the sequence alone, not item 1's stale handle.
    closeStoreHandles();
    closeUsagePersistence();
    await reset();
    invalidate();
    expect(dbIds(), 'fixture: the reset emptied the catalog').toEqual([]);

    const again = await add('r759-h', { body: 'different content' });
    expect(again.contentRevision, `the reset wound r759-h's revision back: the re-add reused a number <= ${held}`).toBeGreaterThan(held);
    await patch('r759-h', ' w1');
    await patch('r759-h', ' w2');
    const stale = await call('index_patch', { id: 'r759-h', op: 'append', text: ' LOST UPDATE', expectedRevision: held });
    expect(stale.error, `a pre-reset token (r${held}) was accepted against content it never read: ${JSON.stringify(stale)}`).toBe('precondition_failed');
  });
});

/** The R6/R7 publish primitive. Loaded by a variable path, so tsc passes on a branch that has no such module yet. */
interface RestoreRequest {
  livePath: string; sourcePath: string | null; safetyPath: string; stagingDir: string;
  auditAction: string; auditIds?: string[]; publishBudgetMs?: number;
}
interface RestorePrimitive {
  restoreSqliteCatalog(req: RestoreRequest): Promise<unknown>;
  publishBackoffMs(k: number, jitter: number): number;
  MAX_PUBLISH_ATTEMPTS: number;
}
const PRIMITIVE = '../../services/storage/sqliteRestore.js';

describe('#759 R7: the publish retries a busy destination, then refuses (unit, the primitive)', { timeout: 30_000 }, () => {
  /**
   * One publish attempt on a loaded runner, rounded up. Measured on the self-hosted CI host with
   * ~8 jobs pinning the CPU: 520 ms across 2 attempts (job 137036835236), ~260 ms each.
   */
  const LOADED_ATTEMPT_MS = 500;
  /**
   * Test-set, so production's default (BUSY_TIMEOUT_MS) is untouched. Derived from the attempt cost, not
   * picked: 5a must reach a second attempt and 5b a post-release one, and each needs one attempt plus a
   * backoff inside the budget. At 400 ms two loaded attempts spent it, and 5b refused a lock released
   * during the first (job 137036835236).
   */
  const BUDGET = 4 * LOADED_ATTEMPT_MS;
  /**
   * The most attempts a budget allows: production's backoff schedule at its jitter floor, with attempts
   * costing nothing. A slower host only lowers it. 9 for 2000 ms at R7's min(500, 25 * 2^k) ms -20%.
   */
  const maxAttemptsIn = (budget: number, backoffMs: RestorePrimitive['publishBackoffMs']): number => {
    let waited = 0;
    for (let n = 1; ; n++) { waited += backoffMs(n - 1, 0); if (waited > budget) return n; }
  };
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  let auditFile = '';

  beforeEach(() => {
    auditFile = path.join(sandbox, 'audit.log');
    process.env.INDEX_SERVER_AUDIT_LOG = auditFile;
    reloadRuntimeConfig();
    backupProbe.attemptCostMs = 0;
  });
  afterEach(() => { backupProbe.attemptCostMs = 0; });

  async function primitive(): Promise<RestorePrimitive['restoreSqliteCatalog']> {
    return (await import(/* @vite-ignore */ PRIMITIVE) as RestorePrimitive).restoreSqliteCatalog;
  }
  async function schedule(): Promise<Pick<RestorePrimitive, 'publishBackoffMs' | 'MAX_PUBLISH_ATTEMPTS'>> {
    return await import(/* @vite-ignore */ PRIMITIVE) as RestorePrimitive;
  }

  /** Another server mid-write: a second raw connection holding the live DB's write lock. */
  function holdWriteLock(): DatabaseSync {
    const h = new DatabaseSync(dbPath);
    h.exec('BEGIN IMMEDIATE');
    return h;
  }

  /** The live DB at the row level, read by a fresh read-only connection. */
  function liveState(): Rec {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const all = (sql: string): unknown[] => db.prepare(sql).all();
    try {
      return {
        instructions: all('SELECT * FROM instructions ORDER BY id'),
        archive: all('SELECT * FROM instructions_archive ORDER BY id'),
        hwm: all('SELECT * FROM instruction_revision_hwm ORDER BY instruction_id'),
        revisions: all('SELECT instruction_id, revision FROM instruction_revisions ORDER BY instruction_id, revision'),
        indexVersion: (db.prepare('SELECT value FROM metadata WHERE key = ?').get('index_version') as { value?: string } | undefined)?.value,
      };
    } finally { db.close(); }
  }

  /** sha256 of index.db and its -wal: evidence only. Taken while the lock is held, so no close checkpoints the file. */
  const fileHashes = (): string => ['', '-wal'].map(x => {
    const p = dbPath + x;
    return fs.existsSync(p) ? `${path.basename(p)}=${createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 12)}` : `${path.basename(p)}=absent`;
  }).join(' ');

  const auditEntries = (action: string): Rec[] => (fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').split('\n') : [])
    .filter(Boolean).map(l => JSON.parse(l) as Rec).filter(e => e.action === action);

  for (const [kind, attemptCostMs] of [['restore', 0], ['reset', 0], ['restore', LOADED_ATTEMPT_MS]] as const) {
    const label = attemptCostMs ? `${kind}-loaded` : kind;
    it(`5a-${label}. the lock outlasts the budget: catalog_busy after retrying, and the live DB is unchanged`, async () => {
      await add('r759-a');
      await add('r759-h', { body: 'v1' });
      const name = await backup();
      await patch('r759-h', ' v2');
      await add('r759-c');
      closeStoreHandles();
      closeUsagePersistence();
      expect(dbIds(), 'fixture: the live rows').toEqual(['r759-a', 'r759-c', 'r759-h']);
      const restoreSqliteCatalog = await primitive();

      const stagingDir = path.join(sandbox, 'staging');
      const safetyPath = path.join(backups, `pre-${kind}-5a`, 'index.db');
      const holder = holdWriteLock();
      let held = true;
      const release = (): void => { if (held) { held = false; holder.exec('ROLLBACK'); holder.close(); } };
      // Held until the race below settles, then released (a NO_DEADLINE retry lands after that). Not on a
      // timer: one armed here falls due during the synchronous prefix below (liveState, fileHashes, and the
      // restore's stage, snapshot and first attempt), and on a loaded runner it released the lock inside the
      // race window, so the restore published (run 44965834006, attempts: 2).
      const before = liveState();
      const hashBefore = fileHashes();

      backupProbe.attemptCostMs = attemptCostMs;
      const t0 = Date.now();
      const settled = restoreSqliteCatalog({
        livePath: dbPath, sourcePath: kind === 'restore' ? path.join(backups, name, 'index.db') : null, safetyPath, stagingDir,
        auditAction: `sqlite/${kind}`, auditIds: kind === 'restore' ? [name] : undefined, publishBudgetMs: BUDGET,
      }).then(r => ({ resolved: r }), (e: unknown) => ({ rejected: e as Rec }));
      const raced = await Promise.race([settled, sleep(3 * BUDGET).then(() => 'timeout' as const)]);
      const settledMs = Date.now() - t0;
      backupProbe.attemptCostMs = 0;
      const after = liveState();
      const hashAfter = fileHashes();
      release();
      await settled; // a retry with no deadline lands once the lock is gone; let it finish before the sandbox goes

      expect(raced, `no refusal within 3x the publishBudgetMs (${3 * BUDGET} ms) while the lock was held: the retry has no deadline`).not.toBe('timeout');
      const outcome = raced as { resolved?: unknown; rejected?: Rec };
      expect(outcome.rejected, `the ${kind} published through another connection's write lock: ${JSON.stringify(outcome.resolved)}`).toBeDefined();
      const err = outcome.rejected!;
      expect(err.code, `the refusal is not typed catalog_busy: ${String(err.message)}`).toBe('catalog_busy');
      expect(Number(err.attempts), `the ${kind} gave up after ${String(err.attempts)} attempt(s): it never retried`).toBeGreaterThan(1);
      const { publishBackoffMs, MAX_PUBLISH_ATTEMPTS } = await schedule();
      const maxAttempts = maxAttemptsIn(BUDGET, publishBackoffMs);
      expect(maxAttempts, `fixture: a ${BUDGET} ms budget allows ${maxAttempts} attempts, not fewer than the ${MAX_PUBLISH_ATTEMPTS}-attempt cap, so the cap and not the budget could be what stops the retries`).toBeLessThan(MAX_PUBLISH_ATTEMPTS);
      expect(Number(err.attempts), `the ${kind} made ${String(err.attempts)} attempts in ${String(err.elapsedMs)} ms, more than a ${BUDGET} ms budget allows (${maxAttempts}): the budget did not stop it`).toBeLessThanOrEqual(maxAttempts);
      expect(String(err.message), 'the operator sees node:sqlite\'s "not an error"').not.toMatch(/not an error/);

      console.info(`[759-R7-5a-${label}] attempts=${String(err.attempts)} elapsedMs=${String(err.elapsedMs)} settledMs=${settledMs} rowsEqual=${JSON.stringify(after) === JSON.stringify(before)} before[${hashBefore}] after[${hashAfter}]`);
      expect(after, 'the live DB changed under a refused publish (rows, archive, hwm, history or index_version)').toEqual(before);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try { expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok'); } finally { db.close(); }
      expect(journalMode(), 'the live DB left WAL mode after a refused publish').toBe('wal');
      expect(fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : [], 'the staged copy was left behind').toEqual([]);
      expect(fs.existsSync(safetyPath), 'the pre-restore safety copy the refusal names was not kept').toBe(true);
      const failed = auditEntries(`sqlite/${kind}_failed`).filter(e => (e.meta as Rec | undefined)?.code === 'catalog_busy');
      expect(failed, `no sqlite/${kind}_failed audit line with code catalog_busy: ${JSON.stringify(auditEntries(`sqlite/${kind}_failed`))}`).toHaveLength(1);
    });
  }

  for (const attemptCostMs of [0, LOADED_ATTEMPT_MS]) it(`5b${attemptCostMs ? '-loaded' : ''}. the lock is released within the budget: the restore lands, serves the backup, and carries the holder's mark`, async () => {
    await add('r759-a');
    await add('r759-h', { body: 'v1' });
    const name = await backup();
    await patch('r759-h', ' v2');
    const premax = await patch('r759-h', ' v3');
    expect(premax, 'fixture: r759-h before the restore').toBe(3);
    await add('r759-c');
    closeStoreHandles();
    closeUsagePersistence();
    const restoreSqliteCatalog = await primitive();

    // The holder raises r759-h's high-water inside its transaction: invisible to any mark read before it commits.
    const holder = holdWriteLock();
    raiseSqliteHighWater(holder, 'r759-h', premax + 5);
    let held = true;
    let committedAt = 0;
    let callsAtCommit = 0;
    let commitRetry: NodeJS.Immediate | undefined;
    backupProbe.calls = 0;
    backupProbe.settled = 0;
    backupProbe.attemptCostMs = attemptCostMs;
    const t0 = Date.now();
    const p = restoreSqliteCatalog({
      livePath: dbPath, sourcePath: path.join(backups, name, 'index.db'), safetyPath: path.join(backups, 'pre-restore-5b', 'index.db'),
      stagingDir: path.join(sandbox, 'staging'), auditAction: 'sqlite/restore', auditIds: [name], publishBudgetMs: BUDGET,
    });
    // The call returns at its first await, the first publish attempt. The holder commits once that attempt
    // has met the lock and been refused, at the first moment no attempt is in flight: inside the first
    // backoff wait. Ordered on the attempts, not on a clock, so a slow attempt cannot move the commit past
    // the decision to retry; only the budget decides that.
    const commitWhenIdle = (): void => {
      if (backupProbe.settled < 1 || backupProbe.inFlight > 0) { commitRetry = setImmediate(commitWhenIdle); return; }
      held = false; holder.exec('COMMIT'); holder.close(); committedAt = Date.now(); callsAtCommit = backupProbe.calls;
    };
    commitRetry = setImmediate(commitWhenIdle);
    let failure: unknown;
    try { await p; } catch (e) { failure = e; } finally {
      clearImmediate(commitRetry);
      backupProbe.attemptCostMs = 0;
      if (held) { held = false; holder.exec('ROLLBACK'); holder.close(); }
    }
    const resolvedAt = Date.now();

    expect(failure, `the restore refused although the lock was released after its first attempt, ${committedAt ? committedAt - t0 : '(never)'} ms into a ${BUDGET} ms budget: ${(failure as Error | undefined)?.message}`).toBeUndefined();
    expect(committedAt > 0 && resolvedAt >= committedAt && callsAtCommit >= 1 && backupProbe.calls > callsAtCommit, `fixture: the restore never met the lock (backup() calls: ${backupProbe.calls}, at the commit: ${callsAtCommit})`).toBe(true);
    expect(dbIds(), 'the DB after the restore does not hold exactly the backup\'s rows').toEqual(['r759-a', 'r759-h']);
    expect(servedIds(), 'this process after the restore').toEqual(['r759-a', 'r759-h']);

    const next = await patch('r759-h', ' w1');
    expect(next, `the next write on r759-h took r${next}, not above the r${premax + 5} high-water the lock holder committed during the wait: the marks were read before the wait`).toBeGreaterThan(premax + 5);
    await patch('r759-h', ' w2');
    const stale = await call('index_patch', { id: 'r759-h', op: 'append', text: ' LOST UPDATE', expectedRevision: premax });
    expect(stale.error, `a pre-restore token (r${premax}) was accepted against content it never read: ${JSON.stringify(stale)}`).toBe('precondition_failed');
  });
});
