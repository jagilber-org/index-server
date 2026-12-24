/**
 * #682 / Epic #668 S1: the SQLite downgrade round trip (Tank rows for the
 * Morpheus downgrade ruling on #795, and item 1 of the re-gate at 7e4c55e).
 *
 * Measured with the real pre-S1 dist (tmp/795-tank/downgrade.mjs): a pre-S1
 * build opens an S1 (SQLite schema v4) DB without error, rewrites
 * schema_version to 3, ignores instruction_revision_hwm, and every write it
 * makes lands content_revision = 1 (the column default). The rows below leave
 * the same state with direct SQL.
 *
 * Ruled S1 behaviour:
 *  - eager high-water: every SQLite allocation raises instruction_revision_hwm
 *    with MAX, so the table always holds the highest number ever allocated;
 *  - detection on open: the content_revision column exists AND the
 *    schema_version meta row is below 4 or missing;
 *  - repair before serving, in one BEGIN IMMEDIATE: every active and archived
 *    row becomes max(own, hwm) + 1, the mark is raised to match,
 *    schema_version goes back to 4, and one ERROR log line plus one audit row
 *    record counts only (no ids, no content). The audit row is asserted
 *    through the server's catalog opener (storeHandles.getStoreForDir), and
 *    also when the first open after the downgrade is a migration;
 *  - a fresh v3 -> v4 upgrade (no content_revision column yet) and a brand-new
 *    DB never trigger it, and a second open does not repeat it;
 *  - rows that the v3 -> v4 upgrade left at 1 with no mark are the one case
 *    the eager mark misses, so remove and purge must still raise it.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { detectDowngrade } from '../../../services/storage/sqliteDowngradeRepair';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { migrateJsonToSqlite, migrateSqliteToJson } from '../../../services/storage/migrationEngine';
import { PreconditionFailedError } from '../../../services/storage/contentRevision';
import { closeStoreHandles, getStoreForDir } from '../../../services/storage/storeHandles';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import type { InstructionEntry } from '../../../models/instruction';

const errors: string[] = [];
vi.mock('../../../services/logger.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/logger.js')>();
  return {
    ...real,
    log: (level: string, msg: string, fields?: unknown) => {
      if (level === 'ERROR') errors.push(`${msg} ${JSON.stringify(fields ?? {})}`);
      return (real.log as (...a: unknown[]) => unknown)(level, msg, fields);
    },
    logError: (msg: string, detail?: unknown) => {
      errors.push(`${msg} ${JSON.stringify(detail ?? {})}`);
      return real.logError(msg, detail);
    },
  };
});
const audits: Array<{ action: string; ids?: unknown; meta?: Record<string, unknown> }> = [];
vi.mock('../../../services/auditLog.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/auditLog.js')>();
  return { ...real, logAudit: (action: string, ids?: unknown, meta?: Record<string, unknown>) => { audits.push({ action, ids, meta }); } };
});

const dirs: string[] = [];
const open: Array<{ close(): void }> = [];
const ENV_KEYS = ['INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
afterEach(() => {
  closeStoreHandles();
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  reloadRuntimeConfig();
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});
const tmp = (p: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const NOW = '2026-11-14T00:00:00.000Z';

function entry(id: string, body = `body of ${id}`): InstructionEntry {
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: NOW, updatedAt: NOW } as InstructionEntry;
}
function openStore(dbPath: string): SqliteStore { const s = new SqliteStore(dbPath); open.push(s); return s; }
function closeStore(s: SqliteStore): void { s.close(); open.splice(open.indexOf(s), 1); }
/** Open the DB the way the server does: the sqlite catalog opener (storeHandles), which audits a repair. */
function openViaCatalog(dbPath: string): unknown {
  process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
  process.env.INDEX_SERVER_SQLITE_PATH = dbPath;
  reloadRuntimeConfig();
  closeStoreHandles();
  return getStoreForDir(tmp('dg-catalog-'));
}

/** Direct SQL against the DB file, outside any store. */
function sql<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const schemaVersion = (dbPath: string): string | undefined =>
  sql(dbPath, db => (db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value: string } | undefined)?.value);
const highWater = (dbPath: string, id: string): number =>
  sql(dbPath, db => (db.prepare('SELECT max_revision AS m FROM instruction_revision_hwm WHERE instruction_id = ?').get(id) as { m: number } | undefined)?.m ?? 0);
const hasColumn = (dbPath: string, table: string, column: string): boolean =>
  sql(dbPath, db => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === column));

const LOST = 'dg-lost';           // S1 numbered it 3; the old build rewrites it at 1
const EQUAL = 'dg-equal';         // S1 created it at 1; the old build edits it and it stays 1
const READD = 'dg-readd';         // S1 removed it at 2; the old build re-adds it at 1
const UNTOUCHED = 'dg-untouched'; // S1 numbered it 2; the old build never touches it
const ARCH = 'dg-arch';           // S1 archived it at 2
const ACTIVE_IDS = [LOST, EQUAL, READD, UNTOUCHED];

/**
 * The S1 build writes the catalog. Returns every token it issued per id;
 * every one of them is a pre-downgrade token.
 */
function s1Catalog(dbPath: string): Record<string, number[]> {
  const s = openStore(dbPath);
  const issued: Record<string, number[]> = {};
  const write = (id: string, n: number): void => {
    issued[id] = [];
    for (let i = 0; i < n; i++) issued[id].push(s.write(entry(id, `${id} s1 v${i}`)).contentRevision as number);
  };
  write(LOST, 3); write(EQUAL, 1); write(READD, 2); write(UNTOUCHED, 2); write(ARCH, 2);
  s.remove(READD);
  s.archive(ARCH, { archiveReason: 'manual', archiveSource: 'archive' });
  closeStore(s);
  expect(issued, 'precondition: S1 numbering').toEqual({ [LOST]: [1, 2, 3], [EQUAL]: [1], [READD]: [1, 2], [UNTOUCHED]: [1, 2], [ARCH]: [1, 2] });
  expect(schemaVersion(dbPath), 'precondition: the current build stamps v5 (#677; S1 stamped v4)').toBe('5');
  return issued;
}

/** What the pre-S1 build leaves behind: schema_version 3, and its writes at the column default 1. */
function oldBuildWrites(dbPath: string): void {
  sql(dbPath, db => {
    db.exec("UPDATE metadata SET value = '3' WHERE key = 'schema_version'");
    db.prepare('UPDATE instructions SET body = ?, content_revision = 1 WHERE id = ?').run('lost: rewritten by the old build', LOST);
    db.prepare('UPDATE instructions SET body = ?, content_revision = 1 WHERE id = ?').run('equal: rewritten by the old build', EQUAL);
    db.prepare('INSERT INTO instructions (id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(READD, 'T re-add', 're-added by the old build', NOW, NOW);
  });
  const rev = (id: string): number => sql(dbPath, db => (db.prepare('SELECT content_revision AS r FROM instructions WHERE id = ?').get(id) as { r: number }).r);
  expect([schemaVersion(dbPath), rev(LOST), rev(EQUAL), rev(READD)], 'precondition: the downgrade state').toEqual(['3', 1, 1, 1]);
}

/** Every stale token must be refused, and a refused write must not land. */
function expectAllStale(s: SqliteStore, id: string, tokens: number[]): void {
  const before = s.get(id)?.contentRevision;
  for (const t of tokens) {
    expect(() => s.write(entry(id, `stale ${t}`), { expectedRevision: t }), `${id}: pre-downgrade token ${t} was ACCEPTED (ABA)`).toThrow(PreconditionFailedError);
  }
  expect(s.get(id)?.contentRevision, `${id}: a refused write moved the revision`).toBe(before);
}

function downgradedDb(): { dbPath: string; issued: Record<string, number[]> } {
  const dbPath = path.join(tmp('dg-'), 'index.db');
  const issued = s1Catalog(dbPath);
  oldBuildWrites(dbPath);
  errors.length = 0; audits.length = 0;
  return { dbPath, issued };
}

describe('#682 S1 eager SQLite high-water mark (Morpheus ruling §1)', () => {
  it('every allocation raises instruction_revision_hwm, with no deletion in between', () => {
    const dbPath = path.join(tmp('dg-eager-'), 'index.db');
    const s = openStore(dbPath);
    s.write(entry('e', 'v1'));
    expect(highWater(dbPath, 'e'), 'create at 1 did not raise the mark').toBe(1);
    s.write(entry('e', 'v2')); s.write(entry('e', 'v3'));
    expect(highWater(dbPath, 'e'), 'edits to 3 did not raise the mark').toBe(3);
    s.write(entry('e', 'v3'));
    expect(highWater(dbPath, 'e'), 'a no-op write moved the mark').toBe(3);
    s.archive('e', { archiveReason: 'manual', archiveSource: 'archive' });
    const edited = s.updateArchived({ ...s.getArchived('e')!, title: 'edited while archived' });
    expect(edited.contentRevision, 'precondition').toBe(4);
    expect(highWater(dbPath, 'e'), 'an archived edit to 4 did not raise the mark').toBe(4);
    const restored = s.restore('e', 'reject');
    expect(restored.contentRevision, 'precondition').toBe(5);
    expect(highWater(dbPath, 'e'), 'a restore to 5 did not raise the mark').toBe(5);
  });
});

describe('#682 S1 SQLite downgrade repair (Morpheus ruling §1, re-gate item 1)', () => {
  it('lost number, equal number, early token and re-add: every row is renumbered past its pre-downgrade maximum and every pre-downgrade token fails', () => {
    const { dbPath, issued } = downgradedDb();
    const s = openStore(dbPath);
    expect(schemaVersion(dbPath), 'the repair did not set schema_version back to the current version (5)').toBe('5');
    for (const id of ACTIVE_IDS) {
      const max = Math.max(...issued[id]);
      const rev = s.get(id)?.contentRevision as number;
      expect(rev, `${id}: at ${rev}, not past its pre-downgrade maximum ${max}`).toBeGreaterThan(max);
      expect(highWater(dbPath, id), `${id}: the mark was not raised to the repaired revision`).toBeGreaterThanOrEqual(rev);
    }
    const arch = s.getArchived(ARCH)?.contentRevision as number;
    expect(arch, `archived row at ${arch}, not past 2`).toBeGreaterThan(2);
    expect(highWater(dbPath, ARCH), 'archived row: the mark was not raised to the repaired revision').toBeGreaterThanOrEqual(arch);
    // Lost number (3 -> 1) and early token (1, issued before LOST reached 3).
    expectAllStale(s, LOST, issued[LOST]);
    // Equal number: S1's 1 and the old build's 1 numbered different content.
    expectAllStale(s, EQUAL, issued[EQUAL]);
    // Re-add: S1's 1 and 2, and the old build's 1.
    expectAllStale(s, READD, issued[READD]);
    // Rows the old build never touched are bumped too (the accepted cost).
    expectAllStale(s, UNTOUCHED, issued[UNTOUCHED]);
  });

  it('control: after the repair the current revision is live for CAS', () => {
    const { dbPath } = downgradedDb();
    const s = openStore(dbPath);
    for (const id of ACTIVE_IDS) {
      const cur = s.get(id)?.contentRevision as number;
      expect(s.write(entry(id, `${id} after repair`), { expectedRevision: cur }).contentRevision as number, `${id}: the repaired token ${cur} was not live`).toBeGreaterThan(cur);
    }
  });

  it('the catalog open logs exactly one ERROR line and one audit row, with counts only (no ids, no content)', () => {
    const { dbPath } = downgradedDb();
    expect(openViaCatalog(dbPath), 'precondition: the catalog opener opened the DB').not.toBeNull();
    expect(errors, 'the repair must log exactly one ERROR line').toHaveLength(1);
    expect(audits, 'the repair must write exactly one audit row').toHaveLength(1);
    const audit = audits[0];
    const both = `${errors[0]}\n${JSON.stringify(audit)}`;
    expect(both, 'the ERROR line or audit row names an id').not.toMatch(/dg-/);
    expect(both, 'the ERROR line or audit row carries content').not.toMatch(/old build|s1 v\d/);
    expect(audit.ids === undefined || (Array.isArray(audit.ids) && audit.ids.length === 0), `audit ids: ${JSON.stringify(audit.ids)}`).toBe(true);
    expect(errors[0], 'the ERROR line has no count').toMatch(/\d/);
    // 4 active rows and 1 archived row were renumbered, each count under its own name
    // (a swapped pair still "contains 4 and 1"), and the meta carries nothing else.
    expect(audit.meta, 'audit counts do not match 4 active + 1 archived').toEqual({ activeRows: 4, archivedRows: 1 });
  });

  it('a repair made by a migration open is still audited (the repair runs once, so its audit cannot wait for a later open)', () => {
    const { dbPath } = downgradedDb();
    const res = migrateSqliteToJson(dbPath, tmp('dg-export-'));
    expect(res.errors, JSON.stringify(res.errors)).toEqual([]);
    expect(errors, 'precondition: the export open ran the repair').toHaveLength(1);
    expect(openViaCatalog(dbPath), 'precondition: the catalog opener opened the DB').not.toBeNull();
    expect(audits, 'the repair happened (ERROR logged) but no audit row was ever written').toHaveLength(1);
  });

  it('a second open does not repair again', () => {
    const { dbPath } = downgradedDb();
    let s = openStore(dbPath);
    const after = Object.fromEntries([...ACTIVE_IDS.map(id => [id, s.get(id)?.contentRevision]), [ARCH, s.getArchived(ARCH)?.contentRevision]]);
    closeStore(s);
    errors.length = 0; audits.length = 0;
    s = openStore(dbPath);
    const again = Object.fromEntries([...ACTIVE_IDS.map(id => [id, s.get(id)?.contentRevision]), [ARCH, s.getArchived(ARCH)?.contentRevision]]);
    expect(again, 'the second open renumbered again').toEqual(after);
    expect(errors, 'the second open logged an ERROR').toEqual([]);
    expect(audits, 'the second open wrote an audit row').toEqual([]);
    expect(schemaVersion(dbPath)).toBe('5');
  });

  it('a missing schema_version row with the column present is a downgrade too', () => {
    const dbPath = path.join(tmp('dg-nometa-'), 'index.db');
    const issued = s1Catalog(dbPath);
    sql(dbPath, db => {
      db.exec("DELETE FROM metadata WHERE key = 'schema_version'");
      db.prepare('UPDATE instructions SET body = ?, content_revision = 1 WHERE id = ?').run('lost: rewritten by the old build', LOST);
    });
    errors.length = 0; audits.length = 0;
    const s = openStore(dbPath);
    expect(errors, 'no repair ERROR for a missing schema_version row').toHaveLength(1);
    expectAllStale(s, LOST, issued[LOST]);
    expect(schemaVersion(dbPath)).toBe('5');
  });

  it('JSON -> SQLite migration, then the old build: tokens issued under JSON still fail', () => {
    const jsonDir = tmp('dg-json-');
    const json = new JsonFileStore(jsonDir); open.push(json);
    const issued = [1, 2, 3].map(i => json.write(entry('mig', `mig json v${i}`)).contentRevision as number);
    expect(issued, 'precondition').toEqual([1, 2, 3]);
    json.close(); open.splice(open.indexOf(json), 1);
    const dbPath = path.join(tmp('dg-json-db-'), 'index.db');
    const res = migrateJsonToSqlite(jsonDir, dbPath);
    expect(res.errors, JSON.stringify(res.errors)).toEqual([]);
    sql(dbPath, db => {
      db.exec("UPDATE metadata SET value = '3' WHERE key = 'schema_version'");
      db.prepare('UPDATE instructions SET body = ?, content_revision = 1 WHERE id = ?').run('mig: rewritten by the old build', 'mig');
    });
    const s = openStore(dbPath);
    expect(s.get('mig')?.contentRevision as number, 'the migrated number 3 was not in the mark, so the repair landed at or below it').toBeGreaterThan(3);
    expectAllStale(s, 'mig', issued);
  });
});

describe('#682 S1 SQLite downgrade repair: one transaction, one sequence per id (design §7)', () => {
  it('another connection cannot write while the repair renumbers (it runs in one BEGIN IMMEDIATE)', () => {
    const { dbPath } = downgradedDb();
    const seen: string[] = [];
    const realPrepare = DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, source: string) {
      if (seen.length === 0 && /^UPDATE instructions SET content_revision/.test(source)) {
        // Mid-repair: a second connection tries to take the write lock, without waiting.
        const other = new DatabaseSync(dbPath);
        try {
          other.exec('PRAGMA busy_timeout = 0');
          try { other.exec('BEGIN IMMEDIATE'); other.exec('ROLLBACK'); seen.push('wrote'); } catch (e) { seen.push(/locked|busy/i.test(String(e)) ? 'locked' : `error: ${String(e)}`); }
        } finally { other.close(); }
      }
      return realPrepare.call(this, source);
    });
    try { openStore(dbPath); } finally { spy.mockRestore(); }
    expect(seen, 'precondition: the probe ran during the repair').toHaveLength(1);
    expect(seen[0], 'another connection took the write lock in the middle of the repair').toBe('locked');
  });

  it('repaired twins get distinct numbers (active first, then archived), and the mark is the higher one', () => {
    const { dbPath } = downgradedDb();
    // The old build re-adds the archived id as an active row at the column default 1.
    sql(dbPath, db => db.prepare('INSERT INTO instructions (id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(ARCH, 'T twin', 'twin re-added by the old build', NOW, NOW));
    const s = openStore(dbPath);
    const active = s.get(ARCH)?.contentRevision as number;
    const archived = s.getArchived(ARCH)?.contentRevision as number;
    expect(Math.min(active, archived), `twins active ${active} / archived ${archived} not past the pre-downgrade 2`).toBeGreaterThan(2);
    expect(active, 'the repair gave the active and archived twins the same number').not.toBe(archived);
    expect(highWater(dbPath, ARCH), 'the mark is not the higher twin').toBe(Math.max(active, archived));
  });
});

describe('#682 S1 SQLite downgrade repair: no false positives (Morpheus ruling §1 control)', () => {
  it('a fresh v3 -> v4 upgrade (no content_revision column yet) does not trigger the repair', () => {
    const dbPath = path.join(tmp('dg-v3-'), 'index.db');
    let s = openStore(dbPath);
    s.write(entry('v3-a', 'a1')); s.write(entry('v3-a', 'a2'));
    s.write(entry('v3-b', 'b1'));
    s.archive('v3-b', { archiveReason: 'manual', archiveSource: 'archive' });
    closeStore(s);
    // Turn it into a real v3 DB: no content_revision column, no mark table, schema_version 3.
    sql(dbPath, db => {
      db.exec('DROP TABLE instruction_revision_hwm');
      db.exec('ALTER TABLE instructions DROP COLUMN content_revision');
      db.exec('ALTER TABLE instructions_archive DROP COLUMN content_revision');
      db.exec("UPDATE metadata SET value = '3' WHERE key = 'schema_version'");
    });
    expect(hasColumn(dbPath, 'instructions', 'content_revision') || hasColumn(dbPath, 'instructions_archive', 'content_revision'), 'precondition: a v3 DB').toBe(false);
    errors.length = 0; audits.length = 0;
    s = openStore(dbPath);
    expect(errors, 'a fresh v3 upgrade logged an ERROR').toEqual([]);
    expect(audits, 'a fresh v3 upgrade wrote an audit row').toEqual([]);
    expect(schemaVersion(dbPath)).toBe('5');
    expect(s.get('v3-a')?.contentRevision, 'a fresh v3 upgrade fabricated history (existing rows are revision 1)').toBe(1);
    expect(s.getArchived('v3-b')?.contentRevision, 'a fresh v3 upgrade fabricated history (archived)').toBe(1);
    expect(s.write(entry('v3-a', 'a3'), { expectedRevision: 1 }).contentRevision).toBe(2);
  });

  it('a brand-new DB does not trigger the repair', () => {
    const dbPath = path.join(tmp('dg-new-'), 'index.db');
    const s = openStore(dbPath);
    expect(errors, 'a brand-new DB logged an ERROR').toEqual([]);
    expect(audits, 'a brand-new DB wrote an audit row').toEqual([]);
    expect(s.write(entry('n', 'n1')).contentRevision).toBe(1);
  });

  // 0321b10 (#795): initSchema is one BEGIN IMMEDIATE. Before it, a second process opening a brand-new DB
  // between the DDL (which creates content_revision) and the schema_version stamp saw "column present, version
  // missing", detected a downgrade and renumbered every row. Morpheus's multi-process probe: 26 false repairs
  // in 35 opens before the fix, 0 in 34 after. This row forces that interleaving in one process.
  it('a second opener mid-init of a brand-new DB does not see a downgrade (init is one transaction)', () => {
    const dbPath = path.join(tmp('dg-race-'), 'index.db');
    const seen: boolean[] = [];
    const realPrepare = DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, source: string) {
      // The stamp read runs after the DDL and before the stamp write: the window the race lived in.
      if (seen.length === 0 && source === 'SELECT value FROM metadata WHERE key = ?') {
        seen.push(false);
        const other = new DatabaseSync(dbPath);
        try { seen[0] = detectDowngrade(other); } finally { other.close(); }
      }
      return realPrepare.call(this, source);
    });
    let s: SqliteStore;
    try { s = openStore(dbPath); } finally { spy.mockRestore(); }
    expect(seen, 'precondition: the probe ran between the DDL and the stamp').toHaveLength(1);
    expect(seen[0], 'a second opener saw the DDL without the schema_version stamp: a false downgrade').toBe(false);
    expect(s!.downgradeRepair).toBeNull();
    expect(errors).toEqual([]);
    expect(audits, 'a brand-new DB wrote a downgrade audit row').toEqual([]);
  });

  it('reopening an S1 DB that no old build touched does not trigger the repair', () => {
    const dbPath = path.join(tmp('dg-s1-'), 'index.db');
    s1Catalog(dbPath);
    errors.length = 0; audits.length = 0;
    const s = openStore(dbPath);
    expect(errors).toEqual([]);
    expect(audits).toEqual([]);
    expect(s.get(LOST)?.contentRevision, 'an untouched S1 DB was renumbered').toBe(3);
  });
});

describe('#682 S1 SQLite: rows a v3 -> v4 upgrade left unmarked (design §5.1, the eager mark does not reach them)', () => {
  it('removing or purging an upgraded row raises the mark, so a re-add never reuses 1 and the pre-remove token fails', () => {
    const dbPath = path.join(tmp('dg-v3-legacy-'), 'index.db');
    let s = openStore(dbPath);
    s.write(entry('v3-r', 'r1'));
    s.write(entry('v3-p', 'p1'));
    s.archive('v3-p', { archiveReason: 'manual', archiveSource: 'archive' });
    closeStore(s);
    sql(dbPath, db => {
      db.exec('DROP TABLE instruction_revision_hwm');
      db.exec('ALTER TABLE instructions DROP COLUMN content_revision');
      db.exec('ALTER TABLE instructions_archive DROP COLUMN content_revision');
      db.exec("UPDATE metadata SET value = '3' WHERE key = 'schema_version'");
    });
    s = openStore(dbPath);
    expect(sql(dbPath, db => db.prepare('SELECT COUNT(*) AS n FROM instruction_revision_hwm').get() as { n: number }).n, 'precondition: the upgrade left both rows unmarked').toBe(0);
    expect(s.get('v3-r')?.contentRevision, 'precondition: the upgraded row is at 1').toBe(1);
    expect(s.getArchived('v3-p')?.contentRevision, 'precondition: the upgraded archived row is at 1').toBe(1);

    s.remove('v3-r');
    expect(s.write(entry('v3-r', 'r re-added')).contentRevision as number, 'a re-add after remove reused the removed number 1').toBeGreaterThan(1);
    expectAllStale(s, 'v3-r', [1]);

    s.purge('v3-p');
    expect(s.write(entry('v3-p', 'p re-added')).contentRevision as number, 'a re-add after purge reused the purged number 1').toBeGreaterThan(1);
    expectAllStale(s, 'v3-p', [1]);
  });
});
