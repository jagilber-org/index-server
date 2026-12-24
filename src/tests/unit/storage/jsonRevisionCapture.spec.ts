/**
 * Epic #668 S4 acceptance rows (Tank): the S3 capture contract on the JSON
 * backend (§5.2, §8.3 and the §14 S4 item "the same flag-off rows as S3, on
 * JSON"). Plus purgeArchive erasing history (§8.1), and a purge intent that
 * recovery must keep bounded by the numbers it recorded (§6.2).
 *
 * Surfaces: JsonFileStore.write(entry, { capture }) → outcome.captured;
 * JsonRevisionStore(dir); JsonFileStore.purge; recoverRevisionJournal;
 * _setJournalStepHook.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { recoverRevisionJournal, _setJournalStepHook } from '../../../services/storage/jsonRevisionJournal.js';
import { readHighWater } from '../../../services/storage/jsonCasWrite.js';
import { revisionFileName } from '../../../services/storage/revisionPaths.js';
import { IndexLoader } from '../../../services/indexLoader.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { CaptureMeta } from '../../../services/storage/revisionTypes.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const savedFlag = process.env[FLAG];
const dirs: string[] = [];
afterEach(() => {
  _setJournalStepHook();
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});
afterAll(() => { if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag; reloadRuntimeConfig(); });

function flag(on: boolean): void { process.env[FLAG] = on ? '1' : '0'; reloadRuntimeConfig(); }
function fresh(): { store: JsonFileStore; dir: string; revs: JsonRevisionStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4-capture-')); dirs.push(dir);
  return { store: new JsonFileStore(dir), dir, revs: new JsonRevisionStore(dir) };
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
  ({ capture: { opId: `op${process.pid}x${++op}`, mutationType, ...extra } });
const journalLeft = (dir: string): string[] => { try { return fs.readdirSync(path.join(dir, '.revisions', '_journal')).filter(n => n.endsWith('.json')); } catch { return []; } };
const historyDir = (dir: string, id: string): string => path.join(dir, '.revisions', id);

describe('#668 S4 JSON capture: when a revision is (and is not) captured (§5.2, parity with S3)', () => {
  beforeEach(() => flag(true));

  it('a content change captures the pre-image at its own revision, with the caller\'s metadata, and leaves no intent', () => {
    const { store, dir, revs } = fresh();
    store.write(entry('x', 'v1'));
    const out = store.write(entry('x', 'v2'), cap('patch', { actor: 'tank', summary: 'edit body' }));
    expect(out.captured).toBe(1);
    expect(out.contentRevision).toBe(2);
    const rec = revs.get('x', 1);
    expect(rec?.snapshot.body, 'the snapshot is not the displaced pre-image').toBe('v1');
    expect({ mutationType: rec!.mutationType, actor: rec!.actor, summary: rec!.summary, gap: rec!.gap, prevHash: rec!.prevHash })
      .toEqual({ mutationType: 'patch', actor: 'tank', summary: 'edit body', gap: null, prevHash: null });
    expect(store.get('x')?.body).toBe('v2');
    expect(journalLeft(dir), 'a committed capture left its intent behind').toEqual([]);
  });

  it('the snapshot is the projection: telemetry and lifecycle are not stored; snapshot-class contentRevision is the pre-image\'s (§4.1)', () => {
    const { store, revs } = fresh();
    store.write(entry('x', 'v1', { usageCount: 7, lastUsedAt: '2026-11-01T00:00:00.000Z', archivedAt: '2026-11-02T00:00:00.000Z', archiveReason: 'manual' } as Partial<InstructionEntry>));
    // Control: the pre-image really carries the lifecycle fields, so their absence below is the projection's doing.
    expect(store.get('x') as unknown as Record<string, unknown>, 'the fixture did not persist the lifecycle fields').toMatchObject({ archivedAt: '2026-11-02T00:00:00.000Z', archiveReason: 'manual' });
    store.write(entry('x', 'v2'), cap());
    const snap = revs.get('x', 1)!.snapshot as Record<string, unknown>;
    for (const k of ['usageCount', 'lastUsedAt', 'archivedAt', 'archiveReason']) expect(snap[k], `snapshot holds ${k}`).toBeUndefined();
    expect(snap.contentRevision, 'the snapshot does not carry the pre-image\'s own revision').toBe(1);
  });

  it.each([
    ['flag off (backend parity: SQLite gates on the flag at write time)', () => { flag(false); }, (s: JsonFileStore) => { s.write(entry('x', 'v1')); return s.write(entry('x', 'v2'), cap()); }],
    ['create (no pre-image)', () => {}, (s: JsonFileStore) => s.write(entry('x', 'v1'), cap())],
    ['telemetry-only write', () => {}, (s: JsonFileStore) => { s.write(entry('x', 'v1')); return s.write(entry('x', 'v1', { usageCount: 9 } as Partial<InstructionEntry>), cap()); }],
    ['preserveRevision (migration copy)', () => {}, (s: JsonFileStore) => { s.write(entry('x', 'v1')); return s.write(entry('x', 'v2', { contentRevision: 5 } as Partial<InstructionEntry>), { ...cap(), preserveRevision: true }); }],
  ])('%s: nothing is captured, and no journal or history is written', (_name, setup, act) => {
    setup();
    const { store, dir } = fresh();
    const out = act(store);
    expect(out.captured, 'outcome.captured set although nothing should be captured').toBeUndefined();
    expect(fs.existsSync(historyDir(dir, 'x')), 'a revision directory was written').toBe(false);
    expect(journalLeft(dir), 'a journal intent was written').toEqual([]);
  });

  it('prevHash chains each revision to the previous kept one', () => {
    const { store, revs } = fresh();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), cap());
    store.write(entry('x', 'v3'), cap());
    expect(revs.get('x', 1)!.prevHash).toBeNull();
    expect(revs.get('x', 2)!.prevHash).toBe(revs.get('x', 1)!.snapshotHash);
    expect(revs.latest('x')?.revision).toBe(2);
  });

  it('a step failing before the commit point leaves the id exactly as it was: no pre-image, no intent, row unchanged', () => {
    for (const failAt of ['intent', 'pre-image']) {
      const { store, dir } = fresh();
      store.write(entry('x', 'v1'));
      _setJournalStepHook(s => { if (s === failAt) throw new Error(`injected at ${s}`); });
      expect(() => store.write(entry('x', 'v2'), cap()), `failAt=${failAt}`).toThrow(/injected/);
      _setJournalStepHook();
      // Checked before anything reopens the catalog: a reopen runs journal recovery, which would hide a leftover.
      expect(journalLeft(dir), `failAt=${failAt}: the intent was left`).toEqual([]);
      expect(fs.existsSync(path.join(historyDir(dir, 'x'), revisionFileName(1))), `failAt=${failAt}: the pre-image was left`).toBe(false);
      expect(new JsonFileStore(dir).get('x')?.body, `failAt=${failAt}: the write committed`).toBe('v1');
      expect(new JsonRevisionStore(dir).listEvents('x').filter(e => e.kind === 'recovered-aborted'),
        `failAt=${failAt}: the undo was left for recovery to finish (a clean undo writes no recovered-aborted event)`).toEqual([]);
    }
  });
});

describe('#668 S4 JSON gap rule (§8.3)', () => {
  it('no kept revision: the first capture at N declares 1..N-1; H < N-1 declares H+1..N-1; H = N-1 none', () => {
    flag(false);
    const { store, revs } = fresh();
    for (const b of ['v1', 'v2', 'v3']) store.write(entry('x', b));
    flag(true);
    expect(store.write(entry('x', 'v4'), cap()).captured).toBe(3);
    expect(revs.get('x', 3)!.gap).toEqual({ from: 1, to: 2 });
    flag(false);
    store.write(entry('x', 'v5'));                       // 4 → 5 uncaptured
    flag(true);
    expect(store.write(entry('x', 'v6'), cap()).captured).toBe(5);
    expect(revs.get('x', 5)!.gap).toEqual({ from: 4, to: 4 });
    store.write(entry('x', 'v7'), cap());
    expect(revs.get('x', 6)!.gap).toBeNull();
  });
});

// The remove/re-add collision, the high-water read from kept history, the flag-off purgeArchive and the
// capture-off / no-op rows are in jsonRevisionStore.spec.ts (Trinity, f51c650); not repeated here.
describe('#668 S4 JSON purgeArchive scope (§8.1)', () => {
  it('purgeArchive erases its own id\'s history and events, raises the mark, leaves no intent, and touches no other id', () => {
    flag(true);
    const { store, dir, revs } = fresh();
    for (const id of ['x', 'y']) { store.write(entry(id, `${id}1`)); store.write(entry(id, `${id}2`), cap()); store.write(entry(id, `${id}3`), cap()); }
    revs.appendEvent({ id: 'x', ts: '2026-11-14T00:00:00.000Z', kind: 'archived', revision: 3, opId: null, actor: null, detail: null });
    store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });   // archived at 3, history 1..2
    store.purge('x');
    expect(revs.revisionNumbers('x'), 'purgeArchive left history').toEqual([]);
    expect(revs.listEvents('x'), 'purgeArchive left events').toEqual([]);
    expect(fs.existsSync(path.join(dir, '.archive', 'x.json'))).toBe(false);
    expect(readHighWater(dir, 'x'), 'the mark does not cover the purged archive copy').toBeGreaterThanOrEqual(3);
    expect(journalLeft(dir)).toEqual([]);
    expect(revs.revisionNumbers('y'), 'the purge touched another id').toEqual([1, 2]);
    expect(store.write(entry('x', 'after purge')).contentRevision, 'a purged number was reused').toBe(4);
  });
});

describe('#668 S4 purge recovery is bounded by what the intent recorded (§6.2)', () => {
  it('a crash right after the purge intent, then newer writes, then recovery (twice): only what the intent named is deleted', () => {
    flag(true);
    const { store, dir, revs } = fresh();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), cap());
    store.write(entry('x', 'v3'), cap());                // history 1..2, active 3
    store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });   // archived at 3
    // Crash at the commit point of purge: the intent is durable, nothing it names is deleted yet.
    _setJournalStepHook(s => { if (s === 'intent') throw new Error('crash after purge intent'); });
    expect(() => store.purge('x')).toThrow(/crash after purge intent/);
    _setJournalStepHook();
    expect(journalLeft(dir).length, 'precondition: the purge intent is on disk').toBe(1);
    // Before recovery runs, newer writes land on the same id (restore, edit, re-archive).
    const s2 = new JsonFileStore(dir);
    s2.restore('x');
    s2.write(entry('x', 'newer body'), cap());
    s2.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });
    const archivedRev = (JSON.parse(fs.readFileSync(path.join(dir, '.archive', 'x.json'), 'utf8')) as { contentRevision: number }).contentRevision;
    const keptAbove = revs.revisionNumbers('x').filter(n => n > 3);
    expect(archivedRev, 'precondition: the newer archive copy is above the purge bound').toBeGreaterThan(3);
    expect(keptAbove.length, 'precondition: newer history above the purge bound').toBeGreaterThan(0);

    const first = recoverRevisionJournal(dir, { tmpMinAgeMs: 0 });
    expect(first.rolledForward).toBe(1);
    expect(revs.revisionNumbers('x').filter(n => n <= 3), 'recovery left history the intent named').toEqual([]);
    expect(revs.revisionNumbers('x').filter(n => n > 3), 'recovery deleted history newer than the intent').toEqual(keptAbove);
    expect(fs.existsSync(path.join(dir, '.archive', 'x.json')), 'recovery deleted an archive copy newer than the intent').toBe(true);
    const second = recoverRevisionJournal(dir, { tmpMinAgeMs: 0 });
    expect({ f: second.rolledForward, b: second.rolledBack, q: second.quarantined }, 'the second recovery was not a no-op').toEqual({ f: 0, b: 0, q: 0 });
  });
});

/**
 * §6.2: recovery runs before the first load of a catalog, through BOTH entry
 * points (JsonFileStore.load and a writing IndexLoader.load), and not on a
 * read-only load. The crash state is real: the catalog is copied from inside
 * the step hook right after the pre-image step, so the copy holds the intent
 * and the pre-image while the record is still at its old revision. That is
 * exactly what a process death at that point leaves.
 */
describe('#668 S4 recovery runs before the first load (§6.2)', () => {
  function crashCopies(n: number): string[] {
    flag(true);
    const { store, dir } = fresh();
    store.write(entry('x', 'v1'));
    const copies = Array.from({ length: n }, () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 's4-crash-copy-')); dirs.push(d); fs.rmSync(d, { recursive: true }); return d; });
    _setJournalStepHook(s => { if (s === 'pre-image') for (const c of copies) fs.cpSync(dir, c, { recursive: true }); });
    store.write(entry('x', 'v2'), cap());
    _setJournalStepHook();
    for (const c of copies) {
      expect(journalLeft(c).length, 'precondition: the crash copy holds the intent').toBe(1);
      expect(fs.existsSync(path.join(historyDir(c, 'x'), revisionFileName(1))), 'precondition: the crash copy holds the pre-image').toBe(true);
    }
    return copies;
  }
  const settled = (c: string): void => {
    expect(journalLeft(c), 'the first load did not recover the interrupted write').toEqual([]);
    expect(fs.existsSync(path.join(historyDir(c, 'x'), revisionFileName(1))), 'an uncommitted pre-image survived the first load').toBe(false);
    expect(new JsonRevisionStore(c).listEvents('x').map(e => e.kind)).toEqual(['recovered-aborted']);
  };

  it('JsonFileStore: the first read of a crashed catalog sees it rolled back', () => {
    const [c] = crashCopies(1);
    expect(new JsonFileStore(c).get('x')?.body).toBe('v1');
    settled(c);
  });

  it('IndexLoader (writing load): the first load of a crashed catalog rolls it back', () => {
    const [c] = crashCopies(1);
    const ids = new IndexLoader(c).load().entries.map(e => `${e.id}@${e.body}`);
    expect(ids).toEqual(['x@v1']);
    settled(c);
  });

  it('IndexLoader read-only load does not recover (recovery writes): the intent is left for a writing load', () => {
    const [c] = crashCopies(1);
    new IndexLoader(c, undefined, { noWrites: true }).load();
    expect(journalLeft(c).length, 'a read-only load wrote (recovered)').toBe(1);
  });
});

describe('#668 S4 tmp sweep age (§6.2 step 1, Trinity\'s 60 s default)', () => {
  it('a tmp file younger than 60 s is kept by default; one older than 60 s is swept', () => {
    flag(true);
    const { store, dir } = fresh();
    store.write(entry('x', 'v1'));
    const young = path.join(dir, '.x.json.0123456789ab.tmp');
    const old = path.join(dir, '.x.json.ba9876543210.tmp');
    fs.writeFileSync(young, '{}'); fs.writeFileSync(old, '{}');
    // Explicit mtimes: a just-written file's mtime can sit a fraction of a ms past Date.now() on Windows.
    const at = (ms: number): Date => new Date(Date.now() - ms);
    fs.utimesSync(young, at(5_000), at(5_000));
    fs.utimesSync(old, at(61_000), at(61_000));
    const r = recoverRevisionJournal(dir);
    expect(r.tmpSwept).toBe(1);
    expect(fs.existsSync(young), 'a 5 s old tmp (possibly a live writer\'s) was swept').toBe(true);
    expect(fs.existsSync(old), 'a 61 s old tmp was not swept').toBe(false);
  });
});

describe('#668 S4 R4 (Morpheus gate): the shared builder, through the JSON store', () => {
  beforeEach(() => flag(true));
  const AT = '2026-11-14T00:00:00.000Z';
  /** The parity pre-image of revisionRecord.spec.ts: stale stored sourceHash, revision 3. */
  const PARITY = (): InstructionEntry => ({
    id: 'parity-x', title: 'Parity pre-image', body: 'parity body\nline two\n', priority: 40, audience: 'all',
    requirement: 'recommended', categories: ['alpha', 'beta'], primaryCategory: 'alpha', contentType: 'instruction',
    sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: AT, updatedAt: AT, version: '1.2.0', status: 'approved',
    owner: 'tester', contentRevision: 3,
  } as InstructionEntry);
  /** revisionRecord.spec.ts GOLDEN_SNAPSHOT_HASH: the SQLite store (#797) must store this same digest. */
  const GOLDEN = 'df949dafdf5f1e9c5991e2550d84c47bc776cd3b59421d1e8979f4a290cd193e'; // pragma: allowlist secret -- sha256 test golden, not a credential

  it('a stale stored sourceHash: snapshot.sourceHash === record.sourceHash === recomputed, and the stored snapshotHash is the cross-backend golden', () => {
    const { store, dir, revs } = fresh();
    fs.writeFileSync(path.join(dir, 'parity-x.json'), JSON.stringify(PARITY(), null, 2)); // persisted as-is: the stale hash is on disk
    expect(store.write({ ...PARITY(), body: 'parity v4' }, cap()).captured).toBe(3);
    const rec = revs.get('parity-x', 3)!;
    const recomputed = computeBodyIntegrityHash('parity body\nline two\n');
    expect(rec.sourceHash, 'record.sourceHash was copied').toBe(recomputed);
    expect(rec.snapshot.sourceHash, 'snapshot.sourceHash was copied from the stale stored value').toBe(recomputed);
    expect(rec.snapshotHash, 'JSON stores a different snapshot hash from the SQLite backend for the same pre-image').toBe(GOLDEN);
  });

  it.each([
    ['../x', 'path traversal'],
    ['a'.repeat(129), '129 characters'],
  ])('refuses opId %s (%s) in the builder, before any write', (opId) => {
    const { store, dir } = fresh();
    store.write(entry('x', 'v1'));
    const before = fs.readFileSync(path.join(dir, 'x.json'), 'utf8');
    // The builder's refusal, not revisionPaths.journalFile's ("revision path: invalid opId"): both backends must
    // refuse the same opIds for the same reason, and the JSON path check is only the second line of defence.
    expect(() => store.write(entry('x', 'v2'), { capture: { opId, mutationType: 'patch' } })).toThrow(/^revision capture: .*opId/);
    expect(fs.readFileSync(path.join(dir, 'x.json'), 'utf8'), 'the current record changed').toBe(before);
    expect(journalLeft(dir), 'an intent was written').toEqual([]);
    expect(fs.existsSync(historyDir(dir, 'x')), 'a revision was written').toBe(false);
  });
});

describe('#668 S4 R1 (Morpheus gate): a malformed purge intent is quarantined, never applied (§6.2 "anything else")', () => {
  beforeEach(() => flag(true));
  /** x at revision 3 with history [1, 2] and one event. The planted intent targets x. */
  function seeded(): { dir: string; tree: () => { history: number[]; events: number[]; current: string } } {
    const { store, dir, revs } = fresh();
    store.write(entry('x', 'v1'));
    store.write(entry('x', 'v2'), cap());
    store.write(entry('x', 'v3'), cap());
    revs.appendEvent({ id: 'x', ts: '2026-11-14T00:00:00.000Z', kind: 'archived', revision: 3, opId: null, actor: null, detail: null });
    const tree = () => ({ history: revs.revisionNumbers('x'), events: revs.listEvents('x').map(e => e.seq), current: fs.readFileSync(path.join(dir, 'x.json'), 'utf8') });
    return { dir, tree };
  }
  function plant(dir: string, purge: Record<string, unknown> | undefined): string {
    const jd = path.join(dir, '.revisions', '_journal');
    fs.mkdirSync(jd, { recursive: true });
    fs.writeFileSync(path.join(jd, 'evil.json'), JSON.stringify({ v: 1, op: 'purge', opId: 'evil', id: 'x', at: '2026-11-14T00:00:00.000Z', ...(purge ? { purge } : {}) }));
    return path.join(jd, '_quarantine', 'evil.json');
  }
  const T = { history: true, archive: false, current: false };

  it.each([
    ['no through and no eventSeq (Morpheus probe)', { ...T }],
    ['through is the string "9"', { ...T, through: '9', eventSeq: 9 }],
    ['eventSeq is -1', { ...T, through: 9, eventSeq: -1 }],
    ['through is -1', { ...T, through: -1, eventSeq: 9 }],
    ['through is 1.5', { ...T, through: 1.5, eventSeq: 9 }],
    ['through is null', { ...T, through: null, eventSeq: 9 }],
    ['through is beyond a safe integer', { ...T, through: 2 ** 60, eventSeq: 9 }],
    ['eventSeq is missing', { ...T, through: 9 }],
    ['eventSeq is the string "0"', { ...T, through: 9, eventSeq: '0' }],
    ['history is the string "true"', { ...T, history: 'true', through: 9, eventSeq: 9 }],
    ['archive is 1', { ...T, archive: 1, through: 9, eventSeq: 9 }],
    ['current is missing', { history: true, archive: false, through: 9, eventSeq: 9 }],
    ['the purge object is missing', undefined],
  ])('%s: history, events and current untouched, intent quarantined, one finding, not a roll-forward', (_why, purge) => {
    const { dir, tree } = seeded();
    const before = tree();
    expect(before.history, 'precondition: history [1, 2]').toEqual([1, 2]);
    expect(before.events.length, 'precondition: one event').toBe(1);
    const quarantined = plant(dir, purge as Record<string, unknown> | undefined);
    const r = recoverRevisionJournal(dir, { tmpMinAgeMs: 0 });
    expect(tree(), 'recovery applied a malformed purge intent').toEqual(before);
    expect({ rolledForward: r.rolledForward, rolledBack: r.rolledBack, quarantined: r.quarantined, findings: r.findings.length },
      'not reported as one quarantine with one finding').toEqual({ rolledForward: 0, rolledBack: 0, quarantined: 1, findings: 1 });
    expect(fs.existsSync(quarantined), 'the intent is not in _quarantine/').toBe(true);
    expect(journalLeft(dir), 'the intent is still live in the journal').toEqual([]);
  });

  it.each([
    ['through 1, eventSeq 0', { ...T, through: 1, eventSeq: 0 }, [2], 1],
    ['through 0, eventSeq 0 (a bound of 0 is valid and deletes nothing)', { ...T, through: 0, eventSeq: 0 }, [1, 2], 1],
    ['through 2, eventSeq 1', { ...T, through: 2, eventSeq: 1 }, [], 0],
  ])('control, a well-formed intent (%s) still rolls forward, bounded', (_why, purge, history, events) => {
    const { dir, tree } = seeded();
    plant(dir, purge);
    const r = recoverRevisionJournal(dir, { tmpMinAgeMs: 0 });
    expect({ rolledForward: r.rolledForward, quarantined: r.quarantined, findings: r.findings }).toEqual({ rolledForward: 1, quarantined: 0, findings: [] });
    expect({ history: tree().history, events: tree().events.length }).toEqual({ history, events });
  });
});
