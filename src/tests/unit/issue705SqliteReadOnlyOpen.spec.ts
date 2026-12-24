/**
 * Issue #705: under INDEX_SERVER_MUTATION=0 the sqlite stores open an existing
 * DB read-only. Before the fix every constructor opened read-write and ran
 * PRAGMA journal_mode=WAL, CREATE TABLE, ALTER TABLE ADD COLUMN and the
 * schema_version stamp, so a read-only server migrated an older index.db.
 *
 * Every read-only row applies the #705 ruling (readOnlyViolations): index.db
 * sha256-identical and its journal-mode header unchanged; a rollback-journal
 * DB gets no side file at all; on a WAL DB a -wal the read creates must be 0
 * bytes, a pre-existing -wal byte-identical, and -shm is allowed. Every row
 * has a read-write control on an identical copy that must change the disk, so
 * no row can pass because the probe never touched the DB.
 *
 * Store-level contract. The #673 harness (issue673ReadOnlyNoDurableWrites)
 * drives the same thing end-to-end through the tools.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'child_process';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { SqliteUsageStore } from '../../services/storage/sqliteUsageStore';
import { SqliteEmbeddingStore } from '../../services/storage/sqliteEmbeddingStore';
import { SCHEMA_VERSION } from '../../services/storage/sqliteSchema';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { getStoreForDir, closeStoreHandles } from '../../services/storage/storeHandles';
import { openSqliteReadOnly } from '../../services/storage/sqliteReadOnly';
import { readPersistedUsage, closeUsagePersistence } from '../../services/usagePersistence';
import { resetEmbeddingStore } from '../../services/storage/factory';
import { getInstructionEmbeddings } from '../../services/embeddingService';
import type { IEmbeddingStore, EmbeddingCacheData } from '../../services/storage/types';
import { hasSqliteVec } from './storage/sqliteVecAvailable';
import type { InstructionEntry } from '../../models/instruction';

const ROOT = path.join(process.cwd(), 'tmp', `issue705-${process.pid}-${Date.now()}`);
const itVec = hasSqliteVec ? it : it.skip; // SKIP_OK: environment-gated: sqlite-vec native module required
const SIDE = ['-wal', '-shm', '-journal'];

function entry(id: string): InstructionEntry {
  const now = new Date().toISOString();
  return {
    id, title: `t ${id}`, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended',
    categories: ['issue705'], sourceHash: '', schemaVersion: '4', createdAt: now, updatedAt: now,
  } as InstructionEntry;
}

const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
/** Header bytes 18/19: 1 = rollback journal, 2 = WAL. */
const journalHeader = (dbPath: string) => [...fs.readFileSync(dbPath).subarray(18, 20)];

interface Footprint { db: string; header: number[]; wal: string | null; walBytes: number; side: string[] }
/** The DB's bytes, its journal-mode header, its -wal (hash and size) and which side files exist. */
function footprint(dbPath: string): Footprint {
  const walPath = `${dbPath}-wal`;
  const wal = fs.existsSync(walPath) ? sha(walPath) : null;
  return {
    db: sha(dbPath), header: journalHeader(dbPath), wal, walBytes: wal ? fs.statSync(walPath).size : 0,
    side: SIDE.filter(s => fs.existsSync(dbPath + s)),
  };
}

/**
 * What a read-only open did that the #705 ruling forbids, one line each so a
 * failure names it. Empty means clean.
 */
function readOnlyViolations(dbPath: string, before: Footprint): string[] {
  const now = footprint(dbPath), name = path.basename(dbPath), out: string[] = [];
  if (now.db !== before.db) out.push(`${name}: index.db bytes changed`);
  if (now.header.join() !== before.header.join()) out.push(`${name}: journal header ${before.header} -> ${now.header}`);
  if (now.side.includes('-journal') && !before.side.includes('-journal')) out.push(`${name}: -journal created`);
  if (before.header[0] === 1) {
    for (const s of ['-wal', '-shm']) if (now.side.includes(s) && !before.side.includes(s)) out.push(`${name}: ${s} created on a rollback-journal DB`);
  } else if (before.wal !== null) {
    if (now.wal !== before.wal) out.push(`${name}: pre-existing -wal changed`);
  } else if (now.wal !== null && now.walBytes > 0) {
    out.push(`${name}: -wal created with ${now.walBytes} bytes (frames written)`);
  }
  return out;
}

/**
 * Assert the read-only rules while the handle is OPEN and again after close.
 * After-close alone cannot fail for a read-write open: closing the last
 * connection checkpoints its frames into the DB file and deletes the -wal.
 */
function expectUntouchedAcrossClose(dbPath: string, before: Footprint, handle: { close(): void }) {
  expect(readOnlyViolations(dbPath, before).join('; '), 'read-only open, while open').toBe('');
  handle.close();
  expect(readOnlyViolations(dbPath, before).join('; '), 'read-only open, after close').toBe('');
}

/** Column names, read from a temp copy so the probe cannot add side files to the DB under test. */
const columns = (dbPath: string, table: string) => {
  const copy = path.join(ROOT, `probe-${crypto.randomUUID()}.db`);
  fs.copyFileSync(dbPath, copy);
  if (fs.existsSync(`${dbPath}-wal`)) fs.copyFileSync(`${dbPath}-wal`, `${copy}-wal`);
  const db = openSqliteReadOnly(copy);
  try { return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(r => r.name); } finally { db.close(); }
};

/**
 * A separate writer process that commits `id` into the catalog DB, touches
 * `versionFile` (as a writable server does), and holds its connection open
 * until released, so its frames stay in the -wal rather than being
 * checkpointed away by its close.
 */
async function startWriter(dbPath: string, id: string, versionFile?: string): Promise<{ release(): Promise<void> }> {
  const script = `
    const { DatabaseSync } = require('node:sqlite'); const fs = require('fs');
    const [dbPath, id, versionFile] = process.argv.slice(1);
    const db = new DatabaseSync(dbPath); db.exec('PRAGMA busy_timeout = 5000');
    const now = new Date().toISOString();
    db.prepare("INSERT INTO instructions (id, title, body, priority, audience, requirement, categories, content_type, source_hash, schema_version, created_at, updated_at) VALUES (?, ?, ?, 50, 'all', 'optional', '[\\"issue705\\"]', 'instruction', '', '4', ?, ?)").run(id, 'Issue705 ' + id, 'body for ' + id, now, now);
    if (versionFile) fs.writeFileSync(versionFile, Date.now() + '-writer');
    process.stdout.write('committed\\n');
    process.stdin.once('data', () => { db.close(); process.exit(0); });`;
  const child = spawn(process.execPath, ['-e', script, dbPath, id, versionFile ?? ''], { stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => { err += String(d); });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('committed')) resolve(); });
    child.on('exit', code => reject(new Error(`writer exited ${code} before committing: ${err}`)));
  });
  return {
    release: () => new Promise<void>(resolve => { child.once('exit', () => resolve()); child.stdin.write('go\n'); }),
  };
}

/**
 * A separate process that takes an EXCLUSIVE lock (inserting `id`), holds it
 * for `holdMs`, then commits and exits. Resolves `locked` once the lock is
 * held, and `done` once the process has exited.
 */
async function holdExclusiveLock(dbPath: string, id: string, holdMs: number): Promise<{ done: Promise<void> }> {
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const [dbPath, id, holdMs] = process.argv.slice(1);
    const db = new DatabaseSync(dbPath);
    db.exec('BEGIN EXCLUSIVE');
    const now = new Date().toISOString();
    db.prepare("INSERT INTO instructions (id, title, body, priority, audience, requirement, categories, content_type, source_hash, schema_version, created_at, updated_at) VALUES (?, ?, ?, 50, 'all', 'optional', '[]', 'instruction', '', '4', ?, ?)").run(id, 't ' + id, 'body ' + id, now, now);
    process.stdout.write('locked\\n');
    setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0); }, Number(holdMs));`;
  const child = spawn(process.execPath, ['-e', script, dbPath, id, String(holdMs)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => { err += String(d); });
  const done = new Promise<void>(resolve => child.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('locked')) resolve(); });
    child.once('exit', code => reject(new Error(`lock holder exited ${code} before locking: ${err}`)));
  });
  return { done };
}

let n = 0;
const dbFile = (name: string) => path.join(ROOT, `${++n}-${name}.db`);

/** A current-schema catalog DB as the server writes it (WAL), cleanly closed. */
function currentSchemaDb(name: string): string {
  const p = dbFile(name);
  const s = new SqliteStore(p);
  s.write(entry('issue705-a'));
  s.write(entry('issue705-b'));
  s.archive('issue705-b');
  s.close();
  return p;
}

/** Columns that initSchema() adds with ensureColumn: extensions, links and the #418 split counters. */
const LATER_COLUMNS = ['extensions', 'links', 'retrieved_count', 'applied_count', 'last_retrieved_at', 'last_applied_at'];

/**
 * An older DB: a real current one with the later columns dropped and
 * schema_version set back to 2. `archiveTable: false` also drops the archive
 * and usage tables, as on a v1 DB.
 */
function olderSchemaDb(name: string, opts: { archiveTable: boolean }): string {
  const p = dbFile(name);
  const s = new SqliteStore(p);
  s.write({ ...entry('issue705-old'), extensions: { x: 1 } } as InstructionEntry);
  s.close();
  const db = new DatabaseSync(p);
  for (const table of ['instructions', 'instructions_archive']) {
    for (const col of LATER_COLUMNS) db.exec(`ALTER TABLE ${table} DROP COLUMN ${col}`);
  }
  if (!opts.archiveTable) db.exec('DROP TABLE instructions_archive; DROP TABLE usage;');
  db.exec("UPDATE metadata SET value = '2' WHERE key = 'schema_version'");
  db.close();
  expect(columns(p, 'instructions'), 'precondition: later columns gone').not.toContain('extensions');
  return p;
}

/** A current-schema DB converted to rollback-journal mode. */
function rollbackJournalDb(name: string): string {
  const p = currentSchemaDb(name);
  const db = new DatabaseSync(p);
  db.exec('PRAGMA journal_mode=DELETE');
  db.close();
  expect(journalHeader(p), 'precondition: rollback-journal header').toEqual([1, 1]);
  return p;
}

const copy = (src: string, name: string) => { const p = dbFile(name); fs.copyFileSync(src, p); return p; };

beforeEach(() => { fs.mkdirSync(ROOT, { recursive: true }); });
const ENV_KEYS = ['INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_SQLITE_VEC_PATH'];
afterEach(() => {
  closeStoreHandles();
  closeUsagePersistence();
  resetEmbeddingStore();
  for (const k of ENV_KEYS) delete process.env[k];
  reloadRuntimeConfig();
});

function useSqlite(dbPath: string, mutation: boolean) {
  process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
  process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
  process.env.INDEX_SERVER_MUTATION = mutation ? '1' : '0';
  reloadRuntimeConfig();
}

describe('issue #705: catalog SqliteStore opens an existing DB read-only', () => {
  it('current-schema WAL DB: reads every entry; index.db, its header and the -wal stay clean', () => {
    const p = currentSchemaDb('current');
    const before = footprint(p);
    expect(before.side, 'precondition: cleanly closed, no side files').toEqual([]);
    const s = new SqliteStore(p, { readOnly: true });
    expect(s.load().entries.map(e => e.id)).toEqual(['issue705-a']);
    expect(s.listArchived().map(e => e.id)).toEqual(['issue705-b']);
    expect(s.computeArchiveHash()).toMatch(/^[0-9a-f]{64}$/);
    expectUntouchedAcrossClose(p, before, s);
  });

  // A read-write open of a CURRENT DB writes nothing either (every DDL is IF NOT
  // EXISTS, nothing to migrate or stamp; measured), so this row cannot tell the
  // two opens apart: the older-schema and rollback-journal rows do. Its control
  // proves the detector sees a real write on this DB.
  it('control: a commit on the same current-schema DB leaves frames the detector reports', () => {
    const p = currentSchemaDb('current-rw');
    const before = footprint(p);
    const s = new SqliteStore(p);
    s.write(entry('issue705-control'));
    const during = readOnlyViolations(p, before);
    s.close();
    expect(during.join('; '), 'control: a committed write was not detected — probe is vacuous').toMatch(/frames written/);
  });

  it('older-schema DB: read as-is, never migrated (no ALTER TABLE, no schema_version stamp)', () => {
    const p = olderSchemaDb('older', { archiveTable: true });
    const before = footprint(p);
    const colsBefore = columns(p, 'instructions');
    const s = new SqliteStore(p, { readOnly: true });
    const [e] = s.load().entries;
    expect(e.id).toBe('issue705-old');
    expect(e.extensions, 'a column the DB lacks reads as unset').toBeUndefined();
    expect(e.retrievedCount).toBeUndefined();
    expect(s.listArchived()).toEqual([]);
    expectUntouchedAcrossClose(p, before, s);
    expect(columns(p, 'instructions'), 'read-only open migrated columns').toEqual(colsBefore);
  });

  it('older-schema DB with no archive table: archive reads return empty instead of failing', () => {
    const p = olderSchemaDb('older-noarchive', { archiveTable: false });
    const before = footprint(p);
    const s = new SqliteStore(p, { readOnly: true });
    expect(s.getArchived('issue705-old')).toBeNull();
    expect(s.listArchived()).toEqual([]);
    expect(s.countArchived()).toBe(0);
    expectUntouchedAcrossClose(p, before, s);
  });

  it('control: a read-write open migrates the older-schema DB and stamps the version', () => {
    const p = olderSchemaDb('older-rw', { archiveTable: true });
    const before = footprint(p);
    new SqliteStore(p).close();
    expect(footprint(p).db, 'control: read-write open did not migrate — probe is vacuous').not.toBe(before.db);
    expect(columns(p, 'instructions')).toEqual(expect.arrayContaining(['extensions', 'links', 'retrieved_count']));
    const db = new DatabaseSync(p, { readOnly: true });
    expect((db.prepare("SELECT value FROM metadata WHERE key='schema_version'").get() as { value: string }).value).toBe(SCHEMA_VERSION);
    db.close();
  });

  it('rollback-journal DB: read-only open keeps the journal mode and creates no side file', () => {
    const p = rollbackJournalDb('journal');
    const before = footprint(p);
    const s = new SqliteStore(p, { readOnly: true });
    expect(s.load().entries.map(e => e.id)).toEqual(['issue705-a']);
    expectUntouchedAcrossClose(p, before, s);
    expect(journalHeader(p), 'read-only open switched the DB to WAL').toEqual([1, 1]);
  });

  it('control: a read-write open rewrites the rollback-journal header to WAL', () => {
    const p = rollbackJournalDb('journal-rw');
    new SqliteStore(p).close();
    expect(journalHeader(p), 'control: header still rollback — probe is vacuous').toEqual([2, 2]);
  });

  it('a DB with no instructions table is refused with an actionable error, and not created into', () => {
    const p = dbFile('empty');
    new DatabaseSync(p).close(); // zero-byte file: a valid, empty database
    const before = footprint(p);
    expect(() => new SqliteStore(p, { readOnly: true })).toThrow(/no instructions table.*INDEX_SERVER_MUTATION=1/s);
    expect(readOnlyViolations(p, before).join('; ')).toBe('');
  });

  it('a missing DB file is not created', () => {
    const p = dbFile('missing');
    expect(() => new SqliteStore(p, { readOnly: true })).toThrow(/does not create it/);
    expect(fs.existsSync(p)).toBe(false);
  });
});

/**
 * Convert a DB to rollback-journal mode. On such a DB any read-write open
 * (every store's PRAGMAs set journal_mode=WAL) rewrites the header, which the
 * read-only rules forbid, so a row on it can tell a read-write open from a
 * read-only one even when there is nothing to migrate.
 */
function toRollbackJournal(p: string): string {
  const db = new DatabaseSync(p);
  db.exec('PRAGMA journal_mode=DELETE');
  db.close();
  return p;
}

describe('issue #705: usage and embedding stores open read-only', () => {
  it('usage store: reads the usage table without touching the DB', () => {
    const p = currentSchemaDb('usage');
    const rw = new SqliteUsageStore(p);
    rw.increment('issue705-a');
    rw.close();
    toRollbackJournal(p);
    const before = footprint(p);
    const ro = new SqliteUsageStore(p, { readOnly: true });
    expect(Object.keys(ro.readAll())).toEqual(['issue705-a']);
    expectUntouchedAcrossClose(p, before, ro);
  });

  it('usage store: a DB without a usage table reads empty and is not given one', () => {
    const p = olderSchemaDb('usage-older', { archiveTable: false });
    const before = footprint(p);
    const ro = new SqliteUsageStore(p, { readOnly: true });
    expect(ro.readAll()).toEqual({});
    expectUntouchedAcrossClose(p, before, ro);
  });

  it('control: a read-write usage open runs DDL on the older DB', () => {
    const p = olderSchemaDb('usage-older-rw', { archiveTable: false });
    const before = footprint(p);
    new SqliteUsageStore(p).close();
    expect(footprint(p).db, 'control: read-write usage open changed nothing — probe is vacuous').not.toBe(before.db);
  });

  itVec('embedding store: loads vectors from an existing DB without touching it', () => {
    const p = dbFile('emb');
    const rw = new SqliteEmbeddingStore(p, 3);
    rw.save({ indexHash: 'h', modelName: 'm', entryHashes: { a: 'k' }, embeddings: { a: [1, 0, 0] } });
    rw.close();
    toRollbackJournal(p);
    const before = footprint(p);
    const ro = new SqliteEmbeddingStore(p, 3, { readOnly: true });
    expect(ro.load()?.embeddings).toEqual({ a: [1, 0, 0] });
    expect(ro.search(new Float32Array([1, 0, 0]), 1).map(r => r.id)).toEqual(['a']);
    expectUntouchedAcrossClose(p, before, ro);
  });

  itVec('embedding store: a corrupt DB is not deleted or rebuilt under read-only', () => {
    const p = dbFile('emb-corrupt');
    fs.writeFileSync(p, Buffer.alloc(4096, 0x5a));
    const before = footprint(p);
    expect(() => new SqliteEmbeddingStore(p, 3, { readOnly: true })).toThrow();
    expect(readOnlyViolations(p, before).join('; '), 'read-only open deleted or rewrote a corrupt embeddings DB').toBe('');
  });

  itVec('control: the read-write embedding open does rebuild that corrupt DB', () => {
    const p = dbFile('emb-corrupt-rw');
    fs.writeFileSync(p, Buffer.alloc(4096, 0x5a));
    const before = footprint(p);
    new SqliteEmbeddingStore(p, 3).close();
    expect(footprint(p).db, 'control: corrupt DB untouched — probe is vacuous').not.toBe(before.db);
  });
});

describe('issue #705: store handles are reused per (path, mode) and superseded ones are closed', () => {
  it('the same path and mode reuse one handle; a mode change closes it', () => {
    const p = currentSchemaDb('handles');
    useSqlite(p, false);
    const a = getStoreForDir(ROOT) as SqliteStore;
    // Identity, compared as booleans: on a mismatch vitest deep-compares the stores and trips over a closed DatabaseSync.
    expect(getStoreForDir(ROOT) === a, 'same (path, mode) must reuse the handle').toBe(true);
    useSqlite(p, true);
    const b = getStoreForDir(ROOT) as SqliteStore;
    expect(b === a, 'a mode change must open a new handle').toBe(false);
    expect(() => a.load(), 'the superseded handle was left open').toThrow(/not open/i);
  });

  it('a reused handle drops its row cache, so a write through another handle is visible', () => {
    const p = currentSchemaDb('handles-cache');
    useSqlite(p, true);
    const s = getStoreForDir(ROOT) as SqliteStore;
    expect(s.computeHash()).toBeTruthy();
    const other = new SqliteStore(p);
    other.write(entry('issue705-late'));
    other.close();
    expect((getStoreForDir(ROOT) as SqliteStore).get('issue705-late')?.id).toBe('issue705-late');
  });

  // The correctness immutable=1 would have broken (#705 ruling): another
  // process commits while the read-only handle is open, and still holds its
  // connection, so the row exists only as -wal frames.
  it('a reused read-only handle sees a commit another process makes while it is open', async () => {
    const p = currentSchemaDb('handles-writer');
    useSqlite(p, false);
    const ro = getStoreForDir(ROOT) as SqliteStore;
    expect(ro.get('issue705-new'), 'precondition: not there yet').toBeNull();
    const writer = await startWriter(p, 'issue705-new');
    try {
      const again = getStoreForDir(ROOT) as SqliteStore;
      expect(again === ro, 'same (path, mode) reuses the handle').toBe(true);
      expect(again.get('issue705-new')?.id, "the read-only handle did not see the other process's commit").toBe('issue705-new');
    } finally {
      await writer.release();
    }
  });

  // busy_timeout is per connection and the read-only open skips PRAGMAS, so it
  // must set it itself. Without it the read fails "database is locked" within
  // milliseconds of another process's lock. A rollback-journal DB, because an
  // EXCLUSIVE lock there blocks readers outright (a WAL DB lets them read).
  it('a read-only catalog read waits out another process\'s EXCLUSIVE lock instead of failing', async () => {
    const p = rollbackJournalDb('busy-catalog');
    const lock = await holdExclusiveLock(p, 'issue705-busy', 500);
    const started = Date.now();
    const s = new SqliteStore(p, { readOnly: true });
    const ids = s.load().entries.map(e => e.id);
    const waited = Date.now() - started;
    s.close();
    await lock.done;
    expect(ids, 'the read must succeed and see the committed row').toContain('issue705-busy');
    expect(waited, 'the read did not wait on the lock, so the probe never contended').toBeGreaterThan(200);
    expect(journalHeader(p), 'the read-only side switched the DB to WAL').toEqual([1, 1]);
    expect(SIDE.filter(sfx => fs.existsSync(p + sfx)), 'side files left after the lock cleared').toEqual([]);
  });

  it('a read-only usage read waits out another process\'s EXCLUSIVE lock instead of failing', async () => {
    const p = rollbackJournalDb('busy-usage');
    const lock = await holdExclusiveLock(p, 'issue705-busy-u', 500);
    const ro = new SqliteUsageStore(p, { readOnly: true });
    expect(() => ro.readAll(), 'the usage read failed under the lock').not.toThrow();
    ro.close();
    await lock.done;
  });

  it('read-only with no DB returns null and creates nothing', () => {
    const p = dbFile('handles-missing');
    useSqlite(p, false);
    expect(getStoreForDir(ROOT)).toBeNull();
    expect(fs.existsSync(p)).toBe(false);
  });
});

// The rows above construct the stores directly. These go through the wiring
// that decides the mode (usagePersistence, the embedding factory and
// embeddingService), which the store-level rows cannot see.
describe('issue #705: the callers open read-only under MUTATION=0', () => {
  /** A current-schema DB with usage rows, in rollback-journal mode (see toRollbackJournal). */
  function dbWithUsage(name: string): string {
    const p = currentSchemaDb(name);
    const u = new SqliteUsageStore(p);
    u.increment('issue705-a');
    u.close();
    return toRollbackJournal(p);
  }

  it('usagePersistence reads the usage table read-only: no change while its cached handle is open', () => {
    const p = dbWithUsage('seam-usage');
    const before = footprint(p);
    useSqlite(p, false);
    expect(Object.keys(readPersistedUsage())).toEqual(['issue705-a']);
    expect(readOnlyViolations(p, before).join('; '), 'readPersistedUsage under MUTATION=0').toBe('');
  });

  it('control: with mutation enabled the same read opens read-write and flips the header to WAL', () => {
    const p = dbWithUsage('seam-usage-rw');
    const before = footprint(p);
    useSqlite(p, true);
    readPersistedUsage();
    expect(readOnlyViolations(p, before).join('; '), 'control: read-write usage open left no trace — probe is vacuous').toMatch(/journal header/);
  });

  /** A spy store: records whether anything tried to persist. */
  function spyStore(): IEmbeddingStore & { saves: number } {
    return { saves: 0, load: () => null, save(this: { saves: number }, _d: EmbeddingCacheData) { this.saves++; }, search: () => [], close: () => {} };
  }
  const embedFn = async () => new Float32Array([1, 0, 0]);
  const embedOnce = (store: IEmbeddingStore) =>
    getInstructionEmbeddings([entry('issue705-emb')], `h-${++n}`, ROOT, 'test-model', ROOT, 'cpu', false, embedFn, store);

  it('embeddingService does not persist vectors under MUTATION=0, but still returns them', async () => {
    useSqlite(dbFile('seam-emb-unused'), false);
    const store = spyStore();
    const out = await embedOnce(store);
    expect(Object.keys(out)).toEqual(['issue705-emb']);
    expect(store.saves, 'embedding cache persisted under MUTATION=0').toBe(0);
  });

  it('control: with mutation enabled the same computation persists', async () => {
    useSqlite(dbFile('seam-emb-unused-rw'), true);
    const store = spyStore();
    await embedOnce(store);
    expect(store.saves, 'control: nothing persisted — probe is vacuous').toBe(1);
  });

  // The factory lazy-requires './sqliteEmbeddingStore.js', which does not
  // resolve against the TypeScript sources under vitest, so from src it always
  // falls back to the JSON store and a sqlite row would pass vacuously. These
  // rows drive the BUILT factory (dist/, which the suite setup builds), the
  // module production actually runs.
  function distFactory(vecPath: string, mutation: boolean) {
    const dist = path.join(process.cwd(), 'dist');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rc = require(path.join(dist, 'config', 'runtimeConfig.js')) as { reloadRuntimeConfig(): void };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const f = require(path.join(dist, 'services', 'storage', 'factory.js')) as { getEmbeddingStore(): IEmbeddingStore; resetEmbeddingStore(): void };
    useSqlite(dbFile('seam-vec-catalog'), mutation);
    process.env.INDEX_SERVER_SQLITE_VEC_PATH = vecPath;
    rc.reloadRuntimeConfig();
    f.resetEmbeddingStore();
    const store = f.getEmbeddingStore();
    return { store, done: () => { store.close(); f.resetEmbeddingStore(); } };
  }

  itVec('the embedding factory does not create embeddings.db under MUTATION=0', () => {
    const vec = dbFile('seam-vec-missing');
    const { store, done } = distFactory(vec, false);
    store.load();
    done();
    expect(fs.existsSync(vec), 'read-only runtime created embeddings.db').toBe(false);
  });

  // F13: the factory has no missing-embeddings.db guard (the read-only open
  // refuses a missing file by itself). This control pins that deleting the guard
  // left MUTATION=1 alone: writes on still create embeddings.db.
  itVec('control: with mutation enabled the factory (no missing-file guard) still creates embeddings.db', () => {
    const vec = dbFile('seam-vec-missing-rw');
    const { store, done } = distFactory(vec, true);
    expect(store.constructor.name, 'control: factory did not pick the sqlite store — probe is vacuous').toBe('SqliteEmbeddingStore');
    done();
    expect(fs.existsSync(vec), 'control: no embeddings.db — probe is vacuous').toBe(true);
  });

  itVec('the embedding factory opens an existing embeddings.db read-only', () => {
    const vec = dbFile('seam-vec');
    const rw = new SqliteEmbeddingStore(vec);
    rw.save({ indexHash: 'h', modelName: 'm', entryHashes: { a: 'k' }, embeddings: { a: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)) } });
    rw.close();
    toRollbackJournal(vec);
    const before = footprint(vec);
    const { store, done } = distFactory(vec, false);
    expect(store.constructor.name).toBe('SqliteEmbeddingStore');
    expect(Object.keys(store.load()?.embeddings ?? {})).toEqual(['a']);
    expectUntouchedAcrossClose(vec, before, { close: done });
  });
});
