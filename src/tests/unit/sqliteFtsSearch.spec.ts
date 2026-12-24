/**
 * #677 item 3 on #791 (Tank, red-first), per Morpheus's ruling on #791:
 *  - stale FTS rows first: an edit must leave no FTS posting for the old body
 *    (INSERT OR REPLACE fires no DELETE trigger), on write and restore-overwrite;
 *  - FTS indexes semantic_summary; SQLite schema 4 -> 5 with an idempotent FTS
 *    rebuild that leaves S1's downgrade detection alone (v4 -> v5 upgrade row);
 *  - FTS5 is a CANDIDATE FILTER only: the shared ranker still scores, so the
 *    sqlite path returns the same ids in the same order as the in-memory path,
 *    and the filter is actually used;
 *  - MUTATION=0 keeps the in-memory path (no FTS query).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type { InstructionEntry } from '../../models/instruction';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { SCHEMA_VERSION } from '../../services/storage/sqliteSchema';
import { migrateJsonToSqlite } from '../../services/storage/migrationEngine';
import { ClassificationService } from '../../services/classificationService';

const dirs: string[] = [];
const open: SqliteStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});
function dbPath(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fts677-')); dirs.push(d); return path.join(d, 'index.db'); }
function store(p: string): SqliteStore { const s = new SqliteStore(p); open.push(s); return s; }
function entry(id: string, body: string, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now,
    version: '1.0.0', status: 'approved', owner: 'tester', ...extra } as InstructionEntry;
}
function ftsIds(p: string, match: string): string[] {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return (db.prepare('SELECT id FROM instructions_fts WHERE instructions_fts MATCH ? ORDER BY id').all(match) as Array<{ id: string }>).map(r => r.id); }
  finally { db.close(); }
}

describe('#677 item 3: no stale FTS postings after an edit', () => {
  it('a write that changes the body leaves no FTS hit for the old body', () => {
    const p = dbPath(); const s = store(p);
    s.write(entry('x', 'zebracornold body'));
    s.write(entry('x', 'quokkanew body'));
    expect(ftsIds(p, 'quokkanew'), 'the new body is not indexed').toEqual(['x']);
    expect(ftsIds(p, 'zebracornold'), 'FTS still returns the id for the old body (stale posting)').toEqual([]);
  });

  it('a restore-overwrite leaves no FTS hit for the body it replaced', () => {
    const p = dbPath(); const s = store(p);
    s.write(entry('x', 'archivedword body'));
    s.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });
    s.write(entry('x', 'replacedword body'));
    s.restore('x', 'overwrite');
    expect(ftsIds(p, 'archivedword')).toEqual(['x']);
    expect(ftsIds(p, 'replacedword'), 'restore-overwrite left a stale posting').toEqual([]);
  });
});

describe('#677 item 3: FTS indexes semantic_summary; schema 5', () => {
  it('a word only in semanticSummary is found by FTS, and the DB is stamped schema 5', () => {
    const p = dbPath(); const s = store(p);
    s.write(entry('x', 'plain body', { semanticSummary: 'wombatsummary only here' }));
    expect(SCHEMA_VERSION).toBe('5');
    expect(ftsIds(p, 'wombatsummary'), 'semantic_summary is not in the FTS index').toEqual(['x']);
  });

  it('v4 -> v5: an S1 (schema 4) DB with the old FTS table is upgraded once, rebuilt, and not taken for a downgrade', () => {
    const p = dbPath();
    store(p).write(entry('x', 'v4 body', { semanticSummary: 'numbatsummary' }));
    open.splice(0).forEach(s => s.close());
    // Rewind to what S1 left: the 4-column FTS table and its triggers, schema_version 4, and a stale posting.
    const db = new DatabaseSync(p);
    db.exec(`DROP TRIGGER IF EXISTS instructions_ai; DROP TRIGGER IF EXISTS instructions_ad; DROP TRIGGER IF EXISTS instructions_au;
      DROP TABLE IF EXISTS instructions_fts;
      CREATE VIRTUAL TABLE instructions_fts USING fts5(id, title, body, categories, content='instructions', content_rowid='rowid');
      CREATE TRIGGER instructions_ai AFTER INSERT ON instructions BEGIN INSERT INTO instructions_fts(rowid, id, title, body, categories) VALUES (new.rowid, new.id, new.title, new.body, new.categories); END;
      INSERT INTO instructions_fts(instructions_fts) VALUES('rebuild');
      INSERT INTO instructions_fts(rowid, id, title, body, categories) VALUES (999, 'ghost', 't', 'stalepostingword', '[]');
      UPDATE metadata SET value = '4' WHERE key = 'schema_version';`);
    db.close();
    const s = store(p);
    expect(s.downgradeRepair, 'the v4 -> v5 upgrade was taken for a downgrade').toBeNull();
    const meta = new DatabaseSync(p, { readOnly: true });
    try {
      expect((meta.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value: string }).value).toBe('5');
      expect(meta.prepare("SELECT 1 FROM pragma_table_info('instructions_fts') WHERE name = 'semantic_summary'").get(), 'the FTS table was not migrated').toBeDefined();
    } finally { meta.close(); }
    expect(ftsIds(p, 'numbatsummary'), 'the rebuild did not index existing rows\' semantic_summary').toEqual(['x']);
    expect(ftsIds(p, 'stalepostingword'), 'the rebuild kept a stale posting').toEqual([]);
    open.splice(0).forEach(x => x.close());
    const again = store(p);                                   // idempotent: a second open changes nothing
    expect(again.downgradeRepair).toBeNull();
    expect(ftsIds(p, 'numbatsummary')).toEqual(['x']);
  });

  it('#791: an FTS5 setup failure is logged and the catalog still opens (no rebuild of a table that is not there)', () => {
    const p = dbPath();
    store(p).write(entry('x', 'kept body'));
    open.splice(0).forEach(s => s.close());
    // A schema-4 FTS table, so the open drops it and must recreate it; then make that CREATE fail.
    const db = new DatabaseSync(p);
    db.exec(`DROP TRIGGER IF EXISTS instructions_ai; DROP TRIGGER IF EXISTS instructions_ad; DROP TRIGGER IF EXISTS instructions_au;
      DROP TABLE IF EXISTS instructions_fts;
      CREATE VIRTUAL TABLE instructions_fts USING fts5(id, title, body, categories, content='instructions', content_rowid='rowid');
      UPDATE metadata SET value = '4' WHERE key = 'schema_version';`);
    db.close();
    const realExec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.includes('CREATE VIRTUAL TABLE IF NOT EXISTS instructions_fts')) throw new Error('no such module: fts5');
      return realExec.call(this, sql);
    });
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    const s = store(p);
    vi.restoreAllMocks();
    expect(s.get('x')?.body, 'the catalog did not open').toBe('kept body');
    expect(lines.some(l => l.includes('FTS5 setup failed') && l.includes('no such module: fts5')), 'the FTS5 setup failure was not logged').toBe(true);
  });

  it('#791 B3: a schema-5 DB restamped 4 by an older build, with v5 FTS kept, is rebuilt on open (no stale posting)', () => {
    const p = dbPath();
    store(p).write(entry('x', 'aardvarkold body'));
    open.splice(0).forEach(s => s.close());
    // What an S1-S5 (schema 4) build leaves on a schema-5 DB: it keeps the 5-column FTS table (CREATE ... IF NOT
    // EXISTS), restamps 4, and edits with INSERT OR REPLACE, whose implicit delete fires no FTS delete trigger.
    const db = new DatabaseSync(p);
    db.exec(`UPDATE metadata SET value = '4' WHERE key = 'schema_version';
      CREATE TEMP TABLE edited AS SELECT * FROM instructions WHERE id = 'x';
      UPDATE edited SET body = 'pangolinnew body';
      INSERT OR REPLACE INTO instructions SELECT * FROM edited;`);
    const stale = () => db.prepare('SELECT id FROM instructions_fts WHERE instructions_fts MATCH ?').all('aardvarkold');
    expect(() => stale(), 'precondition: the old build left a stale posting (FTS references a deleted rowid)').toThrow(/missing row/);
    expect(db.prepare("SELECT 1 FROM pragma_table_info('instructions_fts') WHERE name = 'semantic_summary'").get(), 'precondition: the v5 FTS table is still there').toBeDefined();
    db.close();
    const s = store(p);
    expect(s.downgradeRepair, 'the restamp was taken for a downgrade').toBeNull();
    expect(s.ftsMatchIds('aardvarkold'), 'the stale posting survived the open: FTS was not rebuilt').toEqual([]);
    expect(s.ftsMatchIds('pangolinnew'), 'the edited body is not indexed').toEqual(['x']);
    const meta = new DatabaseSync(p, { readOnly: true });
    try { expect((meta.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value: string }).value).toBe('5'); }
    finally { meta.close(); }
  });
});

describe('#791 F1: migrateJsonToSqlite derives semanticSummary like the JSON loader', () => {
  it('a legacy file without semanticSummary migrates with the loader-derived summary, its revision kept, and FTS indexes it', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-')); dirs.push(d);
    const legacy = { ...entry('legacy-x', 'Ocelotword handling explained in detail for the derived summary.'), contentRevision: 3 } as Record<string, unknown>;
    delete legacy.semanticSummary;
    fs.writeFileSync(path.join(d, 'legacy-x.json'), JSON.stringify(legacy));
    const p = path.join(d, 'index.db');
    expect(migrateJsonToSqlite(d, p, { usageSnapshotPath: null }).errors).toEqual([]);
    const want = new ClassificationService().normalize(legacy as never).semanticSummary;
    expect(want, 'precondition: the loader derives a summary').toBeTruthy();
    const row = store(p).get('legacy-x');
    expect(row?.semanticSummary, 'the migrated row lacks the summary the JSON loader derives').toBe(want);
    expect(row?.contentRevision, 'the migration changed content_revision').toBe(3);
    expect(row?.body, 'the migration changed the body').toBe(legacy.body);
    expect(ftsIds(p, '{semantic_summary} : ocelotword'), 'FTS does not index the derived summary').toEqual(['legacy-x']);
  });
});
