/**
 * Epic #668 S8: the retention engine's two high-water raise paths and its
 * resumed-anchor rule, each isolated (design §5.1, §10.1, §10.5).
 *
 * revisionRetention.spec.ts row 25 seeds a `removed` event naming the
 * tombstone's last revision, so that row stays green when EITHER raise path is
 * cut. These rows isolate each path:
 *  - a tombstone with no events: only pruneThrough's raise protects the number;
 *  - an events-only tombstone: only the raise for deleted events protects it;
 *  - a pass that resumes after a crash between the anchor append and the
 *    deletes reuses that anchor instead of appending a second one.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { buildRevisionRecord } from '../../../services/storage/revisionRecord';
import { pruneRevisions } from '../../../services/storage/revisionRetention';
import type { RevisionRecord, RevisionSummary } from '../../../services/storage/revisionTypes';
import type { InstructionEntry } from '../../../models/instruction';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-19T00:00:00.000Z');
const clock = (): number => NOW;
const OLD = 400 * DAY;

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const c of closers.splice(0)) { try { c(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});

function entry(id: string, rev: number, body: string): InstructionEntry {
  const at = '2026-01-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: at, updatedAt: at,
    version: '1.0.0', contentRevision: rev } as InstructionEntry;
}

/** Revisions 1..n of `id`, chained the way capture builds them, all `ageMs` old. */
function seed(store: SqliteStore | JsonFileStore, id: string, n: number, ageMs: number): RevisionRecord[] {
  const history = store.revisionAccess().history;
  const out: RevisionRecord[] = [];
  let latest: RevisionSummary | null = null;
  for (let rev = 1; rev <= n; rev++) {
    const rec = buildRevisionRecord(entry(id, rev, `body ${id} ${rev}`), { opId: `op-${id}-${rev}`, mutationType: 'patch' }, latest,
      new Date(NOW - ageMs).toISOString());
    const { snapshot: _s, ...summary } = rec;
    latest = summary;
    history.insert(rec);
    out.push(rec);
  }
  return out;
}

const BACKENDS: Array<{ name: string; open: () => SqliteStore | JsonFileStore }> = [
  { name: 'sqlite', open: () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev668-s8hw-sql-')); dirs.push(dir);
    const store = new SqliteStore(path.join(dir, 'index.db')); closers.push(() => store.close());
    return store;
  } },
  { name: 'json', open: () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev668-s8hw-json-')); dirs.push(dir);
    return new JsonFileStore(dir);
  } },
];

describe.each(BACKENDS)('S8 retention high-water and anchor resume ($name backend)', ({ open }) => {
  it('a tombstone with no events: pruning its last revision raises the high-water record (pruneThrough path)', () => {
    const store = open();
    seed(store, 'bare', 5, OLD);
    expect(store.revisionAccess().history.listEvents('bare')).toEqual([]);
    expect(store.listHighWater().find(h => h.id === 'bare')).toBeUndefined();
    expect(pruneRevisions(store, { dryRun: false, now: clock }).pruned).toEqual([{ id: 'bare', revisions: [1, 5] }]);
    expect(store.listHighWater().find(h => h.id === 'bare')?.revision).toBe(5);
    expect(store.write(entry('bare', 1, 'back again')).contentRevision).toBe(6);
  });

  it('an events-only tombstone: deleting the anchor that named its highest revision raises the high-water record', () => {
    const store = open();
    const history = store.revisionAccess().history;
    history.appendEvent({ id: 'ghost', ts: new Date(NOW - OLD).toISOString(), kind: 'pruned', revision: 10, opId: null, actor: null,
      detail: { through: 10, lastPrunedHash: 'c'.repeat(64) } });
    expect(store.get('ghost')).toBeNull();
    expect(store.listHighWater().find(h => h.id === 'ghost')).toBeUndefined();
    expect(pruneRevisions(store, { dryRun: false, now: clock }).pruned).toEqual([]); // no revision range to report
    expect(history.listEvents('ghost')).toEqual([]); // §10.5: no revisions and no record, so the events go
    expect(history.ids()).not.toContain('ghost');
    expect(store.listHighWater().find(h => h.id === 'ghost')?.revision).toBe(10);
    expect(store.write(entry('ghost', 1, 'back again')).contentRevision).toBe(11);
  });

  it('a pass resumed after a crash between the anchor append and the deletes reuses that anchor', () => {
    const store = open();
    const history = store.revisionAccess().history;
    store.write(entry('resume', 54, 'current resume'), { preserveRevision: true });
    const recs = seed(store, 'resume', 53, OLD);
    // What the interrupted pass left: its anchor for 1..3, with 1..3 still on disk.
    history.appendEvent({ id: 'resume', ts: new Date(NOW).toISOString(), kind: 'pruned', revision: 3, opId: null, actor: null,
      detail: { through: 3, lastPrunedHash: recs[2].snapshotHash } });
    expect(pruneRevisions(store, { dryRun: false, now: clock }).pruned).toEqual([{ id: 'resume', revisions: [1, 3] }]);
    const anchors = history.listEvents('resume').filter(e => e.kind === 'pruned');
    expect(anchors).toHaveLength(1);
    expect(anchors[0].detail).toMatchObject({ through: 3, lastPrunedHash: recs[2].snapshotHash });
    expect(history.list('resume').total).toBe(50);
  });
});
