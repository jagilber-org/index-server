/**
 * #759 R6, one row per restore step (Tank, for the single-piece mutants on #825). The rows in
 * issue759SqliteRestore.spec.ts stay green when some steps of restoreSqliteCatalog are removed on their
 * own; each row here is red on its own when that step is removed:
 *
 *  a. stage takes a consistent snapshot of the backup: a legacy raw-copy backup (index.db + index.db-wal,
 *     rows committed only in the -wal) restores every committed row. A plain file copy of index.db drops them.
 *  b. stage opens the staged copy through SqliteStore, so an older backup is migrated in staging: after
 *     restoring a schema-4 backup (pre-#677 FTS, pre-S3 history tables) the live DB is at SCHEMA_VERSION
 *     and the next writes work.
 *  c. stage refuses a backup stamped by a newer schema: non-200 naming the schema, the live DB unchanged.
 *     (SqliteStore would otherwise restamp it to SCHEMA_VERSION and the restore would report success.)
 *  e. the marks read every source: an id whose highest revision is held by ONE of active / archive /
 *     history / high-water (the others empty, as in a DB whose high-water table lags its rows) still
 *     continues past it after the restore.
 *
 * Not here: invalidate() alone is equivalent. The restore always publishes a new index_version, every
 * ensureLoaded() compares it with no throttle, and every writeEntry caller reads through ensureLoaded()
 * first, so no read or write in this process sees the pre-restore catalog without it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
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
import { SCHEMA_VERSION } from '../../services/storage/sqliteSchema';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';
import type { InstructionEntry } from '../../models/instruction';

type Rec = Record<string, unknown>;

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH',
  'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_ADMIN_API_KEY', 'INDEX_SERVER_AUTO_SEED',
  'INDEX_SERVER_SQLITE_MIGRATE_ON_START'] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

const TMP = path.join(process.cwd(), 'tmp');
let sandbox = '';
let dbPath = '';
let backups = '';
let server: http.Server | null = null;
let base = '';
const cleanup: Array<() => void> = [];

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

const AUTHOR = (id: string, extra: Rec = {}): Rec => ({ id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['issue759'], ...extra });

async function add(id: string, extra: Rec = {}): Promise<Rec> {
  const r = await call('index_add', { entry: AUTHOR(id, extra), overwrite: true, lax: true });
  expect(r.error, `add ${id}: ${JSON.stringify(r)}`).toBeUndefined();
  return r;
}
async function patch(id: string, text: string): Promise<number> {
  const r = await call('index_patch', { id, op: 'append', text });
  expect(r.error, `patch ${id}: ${JSON.stringify(r)}`).toBeUndefined();
  return Number(r.contentRevision);
}

const servedIds = (): string[] => ensureLoaded().list.map(e => e.id).filter(id => id.startsWith('r759-')).sort();

function dbIds(p = dbPath): string[] {
  const db = new DatabaseSync(p, { readOnly: true });
  try {
    return (db.prepare("SELECT id FROM instructions WHERE id LIKE 'r759-%' ORDER BY id").all() as { id: string }[]).map(r => r.id);
  } finally { db.close(); }
}
function idsOrReason(p: string): string[] | string {
  try { return dbIds(p); } catch (e) { return `unreadable: ${(e as Error).message}`; }
}
function dbMeta(key: string, p = dbPath): string | undefined {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return (db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value?: string } | undefined)?.value; } finally { db.close(); }
}
function tableNames(p = dbPath): string[] {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name).sort(); } finally { db.close(); }
}
function ftsColumns(p = dbPath): string[] {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return (db.prepare("SELECT name FROM pragma_table_info('instructions_fts')").all() as { name: string }[]).map(r => r.name); } finally { db.close(); }
}

async function post(route: string, body?: Rec): Promise<{ status: number; body: Rec }> {
  const res = await fetch(`${base}/api${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() as Rec };
}
async function backup(): Promise<string> {
  const r = await post('/sqlite/backup');
  expect({ status: r.status, success: r.body.success }, `POST /sqlite/backup failed: ${JSON.stringify(r.body)}`).toEqual({ status: 200, success: true });
  return path.basename(String(r.body.backupDir));
}
async function restore(backupName: string): Promise<void> {
  const r = await post('/sqlite/restore', { backupName });
  expect({ status: r.status, success: r.body.success }, `POST /sqlite/restore failed: ${JSON.stringify(r.body)}`).toEqual({ status: 200, success: true });
}

/** Rows written straight through a store (no handler), as another server or an older build would. */
function writeRows(store: SqliteStore, ids: string[], extra: (id: string) => Partial<InstructionEntry> = () => ({})): void {
  const now = '2026-11-20T00:00:00.000Z';
  for (const id of ids) {
    store.write({ id, title: `T ${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['issue759'],
      contentType: 'instruction', sourceHash: '', schemaVersion: '4', createdAt: now, updatedAt: now, ...extra(id) } as InstructionEntry);
  }
}

beforeAll(async () => {
  await import('../../services/handlers.instructions.js');
  await import('../../services/instructions.dispatcher.js');
  forceBootstrapConfirmForTests('issue759-restore-pieces');
});

beforeEach(async () => {
  fs.mkdirSync(TMP, { recursive: true });
  sandbox = fs.mkdtempSync(path.join(TMP, 'issue759p-'));
  backups = path.join(sandbox, 'backups');
  dbPath = path.join(sandbox, 'db', 'index.db');
  fs.mkdirSync(path.join(sandbox, 'catalog'), { recursive: true });
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  Object.assign(process.env, {
    INDEX_SERVER_DIR: path.join(sandbox, 'catalog'), INDEX_SERVER_BACKUPS_DIR: backups, INDEX_SERVER_STORAGE_BACKEND: 'sqlite',
    INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_SQLITE_VEC_PATH: path.join(sandbox, 'db', 'embeddings.db'),
    INDEX_SERVER_MUTATION: '1', INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0',
  });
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
  _resetIndexContextProcessLatches();
  closeStoreHandles();
  closeUsagePersistence();
  invalidate();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows: a handle the product leaked; the dir is under tmp/ */ }
});

afterAll(() => { invalidate(); });

describe('#759 R6 stage', { timeout: 30_000 }, () => {
  it('a. a legacy raw-copy backup (index.db + index.db-wal, rows only in the -wal) restores every committed row', async () => {
    await add('r759-live');
    // The legacy auto-backup: copyFileSync of index.db, then of -wal, while a writer held committed rows in its -wal.
    const src = path.join(sandbox, 'legacy-src', 'index.db');
    fs.mkdirSync(path.dirname(src), { recursive: true });
    const writer = new SqliteStore(src);
    cleanup.push(() => writer.close());
    const committed = Array.from({ length: 20 }, (_, i) => `r759-w${String(i).padStart(2, '0')}`);
    writeRows(writer, committed);
    expect(fs.statSync(`${src}-wal`).size, 'fixture: the rows are still in the writer\'s -wal').toBeGreaterThan(0);
    const dir = path.join(backups, 'legacy-raw');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(src, path.join(dir, 'index.db'));
    fs.copyFileSync(`${src}-wal`, path.join(dir, 'index.db-wal'));
    const mainOnly = path.join(sandbox, 'main-only.db');
    fs.copyFileSync(src, mainOnly);
    expect(idsOrReason(mainOnly), 'fixture: the backup\'s index.db alone already holds the rows, so this row cannot tell a snapshot from a file copy').not.toEqual(committed);

    await restore('legacy-raw');

    expect(dbIds(), 'the restore dropped rows committed only in the backup\'s -wal: it staged index.db by file copy, not a snapshot').toEqual(committed);
    expect(servedIds(), 'this process after restoring a raw-copy backup').toEqual(committed);
  });

  it('b. a schema-4 backup (pre-#677 FTS, no revision-history tables) is migrated in staging: the live DB is at SCHEMA_VERSION and writes work', async () => {
    await add('r759-live');
    const old = path.join(backups, 'schema-4', 'index.db');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    const s = new SqliteStore(old);
    writeRows(s, ['r759-s1', 'r759-s2'], id => ({ semanticSummary: `zebrafinch summary of ${id}` }));
    s.close();
    // Wind the DB back to schema 4: FTS without semantic_summary (#677), and from before the S3 history tables.
    const db = new DatabaseSync(old);
    try {
      db.exec(`PRAGMA journal_mode=DELETE;
        DROP TRIGGER instructions_ai; DROP TRIGGER instructions_ad; DROP TRIGGER instructions_au; DROP TABLE instructions_fts;
        CREATE VIRTUAL TABLE instructions_fts USING fts5(id, title, body, categories, content='instructions', content_rowid='rowid');
        CREATE TRIGGER instructions_ai AFTER INSERT ON instructions BEGIN
          INSERT INTO instructions_fts(rowid, id, title, body, categories) VALUES (new.rowid, new.id, new.title, new.body, new.categories); END;
        CREATE TRIGGER instructions_ad AFTER DELETE ON instructions BEGIN
          INSERT INTO instructions_fts(instructions_fts, rowid, id, title, body, categories) VALUES('delete', old.rowid, old.id, old.title, old.body, old.categories); END;
        CREATE TRIGGER instructions_au AFTER UPDATE ON instructions BEGIN
          INSERT INTO instructions_fts(instructions_fts, rowid, id, title, body, categories) VALUES('delete', old.rowid, old.id, old.title, old.body, old.categories);
          INSERT INTO instructions_fts(rowid, id, title, body, categories) VALUES (new.rowid, new.id, new.title, new.body, new.categories); END;
        INSERT INTO instructions_fts(instructions_fts) VALUES('rebuild');
        DROP TABLE instruction_revisions; DROP TABLE instruction_revision_events;
        UPDATE metadata SET value = '4' WHERE key = 'schema_version';`);
    } finally { db.close(); }
    expect({ schema: dbMeta('schema_version', old), fts: ftsColumns(old), history: tableNames(old).includes('instruction_revisions') },
      'fixture').toEqual({ schema: '4', fts: ['id', 'title', 'body', 'categories'], history: false });

    await restore('schema-4');

    // Read before anything in this process reopens the DB: a SqliteStore open of the live DB would migrate it there.
    const after = { schema: dbMeta('schema_version'), fts: ftsColumns(), tables: tableNames().filter(t => t.startsWith('instruction_revision')) };
    expect(after, 'the live DB after restoring a schema-4 backup was not migrated: staging was published as backed up').toEqual({
      schema: SCHEMA_VERSION, fts: ['id', 'title', 'semantic_summary', 'body', 'categories'], tables: ['instruction_revision_events', 'instruction_revision_hwm', 'instruction_revisions'],
    });
    const live = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const hits = (live.prepare("SELECT id FROM instructions_fts WHERE instructions_fts MATCH 'semantic_summary:zebrafinch' ORDER BY id").all() as { id: string }[]).map(r => r.id);
      expect(hits, 'the restored rows\' semantic summaries are not in the live FTS index (no FTS rebuild in staging)').toEqual(['r759-s1', 'r759-s2']);
    } finally { live.close(); }
    expect(servedIds(), 'this process after restoring the schema-4 backup').toEqual(['r759-s1', 'r759-s2']);
    expect(await patch('r759-s1', ' after the restore'), 'a patch of a restored row').toBeGreaterThan(1);
    await add('r759-new');
    expect(dbIds(), 'the DB after the restore and two writes').toEqual(['r759-new', 'r759-s1', 'r759-s2']);
  });

  it('c. a backup stamped by a newer schema is refused: non-200 naming the schema, and the live DB is unchanged', async () => {
    await add('r759-a');
    await add('r759-b');
    const name = await backup();
    const stamped = path.join(backups, name, 'index.db');
    const db = new DatabaseSync(stamped);
    try { db.prepare("UPDATE metadata SET value = '99' WHERE key = 'schema_version'").run(); } finally { db.close(); }
    expect(dbMeta('schema_version', stamped), 'fixture').toBe('99');
    await add('r759-c');
    const before = { ids: dbIds(), schema: dbMeta('schema_version'), token: dbMeta('index_version') };
    expect(before.schema, 'precondition').toBe(SCHEMA_VERSION);

    const r = await post('/sqlite/restore', { backupName: name });

    expect({ status: r.status, success: r.body.success }, `a backup from a newer schema (99) was restored: ${JSON.stringify(r.body)}`).not.toEqual({ status: 200, success: true });
    expect(r.body.success).toBe(false);
    expect(String(r.body.error), 'the refusal does not say the backup\'s schema is newer').toMatch(/schema 99\b/);
    expect({ ids: dbIds(), schema: dbMeta('schema_version'), token: dbMeta('index_version') }, 'a refused restore changed the live DB').toEqual(before);
    expect(servedIds(), 'this process after a refused restore').toEqual(['r759-a', 'r759-b', 'r759-c']);
  });
});

describe('#759 R6 marks: every source of an id\'s highest revision is carried', { timeout: 30_000 }, () => {
  type Source = 'active' | 'archive' | 'history' | 'hwm';
  const ID = 'r759-h';

  /** The id's highest revision in each mark source of the live DB (null: none there). */
  function liveMarks(): Record<Source, number | null> {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const one = (sql: string): number | null => {
      const v = (db.prepare(sql).get(ID) as { r?: number | null } | undefined)?.r;
      return v === undefined || v === null ? null : Number(v);
    };
    try {
      return {
        active: one('SELECT content_revision AS r FROM instructions WHERE id = ?'),
        archive: one('SELECT content_revision AS r FROM instructions_archive WHERE id = ?'),
        history: one('SELECT MAX(revision) AS r FROM instruction_revisions WHERE instruction_id = ?'),
        hwm: one('SELECT max_revision AS r FROM instruction_revision_hwm WHERE instruction_id = ?'),
      };
    } finally { db.close(); }
  }

  /**
   * r759-h at r1 in the backup and r3 live, then left in `source` only: the other sources are emptied
   * for it, as in a DB whose high-water table lags its rows. Restores, and returns the one mark.
   */
  async function onlyIn(source: Source): Promise<number> {
    await add(ID, { body: 'v1' });
    const name = await backup();
    await patch(ID, ' v2');
    expect(await patch(ID, ' v3'), 'fixture: the live revision').toBe(3);
    if (source === 'archive') {
      const r = await call('index_archive', { ids: [ID] });
      expect(r.error, `archive: ${JSON.stringify(r)}`).toBeUndefined();
    }
    if (source === 'hwm') {
      const r = await call('index_remove', { ids: [ID], mode: 'purge' });
      expect(r.removed, `purge: ${JSON.stringify(r)}`).toBe(1);
    }
    // As 1d: this process's handles closed, so the row measures the marks alone, not a stale handle.
    closeStoreHandles();
    closeUsagePersistence();
    const db = new DatabaseSync(dbPath);
    try {
      // A purge drops the history too, so the history-only shape is built directly: the row deleted, its history kept.
      if (source === 'history') db.prepare('DELETE FROM instructions WHERE id = ?').run(ID);
      if (source !== 'hwm') db.prepare('DELETE FROM instruction_revision_hwm WHERE instruction_id = ?').run(ID);
      if (source !== 'history') db.prepare('DELETE FROM instruction_revisions WHERE instruction_id = ?').run(ID);
    } finally { db.close(); }
    const marks = liveMarks();
    const others = (Object.keys(marks) as Source[]).filter(s => s !== source && marks[s] !== null);
    expect({ mark: marks[source] !== null && marks[source]! >= 2, others }, `fixture: r759-h's marks are ${JSON.stringify(marks)}`).toEqual({ mark: true, others: [] });

    await restore(name);
    invalidate();
    return marks[source]!;
  }

  for (const source of ['active', 'archive', 'history', 'hwm'] as const) {
    it(`e-${source}. an id whose highest revision is held only by ${source} continues past it after the restore`, async () => {
      const mark = await onlyIn(source);
      const next = await patch(ID, ' after the restore');
      expect(next, `the restore did not carry r759-h's ${source} mark (r${mark}): the next write reused a number <= ${mark}`).toBeGreaterThan(mark);
    });
  }
});
