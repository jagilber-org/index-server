/**
 * #683: under the sqlite backend, INDEX_SERVER_DIR's JSON files are not a
 * second source of truth.
 *
 *  - Import once: an empty, unmarked DB imports the dir and stamps
 *    `migrated_at`; a marked DB is never imported into again, however many
 *    stale files the dir holds; an unmarked DB that already has rows is marked
 *    without importing (the upgrade path for a live install).
 *  - The cross-process change signal is the DB's `index_version` row, not
 *    `<dir>/.index-version`.
 *  - incrementUsage never materializes an entry from `<dir>/<id>.json`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { ensureLoaded, invalidate, writeEntry, _resetIndexContextProcessLatches } from '../../services/indexContext';
import { incrementUsage } from '../../services/indexUsage';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { MIGRATED_AT_KEY, PENDING_IMPORT_STALE_MS, DRIFT_EXAMPLE_LIMIT } from '../../services/storage/jsonImportOnce';
import { CatalogPreparingError, _setInlineLockWaitMsForTests } from '../../services/storage/catalogPreparation';
import { PreparationLock } from '../../services/storage/preparationLock';
import { preparationLockPath, preUpgradeInputs } from '../../services/storage/preUpgradeSnapshot';
import type { InstructionEntry } from '../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_FEATURES'] as const;
let saved: Record<string, string | undefined> = {};
let root: string, dir: string, dbPath: string;

function entry(id: string, body: string): InstructionEntry {
  const now = '2026-10-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended', categories: ['test'], contentType: 'instruction', sourceHash: '', schemaVersion: '4', createdAt: now, updatedAt: now } as InstructionEntry;
}
const writeJson = (e: InstructionEntry) => fs.writeFileSync(path.join(dir, `${e.id}.json`), JSON.stringify(e));

/** Build the DB directly (not through a server): rows, optional archived ids, optional marker. */
function seedDb(rows: InstructionEntry[], opts: { marker?: string; archive?: string[] } = {}): void {
  const s = new SqliteStore(dbPath);
  for (const r of rows) s.write(r);
  for (const id of opts.archive ?? []) s.archive(id, { archivedAt: '2026-10-02T00:00:00.000Z', archiveReason: 'manual', archiveSource: 'archive' } as never);
  if (opts.marker !== undefined) s.setMeta(MIGRATED_AT_KEY, opts.marker);
  s.close();
}

/** Every active and archived row, as stored. */
function dump(): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return JSON.stringify({
      active: db.prepare('SELECT * FROM instructions ORDER BY id').all(),
      archived: db.prepare('SELECT * FROM instructions_archive ORDER BY id').all(),
    });
  } finally { db.close(); }
}
/** One id's stored rows (active and archived), byte for byte. */
function rowsOf(id: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return JSON.stringify([db.prepare('SELECT * FROM instructions WHERE id = ?').get(id), db.prepare('SELECT * FROM instructions_archive WHERE id = ?').get(id)]);
  } finally { db.close(); }
}
const activeIds = (): string[] => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return (db.prepare('SELECT id FROM instructions ORDER BY id').all() as { id: string }[]).map(r => r.id); } finally { db.close(); }
};
/** Every console.error line (the logger's sink) while fn runs. */
function logsDuring(fn: () => void): string {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  try { fn(); } finally { spy.mockRestore(); }
  return lines.join('\n');
}
function meta(key: string): string | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return (db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string } | undefined)?.value; } finally { db.close(); }
}

/** A server start: fresh process latches and handles, then the first load. */
function start(): ReturnType<typeof ensureLoaded> {
  _resetIndexContextProcessLatches();
  invalidate();
  return ensureLoaded();
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue683-'));
  dir = path.join(root, 'catalog');
  fs.mkdirSync(dir);
  dbPath = path.join(root, 'index.db');
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath,
    INDEX_SERVER_SQLITE_MIGRATE_ON_START: '1', INDEX_SERVER_MUTATION: '1', INDEX_SERVER_FEATURES: 'usage',
  });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
});

afterEach(() => {
  _resetIndexContextProcessLatches();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold the DB briefly */ }
});

describe('#683: the JSON dir is imported once, then never again', () => {
  it('a MARKED DB with more JSON files than rows, some with stale bodies: a start leaves every row byte-identical', () => {
    seedDb([entry('a', 'current body A'), entry('b', 'current body B')], { marker: '2026-10-01T00:00:00.000Z' });
    writeJson(entry('a', 'STALE body A'));
    writeJson(entry('b', 'STALE body B'));
    writeJson(entry('c', 'only in the dir'));
    writeJson(entry('d', 'only in the dir too'));
    const before = dump();

    const st = start();

    expect(dump(), 'a start re-imported the JSON dir into a marked DB').toBe(before);
    expect(st.byId.get('a')?.body).toBe('current body A');
    expect(st.byId.has('c'), 'a JSON-only entry was imported into a marked DB').toBe(false);
  });

  it('a marked DB whose archive leaves fewer active rows than JSON files: archived entries stay archived', () => {
    seedDb([entry('a', 'A'), entry('b', 'B')], { marker: '2026-10-01T00:00:00.000Z', archive: ['b'] });
    writeJson(entry('a', 'A'));
    writeJson(entry('b', 'B'));
    const before = dump();

    start();

    expect(dump(), 'a start resurrected an archived entry from its JSON file').toBe(before);
  });

  it('a marked DB that has been emptied (every entry purged): a start imports nothing back', () => {
    seedDb([entry('a', 'A')], { marker: '2026-10-01T00:00:00.000Z' });
    const s = new SqliteStore(dbPath);
    s.remove('a');
    s.close();
    writeJson(entry('a', 'purged, file left behind'));
    const before = dump();

    const st = start();

    expect(dump(), 'a start re-imported purged entries into an emptied, marked DB').toBe(before);
    expect(st.byId.has('a')).toBe(false);
  });

  it('control: an empty, unmarked DB imports the dir and stamps migrated_at', () => {
    seedDb([]);
    writeJson(entry('a', 'body A'));
    writeJson(entry('b', 'body B'));

    const st = start();

    expect(st.byId.get('a')?.body, 'control: the empty DB was not imported into').toBe('body A');
    expect(st.byId.has('b')).toBe(true);
    expect(meta(MIGRATED_AT_KEY)).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('an unmarked DB that already has rows (a live install upgrading) is marked, NOT imported into, and the drift is REPORTED', () => {
    seedDb([entry('a', 'current body A'), entry('b', 'archived body B')], { archive: ['b'] });
    writeJson(entry('a', 'STALE body A'));
    writeJson(entry('b', 'archived body B'));
    writeJson(entry('c', 'only in the dir'));
    writeJson(entry('d', 'only in the dir'));
    const before = dump();

    const log = logsDuring(() => { start(); });

    expect(dump(), 'an existing catalog DB was overwritten from the JSON dir').toBe(before);
    expect(meta(MIGRATED_AT_KEY), 'the existing DB was not marked').toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(log, 'no drift WARN for ids the dir holds that sqlite does not').toContain('2 id(s) not in sqlite (e.g. c, d)');
    expect(log, 'no drift WARN for a differing body').toContain('1 id(s) with a different body (e.g. a)');
    expect(log, 'the WARN does not name the remediation').toContain('index_import');
    expect(log, 'an id held in the archive was reported as missing').not.toMatch(/e\.g\. [^)]*\bb\b/);
  });

  it('the drift WARN lists at most 10 example ids per category, with the full count', () => {
    seedDb([entry('a', 'A')]);
    const ids = Array.from({ length: 12 }, (_, i) => `m${String(i).padStart(2, '0')}`);
    for (const id of ids) writeJson(entry(id, 'only in the dir'));

    const log = logsDuring(() => { start(); });

    expect(log).toContain(`12 id(s) not in sqlite (e.g. ${ids.slice(0, DRIFT_EXAMPLE_LIMIT).join(', ')}, …)`);
    expect(log, 'more than 10 example ids were listed').not.toContain('m10');
  });

  it('after the first import, a later start with stale JSON changes nothing (the restart case)', () => {
    seedDb([]);
    writeJson(entry('a', 'body A'));
    start();
    const s = new SqliteStore(dbPath);
    s.write({ ...entry('a', 'edited in sqlite'), updatedAt: '2026-10-03T00:00:00.000Z' });
    s.close();
    const before = dump();

    start();

    expect(dump(), 'a restart re-imported the JSON dir over a row edited after the first import').toBe(before);
  });

  it('MIGRATE_ON_START=0: nothing is imported and no marker is written', () => {
    process.env.INDEX_SERVER_SQLITE_MIGRATE_ON_START = '0';
    reloadRuntimeConfig();
    seedDb([]);
    writeJson(entry('a', 'body A'));

    const st = start();

    expect(st.byId.has('a')).toBe(false);
    expect(meta(MIGRATED_AT_KEY)).toBeUndefined();
  });
});

describe('#683: the import claim is decided once, under the write lock', () => {
  it('another process preparing (it holds the preparation lock): no import, no change, and the read is refused as "still preparing"', () => {
    seedDb([]);
    const claimedAt = new Date().toISOString();
    const s = new SqliteStore(dbPath);
    s.setMeta(MIGRATED_AT_KEY, `pending:${claimedAt}`);
    s.close();
    writeJson(entry('a', 'body A'));
    // #867 round 3: the importer holds the catalog's preparation lock (a second connection stands in for it).
    const held = PreparationLock.tryAcquire(preparationLockPath({ ...preUpgradeInputs(), instructionsDir: dir, sqlitePath: dbPath, backend: 'sqlite' }))!;
    const prevWait = _setInlineLockWaitMsForTests(200);
    try {
      expect(held, 'precondition: the lock was free').toBeTruthy();
      expect(() => start(), 'a read served a catalog another process is still importing').toThrow(CatalogPreparingError);
    } finally { _setInlineLockWaitMsForTests(prevWait); held.release(); }
    expect(meta(MIGRATED_AT_KEY)).toBe(`pending:${claimedAt}`);
    // Once the lock is free, the claim belongs to a process that is gone: the next access resumes the import.
    expect(start().byId.has('a')).toBe(true);
  });

  it('a stale pending: claim on a half-imported DB RESUMES insert-only: every id ends up present, pre-existing rows byte-identical', () => {
    const old = new Date(Date.now() - PENDING_IMPORT_STALE_MS - 60_000).toISOString();
    seedDb([entry('a', 'imported before the crash'), entry('x', 'archived before the crash')], { marker: `pending:${old}`, archive: ['x'] });
    writeJson(entry('a', 'STALE body A'));
    writeJson(entry('x', 'STALE body X'));
    writeJson(entry('b', 'not yet imported'));
    writeJson(entry('c', 'not yet imported either'));
    const a0 = rowsOf('a'), x0 = rowsOf('x');

    start();

    expect(activeIds(), 'the resume did not add the ids the dead import never reached').toEqual(['a', 'b', 'c']);
    expect(rowsOf('a'), 'the resume overwrote a row the first import had written').toBe(a0);
    expect(rowsOf('x'), 'the resume touched (or un-archived) an archived row').toBe(x0);
    expect(meta(MIGRATED_AT_KEY)).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('a stale pending: claim on an EMPTY DB (an import that died before writing) is re-claimed and imports', () => {
    const old = new Date(Date.now() - PENDING_IMPORT_STALE_MS - 60_000).toISOString();
    seedDb([], { marker: `pending:${old}` });
    writeJson(entry('a', 'body A'));

    const st = start();

    expect(st.byId.get('a')?.body).toBe('body A');
    expect(meta(MIGRATED_AT_KEY)).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('two handles claiming one empty DB: exactly one gets the import', () => {
    seedDb([]);
    const a = new SqliteStore(dbPath), b = new SqliteStore(dbPath);
    const now = new Date().toISOString();
    const outcomes = [a.claimJsonImport(MIGRATED_AT_KEY, now, PENDING_IMPORT_STALE_MS), b.claimJsonImport(MIGRATED_AT_KEY, now, PENDING_IMPORT_STALE_MS)];
    a.close(); b.close();
    expect(outcomes).toEqual(['import', 'busy']);
  });
});

describe('#683: the cross-process change signal lives in the DB', () => {
  it('a commit by another connection that bumps index_version is seen by the next load, with no .index-version file', () => {
    seedDb([entry('a', 'A')], { marker: '2026-10-01T00:00:00.000Z' });
    expect(start().byId.has('late'), 'precondition').toBe(false);

    // A second connection stands in for another server sharing this DB.
    const s = new SqliteStore(dbPath);
    s.write(entry('late', 'written by another process'));
    s.setMeta('index_version', `${Date.now()}-other`);
    s.close();

    expect(ensureLoaded().byId.has('late'), "another process's write was not seen through the DB signal").toBe(true);
    expect(fs.existsSync(path.join(dir, '.index-version')), 'the sqlite backend still uses the dir file').toBe(false);
  });

  it('a write through writeEntry bumps index_version and writes no .index-version file', () => {
    seedDb([], { marker: '2026-10-01T00:00:00.000Z' });
    start();
    const before = meta('index_version');

    writeEntry(entry('w', 'written'));

    expect(meta('index_version'), 'writeEntry did not bump the DB signal').not.toBe(before);
    expect(fs.existsSync(path.join(dir, '.index-version')), 'writeEntry wrote the dir signal under sqlite').toBe(false);
  });
});

describe('#683: incrementUsage reads no JSON under sqlite', () => {
  it('an id only present as <dir>/<id>.json (stale or deleted) is not materialized or counted', () => {
    seedDb([entry('a', 'A')], { marker: '2026-10-01T00:00:00.000Z' });
    writeJson(entry('ghost', 'deleted from sqlite, file left behind'));
    start();

    const r = incrementUsage('ghost');

    expect(r, 'usage was counted against a JSON-only entry').toBeNull();
    expect(ensureLoaded().byId.has('ghost'), 'a JSON-only entry was materialized into the index').toBe(false);
  });
});
