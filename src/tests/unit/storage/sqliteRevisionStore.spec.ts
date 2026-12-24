/**
 * Epic #668 S3 (design_668_revision_history.md §5.2, §7, §8.3): the SQLite
 * revision store and capture on the CAS write path.
 *
 *  - With capture on, a material change to an existing row stores the
 *    displaced pre-image at its contentRevision, in the write's BEGIN IMMEDIATE.
 *  - A create, a no-op, a preserveRevision copy, or capture off stores nothing.
 *  - Revisions never appear in FTS, list, categories or count.
 *  - Reads, prune and purge work with capture off, and purge/prune raise the
 *    high-water record before deleting.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { SqliteRevisionStore, REVISION_EVENT_DETAIL_MAX_BYTES } from '../../../services/storage/sqliteRevisionStore';
import { contentHash } from '../../../services/storage/contentRevision';
import type { CaptureMeta } from '../../../services/storage/revisionTypes';
import type { InstructionEntry } from '../../../models/instruction';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const dirs: string[] = [];
const open: SqliteStore[] = [];
const savedFlag = process.env[FLAG];
afterEach(() => {
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
  if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag;
  reloadRuntimeConfig();
});

function setCapture(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }

function fixture(): { store: SqliteStore; dbPath: string; raw: () => DatabaseSync } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-rev-')); dirs.push(dir);
  const dbPath = path.join(dir, 'index.db');
  const store = new SqliteStore(dbPath); open.push(store);
  return { store, dbPath, raw: () => (store as unknown as { db: DatabaseSync }).db };
}

function entry(id: string, body: string, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now, version: '1.0.0', ...extra } as InstructionEntry;
}

let ops = 0;
const cap = (summary?: string): CaptureMeta => ({ opId: `op-${++ops}`, mutationType: 'patch', actor: 'tester', summary });
const count = (db: DatabaseSync, table: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

describe('SQLite revision capture on write (S3)', () => {
  it('captures the displaced pre-image at its revision, with hashes, chain and metadata', () => {
    setCapture(true);
    const { store } = fixture();
    const v1 = entry('x', 'first body', { usageCount: 7, lastUsedAt: '2026-11-14T00:00:00.000Z' });
    expect(store.write(v1, { capture: cap() }).captured).toBeUndefined(); // create: nothing displaced
    const out = store.write(entry('x', 'second body'), { capture: cap('edit 1') });
    expect(out).toMatchObject({ contentRevision: 2, contentChanged: true, captured: 1 });
    const out3 = store.write(entry('x', 'third body'), { capture: cap() });
    expect(out3.captured).toBe(2);

    const revs = store.revisions();
    const r1 = revs.get('x', 1)!;
    expect(r1.snapshot.body).toBe('first body');
    expect(r1).toMatchObject({ mutationType: 'patch', actor: 'tester', summary: 'edit 1', semanticVersion: '1.0.0', prevHash: null, gap: null });
    expect(r1.projectionHash).toBe(contentHash(v1));
    expect(r1.sourceHash).not.toBe('a'.repeat(64)); // recomputed from the body (#684), never copied
    expect(r1.snapshotBytes).toBeGreaterThan(0);
    expect(r1.snapshot).toMatchObject({ id: 'x', contentRevision: 1 }); // snapshot-class fields kept (§4.1)
    expect(r1.snapshot).not.toHaveProperty('usageCount'); // telemetry never captured
    expect(r1.snapshot).not.toHaveProperty('lastUsedAt');
    const r2 = revs.get('x', 2)!;
    expect(r2.prevHash).toBe(r1.snapshotHash);
    expect(revs.latest('x')!.revision).toBe(2);
    expect(revs.list('x')).toMatchObject({ total: 2, items: [{ revision: 2 }, { revision: 1 }] });
    expect(revs.list('x').items[0]).not.toHaveProperty('snapshot');
  });

  it('does not capture a no-op, a create, a preserveRevision copy, or a write without capture meta', () => {
    setCapture(true);
    const { store, raw } = fixture();
    store.write(entry('x', 'same'), { capture: cap() });
    const noop = store.write(entry('x', 'same'), { capture: cap() });
    expect(noop.contentChanged).toBe(false);
    expect(noop).not.toHaveProperty('captured');
    store.write(entry('x', 'no meta'));
    store.write(entry('x', 'copied', { contentRevision: 9 }), { preserveRevision: true, capture: cap() });
    expect(count(raw(), 'instruction_revisions')).toBe(0);
  });

  it('captures nothing with the flag off, and the next capture after re-enable declares the gap with no UNIQUE collision (B1)', () => {
    setCapture(true);
    const { store } = fixture();
    store.write(entry('x', 'b1'));
    store.write(entry('x', 'b2'), { capture: cap() }); // captures 1; x at 2
    setCapture(false);
    expect(store.write(entry('x', 'b3'), { capture: cap() }).captured).toBeUndefined(); // x at 3
    store.remove('x'); // high-water 3
    expect(store.write(entry('x', 'b4')).contentRevision).toBe(4); // re-add reads the high-water with the flag off
    store.write(entry('x', 'b5')); // x at 5
    setCapture(true);
    const out = store.write(entry('x', 'b6'), { capture: cap() });
    expect(out).toMatchObject({ contentRevision: 6, captured: 5 });
    const r5 = store.revisions().get('x', 5)!;
    expect(r5.gap).toEqual({ from: 2, to: 4 });
    expect(r5.prevHash).toBe(store.revisions().get('x', 1)!.snapshotHash);
  });

  it('declares a gap from 1 for an id first captured after rollout', () => {
    const { store } = fixture();
    setCapture(false);
    store.write(entry('y', 'a')); store.write(entry('y', 'b')); store.write(entry('y', 'c')); // y at 3
    setCapture(true);
    store.write(entry('y', 'd'), { capture: cap() });
    expect(store.revisions().get('y', 3)!.gap).toEqual({ from: 1, to: 2 });
  });

  it('rolls back both the revision and the row when the row write fails after the capture insert', () => {
    setCapture(true);
    const { store, raw } = fixture();
    store.write(entry('x', 'before'));
    raw().exec(`CREATE TRIGGER s3_fault BEFORE INSERT ON instructions WHEN new.body = 'boom' BEGIN SELECT RAISE(ABORT, 's3 fault'); END;`);
    expect(() => store.write(entry('x', 'boom'), { capture: cap() })).toThrow(/s3 fault/);
    expect(count(raw(), 'instruction_revisions')).toBe(0);
    const row = raw().prepare('SELECT body, content_revision AS r FROM instructions WHERE id = ?').get('x') as { body: string; r: number };
    expect(row).toEqual({ body: 'before', r: 1 });
  });

  it('rolls back the row when the capture insert fails (duplicate opId)', () => {
    setCapture(true);
    const { store, raw } = fixture();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), { capture: { opId: 'dup', mutationType: 'patch' } });
    expect(() => store.write(entry('x', 'v3'), { capture: { opId: 'dup', mutationType: 'patch' } })).toThrow(/UNIQUE/);
    expect((raw().prepare('SELECT body FROM instructions WHERE id = ?').get('x') as { body: string }).body).toBe('v2');
    expect(count(raw(), 'instruction_revisions')).toBe(1);
    expect(store.get('x')!.body).toBe('v2'); // capture runs before the row write, so the cache never saw v3
  });

  it('refuses to capture when history already holds a revision at or above the displaced one', () => {
    setCapture(true);
    const { store, raw } = fixture();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), { capture: cap() }); // keeps revision 1; x at 2
    raw().prepare('UPDATE instruction_revisions SET revision = 2 WHERE instruction_id = ?').run('x'); // break the §5.1 invariant
    // #820 R1: history's revision 2 holds other content (v1), so resolveCapture refuses it, typed, before the backstop.
    expect(() => store.write(entry('x', 'v3'), { capture: cap() })).toThrow(/^revision_conflict: "x" is at revision 2, but its history already holds revision 2, and its revision 2 there holds different content/);
    expect(store.get('x')!.body).toBe('v2');
  });

  it('rejects an unknown mutationType without writing', () => {
    setCapture(true);
    const { store, raw } = fixture();
    store.write(entry('x', 'v1'));
    expect(() => store.write(entry('x', 'v2'), { capture: { opId: 'o', mutationType: 'bogus' as never } })).toThrow(/mutationType/);
    expect((raw().prepare('SELECT body FROM instructions WHERE id = ?').get('x') as { body: string }).body).toBe('v1');
  });

  it('keeps history out of FTS, list, categories and count', () => {
    setCapture(true);
    const { store, raw } = fixture();
    store.write(entry('x', 'zebraword original', { categories: ['oldcat'] }));
    store.write(entry('x', 'current text', { categories: ['newcat'] }), { capture: cap() });
    expect(count(raw(), 'instruction_revisions')).toBe(1);
    expect(store.searchFts({ keywords: ['zebraword'] } as never)).toEqual([]);
    expect(store.search({ keywords: ['zebraword'] } as never)).toEqual([]);
    expect(store.list().map(e => e.id)).toEqual(['x']);
    expect(store.count()).toBe(1);
    expect([...store.categories().keys()]).toEqual(['newcat']);
    const triggers = raw().prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name LIKE 'instruction_revision%'").all();
    expect(triggers).toEqual([]);
  });
});

describe('SqliteRevisionStore reads, events, prune and purge (S3)', () => {
  function seeded(): { store: SqliteStore; raw: () => DatabaseSync } {
    setCapture(true);
    const f = fixture();
    for (let i = 1; i <= 5; i++) f.store.write(entry('x', `body ${i}`), { capture: cap() }); // revisions 1..4 kept, x at 5
    return f;
  }

  it('lists newest first with paging and capturedAt bounds', () => {
    const { store } = seeded();
    const revs = store.revisions();
    expect(revs.list('x', { limit: 2 }).items.map(i => i.revision)).toEqual([4, 3]);
    expect(revs.list('x', { limit: 2, offset: 2 })).toMatchObject({ total: 4, items: [{ revision: 2 }, { revision: 1 }] });
    expect(revs.list('x', { since: '2999-01-01T00:00:00.000Z' })).toEqual({ total: 0, items: [] });
    expect(revs.get('x', 5)).toBeNull();
    expect(revs.stats('x')).toMatchObject({ ids: 1, revisions: 4 });
    expect(revs.ids()).toEqual(['x']);
  });

  it('appends events with per-id seq and bounds detail', () => {
    const { store } = seeded();
    const revs = store.revisions();
    const ev = { ts: '2026-11-14T00:00:00.000Z', kind: 'archived' as const, revision: 5, opId: null, actor: null, detail: { why: 'test' } };
    expect(revs.appendEvent({ id: 'x', ...ev }).seq).toBe(1);
    expect(revs.appendEvent({ id: 'x', ...ev }).seq).toBe(2);
    expect(revs.appendEvent({ id: 'other', ...ev }).seq).toBe(1);
    expect(revs.listEvents('x').map(e => [e.seq, e.detail])).toEqual([[1, { why: 'test' }], [2, { why: 'test' }]]);
    expect(revs.ids()).toEqual(['other', 'x']);
    expect(() => revs.appendEvent({ id: 'x', ...ev, detail: { big: 'z'.repeat(REVISION_EVENT_DETAIL_MAX_BYTES) } })).toThrow(/exceeds/);
  });

  it('prunes a prefix and purges everything with capture off, raising the high-water record first', () => {
    const { store, raw } = seeded();
    setCapture(false);
    const revs = store.revisions();
    const hwm = (): number => Number((raw().prepare('SELECT max_revision AS m FROM instruction_revision_hwm WHERE instruction_id = ?').get('x') as { m: number }).m);
    raw().prepare('DELETE FROM instruction_revision_hwm WHERE instruction_id = ?').run('x'); // isolate the raise from the write path's
    expect(revs.pruneThrough('x', 2)).toBe(2);
    expect(hwm()).toBe(2);
    expect(revs.list('x').items.map(i => i.revision)).toEqual([4, 3]);
    revs.appendEvent({ id: 'x', ts: 't', kind: 'removed', revision: null, opId: null, actor: null, detail: null });
    expect(revs.purge('x')).toEqual({ revisions: 2, events: 1 });
    expect(hwm()).toBe(4);
    expect(count(raw(), 'instruction_revisions') + count(raw(), 'instruction_revision_events')).toBe(0);
    expect(revs.ids()).toEqual([]);
    expect(store.get('x')!.contentRevision).toBe(5); // the record is untouched
  });

  it('reads as empty on a read-only open of a DB that predates the revision tables', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-ro-')); dirs.push(dir);
    const dbPath = path.join(dir, 'old.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE instructions (id TEXT PRIMARY KEY)');
    const revs = new SqliteRevisionStore(db);
    expect(revs.latest('x')).toBeNull();
    expect(revs.list('x')).toEqual({ total: 0, items: [] });
    expect(revs.ids()).toEqual([]);
    expect(revs.stats()).toEqual({ ids: 0, revisions: 0, bytes: 0 });
    db.close();
  });
});
