/**
 * #682: moving a catalog between backends must not renumber it. A client that
 * read contentRevision 3 before a JSON -> SQLite migration must still be able
 * to write with expectedRevision 3 afterwards, and the S3/S4 revision history
 * keyed on those numbers must not collide with a restarted count.
 *
 * Both directions, active and archived entries, through the real
 * migrationEngine (TS-10).
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { migrateJsonToSqlite, migrateSqliteToJson } from '../../../services/storage/migrationEngine';
import type { InstructionEntry } from '../../../models/instruction';
import type { IInstructionStore } from '../../../services/storage/types';

const dirs: string[] = [];
const open: IInstructionStore[] = [];
afterEach(() => {
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});
const tmp = (p: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };

function entry(id: string, body: string): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended', categories: ['test'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now } as InstructionEntry;
}

/** Write `edits` distinct bodies so the entry ends at contentRevision === edits. */
function editTo(store: IInstructionStore, id: string, edits: number): void {
  for (let i = 1; i <= edits; i++) store.write(entry(id, `${id} body v${i}`));
}

describe('#682 migration keeps contentRevision', () => {
  it('JSON -> SQLite -> JSON keeps active and archived revisions', () => {
    const json1 = tmp('rev-mig-j1-'); const json2 = tmp('rev-mig-j2-');
    const dbPath = path.join(tmp('rev-mig-db-'), 'index.db');

    const src = new JsonFileStore(json1); open.push(src);
    editTo(src, 'active-3', 3);
    editTo(src, 'archived-2', 2);
    src.archive('archived-2', { archiveReason: 'manual', archiveSource: 'archive' });
    expect(src.get('active-3')?.contentRevision, 'precondition').toBe(3);

    const toSql = migrateJsonToSqlite(json1, dbPath);
    expect(toSql.errors, JSON.stringify(toSql.errors)).toEqual([]);
    const db = new SqliteStore(dbPath); open.push(db);
    expect(db.get('active-3')?.contentRevision, 'JSON -> SQLite renumbered an active entry').toBe(3);
    expect(db.getArchived('archived-2')?.contentRevision, 'JSON -> SQLite renumbered an archived entry').toBe(2);
    // The number is live for CAS after the move, not just carried along.
    expect(db.write(entry('active-3', 'after migration'), { expectedRevision: 3 }).contentRevision).toBe(4);
    db.close(); open.splice(open.indexOf(db), 1);

    const back = migrateSqliteToJson(dbPath, json2);
    expect(back.errors, JSON.stringify(back.errors)).toEqual([]);
    const dst = new JsonFileStore(json2); open.push(dst);
    expect(dst.get('active-3')?.contentRevision, 'SQLite -> JSON renumbered an active entry').toBe(4);
    expect(dst.getArchived('archived-2')?.contentRevision, 'SQLite -> JSON renumbered an archived entry').toBe(2);
  });

  it('the high-water record survives JSON -> SQLite -> JSON (design §14 S1)', () => {
    const json1 = tmp('hwm-mig-j1-'); const json2 = tmp('hwm-mig-j2-');
    const dbPath = path.join(tmp('hwm-mig-db-'), 'index.db');
    const src = new JsonFileStore(json1); open.push(src);
    editTo(src, 'gone', 3);
    src.remove('gone');                                            // JSON high-water 3
    editTo(src, 'keep', 1);                                        // migration needs at least one entry

    expect(migrateJsonToSqlite(json1, dbPath).errors).toEqual([]);
    const db = new SqliteStore(dbPath); open.push(db);
    expect(db.write(entry('gone', 'after migration')).contentRevision, 'JSON -> SQLite lost the high-water mark').toBe(4);
    db.remove('gone');                                             // SQLite high-water 4
    db.close(); open.splice(open.indexOf(db), 1);

    expect(migrateSqliteToJson(dbPath, json2).errors).toEqual([]);
    const dst = new JsonFileStore(json2); open.push(dst);
    expect(dst.write(entry('gone', 'back on JSON')).contentRevision, 'SQLite -> JSON lost the high-water mark').toBe(5);
  });
});
