/**
 * #775 re-gate rows (Morpheus's re-gate comment at ef08bd3), items 2–5. Item 1 is in
 * src/tests/unit/pr775RestoreKeepsUnimported.spec.ts.
 *
 *  2. A file the loader denies as a governance seed (`__GOVERNANCE_SEED__` in
 *     its first 200 bytes) must not supply the migrated content of a live id,
 *     and must be reported as `ignored:governance-denylist`.
 *  3. A resumed (insertOnly) import writes the archived copy of an id that is
 *     also active, the same as a full import: from an empty DB, and after an
 *     import interrupted at every step k.
 *  4. INDEX_SERVER_MAX_FILES does not filter the JSON → SQLite migration or
 *     the import-once plan (SQLite has no file cap).
 *  5. An archived id is written in one transaction: no committed state, so no
 *     crash point, holds an archive-only id in the active table.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseSync } from 'node:sqlite';
import { IndexLoader } from '../../../services/indexLoader.js';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { migrateJsonToSqlite, planJsonMigration } from '../../../services/storage/migrationEngine.js';
import { importJsonOnce, jsonDriftAgainst } from '../../../services/storage/jsonImportOnce.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { SCHEMA_VERSION } from '../../../versioning/schemaVersion.js';
import type { InstructionEntry } from '../../../models/instruction.js';

function entry(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = '2026-10-01T00:00:00.000Z';
  return {
    id, title: `Entry ${id}`, body: `body-${id}`, priority: 50, audience: 'all', requirement: 'recommended',
    categories: ['test'], contentType: 'instruction', schemaVersion: SCHEMA_VERSION, createdAt: now, updatedAt: now,
    ...overrides,
  };
}

/** Both tables, (id, body[, archive metadata]) sorted by id: what a migration stored. */
function dbState(dbPath: string): { active: unknown[]; archived: unknown[] } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      active: db.prepare('SELECT id, body FROM instructions ORDER BY id').all(),
      archived: db.prepare('SELECT id, body, archived_at, archive_reason FROM instructions_archive ORDER BY id').all(),
    };
  } finally { db.close(); }
}

describe('#775 item 2: a seed-marked duplicate never supplies migrated content', () => {
  let root: string;
  let jsonDir: string;
  let dbPath: string;
  const write = (f: string, v: unknown): void => fs.writeFileSync(path.join(jsonDir, f), JSON.stringify(v, null, 2));
  // The marker sits in the first 200 bytes, which is all the loader peeks at.
  const seed = (id: string, body: string): Record<string, unknown> => ({ _governance: '__GOVERNANCE_SEED__', ...entry(id, { body }) });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr775-seed-'));
    jsonDir = path.join(root, 'catalog');
    fs.mkdirSync(jsonDir);
    dbPath = path.join(root, 'seed.db');
  });
  afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ } });

  it('a live id with seed-marked duplicates on both sides of it in readdir order migrates the live body', () => {
    write('a-seed.json', seed('dup', 'seed body (a)'));
    write('m-live.json', entry('dup', { body: 'live body' }));
    write('z-seed.json', seed('dup', 'seed body (z)'));
    const loaded = new IndexLoader(jsonDir, undefined, { noWrites: true }).load().entries.filter(e => e.id === 'dup');
    expect(loaded.map(e => e.body), 'precondition: the loader serves only the live file').toEqual(['live body']);

    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.errors).toEqual([]);
    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.get('dup')?.body, 'a governance-seed file the loader denied supplied the migrated body').toBe('live body');
    } finally { sq.close(); }
    const reasons = Object.fromEntries(res.skipped.map(s => [s.file, s.reason]));
    expect(reasons['a-seed.json'], 'seed file a-seed.json not reported as governance-denied').toBe('ignored:governance-denylist');
    expect(reasons['z-seed.json'], 'seed file z-seed.json not reported as governance-denied').toBe('ignored:governance-denylist');
    expect(reasons['m-live.json']).toBeUndefined();
  });

  it('a seed-marked file with an id nothing else holds is not migrated and is reported as governance-denied', () => {
    write('only-seed.json', seed('seed-only', 'seed body'));
    write('plain.json', entry('plain'));
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.migrated).toBe(1);
    expect(res.skipped.map(s => [s.file, s.reason])).toEqual([['only-seed.json', 'ignored:governance-denylist']]);
  });
});

/** The rows a migration of `jsonDir` writes: dup (active + archived), arc-only (archived), fresh (active). */
function seedCollisionDir(jsonDir: string): void {
  const s = new JsonFileStore(jsonDir);
  s.write(entry('dup', { body: 'archived-body' }) as unknown as InstructionEntry);
  s.archive('dup', { archivedAt: '2024-01-01T00:00:00.000Z', archiveReason: 'manual', archiveSource: 'archive', restoreEligible: true });
  s.write(entry('dup', { body: 'active-body' }) as unknown as InstructionEntry);
  s.write(entry('arc-only', { body: 'arc-only-body' }) as unknown as InstructionEntry);
  s.archive('arc-only', { archivedAt: '2024-02-02T00:00:00.000Z', archiveReason: 'deprecated', archiveSource: 'archive', restoreEligible: true });
  s.write(entry('fresh', { body: 'fresh-body' }) as unknown as InstructionEntry);
  s.close();
}

describe('#775 item 3: a resumed import stores the same rows as a full import', () => {
  let root: string;
  let jsonDir: string;
  let fullState: ReturnType<typeof dbState>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr775-resume-'));
    jsonDir = path.join(root, 'catalog');
    fs.mkdirSync(jsonDir);
    seedCollisionDir(jsonDir);
    const fullDb = path.join(root, 'full.db');
    const full = migrateJsonToSqlite(jsonDir, fullDb, { usageSnapshotPath: null });
    expect(full.errors).toEqual([]);
    fullState = dbState(fullDb);
    // Control: the full import holds dup in both tables.
    expect(fullState.archived.map(r => (r as { id: string }).id)).toEqual(['arc-only', 'dup']);
    expect(fullState.active.map(r => (r as { id: string }).id)).toEqual(['dup', 'fresh']);
  });
  afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ } });

  it('insertOnly into an empty DB writes the archived copy of an id it also writes active', () => {
    const dbPath = path.join(root, 'resume-empty.db');
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null, insertOnly: true });
    expect(res.errors).toEqual([]);
    expect(dbState(dbPath), 'an insertOnly import from an empty DB differs from a full import').toEqual(fullState);
    expect(res.archivedMigrated).toBe(2);
  });

  it('an import interrupted after every step k, then resumed insertOnly, equals a full import', () => {
    const total = 4; // 2 active + 2 archived
    for (let k = 1; k < total; k++) {
      const dbPath = path.join(root, `interrupted-at-${k}.db`);
      const interrupt = new Error(`interrupted at step ${k}`);
      expect(() => migrateJsonToSqlite(jsonDir, dbPath, {
        usageSnapshotPath: null,
        onProgress: (current) => { if (current === k) throw interrupt; },
      })).toThrow(interrupt);
      const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null, insertOnly: true });
      expect(res.errors, `resume after step ${k}`).toEqual([]);
      expect(dbState(dbPath), `interrupted at step ${k} of ${total}, then resumed: rows differ from a full import`).toEqual(fullState);
    }
  });
});

describe('#775 item 4: INDEX_SERVER_MAX_FILES does not filter the SQLite migration', () => {
  let saved: string | undefined;
  let root: string;
  let jsonDir: string;

  beforeEach(() => {
    saved = process.env.INDEX_SERVER_MAX_FILES;
    process.env.INDEX_SERVER_MAX_FILES = '2';
    reloadRuntimeConfig();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr775-cap-'));
    jsonDir = path.join(root, 'catalog');
    fs.mkdirSync(jsonDir);
    for (const id of ['a', 'b', 'c']) fs.writeFileSync(path.join(jsonDir, `${id}.json`), JSON.stringify(entry(id), null, 2));
    // Control: the cap is live — the JSON runtime loader serves only 2 of 3.
    expect(new IndexLoader(jsonDir, undefined, { noWrites: true }).load().entries).toHaveLength(2);
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.INDEX_SERVER_MAX_FILES; else process.env.INDEX_SERVER_MAX_FILES = saved;
    reloadRuntimeConfig();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  it('migrateJsonToSqlite imports every valid entry, over-cap ones included, and skips none', () => {
    const dbPath = path.join(root, 'cap.db');
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.skipped, 'over-cap entries were skipped by the SQLite migration').toEqual([]);
    expect(res.migrated).toBe(3);
    expect(dbState(dbPath).active.map(r => (r as { id: string }).id)).toEqual(['a', 'b', 'c']);
  });

  it('the import-once plan includes over-cap entries: an empty DB imports all of them', () => {
    expect(planJsonMigration(jsonDir).entries.map(e => e.id).sort(), 'planJsonMigration applied the file cap').toEqual(['a', 'b', 'c']);
    const dbPath = path.join(root, 'once.db');
    const store = new SqliteStore(dbPath);
    try {
      expect(importJsonOnce(store, jsonDir, dbPath).imported).toBe(true);
      expect(jsonDriftAgainst(store, jsonDir), 'after import-once the dir still differs from the DB').toEqual({ missing: [], differing: [], collisions: [], notServed: [] });
    } finally { store.close(); }
    expect(dbState(dbPath).active.map(r => (r as { id: string }).id)).toEqual(['a', 'b', 'c']);
  });
});

describe('#775 item 5: an archived id is migrated in one transaction', () => {
  let root: string;
  let jsonDir: string;
  let dbPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr775-atomic-'));
    jsonDir = path.join(root, 'catalog');
    fs.mkdirSync(jsonDir);
    dbPath = path.join(root, 'atomic.db');
    seedCollisionDir(jsonDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  it('no committed state between store calls holds an archive-only id in the active table', () => {
    // Every store call that returns has committed; a crash right after it leaves exactly this state.
    const violations: string[] = [];
    const check = (after: string): void => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        if (db.prepare('SELECT 1 FROM instructions WHERE id = ?').get('arc-only')) violations.push(after);
      } finally { db.close(); }
    };
    for (const m of ['write', 'archive', 'insertArchived'] as const) {
      const real = SqliteStore.prototype[m] as (...a: unknown[]) => unknown;
      vi.spyOn(SqliteStore.prototype, m).mockImplementation(function (this: SqliteStore, ...a: unknown[]) {
        const out = real.apply(this, a);
        check(`${m}(${(a[0] as { id?: string })?.id ?? a[0]})`);
        return out;
      } as never);
    }
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.errors).toEqual([]);
    expect(violations, 'a crash at this point would leave archived id arc-only ACTIVE').toEqual([]);
    expect(dbState(dbPath).archived.map(r => (r as { id: string }).id)).toEqual(['arc-only', 'dup']);
  });

  it('a crash between writing the row and archiving it does not leave the archived id active', () => {
    vi.spyOn(SqliteStore.prototype, 'archive').mockImplementation(() => { throw new Error('simulated crash between write and archive'); });
    migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.get('arc-only'), 'archived id arc-only was left ACTIVE by a failure after its first transaction').toBeNull();
    } finally { sq.close(); }
  });

  it('a full import still moves an archive-only id the DB holds active into the archive table, as archive() did', () => {
    const pre = new SqliteStore(dbPath);
    try { pre.write(entry('arc-only', { body: 'stale-active-body' }) as unknown as InstructionEntry); } finally { pre.close(); }
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.errors).toEqual([]);
    expect(res.collisions).toEqual(['dup']);
    const state = dbState(dbPath);
    expect(state.active.map(r => (r as { id: string }).id), 'a full import left archive-only id arc-only ACTIVE').toEqual(['dup', 'fresh']);
    expect((state.archived.find(r => (r as { id: string }).id === 'arc-only') as { body: string } | undefined)?.body).toBe('arc-only-body');
  });

  it('insertArchived with dropActive moves the row in one call, and the same handle no longer serves it active', () => {
    const sq = new SqliteStore(dbPath);
    try {
      sq.write(entry('x', { body: 'active-x' }) as unknown as InstructionEntry);
      expect(sq.get('x')?.body).toBe('active-x');
      sq.insertArchived(entry('x', { body: 'archived-x', archivedAt: '2024-03-03T00:00:00.000Z' }) as unknown as InstructionEntry, { dropActive: true });
      expect(sq.get('x'), 'the handle still serves the moved id from its cache').toBeNull();
      expect(sq.getArchived('x')?.body).toBe('archived-x');
    } finally { sq.close(); }
    expect(dbState(dbPath).active.map(r => (r as { id: string }).id)).toEqual([]);
  });
});

/**
 * Round 3 of the #775 re-gate (Morpheus at c3f4f41), items 3 and 4.
 *  3. The migrator stores the id the JSON runtime serves. IndexLoader
 *     normalizes `Mixed.Case` to `mixed-case`. 78968a9 keyed raw content by
 *     its raw id, so SQLite held `Mixed.Case` (fails the id regex). ef08bd3
 *     held `mixed-case`.
 *  4. Every scanned file is accounted for exactly once: in migratedFiles,
 *     skipped or errors. With two accepted files sharing an id, the losing
 *     file was in none of the three.
 */
describe('#775 round 3: migrated ids and file accounting match the JSON runtime', () => {
  let root: string;
  let jsonDir: string;
  let dbPath: string;
  const write = (f: string, v: unknown): void => fs.writeFileSync(path.join(jsonDir, f), JSON.stringify(v, null, 2));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr775-r3-'));
    jsonDir = path.join(root, 'catalog');
    fs.mkdirSync(jsonDir);
    dbPath = path.join(root, 'r3.db');
  });
  afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ } });

  it('item 3: a file whose id the loader normalizes is stored under the id the JSON runtime serves', () => {
    write('Mixed.Case.json', entry('Mixed.Case', { body: 'mixed body' }));
    write('plain.json', entry('plain'));
    const loaderIds = new IndexLoader(jsonDir, undefined, { noWrites: true }).load().entries.map(e => e.id).sort();
    expect(loaderIds, 'precondition: the loader normalizes Mixed.Case').toEqual(['mixed-case', 'plain']);

    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.errors).toEqual([]);
    expect(dbState(dbPath).active.map(r => (r as { id: string }).id), 'SQLite ids differ from the ids the JSON runtime serves')
      .toEqual(loaderIds);
    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.get('mixed-case')?.body, 'the raw source body was not stored under the normalized id').toBe('mixed body');
    } finally { sq.close(); }
    expect(res.migratedFiles).toContain('Mixed.Case.json');
  });

  it('item 4: every scanned file is in exactly one of migratedFiles, skipped and errors; a superseded duplicate is skipped', () => {
    write('a-dup.json', entry('dup-id', { body: 'FROM-A' }));
    write('z-dup.json', entry('dup-id', { body: 'FROM-Z' }));
    write('plain.json', entry('plain'));
    write('bundle.json', [entry('bundle-a')]);
    fs.writeFileSync(path.join(jsonDir, 'broken.json'), '{ not json');
    const served = new IndexLoader(jsonDir, undefined, { noWrites: true }).load().entries.filter(e => e.id === 'dup-id');
    const servedBody = served[served.length - 1]?.body;

    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });

    const lists: Record<string, string[]> = {
      migratedFiles: res.migratedFiles,
      skipped: res.skipped.map(s => s.file),
      errors: res.errors.map(e => e.file),
    };
    const scanned = fs.readdirSync(jsonDir).filter(f => f.endsWith('.json')).sort();
    const placement = Object.fromEntries(scanned.map(f => [f, Object.keys(lists).filter(k => lists[k].includes(f))]));
    const misplaced = Object.entries(placement).filter(([, where]) => where.length !== 1);
    expect(misplaced, `files not in exactly one list: ${JSON.stringify(placement)}`).toEqual([]);

    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.get('dup-id')?.body, 'SQLite does not hold the duplicate the JSON runtime serves').toBe(servedBody);
    } finally { sq.close(); }
    const winner = servedBody === 'FROM-A' ? 'a-dup.json' : 'z-dup.json';
    const loser = winner === 'a-dup.json' ? 'z-dup.json' : 'a-dup.json';
    expect(res.migratedFiles).toContain(winner);
    const lost = res.skipped.find(s => s.file === loser);
    expect(lost?.ids, `the superseded duplicate ${loser} is not reported with its id`).toEqual(['dup-id']);
    expect(lost?.reason).toMatch(/duplicate/i);
  });
});
