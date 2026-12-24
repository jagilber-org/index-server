/**
 * SQLite -> JSON export (migrateSqliteToJson), the documented way back to JSON.
 *
 * - F001 (#867): an archived entry whose id is also active must not displace the
 *   active one. Archived payloads go straight into `.archive/`, never through
 *   the active slot. Reverse direction asserted too.
 * - F008 (#867): a failure to read the SQLite `usage` table is reported in
 *   `errors`, not swallowed.
 * - S3: exporting into a directory that holds ids the export does not contain
 *   (entries deleted in SQLite since the import) is refused, naming them, and
 *   nothing is written or deleted.
 *
 * Real stores on temp dirs; the usage fault is a real broken `usage` object in
 * the DB, not a mock.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { migrateJsonToSqlite, migrateSqliteToJson } from '../../../services/storage/migrationEngine.js';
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

let tmp: string;
let dbPath: string;
let out: string;
let snap: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-export-'));
  dbPath = path.join(tmp, 'index.db');
  out = path.join(tmp, 'out');
  snap = path.join(tmp, 'usage-snapshot.json');
});
afterEach(() => {
  // The F008 fault makes the SqliteUsageStore constructor throw after it opened
  // the DB, and that handle is only released by GC, so Windows can refuse the
  // delete. The temp dir is left for the OS to clean in that one case.
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM' && (err as NodeJS.ErrnoException).code !== 'EBUSY') throw err;
  }
});

/** SQLite with active `dup` ("NEW"), archived `dup` ("OLD") and active `solo`. */
function seedCollision(): void {
  const s = new SqliteStore(dbPath);
  try {
    s.insertArchived(makeEntry({ id: 'dup', body: 'OLD', archivedAt: '2026-01-01T00:00:00.000Z', archiveReason: 'manual' }));
    s.write(makeEntry({ id: 'dup', body: 'NEW' }));
    s.write(makeEntry({ id: 'solo' }));
    expect(s.load().entries.map(e => e.id).sort()).toEqual(['dup', 'solo']);
    expect(s.listArchived().map(e => e.id)).toEqual(['dup']);
  } finally { s.close(); }
}

describe('F001: active and archived copies of one id both survive the export', () => {
  it('SQLite -> JSON keeps the active "NEW" and archives "OLD"', () => {
    seedCollision();
    const r = migrateSqliteToJson(dbPath, out, { usageSnapshotPath: null });
    expect(r.errors).toEqual([]);
    expect(r.exported).toBe(2);
    expect(r.archivedExported).toBe(1);
    const j = new JsonFileStore(out);
    try {
      expect(j.list().map(e => e.id).sort()).toEqual(['dup', 'solo']);
      expect(j.get('dup')?.body).toBe('NEW');
      expect(j.getArchived('dup')?.body).toBe('OLD');
      expect(j.getArchived('dup')?.archiveReason).toBe('manual');
    } finally { j.close(); }
  });

  it('JSON -> SQLite keeps both copies of a colliding id (reverse direction)', () => {
    const src = path.join(tmp, 'src');
    const j = new JsonFileStore(src);
    try {
      j.write(makeEntry({ id: 'dup', body: 'OLD' }));
      j.archive('dup', { archiveReason: 'manual' });
      j.write(makeEntry({ id: 'dup', body: 'NEW' }));
      expect(j.get('dup')?.body).toBe('NEW');
      expect(j.getArchived('dup')?.body).toBe('OLD');
    } finally { j.close(); }
    const r = migrateJsonToSqlite(src, dbPath, { usageSnapshotPath: null });
    expect(r.errors).toEqual([]);
    const s = new SqliteStore(dbPath);
    try {
      expect(s.get('dup')?.body).toBe('NEW');
      expect(s.getArchived('dup')?.body).toBe('OLD');
    } finally { s.close(); }
  });
});

describe('F008: a usage read failure is reported, not swallowed', () => {
  it('a broken usage table yields an errors entry and the entries are still exported', () => {
    const s = new SqliteStore(dbPath);
    try { s.write(makeEntry({ id: 'a' })); } finally { s.close(); }
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('DROP TABLE IF EXISTS usage');
      // a usage object that every SELECT fails on
      db.exec('CREATE VIEW usage AS SELECT * FROM table_that_does_not_exist');
    } catch {
      // some SQLite builds refuse the view at create time; a table without the
      // expected columns fails readAll just the same
      db.exec('CREATE TABLE usage (unexpected TEXT)');
    } finally { db.close(); }
    const r = migrateSqliteToJson(dbPath, out, { usageSnapshotPath: snap });
    expect(r.exported).toBe(1);
    expect(r.errors).toEqual([{ id: '(usage)', error: expect.stringMatching(/usage/i) }]);
  });
});

describe('S3: export refuses a directory holding ids the export does not contain', () => {
  it('refuses, names the stale ids, and writes or deletes nothing', () => {
    const s = new SqliteStore(dbPath);
    try { s.write(makeEntry({ id: 'keep', body: 'from sqlite' })); } finally { s.close(); }
    fs.mkdirSync(path.join(out, '.archive'), { recursive: true });
    fs.writeFileSync(path.join(out, 'keep.json'), JSON.stringify(makeEntry({ id: 'keep', body: 'old json' })));
    fs.writeFileSync(path.join(out, 'deleted-later.json'), JSON.stringify(makeEntry({ id: 'deleted-later' })));
    fs.writeFileSync(path.join(out, '.archive', 'gone-archived.json'), JSON.stringify(makeEntry({ id: 'gone-archived' })));
    const before = fs.readdirSync(out).sort();
    expect(() => migrateSqliteToJson(dbPath, out, { usageSnapshotPath: null }))
      .toThrow(/2 id\(s\) that the export does not contain.*deleted-later.*gone-archived.*empty directory/s);
    expect(fs.readdirSync(out).sort()).toEqual(before);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'keep.json'), 'utf8')).body).toBe('old json');
    expect(fs.existsSync(path.join(out, 'deleted-later.json'))).toBe(true);
  });

  it('exports into an empty directory, a missing one, and one whose ids are all in the export', () => {
    seedCollision();
    fs.mkdirSync(path.join(tmp, 'empty'));
    expect(migrateSqliteToJson(dbPath, path.join(tmp, 'empty'), { usageSnapshotPath: null }).exported).toBe(2);
    expect(migrateSqliteToJson(dbPath, path.join(tmp, 'missing', 'deep'), { usageSnapshotPath: null }).exported).toBe(2);
    // same ids, older content, plus loader bookkeeping files: allowed and overwritten
    const same = path.join(tmp, 'same');
    fs.mkdirSync(path.join(same, '.archive'), { recursive: true });
    fs.writeFileSync(path.join(same, 'solo.json'), JSON.stringify(makeEntry({ id: 'solo', body: 'stale' })));
    fs.writeFileSync(path.join(same, '.archive', 'dup.json'), JSON.stringify(makeEntry({ id: 'dup', body: 'stale' })));
    fs.writeFileSync(path.join(same, '_manifest.json'), '{}');
    const r = migrateSqliteToJson(dbPath, same, { usageSnapshotPath: null });
    expect(r.errors).toEqual([]);
    const j = new JsonFileStore(same);
    try {
      expect(j.get('solo')?.body).toBe('body-solo');
      expect(j.get('dup')?.body).toBe('NEW');
      expect(j.getArchived('dup')?.body).toBe('OLD');
    } finally { j.close(); }
  });
});

describe('SQLite -> JSON export output loads in the JSON runtime (end-to-end finding)', () => {
  it('writes no null fields, so the JSON loader accepts every exported entry (0 skipped)', async () => {
    const store = new SqliteStore(dbPath);
    store.write(makeEntry({ id: 'plain-one' }));
    store.write(makeEntry({ id: 'plain-two' }));
    store.close();
    const r = migrateSqliteToJson(dbPath, out, { usageSnapshotPath: snap });
    expect(r.errors).toEqual([]);
    const raw = JSON.parse(fs.readFileSync(path.join(out, 'plain-one.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.entries(raw).filter(([, v]) => v === null).map(([k]) => k)).toEqual([]);
    const { IndexLoader } = await import('../../../services/indexLoader.js');
    const loaded = new IndexLoader(out).load();
    expect(loaded.entries.map(e => e.id).sort()).toEqual(['plain-one', 'plain-two']);
    expect(loaded.summary?.skipped ?? 0).toBe(0);
  });

  it('a denylisted seed file in the target (never imported into SQLite) does not trigger the stale-id refusal', () => {
    const store = new SqliteStore(dbPath);
    store.write(makeEntry({ id: 'kept' }));
    store.close();
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, '000-bootstrapper.json'), JSON.stringify({ id: '000-bootstrapper', title: 't', body: 'b' }));
    expect(() => migrateSqliteToJson(dbPath, out, { usageSnapshotPath: snap })).not.toThrow();
    expect(fs.existsSync(path.join(out, 'kept.json'))).toBe(true);
  });
});

describe('export into a catalog\'s own folder (round 2 end-to-end finding)', () => {
  it('bootstrap.confirmed.json and bootstrap.pending.json (gating state, not entries) do not trigger the stale-id refusal', () => {
    const store = new SqliteStore(dbPath);
    store.write(makeEntry({ id: 'kept' }));
    store.close();
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'bootstrap.confirmed.json'), JSON.stringify({ confirmedAt: 'x' }));
    fs.writeFileSync(path.join(out, 'bootstrap.pending.json'), JSON.stringify({ token: 'x' }));
    expect(() => migrateSqliteToJson(dbPath, out, { usageSnapshotPath: snap })).not.toThrow();
  });
});

describe('SQLite -> JSON export of sparse entries: no nulls, no empty changeLog, active and archived (#867 release check)', () => {
  /** Only what SqliteStore needs: every optional field unset, so a read that returned NULL columns would show here. */
  function sparse(id: string): InstructionEntry {
    const now = new Date().toISOString();
    return { id, title: `t-${id}`, body: `b-${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: [], contentType: 'instruction', sourceHash: 'b'.repeat(64), schemaVersion: '7', createdAt: now, updatedAt: now } as InstructionEntry;
  }
  const offending = (raw: Record<string, unknown>): string[] =>
    Object.entries(raw).filter(([k, v]) => v === null || (k === 'changeLog' && Array.isArray(v) && v.length === 0)).map(([k]) => k);

  it('every exported file is clean and the JSON loader serves every active entry', async () => {
    const store = new SqliteStore(dbPath);
    for (const id of ['sparse-a', 'sparse-b', 'sparse-c', 'sparse-gone']) store.write(sparse(id));
    store.archive('sparse-gone');
    store.close();

    const r = migrateSqliteToJson(dbPath, out, { usageSnapshotPath: snap });
    expect(r.errors).toEqual([]);
    for (const id of ['sparse-a', 'sparse-b', 'sparse-c']) {
      const raw = JSON.parse(fs.readFileSync(path.join(out, `${id}.json`), 'utf8')) as Record<string, unknown>;
      expect(offending(raw), id).toEqual([]);
    }
    const archivedRaw = JSON.parse(fs.readFileSync(path.join(out, '.archive', 'sparse-gone.json'), 'utf8')) as Record<string, unknown>;
    expect(offending(archivedRaw)).toEqual([]);

    const { IndexLoader } = await import('../../../services/indexLoader.js');
    const loaded = new IndexLoader(out).load();
    expect(loaded.entries.map(e => e.id).sort()).toEqual(['sparse-a', 'sparse-b', 'sparse-c']);
    expect(loaded.summary?.skipped ?? 0).toBe(0);
    const json = new JsonFileStore(out);
    try { expect(json.listArchived().map(e => e.id)).toEqual(['sparse-gone']); } finally { json.close(); }
  });
});
