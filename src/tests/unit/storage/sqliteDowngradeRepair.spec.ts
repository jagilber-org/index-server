/**
 * #682 / Morpheus ruling on #795 (decision morpheus-795-s1-downgrade-ruling): a pre-S1 build
 * opens an S1 SQLite catalog silently, re-stamps schema_version 3 and writes
 * content_revision 1, so a stale token can match different content after the
 * roll-forward. S1 therefore:
 *  - raises instruction_revision_hwm EAGERLY, on every revision it persists,
 *    so the table always holds the highest number ever allocated per id
 *    (the old build ignores the table, so it survives the round trip);
 *  - on open, detects the downgrade signature (content_revision column
 *    already present AND schema_version < 4 or missing) and repairs it in one
 *    transaction: every row renumbered past its high-water mark, the mark
 *    raised, schema_version back to 4.
 * A fresh v3 -> v4 upgrade (no content_revision column yet) is not a downgrade.
 *
 * Old-build writes are simulated with direct SQL, as that build writes them.
 * Tank owns the full acceptance matrix; these rows pin the implementation.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { PreconditionFailedError } from '../../../services/storage/contentRevision';
import type { IInstructionStore } from '../../../services/storage/types';
import type { InstructionEntry } from '../../../models/instruction';

const dirs: string[] = [];
const open: IInstructionStore[] = [];
afterEach(() => {
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});
function dbFile(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'downgrade-')); dirs.push(d); return path.join(d, 'index.db'); }
function openStore(p: string): SqliteStore { const s = new SqliteStore(p); open.push(s); return s; }
function closeStore(s: SqliteStore): void { s.close(); open.splice(open.indexOf(s), 1); }

function entry(id: string, body = `body of ${id}`, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now, ...extra } as InstructionEntry;
}
function sql<T>(p: string, fn: (db: DatabaseSync) => T): T { const db = new DatabaseSync(p); try { return fn(db); } finally { db.close(); } }
const hwm = (p: string, id: string): number | null =>
  sql(p, db => (db.prepare('SELECT max_revision AS m FROM instruction_revision_hwm WHERE instruction_id = ?').get(id) as { m: number } | undefined)?.m ?? null);

describe('#682 SQLite high-water mark is eager', () => {
  it('every allocation raises instruction_revision_hwm, not only deletions', () => {
    const p = dbFile(); const s = openStore(p);
    s.write(entry('x'));
    expect(hwm(p, 'x')).toBe(1);
    s.write(entry('x', 'v2')); s.write(entry('x', 'v3'));
    expect(hwm(p, 'x'), 'an edit did not raise the high-water mark').toBe(3);
    s.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });
    s.restore('x');
    expect(hwm(p, 'x'), 'a restore did not raise the high-water mark').toBe(4);
  });
});

describe('#682 downgrade detection and repair on open', () => {
  /** S1 state, then what a pre-S1 build does to it (direct SQL). */
  function downgrade(p: string): void {
    const s = openStore(p);
    s.write(entry('a')); s.write(entry('a', 'a2')); s.write(entry('a', 'a3'));                 // a @3
    s.write(entry('x'));                                                                       // x @1
    s.write(entry('c')); s.write(entry('c', 'c2')); s.remove('c');                            // c purged @2
    s.write(entry('t')); s.write(entry('t', 't2'));                                           // t @2, archived below
    s.archive('t', { archiveReason: 'manual', archiveSource: 'archive' });
    closeStore(s);
    sql(p, db => {
      db.prepare("UPDATE metadata SET value = '3' WHERE key = 'schema_version'").run();
      db.prepare("UPDATE instructions SET body = 'rewritten by old build', content_revision = 1 WHERE id = 'a'").run();
      db.prepare("UPDATE instructions SET body = 'edited by old build' WHERE id = 'x'").run();     // stays at 1
      db.prepare("INSERT INTO instructions (id, title, body, priority, audience, requirement, categories, content_type, source_hash, schema_version, created_at, updated_at) VALUES ('c', 'T c', 're-added by old build', 50, 'all', 'optional', '[\"general\"]', 'instruction', '', '9', 'x', 'x')").run();
    });
  }

  it('renumbers every active and archived row past its pre-downgrade maximum, once, and stale tokens fail', () => {
    const p = dbFile();
    downgrade(p);
    const s = openStore(p);
    const report = s.downgradeRepair;
    expect(report, 'the downgrade was not detected').not.toBeNull();
    expect(report).toEqual({ activeRows: 3, archivedRows: 1 });
    expect(sql(p, db => (db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value: string }).value)).toBe('5');
    expect(s.get('a')!.contentRevision).toBeGreaterThan(3);
    expect(s.get('x')!.contentRevision).toBeGreaterThan(1);
    expect(s.get('c')!.contentRevision, 're-added c reused a purged number').toBeGreaterThan(2);
    expect(s.getArchived('t')!.contentRevision).toBeGreaterThan(2);
    for (const [id, stale] of [['a', 1], ['a', 3], ['x', 1], ['c', 1], ['c', 2]] as const) {
      expect(() => s.write(entry(id, 'stale writer'), { expectedRevision: stale }), `${id}: stale token ${stale} was accepted`).toThrow(PreconditionFailedError);
    }
    for (const id of ['a', 'x', 'c']) expect(hwm(p, id), `${id}: high-water below its row`).toBeGreaterThanOrEqual(s.get(id)!.contentRevision!);
    expect(sql(p, db => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'instructions_au'").get()), 'the repair left the FTS update trigger dropped').toBeTruthy();
    closeStore(s);
    const again = openStore(p);
    expect(again.downgradeRepair, 'the repair ran a second time').toBeNull();
  });

  it('control: a fresh v3 -> v4 upgrade (no content_revision column yet) does not trigger the repair', () => {
    const p = dbFile();
    const s = openStore(p); s.write(entry('old')); closeStore(s);
    sql(p, db => {
      db.exec('ALTER TABLE instructions DROP COLUMN content_revision');
      db.exec('ALTER TABLE instructions_archive DROP COLUMN content_revision');
      db.exec('DROP TABLE instruction_revision_hwm');
      db.prepare("UPDATE metadata SET value = '3' WHERE key = 'schema_version'").run();
    });
    const up = openStore(p);
    expect(up.downgradeRepair).toBeNull();
    expect(up.get('old')!.contentRevision, 'a fresh upgrade must start existing rows at 1').toBe(1);
  });

  it('control: a brand-new DB does not trigger the repair', () => {
    expect(openStore(dbFile()).downgradeRepair).toBeNull();
  });
});

describe('#682 archive over an existing archived copy raises the high-water mark (Morpheus gate item 5)', () => {
  it.each(['json', 'sqlite'] as const)('%s: active 3, archived twin 5, archive x, purge, re-add → 6', (backend) => {
    let store: IInstructionStore;
    let plantTwin: (e: InstructionEntry) => void;
    if (backend === 'json') {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch5-')); dirs.push(dir);
      const js = new JsonFileStore(dir); open.push(js); store = js;
      plantTwin = e => { fs.mkdirSync(path.join(dir, '.archive'), { recursive: true }); fs.writeFileSync(path.join(dir, '.archive', `${e.id}.json`), JSON.stringify(e)); };
    } else {
      const p = dbFile();
      store = openStore(p);
      // A legacy twin as the v9 -> v10 migration leaves it: inserted by SQL, so no eager mark records it.
      plantTwin = e => sql(p, db => db.prepare("INSERT INTO instructions_archive (id, title, body, priority, audience, requirement, categories, content_type, source_hash, schema_version, created_at, updated_at, restore_eligible, content_revision) VALUES (?, ?, ?, 50, 'all', 'optional', '[\"general\"]', 'instruction', '', '10', 't', 't', 1, ?)").run(e.id, e.title, e.body, e.contentRevision as number));
    }
    store.write(entry('x')); store.write(entry('x', 'v2')); store.write(entry('x', 'v3'));    // active @3
    plantTwin(entry('x', 'archived twin edited to 5', { contentRevision: 5, archivedAt: '2026-11-14T00:00:00.000Z', restoreEligible: true } as Partial<InstructionEntry>));
    store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });                // replaces the twin @5 with @3
    store.purge('x');
    expect(store.write(entry('x', 're-added')).contentRevision, 'revision 5 can be reused: archive() dropped the twin without raising the mark').toBe(6);
  });
});
