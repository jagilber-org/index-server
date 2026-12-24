/**
 * Epic #668 S9: revision integrity in integrity_verify, and capture-state
 * windows in revisionStatus (design §6.2, §7, §8.3, §9, §11.2, §14 S9; plan S9).
 * Written red first (TS-8): until S9 lands, integrity_verify has no revision
 * section and revisionStatus reports `captureStateWindows: null`. Every row
 * proves its fixture through the stores first, so a red is the missing S9
 * surface, never a broken setup.
 *
 * Every row runs unconditionally on BOTH backends. History is built through
 * the REAL write handlers with capture on (TS-7); corruption is planted with
 * raw file or SQL edits that bypass the store, since no supported path writes
 * it; detection is read only through integrity_verify and index_dispatch (Q-8).
 *
 *  clean       a catalog built through every write path (capture, flag-off gap,
 *              prune with its anchor, tombstone, archive, purgeAll, archive ->
 *              restore(reject) -> edit) has zero findings; its declared gaps are
 *              information, not findings
 *  findings    each kind planted alone and reported at the id and revision it
 *              names: snapshot_hash_mismatch, chain_break, undeclared_gap (a
 *              middle hole and a head hole), orphan, duplicate_op_id (across
 *              ids and within one id, with holders), current_inconsistent
 *              (active and archived-only), high_water_behind, unreadable_revision
 *  digest      a separate revision digest: purging history, adding only an
 *              event or adding only a revision moves it; the governance hash
 *              and integrity_verify's `hash` and `issueCount` never see history
 *  status      revisionStatus.integrity is this process's last run for the
 *              catalog in use, not a module global
 *  windows     baseline "off": a flag-off first load writes nothing; a window
 *              opens at a true -> false line, closes at the next true, survives a
 *              restart, and a read-only (MUTATION=0) load records nothing
 *
 * Morpheus's S9 rulings R1-R12 (the contract comment on #813) define the
 * shapes these rows pin.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { buildRevisionRecord } from '../../../services/storage/revisionRecord.js';
import { revisionsRoot } from '../../../services/storage/revisionPaths.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { RevisionRecord } from '../../../services/storage/revisionTypes.js';
import {
  ENV_KEYS, TMP, type BackendName, type Catalog, type IntegrityFinding,
  activeEntry, allowDuplicateOpIds, archivedEntry, call, captureStateLog, closeAll, create, dispatch, enterCatalog, hwmRecord, mut,
  overwrite, rawDelete, rawGarbage, rawPut, rawSetHighWater, refresh, setFlag, truth, verifyRevisions, withHistory,
} from '../../helpers/revisionS9Harness.js';

const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('s9-revision-integrity');
});

afterAll(() => {
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
});

const BACKENDS: BackendName[] = ['json', 'sqlite'];

for (const backend of BACKENDS) {
  describe(`S9 #668 revision integrity (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;

    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `s9-integrity-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      setFlag(true);
      cat = enterCatalog(sandbox, 'cat', backend);
    });

    afterEach(() => {
      closeAll();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    const revNums = (id: string): number[] => truth(cat, [id]).get(id)!.revisions.map(r => r.revision);
    const record = (id: string, revision: number): RevisionRecord => {
      const r = truth(cat, [id]).get(id)!.revisions.find(x => x.revision === revision);
      expect(r, `fixture: ${id} keeps revision ${revision}`).toBeDefined();
      return r!;
    };
    const about = (findings: IntegrityFinding[], id: string): IntegrityFinding[] =>
      findings.filter(f => f.id === id || (Array.isArray(f.ids) && f.ids.includes(id)));
    type Window = { from: string; to: string | null };
    const windows = async (): Promise<Window[]> => {
      const r = await dispatch('revisionStatus');
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      return r.captureStateWindows as Window[];
    };
    const byId = (a: { id: string }, z: { id: string }): number => (a.id < z.id ? -1 : a.id > z.id ? 1 : 0);

    // ── a clean catalog ─────────────────────────────────────────────────

    it('a catalog built through every write path has zero findings; its declared gap is information, not a finding', async () => {
      await withHistory('c-live', 2);                                   // 1,2; current 3
      await create('c-gap', { body: 'g0' });
      await overwrite('c-gap', { body: 'g1' });                         // captures 1
      setFlag(false); refresh();
      await overwrite('c-gap', { body: 'g2' });                         // 2 -> 3, not captured
      setFlag(true); refresh();
      await overwrite('c-gap', { body: 'g3' });                         // captures 3, declares 2..2
      await withHistory('c-pruned', 4);                                 // 1..4; current 5
      const pruned = await mut('pruneRevisions', { id: 'c-pruned', keepLatest: 2, dryRun: false });
      expect(pruned.error, JSON.stringify(pruned)).toBeUndefined();
      await withHistory('c-tomb', 1);
      expect((await mut('remove', { ids: ['c-tomb'] })).error).toBeUndefined();   // default mode keeps history
      await withHistory('c-arch', 1);
      expect((await mut('archive', { ids: ['c-arch'] })).archived).toBe(1);
      await withHistory('c-erased', 2);
      const erased = await mut('pruneRevisions', { id: 'c-erased', purgeAll: true, confirm: true, dryRun: false });
      expect(erased.error, JSON.stringify(erased)).toBeUndefined();
      // R3: reject-mode restore renumbers without capture (§8.3), so the next capture declares the skipped number.
      await withHistory('c-cyc', 1);                                    // [1]; current 2
      expect((await mut('archive', { ids: ['c-cyc'] })).archived).toBe(1);
      expect((await mut('restore', { ids: ['c-cyc'], restoreMode: 'reject' })).restored).toBe(1);   // current 3, nothing captured
      await overwrite('c-cyc', { body: 'after restore' });              // captures 3, declares 2..2
      // R3: the span between the newest kept revision and the current record is never a gap (§5.1, §15 #16).
      await withHistory('c-rest', 1);                                   // [1]; current 2
      expect((await mut('archive', { ids: ['c-rest'] })).archived).toBe(1);
      expect((await mut('restore', { ids: ['c-rest'], restoreMode: 'reject' })).restored).toBe(1);  // current 3, kept [1]

      const t = truth(cat, ['c-live', 'c-gap', 'c-pruned', 'c-tomb', 'c-arch', 'c-erased', 'c-cyc', 'c-rest']);
      expect(t.get('c-cyc')!.revisions.map(r => [r.revision, r.gap]), 'fixture: the restore cycle declares its skipped number').toEqual([[1, null], [3, { from: 2, to: 2 }]]);
      expect([t.get('c-cyc')!.events.map(e => e.kind), t.get('c-cyc')!.activeRevision], 'fixture').toEqual([['archived', 'restored'], 4]);
      expect([t.get('c-rest')!.revisions.map(r => r.revision), t.get('c-rest')!.activeRevision], 'fixture: current renumbered past the newest kept revision').toEqual([[1], 3]);
      expect(t.get('c-live')!.revisions.map(r => r.revision), 'fixture').toEqual([1, 2]);
      expect(t.get('c-gap')!.revisions.map(r => [r.revision, r.gap]), 'fixture: a declared gap').toEqual([[1, null], [3, { from: 2, to: 2 }]]);
      expect(t.get('c-pruned')!.revisions.map(r => r.revision), 'fixture: a pruned prefix').toEqual([3, 4]);
      expect(t.get('c-pruned')!.revisions[0].prevHash, 'fixture: the oldest kept revision chains to a pruned one').not.toBeNull();
      expect(t.get('c-pruned')!.events.map(e => e.kind), 'fixture: the prune anchor').toContain('pruned');
      expect([t.get('c-tomb')!.activeRevision, t.get('c-tomb')!.revisions.map(r => r.revision)], 'fixture: a tombstone').toEqual([null, [1, 2]]);
      expect(t.get('c-arch')!.archivedRevision, 'fixture: an archived record').toBe(2);
      expect(t.get('c-erased')!.revisions, 'fixture: history erased').toEqual([]);

      const { revisions } = await verifyRevisions();
      expect(revisions.findings).toEqual([]);
      expect([...revisions.declaredGaps].sort(byId), 'two ids declare the same range: each is reported').toEqual([{ id: 'c-cyc', from: 2, to: 2 }, { id: 'c-gap', from: 2, to: 2 }]);
    });

    // ── each finding kind, planted alone ─────────────────────────────────

    it('snapshot_hash_mismatch: a snapshot body edited in place is reported at that revision', async () => {
      await withHistory('t-hash', 3);
      const rec = record('t-hash', 2);
      rawPut(cat, { ...rec, snapshot: { ...rec.snapshot, body: 'tampered in place' } });
      expect(record('t-hash', 2).snapshot.body, 'fixture: the store now serves the edited body').toBe('tampered in place');

      const { raw, revisions: { findings } } = await verifyRevisions();
      // R2: chain_break compares prevHash with the STORED hash of the previous revision, so no cascade onto 3.
      expect(findings, JSON.stringify(findings)).toHaveLength(1);
      expect(findings[0]).toMatchObject({ kind: 'snapshot_hash_mismatch', id: 't-hash', revision: 2 });
      expect(raw.issueCount, 'R1: issueCount covers records only, never revision findings').toBe(0);
    });

    it('chain_break: a prevHash that does not name the previous kept revision is reported at that revision', async () => {
      await withHistory('t-chain', 3);
      rawPut(cat, { ...record('t-chain', 3), prevHash: 'f'.repeat(64) });

      const { findings } = (await verifyRevisions()).revisions;
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ kind: 'chain_break', id: 't-chain', revision: 3 });
    });

    it('undeclared_gap: a missing middle revision, and a missing oldest revision with no prune anchor, are reported with their ranges', async () => {
      await withHistory('t-gap', 4);
      rawDelete(cat, 't-gap', 2);
      await withHistory('t-head', 3);
      rawDelete(cat, 't-head', 1);
      expect([revNums('t-gap'), revNums('t-head')], 'fixture').toEqual([[1, 3, 4], [2, 3]]);
      expect(truth(cat, ['t-head']).get('t-head')!.events, 'fixture: no prune anchor explains the head').toEqual([]);

      const { findings, declaredGaps } = (await verifyRevisions()).revisions;
      expect(declaredGaps, 'a hole nobody declared is not a declared gap').toEqual([]);
      const gaps = findings.filter(f => f.kind === 'undeclared_gap').map(f => ({ id: f.id, from: f.from, to: f.to }));
      expect(gaps).toEqual(expect.arrayContaining([{ id: 't-gap', from: 2, to: 2 }, { id: 't-head', from: 1, to: 1 }]));
      expect(gaps).toHaveLength(2);
      for (const f of findings) expect(['t-gap', 't-head'], JSON.stringify(f)).toContain(f.id);
    });

    it('orphan: history for an id with no record and no high-water record; a real tombstone is not one', async () => {
      await withHistory('t-tomb', 1);
      expect((await mut('remove', { ids: ['t-tomb'] })).error).toBeUndefined();
      let latest: RevisionRecord | null = null;
      for (const r of [1, 2]) {
        const pre = { id: 'ghost', title: 'ghost', body: `ghost ${r}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
          contentType: 'instruction', schemaVersion: '10', version: '1.0.0', contentRevision: r } as unknown as InstructionEntry;
        latest = buildRevisionRecord(pre, { opId: `ghost-op-${r}`, mutationType: 'patch' }, latest);
        rawPut(cat, latest);
      }
      const t = truth(cat, ['ghost', 't-tomb']);
      expect([t.get('ghost')!.revisions.length, t.get('ghost')!.activeRevision, t.get('ghost')!.archivedRevision, hwmRecord(cat, 'ghost')], 'fixture: history and nothing else').toEqual([2, null, null, 0]);
      expect(hwmRecord(cat, 't-tomb'), 'fixture: the tombstone has its high-water record').toBeGreaterThan(0);

      const { findings } = (await verifyRevisions()).revisions;
      expect(about(findings, 't-tomb'), 'a tombstone is not an orphan').toEqual([]);
      const ghost = about(findings, 'ghost');
      expect(ghost.length, JSON.stringify(findings)).toBeGreaterThan(0);
      for (const f of ghost) expect(f.kind).toBe('orphan');
      expect(findings.filter(f => !about([f], 'ghost').length)).toEqual([]);
    });

    it('duplicate_op_id across ids: reported with the opId and both ids (JSON enforces uniqueness only per id, §5.2)', async () => {
      await withHistory('d-a', 1);
      await withHistory('d-b', 1);
      allowDuplicateOpIds(cat);
      const op = record('d-a', 1).opId;
      rawPut(cat, { ...record('d-b', 1), opId: op });
      expect(record('d-b', 1).opId, 'fixture: two ids hold one opId').toBe(op);

      const { findings } = (await verifyRevisions()).revisions;
      // R2: no top-level id; ids distinct and sorted; holders [{ id, revision }] sorted.
      expect(findings).toEqual([{ kind: 'duplicate_op_id', opId: op, ids: ['d-a', 'd-b'], holders: [{ id: 'd-a', revision: 1 }, { id: 'd-b', revision: 1 }] }]);
    });

    it('duplicate_op_id within one id: reported with the opId', async () => {
      await withHistory('d-c', 2);
      allowDuplicateOpIds(cat);
      const op = record('d-c', 1).opId;
      rawPut(cat, { ...record('d-c', 2), opId: op });
      expect(record('d-c', 2).opId, 'fixture: one id holds one opId twice').toBe(op);

      const { findings } = (await verifyRevisions()).revisions;
      // R2: within one id, ids has one element and holders has two.
      expect(findings).toEqual([{ kind: 'duplicate_op_id', opId: op, ids: ['d-c'], holders: [{ id: 'd-c', revision: 1 }, { id: 'd-c', revision: 2 }] }]);
    });

    it('current_inconsistent: a kept revision at or above the record\'s contentRevision (an uncommitted pre-image) is reported', async () => {
      await withHistory('k-cur', 1);                                    // history [1], current 2
      const current = activeEntry(cat, 'k-cur') as unknown as InstructionEntry;
      expect(current?.contentRevision, 'fixture').toBe(2);
      const { snapshot: _s, ...latest } = record('k-cur', 1);
      rawPut(cat, buildRevisionRecord(current, { opId: 'stray-pre-image', mutationType: 'patch' }, latest));
      expect(revNums('k-cur'), 'fixture: a pre-image of the CURRENT revision is kept').toEqual([1, 2]);

      const { findings } = (await verifyRevisions()).revisions;
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ kind: 'current_inconsistent', id: 'k-cur', revision: 2 });
    });

    it('current_inconsistent on an archived-only id: compared with the archived record when there is no active one (R5)', async () => {
      await withHistory('k-arch', 1);                                   // history [1], current 2
      expect((await mut('archive', { ids: ['k-arch'] })).archived).toBe(1);
      const archived = archivedEntry(cat, 'k-arch') as unknown as InstructionEntry;
      expect([activeEntry(cat, 'k-arch'), archived?.contentRevision], 'fixture: archived only').toEqual([null, 2]);
      const { snapshot: _s, ...latest } = record('k-arch', 1);
      rawPut(cat, buildRevisionRecord(archived, { opId: 'stray-archived-pre-image', mutationType: 'patch' }, latest));
      expect(revNums('k-arch'), 'fixture: a kept revision at the archived record\'s number').toEqual([1, 2]);

      const { findings } = (await verifyRevisions()).revisions;
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ kind: 'current_inconsistent', id: 'k-arch', revision: 2 });
    });

    it('high_water_behind: a tombstone whose high-water record was lowered below its newest kept revision is reported once (R2, §8.3)', async () => {
      await withHistory('w-tomb', 1);                                   // [1]; current 2
      expect((await mut('remove', { ids: ['w-tomb'] })).error).toBeUndefined();   // captures 2
      await withHistory('w-live', 1);
      expect(hwmRecord(cat, 'w-tomb'), 'fixture: the tombstone\'s mark').toBe(2);
      rawSetHighWater(cat, 'w-tomb', 1);
      expect([hwmRecord(cat, 'w-tomb'), revNums('w-tomb')], 'fixture: the record sits below the newest kept revision').toEqual([1, [1, 2]]);
      // JSON writes the record only on deletion (§5.1): judging the record alone would flag every live id.
      if (backend === 'json') expect(hwmRecord(cat, 'w-live'), 'fixture: a live JSON id has no record').toBe(0);

      const { findings } = (await verifyRevisions()).revisions;
      expect(findings).toEqual([{ kind: 'high_water_behind', id: 'w-tomb', highWater: 1, newest: 2 }]);
    });

    it('unreadable_revision: a revision that does not parse is a finding, never a thrown error; the scan goes on (R2)', async () => {
      await withHistory('u-bad', 3);
      await withHistory('u-ok', 2);
      await withHistory('u-z', 2);
      rawGarbage(cat, 'u-bad', 2);
      rawPut(cat, { ...record('u-z', 2), prevHash: 'e'.repeat(64) });  // a finding on an id scanned AFTER the unreadable one
      // S12 B3: JSON lists the readable revisions and leaves the unreadable one out; SQLite lists rows and throws on get.
      if (backend === 'json') expect(truth(cat, ['u-bad']).get('u-bad')!.revisions.map(r => r.revision), 'fixture: the store itself cannot read revision 2').toEqual([1, 3]);
      else expect(() => truth(cat, ['u-bad']), 'fixture: the store itself cannot read revision 2').toThrow();

      refresh();
      const raw = await call('integrity_verify');
      expect(raw.error, JSON.stringify(raw).slice(0, 300)).toBeUndefined();
      const { findings } = (await verifyRevisions()).revisions;
      // Revision 3 is not a chain_break against its unreadable predecessor; u-ok stays clean.
      expect(findings, JSON.stringify(findings)).toHaveLength(2);
      expect(findings).toContainEqual({ kind: 'unreadable_revision', id: 'u-bad', revision: 2 });
      expect(findings).toContainEqual(expect.objectContaining({ kind: 'chain_break', id: 'u-z', revision: 2 }));
    });

    // ── the digest is separate from the governance hash ──────────────────

    it('the governance hash and integrity_verify\'s hash are unchanged by history; the separate revision digest moves with it', async () => {
      await withHistory('g-a', 2);
      await create('g-b');
      const gov1 = (await call('index_governanceHash')).governanceHash;
      const v1 = await verifyRevisions();
      expect((await verifyRevisions()).revisions.digest, 'the digest is deterministic').toBe(v1.revisions.digest);

      const r = await mut('pruneRevisions', { id: 'g-a', purgeAll: true, confirm: true, dryRun: false });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(revNums('g-a'), 'fixture: history erased, records untouched').toEqual([]);

      const v2 = await verifyRevisions();
      expect((await call('index_governanceHash')).governanceHash, 'history is not folded into the governance hash').toBe(gov1);
      expect(v2.raw.hash, 'nor into integrity_verify\'s catalog hash').toBe(v1.raw.hash);
      expect(v2.revisions.digest, 'the revision digest covers the history that was erased').not.toBe(v1.revisions.digest);
    });

    it('a change that only adds an event moves the digest: archiving adds an `archived` event and no revision (R1)', async () => {
      await withHistory('ev-a', 1);
      await create('ev-b');
      const before = truth(cat, ['ev-a']).get('ev-a')!;
      const d1 = (await verifyRevisions()).revisions.digest;
      expect((await mut('archive', { ids: ['ev-a'] })).archived).toBe(1);
      const after = truth(cat, ['ev-a']).get('ev-a')!;
      expect(after.revisions, 'fixture: no revision added').toEqual(before.revisions);
      expect([before.events.length, after.events.map(e => e.kind)], 'fixture: one event added').toEqual([0, ['archived']]);

      const v = await verifyRevisions();
      expect(v.revisions.findings).toEqual([]);
      expect(v.revisions.digest, 'the digest covers events (minus seq), not revisions only').not.toBe(d1);
    });

    it('a change that only adds a revision moves the digest: an add-overwrite of an id with history adds a revision and no event (R1)', async () => {
      // Purging g-a above also drops the id from the digest, so only this row pins the revisions themselves.
      await withHistory('rv-a', 1);
      await create('rv-b');
      const before = truth(cat, ['rv-a']).get('rv-a')!;
      const d1 = (await verifyRevisions()).revisions.digest;
      await overwrite('rv-a', { body: 'rv-a v2' });
      const after = truth(cat, ['rv-a']).get('rv-a')!;
      expect([before.revisions.map(r => r.revision), after.revisions.map(r => r.revision)], 'fixture: one revision added, the id still has history').toEqual([[1], [1, 2]]);
      expect(after.events, 'fixture: no event added').toEqual(before.events);

      const v = await verifyRevisions();
      expect(v.revisions.findings).toEqual([]);
      expect(v.revisions.digest, 'the digest covers revisions, not events only').not.toBe(d1);
    });

    // ── revisionStatus.integrity (R8) ────────────────────────────────────

    it('revisionStatus.integrity is the last run on THIS catalog: another catalog reports nulls until verified (R8)', async () => {
      await create('i-gap', { body: 'g0' });
      await overwrite('i-gap', { body: 'g1' });
      setFlag(false); refresh();
      await overwrite('i-gap', { body: 'g2' });
      setFlag(true); refresh();
      await overwrite('i-gap', { body: 'g3' });                         // a declared gap: information, not a finding
      await withHistory('i-chain', 2);
      rawPut(cat, { ...record('i-chain', 2), prevHash: 'e'.repeat(64) });
      const ranFrom = Date.now();
      const v = await verifyRevisions();
      expect([v.revisions.findings.length, v.revisions.declaredGaps.length], 'fixture: one finding, one declared gap').toEqual([1, 1]);

      const mine = (await dispatch('revisionStatus')).integrity as { lastRun: string | null; findings: number | null };
      expect(typeof mine.lastRun, 'lastRun records the run').toBe('string');
      expect(Date.parse(String(mine.lastRun))).toBeGreaterThanOrEqual(ranFrom - 1000);
      expect(mine.findings, 'findings counts findings; declared gaps do not count').toBe(1);

      enterCatalog(sandbox, 'other', backend);
      await create('o-1');
      expect((await dispatch('revisionStatus')).integrity, 'a catalog not verified in this process').toEqual({ lastRun: null, findings: null });
      enterCatalog(sandbox, 'cat', backend);
      expect((await dispatch('revisionStatus')).integrity, 'the first catalog keeps its own run').toEqual(mine);
    });

    // ── capture-state windows (§8.3) ─────────────────────────────────────

    it('captureStateWindows: a flag-off window is recorded at catalog load, open while off, closed when capture returns, kept across a restart', async () => {
      await create('w-1');
      const never = await dispatch('revisionStatus');
      expect(never.error, JSON.stringify(never)).toBeUndefined();
      expect(never.captureStateWindows, 'capture was never off in this catalog').toEqual([]);

      const t0 = Date.now();
      setFlag(false); closeAll(); refresh();                            // a restart with capture off
      const t1 = Date.now();
      await overwrite('w-1', { body: 'written while capture is off' });
      const open = (await dispatch('revisionStatus')).captureStateWindows as Array<{ from: string; to: string | null }>;
      expect(open).toHaveLength(1);
      expect(open[0].to, 'the window is still open').toBeNull();
      expect(Date.parse(open[0].from)).toBeGreaterThanOrEqual(t0 - 1000);
      expect(Date.parse(open[0].from)).toBeLessThanOrEqual(t1 + 1000);

      const t2 = Date.now();
      setFlag(true); closeAll(); refresh();                             // a restart with capture back on
      const t3 = Date.now();
      const closed = (await dispatch('revisionStatus')).captureStateWindows as Array<{ from: string; to: string | null }>;
      expect(closed).toHaveLength(1);
      expect(closed[0].from).toBe(open[0].from);
      expect(Date.parse(String(closed[0].to))).toBeGreaterThanOrEqual(t2 - 1000);
      expect(Date.parse(String(closed[0].to))).toBeLessThanOrEqual(t3 + 1000);

      closeAll(); refresh();                                            // a restart with no flag change records nothing
      expect((await dispatch('revisionStatus')).captureStateWindows).toEqual(closed);
      // R7: JSON `.revisions/_capture-state.jsonl` (§6.1); SQLite the metadata key `revision_capture_state` (§7).
      const log = captureStateLog(cat);
      expect(log?.map(s => s.enabled), 'the flag-on first load, the off restart, the on restart; nothing else').toEqual([true, false, true]);
      expect(log!.slice(1).map(s => s.at), 'the window is read from the log').toEqual([closed[0].from, closed[0].to]);
    });

    it('captureStateWindows baseline is "off": a catalog first loaded with capture off writes nothing and reports no window (R7a)', async () => {
      setFlag(false);
      await create('a-1');                                              // the catalog's first load, capture off
      expect(await windows()).toEqual([]);
      // Not `.revisions/` itself: the CAS lock creates it with the flag off.
      expect(captureStateLog(cat), 'no capture-state log (JSON file, SQLite metadata key)').toBeNull();
      if (backend === 'json') expect(fs.existsSync(path.join(revisionsRoot(cat.dir), '_capture-state.jsonl'))).toBe(false);

      setFlag(true); closeAll(); refresh();                             // turned on for the first time
      expect(await windows(), 'capture was never on, so it was never switched off').toEqual([]);
      expect(captureStateLog(cat)?.map(s => s.enabled), 'one {enabled: true} line').toEqual([true]);
    });

    it('captureStateWindows: a flag-off restart under MUTATION=0 writes nothing; the same restart with mutation on opens the window (R7b, §6.2)', async () => {
      await create('r-1');                                              // flag on: one {enabled: true} line
      const before = captureStateLog(cat);
      expect(before?.map(s => s.enabled), 'a flag-on first load writes one {enabled: true} line').toEqual([true]);

      process.env.INDEX_SERVER_MUTATION = '0';
      setFlag(false); closeAll(); refresh();                            // a read-only restart with capture off
      expect(await windows()).toEqual([]);
      expect(captureStateLog(cat), 'a read-only load writes nothing').toEqual(before);

      process.env.INDEX_SERVER_MUTATION = '1';
      setFlag(false); closeAll(); refresh();                            // the same restart, mutation on
      const open = await windows();
      expect(open).toHaveLength(1);
      expect(open[0].to, 'open while capture is off').toBeNull();
      expect(captureStateLog(cat)?.map(s => s.enabled)).toEqual([true, false]);
    });
  });
}
