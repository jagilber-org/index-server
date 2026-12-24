/**
 * Epic #668 S3 acceptance rows (Tank), from specs/internal/design_668_revision_history.md
 * §5.1, §5.2, §7, §8.3 and the §14 S3 list, against the SQLite revision store.
 *
 * API targeted (Trinity, S3 branch):
 *  - `SqliteStore.revisions(): IRevisionStore`;
 *  - `SqliteStore.write(entry, { capture })` returns `outcome.captured = N`,
 *    where N is the pre-image's contentRevision. That happens only when the flag
 *    is on, the row existed, the content changed, and it is not preserveRevision;
 *  - the flag is read at write time (INDEX_SERVER_REVISION_HISTORY_ENABLED);
 *  - the capture insert runs before the row write, in the same BEGIN IMMEDIATE;
 *  - gap rule: newest kept H < N-1 gives gap {H+1, N-1}; with no H, {1, N-1};
 *  - IRevisionStore.purge / pruneThrough raise the high-water record with MAX
 *    and work with the flag off.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { CaptureMeta, IRevisionStore } from '../../../services/storage/revisionTypes.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const savedFlag = process.env[FLAG];
const dirs: string[] = [];
const open: SqliteStore[] = [];
afterEach(() => {
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});
afterAll(() => { if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag; reloadRuntimeConfig(); });

/** SqliteStore.revisions() (S3). Typed loosely so this spec compiles before the accessor lands. */
const revs = (s: SqliteStore): IRevisionStore => (s as unknown as { revisions(): IRevisionStore }).revisions();

function flag(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }

function fresh(): { store: SqliteStore; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-capture-')); dirs.push(dir);
  const dbPath = path.join(dir, 'index.db');
  const store = new SqliteStore(dbPath); open.push(store);
  return { store, dbPath };
}

function entry(id: string, body: string, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return {
    id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['general'], contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10',
    createdAt: now, updatedAt: now, version: '1.0.0', status: 'approved', owner: 'tester',
    ...extra,
  } as InstructionEntry;
}

let op = 0;
const cap = (mutationType: CaptureMeta['mutationType'] = 'patch', extra: Partial<CaptureMeta> = {}): { capture: CaptureMeta } =>
  ({ capture: { opId: `op-${process.pid}-${++op}`, mutationType, ...extra } });

/** Raw table contents, read through a separate connection: what a crash would leave. */
function raw(dbPath: string): { revisions: Array<Record<string, unknown>>; events: number; active: Array<Record<string, unknown>>; hwm: Array<Record<string, unknown>> } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      revisions: db.prepare('SELECT instruction_id, revision, op_id, mutation_type, gap_from, gap_to, prev_hash, snapshot_hash FROM instruction_revisions ORDER BY instruction_id, revision').all() as Array<Record<string, unknown>>,
      events: (db.prepare('SELECT count(*) AS n FROM instruction_revision_events').get() as { n: number }).n,
      active: db.prepare('SELECT id, body, content_revision FROM instructions ORDER BY id').all() as Array<Record<string, unknown>>,
      hwm: db.prepare('SELECT instruction_id, max_revision FROM instruction_revision_hwm ORDER BY instruction_id').all() as Array<Record<string, unknown>>,
    };
  } finally { db.close(); }
}

describe('#668 S3 capture: when a revision is (and is not) captured (§5.2)', () => {
  beforeEach(() => flag(true));

  it('a content change captures the pre-image at its own revision, with the caller\'s metadata', () => {
    const { store } = fresh();
    store.write(entry('x', 'v1'));
    const out = store.write(entry('x', 'v2'), cap('patch', { actor: 'tank', summary: 'edit body' }));
    expect(out.captured, 'outcome.captured is not the pre-image revision').toBe(1);
    expect(out.contentRevision).toBe(2);
    const rec = revs(store).get('x', 1);
    expect(rec, 'no revision 1 stored').not.toBeNull();
    expect(rec!.snapshot.body, 'the snapshot is not the displaced pre-image').toBe('v1');
    expect({ mutationType: rec!.mutationType, actor: rec!.actor, summary: rec!.summary, gap: rec!.gap, prevHash: rec!.prevHash })
      .toEqual({ mutationType: 'patch', actor: 'tank', summary: 'edit body', gap: null, prevHash: null });
    expect(store.get('x')?.body, 'the write itself was lost').toBe('v2');
  });

  it('the snapshot is the projection: telemetry and lifecycle are not stored; snapshot-class contentRevision is the pre-image\'s (§4.1)', () => {
    const { store } = fresh();
    store.write(entry('x', 'v1', { usageCount: 7, lastUsedAt: '2026-11-01T00:00:00.000Z', archivedAt: '2026-11-02T00:00:00.000Z', archiveReason: 'manual' } as Partial<InstructionEntry>));
    // Control: the pre-image really carries the lifecycle fields, so their absence below is the projection's doing.
    expect(store.get('x') as unknown as Record<string, unknown>, 'the fixture did not persist the lifecycle fields').toMatchObject({ archivedAt: '2026-11-02T00:00:00.000Z', archiveReason: 'manual' });
    store.write(entry('x', 'v2'), cap());
    const snap = revs(store).get('x', 1)!.snapshot as Record<string, unknown>;
    for (const k of ['usageCount', 'lastUsedAt', 'archivedAt', 'archiveReason']) expect(snap[k], `snapshot holds ${k}`).toBeUndefined();
    expect(snap.contentRevision, 'the snapshot does not carry the pre-image\'s own revision').toBe(1);
  });

  it.each([
    ['flag off', () => { flag(false); }, (s: SqliteStore) => { s.write(entry('x', 'v1')); return s.write(entry('x', 'v2'), cap()); }],
    ['create (no pre-image)', () => {}, (s: SqliteStore) => s.write(entry('x', 'v1'), cap())],
    ['no-op write (content unchanged)', () => {}, (s: SqliteStore) => { s.write(entry('x', 'v1')); return s.write(entry('x', 'v1', { updatedAt: '2030-01-01T00:00:00.000Z' }), cap()); }],
    ['telemetry-only write', () => {}, (s: SqliteStore) => { s.write(entry('x', 'v1')); return s.write(entry('x', 'v1', { usageCount: 9 } as Partial<InstructionEntry>), cap()); }],
    ['preserveRevision (migration copy)', () => {}, (s: SqliteStore) => { s.write(entry('x', 'v1')); return s.write(entry('x', 'v2', { contentRevision: 5 } as Partial<InstructionEntry>), { ...cap(), preserveRevision: true }); }],
    ['no capture meta passed', () => {}, (s: SqliteStore) => { s.write(entry('x', 'v1')); return s.write(entry('x', 'v2')); }],
  ])('%s: nothing is captured', (_name, setup, act) => {
    setup();
    const { store, dbPath } = fresh();
    const out = act(store);
    expect(out.captured, 'outcome.captured set although nothing should be captured').toBeUndefined();
    expect(raw(dbPath).revisions, 'a revision row was written').toEqual([]);
  });

  it('prevHash chains each revision to the previous kept one', () => {
    const { store } = fresh();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), cap());
    store.write(entry('x', 'v3'), cap());
    const r1 = revs(store).get('x', 1)!; const r2 = revs(store).get('x', 2)!;
    expect(r1.prevHash).toBeNull();
    expect(r2.prevHash, 'revision 2 is not chained to revision 1').toBe(r1.snapshotHash);
    expect(revs(store).latest('x')?.revision).toBe(2);
  });
});

describe('#668 S3 gap rule (§8.3)', () => {
  it('no kept revision: the first capture at N declares the gap 1..N-1', () => {
    flag(false);
    const { store } = fresh();
    for (const b of ['v1', 'v2', 'v3']) store.write(entry('x', b));
    flag(true);
    expect(store.write(entry('x', 'v4'), cap()).captured).toBe(3);
    expect(revs(store).get('x', 3)!.gap, 'revisions 1..2 were never captured but no gap was declared').toEqual({ from: 1, to: 2 });
  });

  it('newest kept H < N-1: the capture declares H+1..N-1; H = N-1: no gap', () => {
    flag(true);
    const { store } = fresh();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), cap());               // keeps 1
    flag(false);
    store.write(entry('x', 'v3'));                      // 2 → 3, uncaptured
    store.write(entry('x', 'v4'));                      // 3 → 4, uncaptured
    flag(true);
    expect(store.write(entry('x', 'v5'), cap()).captured).toBe(4);
    expect(revs(store).get('x', 4)!.gap).toEqual({ from: 2, to: 3 });
    store.write(entry('x', 'v6'), cap());               // keeps 5, H = 4 = N-1
    expect(revs(store).get('x', 5)!.gap, 'a contiguous capture declared a gap').toBeNull();
  });
});

describe('#668 S3 capture and write are one transaction (§7, §14 S3 fault injection)', () => {
  beforeEach(() => flag(true));

  it('the row write fails after the capture insert: neither is kept', () => {
    const { store, dbPath } = fresh();
    store.write(entry('x', 'v1'));
    const before = raw(dbPath);
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TRIGGER s3_fault_ins BEFORE INSERT ON instructions WHEN NEW.id = 'x' BEGIN SELECT RAISE(ABORT, 's3 fault injected'); END;");
    db.exec("CREATE TRIGGER s3_fault_upd BEFORE UPDATE ON instructions WHEN NEW.id = 'x' BEGIN SELECT RAISE(ABORT, 's3 fault injected'); END;");
    db.close();
    expect(() => store.write(entry('x', 'v2'), cap())).toThrow(/s3 fault injected/);
    expect(raw(dbPath), 'a failed write left a revision (or changed the row or the high-water record)').toEqual(before);
  });

  it('the capture insert fails (duplicate opId): the row write is not kept either', () => {
    const { store, dbPath } = fresh();
    store.write(entry('x', 'v1'));
    store.write(entry('y', 'y1'));
    store.write(entry('x', 'v2'), { capture: { opId: 'same-op', mutationType: 'patch' } });
    const before = raw(dbPath);
    expect(() => store.write(entry('y', 'y2'), { capture: { opId: 'same-op', mutationType: 'patch' } })).toThrow();
    expect(raw(dbPath), 'the row was written although its capture failed').toEqual(before);
    expect(store.get('y')?.body).toBe('y1');
  });
});

describe('#668 S3 history stays out of every live read (§7, §14 S3)', () => {
  it('FTS search, list, categories, count, load and computeHash see only the current record', () => {
    flag(false);
    const control = fresh().store;
    control.write(entry('x', 'current body', { categories: ['newcat'] }));
    const controlView = { list: control.list().map(e => e.id), cats: [...control.categories().entries()], count: control.count(), hash: control.computeHash() };

    flag(true);
    const { store } = fresh();
    store.write(entry('x', 'zebracorn ancient body', { categories: ['oldcat'] }));
    store.write(entry('x', 'zebracorn middle body', { categories: ['oldcat'] }), cap());
    store.write(entry('x', 'current body', { categories: ['newcat'] }), cap());
    expect(revs(store).stats('x').revisions, 'precondition: two revisions captured').toBe(2);

    expect(store.search({ keywords: ['current'] }).map(r => r.id), 'control: search does not find a word in the current body').toEqual(['x']);
    expect(store.search({ keywords: ['zebracorn'] }).map(r => r.id), 'FTS search found a word that exists only in history').toEqual([]);
    expect(store.list().map(e => e.id)).toEqual(controlView.list);
    expect([...store.categories().entries()], 'a category only history holds is counted').toEqual(controlView.cats);
    expect(store.count()).toBe(controlView.count);
    expect(store.load().entries.map(e => e.body)).toEqual(['current body']);
    expect(store.computeHash(), 'history changed the catalog hash (it would trigger reloads and re-embeds)').toBe(controlView.hash);
  });
});

describe('#668 S3 flag-off rows (§8.3, §14 S3)', () => {
  it('remove, re-add with the flag off, flag back on: the next capture succeeds with no UNIQUE collision', () => {
    flag(true);
    const { store, dbPath } = fresh();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), cap());               // keeps 1; x at 2
    flag(false);
    store.remove('x');
    const readd = store.write(entry('x', 're-added'));  // the high-water read happens with the flag off
    expect(readd.contentRevision, 'a flag-off re-add reused a number').toBe(3);
    flag(true);
    const out = store.write(entry('x', 're-added v2'), cap());
    expect(out.captured, 'the first capture after re-enable failed or reused a number').toBe(3);
    expect(raw(dbPath).revisions.map(r => r.revision)).toEqual([1, 3]);
    expect(revs(store).get('x', 3)!.gap, 'revision 2 was never kept: the gap must say so').toEqual({ from: 2, to: 2 });
  });

  it('a flag-off purge leaves zero revisions and events for the id, and leaves other ids alone', () => {
    flag(true);
    const { store, dbPath } = fresh();
    for (const id of ['x', 'y']) { store.write(entry(id, `${id}1`)); store.write(entry(id, `${id}2`), cap()); store.write(entry(id, `${id}3`), cap()); }
    revs(store).appendEvent({ id: 'x', ts: '2026-11-14T00:00:00.000Z', kind: 'archived', revision: 3, opId: null, actor: null, detail: null });
    flag(false);
    const res = revs(store).purge('x');
    expect(res).toEqual({ revisions: 2, events: 1 });
    const after = raw(dbPath);
    expect(after.revisions.filter(r => r.instruction_id === 'x'), 'a flag-off purge left revisions').toEqual([]);
    expect(revs(store).listEvents('x'), 'a flag-off purge left events').toEqual([]);
    expect(after.revisions.filter(r => r.instruction_id === 'y').map(r => r.revision), 'the purge touched another id').toEqual([1, 2]);
  });

  it('purge and pruneThrough raise the high-water record with MAX and never lower it', () => {
    flag(true);
    const { store, dbPath } = fresh();
    store.write(entry('x', 'v1'));
    for (let i = 2; i <= 5; i++) store.write(entry('x', `v${i}`), cap());   // keeps 1..4; x at 5
    const mark = (): number => Number(raw(dbPath).hwm.find(r => r.instruction_id === 'x')?.max_revision ?? 0);
    const top = mark();
    expect(top, 'precondition: the eager high-water mark covers the current revision').toBeGreaterThanOrEqual(5);
    flag(false);
    expect(revs(store).pruneThrough('x', 2)).toBe(2);
    expect(raw(dbPath).revisions.map(r => r.revision), 'pruneThrough is not prefix-only').toEqual([3, 4]);
    expect(mark(), 'pruneThrough lowered the high-water record').toBe(top);
    revs(store).purge('x');
    expect(mark(), 'purge lowered the high-water record').toBe(top);
    store.remove('x');
    expect(store.write(entry('x', 'after purge')).contentRevision, 'a number was reused after a history purge').toBe(top + 1);
  });

  it('pruneThrough of an id\'s highest kept revision raises the mark to it, even past the record (MAX)', () => {
    flag(true);
    const { store, dbPath } = fresh();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), cap());               // keeps 1
    // Simulate a mark that lags kept history (e.g. a DB repaired from before the eager mark): set it below the kept revision.
    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT INTO instruction_revision_hwm (instruction_id, max_revision) VALUES ('z', 0) ON CONFLICT(instruction_id) DO UPDATE SET max_revision = 0").run();
    db.close();
    revs(store).insert({ ...revs(store).get('x', 1)!, id: 'z', revision: 9, opId: 'manual-z-9' });
    revs(store).pruneThrough('z', 9);
    expect(Number(raw(dbPath).hwm.find(r => r.instruction_id === 'z')?.max_revision), 'pruning the highest kept revision did not raise the mark to it').toBe(9);
    expect(store.write(entry('z', 'new z')).contentRevision, 'a re-created id reused a pruned revision number').toBe(10);
  });

  it('IRevisionStore.purge joins a caller\'s BEGIN IMMEDIATE (the caller owns the critical section) and rolls back with it', () => {
    flag(true);
    const { store, dbPath } = fresh();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), cap());
    const db = (store as unknown as { db: DatabaseSync }).db;
    db.exec('BEGIN IMMEDIATE');
    try {
      expect(() => revs(store).purge('x'), 'purge opened a nested transaction inside the caller\'s').not.toThrow();
    } finally { db.exec('ROLLBACK'); }
    expect(raw(dbPath).revisions.map(r => r.revision), 'purge committed on its own inside the caller\'s transaction').toEqual([1]);
  });
});

describe('#668 S3 R1 (Morpheus gate): the shared builder, through the SQLite store', () => {
  beforeEach(() => flag(true));
  const AT = '2026-11-14T00:00:00.000Z';
  /** The parity pre-image of revisionRecord.spec.ts: stale stored sourceHash, revision 3. */
  const PARITY = (): InstructionEntry => ({
    id: 'parity-x', title: 'Parity pre-image', body: 'parity body\nline two\n', priority: 40, audience: 'all',
    requirement: 'recommended', categories: ['alpha', 'beta'], primaryCategory: 'alpha', contentType: 'instruction',
    sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: AT, updatedAt: AT, version: '1.2.0', status: 'approved',
    owner: 'tester', contentRevision: 3,
  } as InstructionEntry);
  /** revisionRecord.spec.ts GOLDEN_SNAPSHOT_HASH: the JSON store (#798) must store this same digest. */
  const GOLDEN = 'df949dafdf5f1e9c5991e2550d84c47bc776cd3b59421d1e8979f4a290cd193e'; // pragma: allowlist secret -- sha256 test golden, not a credential

  it('a stale stored sourceHash: snapshot.sourceHash === record.sourceHash === recomputed, and the stored snapshotHash is the cross-backend golden', () => {
    const { store, dbPath } = fresh();
    store.write(PARITY(), { preserveRevision: true });
    expect((store.get('parity-x') as InstructionEntry).sourceHash, 'control: SQLite no longer stores the stale sourceHash, so this row tests nothing').toBe('a'.repeat(64));
    expect(store.write({ ...PARITY(), body: 'parity v4' }, cap()).captured).toBe(3);
    const rec = revs(store).get('parity-x', 3)!;
    const recomputed = computeBodyIntegrityHash('parity body\nline two\n');
    expect(rec.sourceHash, 'record.sourceHash was copied').toBe(recomputed);
    expect(rec.snapshot.sourceHash, 'snapshot.sourceHash was copied from the stale stored value').toBe(recomputed);
    expect(rec.snapshotHash, 'SQLite stores a different snapshot hash from the JSON backend for the same pre-image').toBe(GOLDEN);
    expect(raw(dbPath).revisions[0].snapshot_hash, 'the persisted column differs from the record').toBe(GOLDEN);
  });

  it.each([
    ['../x', 'path traversal'],
    ['a'.repeat(129), '129 characters'],
  ])('refuses opId %s (%s): neither the row nor the revision is written', (opId) => {
    const { store, dbPath } = fresh();
    store.write(entry('x', 'v1'));
    const before = raw(dbPath);
    expect(() => store.write(entry('x', 'v2'), { capture: { opId, mutationType: 'patch' } })).toThrow(/opId/);
    const after = raw(dbPath);
    expect(after.revisions, 'a revision was written for a refused opId').toEqual([]);
    expect(after.active, 'the row write went through although its capture was refused').toEqual(before.active);
    expect(store.get('x')?.body).toBe('v1');
  });

  it('control: a 128-character opId is accepted (the limit is 128, not lower)', () => {
    const { store, dbPath } = fresh();
    store.write(entry('x', 'v1'));
    expect(store.write(entry('x', 'v2'), { capture: { opId: 'a'.repeat(128), mutationType: 'patch' } }).captured).toBe(1);
    expect(raw(dbPath).revisions.map(r => r.op_id)).toEqual(['a'.repeat(128)]);
  });
});
