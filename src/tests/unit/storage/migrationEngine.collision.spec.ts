/**
 * Regression: JSON → SQLite migration must not drop an active entry whose id
 * also exists in `<jsonDir>/.archive/`.
 *
 * Previously the archive pass did write(archivedCopy) + archive(id), which
 * overwrote the active row with the archived body and then moved it into
 * `instructions_archive` — silently removing the active entry (0 errors).
 *
 * Also covers archive-over-existing-archive parity: archiving an active entry
 * whose id already has an archive copy must overwrite the archive copy on both
 * backends (JSON semantics), not throw on SQLite.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { DatabaseSync } from 'node:sqlite';
import { migrateJsonToSqlite } from '../../../services/storage/migrationEngine.js';
import { jsonDriftAgainst } from '../../../services/storage/jsonImportOnce.js';
import type { InstructionEntry } from '../../../models/instruction.js';

function makeEntry(overrides: Partial<InstructionEntry> & { id: string }): InstructionEntry {
  const now = new Date().toISOString();
  return {
    title: `Entry ${overrides.id}`,
    body: `body-${overrides.id}`,
    priority: 50,
    audience: 'all',
    requirement: 'recommended',
    categories: ['test'],
    contentType: 'instruction',
    sourceHash: 'a'.repeat(64),
    schemaVersion: '7',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as InstructionEntry;
}

describe('migrationEngine — active/archive id collision', () => {
  let jsonDir: string;
  let dbDir: string;
  let dbPath: string;

  beforeEach(() => {
    jsonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-coll-j-'));
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-coll-db-'));
    dbPath = path.join(dbDir, 'collision.db');
  });

  afterEach(() => {
    for (const d of [jsonDir, dbDir]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows lock */ }
    }
  });

  function seed(): void {
    const s = new JsonFileStore(jsonDir);
    // Collision: archived copy (old body) + active copy (new body), same id.
    s.write(makeEntry({ id: 'dup', body: 'archived-body' }));
    s.archive('dup', { archivedAt: '2024-01-01T00:00:00.000Z', archiveReason: 'manual', archiveSource: 'archive', restoreEligible: true });
    s.write(makeEntry({ id: 'dup', body: 'active-body' }));
    // Archive-only
    s.write(makeEntry({ id: 'arc-only', body: 'arc-only-body' }));
    s.archive('arc-only', { archivedAt: '2024-02-02T00:00:00.000Z', archiveReason: 'manual', archiveSource: 'archive', restoreEligible: true });
    // Active-only
    s.write(makeEntry({ id: 'act-only', body: 'act-only-body' }));
    s.close();
  }

  it('keeps the active copy, migrates the archived copy, and reports the collision', () => {
    seed();
    const json = new JsonFileStore(jsonDir);
    const jsonActive = json.load().entries.length;
    const jsonArchived = json.countArchived();
    json.close();
    expect(jsonActive).toBe(2);
    expect(jsonArchived).toBe(2);

    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.errors).toEqual([]);
    expect(res.collisions).toEqual(['dup']);
    expect(res.migrated).toBe(2);
    expect(res.archivedMigrated).toBe(2);

    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.get('dup')?.body).toBe('active-body');
      expect(sq.getArchived('dup')?.body).toBe('archived-body');
      expect(sq.getArchived('dup')?.archiveReason).toBe('manual');

      expect(sq.get('arc-only')).toBeNull();
      expect(sq.getArchived('arc-only')?.body).toBe('arc-only-body');

      expect(sq.get('act-only')?.body).toBe('act-only-body');
      expect(sq.getArchived('act-only')).toBeNull();

      expect(sq.list().length).toBe(jsonActive);
      expect(sq.countArchived()).toBe(jsonArchived);
    } finally {
      sq.close();
    }
  });

  it('reports no collisions when ids do not overlap', () => {
    const s = new JsonFileStore(jsonDir);
    s.write(makeEntry({ id: 'a' }));
    s.write(makeEntry({ id: 'b' }));
    s.archive('b');
    s.close();
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.errors).toEqual([]);
    expect(res.collisions).toEqual([]);
  });
});

describe('archive-over-existing-archive parity (JSON vs SQLite)', () => {
  let dir: string;

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-parity-')); });
  afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows lock */ } });

  const backends: Array<[string, () => JsonFileStore | SqliteStore]> = [
    ['json', () => new JsonFileStore(path.join(dir, 'json'))],
    ['sqlite', () => new SqliteStore(path.join(dir, 'parity.db'))],
  ];

  for (const [name, open] of backends) {
    it(`${name}: archiving an active id that already has an archive copy overwrites the archive copy`, () => {
      if (name === 'json') fs.mkdirSync(path.join(dir, 'json'), { recursive: true });
      const s = open();
      try {
        s.write(makeEntry({ id: 'c', body: 'old' }));
        s.archive('c', { archiveReason: 'deprecated' });
        s.write(makeEntry({ id: 'c', body: 'new' }));

        expect(() => s.archive('c', { archiveReason: 'superseded' })).not.toThrow();
        expect(s.get('c')).toBeNull();
        expect(s.getArchived('c')?.body).toBe('new');
        expect(s.getArchived('c')?.archiveReason).toBe('superseded');
        expect(s.countArchived()).toBe(1);
      } finally {
        s.close();
      }
    });
  }
});

/**
 * insertOnly (the #683 resume of an import that died midway) never overwrites
 * or deletes a row the DB already holds, in either table. For a colliding id
 * (active in the JSON dir and in `.archive/`) that means:
 *  - DB holds it active  → the active row is left byte-identical and the
 *    archived copy is written to the empty archive slot, as a full import
 *    would (#775 re-gate item 3), and reported as a collision;
 *  - DB holds it archived → the archive row is left byte-identical (never
 *    deleted) and the active copy is not written (no un-archive).
 */
describe('migrationEngine — collisions under insertOnly (resume)', () => {
  let jsonDir: string;
  let dbDir: string;
  let dbPath: string;

  beforeEach(() => {
    jsonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-resume-j-'));
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-resume-db-'));
    dbPath = path.join(dbDir, 'resume.db');
    const s = new JsonFileStore(jsonDir);
    s.write(makeEntry({ id: 'dup', body: 'archived-body' }));
    s.archive('dup', { archivedAt: '2024-01-01T00:00:00.000Z', archiveReason: 'manual', archiveSource: 'archive', restoreEligible: true });
    s.write(makeEntry({ id: 'dup', body: 'active-body' }));
    s.write(makeEntry({ id: 'fresh', body: 'fresh-body' }));
    s.close();
  });

  afterEach(() => {
    for (const d of [jsonDir, dbDir]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows lock */ }
    }
  });

  /** One id's stored rows (active, archived), byte for byte. */
  function rowsOf(id: string): string {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return JSON.stringify([
        db.prepare('SELECT * FROM instructions WHERE id = ?').get(id),
        db.prepare('SELECT * FROM instructions_archive WHERE id = ?').get(id),
      ]);
    } finally { db.close(); }
  }

  it('DB already holds the id ACTIVE: the active row is untouched and the archived copy is written, a collision', () => {
    const pre = new SqliteStore(dbPath);
    pre.write(makeEntry({ id: 'dup', body: 'imported-before-the-crash' }));
    pre.close();
    const activeBefore = JSON.parse(rowsOf('dup'))[0];

    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null, insertOnly: true });

    expect(res.errors).toEqual([]);
    expect(res.collisions).toEqual(['dup']);
    expect(res.skippedExisting).toBe(1); // the active copy of dup
    expect(res.migrated).toBe(1); // fresh
    expect(res.archivedMigrated, 'resume dropped the archived copy of an id the DB holds only as active').toBe(1);
    expect(JSON.parse(rowsOf('dup'))[0], 'resume changed the active row of an id the DB already held').toEqual(activeBefore);
    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.get('dup')?.body).toBe('imported-before-the-crash');
      expect(sq.getArchived('dup')?.body).toBe('archived-body');
      expect(sq.getArchived('dup')?.archiveReason).toBe('manual');
      expect(sq.get('fresh')?.body).toBe('fresh-body');
    } finally { sq.close(); }
  });

  it('DB already holds the id ARCHIVED: the archive row is never deleted or replaced, and the id is not un-archived', () => {
    const pre = new SqliteStore(dbPath);
    pre.write(makeEntry({ id: 'dup', body: 'archived-before-the-crash' }));
    pre.archive('dup', { archivedAt: '2026-10-02T00:00:00.000Z', archiveReason: 'manual', archiveSource: 'archive' });
    pre.close();
    const before = rowsOf('dup');

    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null, insertOnly: true });

    expect(res.errors).toEqual([]);
    expect(res.collisions).toEqual([]);
    expect(res.skippedExisting).toBe(2); // both copies of dup
    expect(res.migrated).toBe(1);
    expect(res.archivedMigrated).toBe(0);
    expect(rowsOf('dup'), 'resume changed a row for an id the DB already held').toBe(before);
    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.get('dup')).toBeNull();
      expect(sq.getArchived('dup')?.body).toBe('archived-before-the-crash');
    } finally { sq.close(); }
  });

  it('control: a full (non-insertOnly) import of the same dir writes both copies of the colliding id', () => {
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.collisions).toEqual(['dup']);
    expect(res.skippedExisting).toBeUndefined();
    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.get('dup')?.body).toBe('active-body');
      expect(sq.getArchived('dup')?.body).toBe('archived-body');
    } finally { sq.close(); }
  });
});

describe('jsonDriftAgainst — collisions and skipped files are not "missing in sqlite"', () => {
  let jsonDir: string;
  let dbDir: string;
  let dbPath: string;

  beforeEach(() => {
    jsonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-j-'));
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-db-'));
    dbPath = path.join(dbDir, 'drift.db');
  });

  afterEach(() => {
    for (const d of [jsonDir, dbDir]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows lock */ }
    }
  });

  it('a migrated dir shows no drift; a colliding id the DB holds only active is a collision; bundle/denylisted files are not served', () => {
    const s = new JsonFileStore(jsonDir);
    s.write(makeEntry({ id: 'dup', body: 'archived-body' }));
    s.archive('dup', { archivedAt: '2024-01-01T00:00:00.000Z', archiveReason: 'manual' });
    s.write(makeEntry({ id: 'dup', body: 'active-body' }));
    s.write(makeEntry({ id: 'plain' }));
    s.close();
    fs.writeFileSync(path.join(jsonDir, 'bundle.json'), JSON.stringify([makeEntry({ id: 'bundle-a' })]));
    fs.writeFileSync(path.join(jsonDir, '000-bootstrapper.json'), JSON.stringify(makeEntry({ id: '000-bootstrapper' })));

    migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    const sq = new SqliteStore(dbPath);
    try {
      const clean = jsonDriftAgainst(sq, jsonDir);
      expect(clean.missing, 'skipped bundle/denylisted ids reported as missing in sqlite').toEqual([]);
      expect(clean.differing, 'the archived copy of a collision was compared with the active row').toEqual([]);
      expect(clean.collisions).toEqual([]);
      expect(clean.notServed).toEqual(['000-bootstrapper.json', 'bundle.json']);
    } finally { sq.close(); }

    // A DB that holds dup only as active (e.g. adopted without importing), its archived copy absent.
    const resumed = new SqliteStore(path.join(dbDir, 'resumed.db'));
    try {
      resumed.write(makeEntry({ id: 'dup', body: 'active-body' }));
      resumed.write(makeEntry({ id: 'plain' }));
      const drift = jsonDriftAgainst(resumed, jsonDir);
      expect(drift.missing, 'a resume collision was reported as missing in sqlite').toEqual([]);
      expect(drift.differing).toEqual([]);
      expect(drift.collisions).toEqual(['dup']);
    } finally { resumed.close(); }
  });
});
