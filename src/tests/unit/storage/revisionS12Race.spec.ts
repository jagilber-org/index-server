/**
 * Epic #668 S12 (design §5.2, §6.2, §10; plan S12 "concurrent writers across
 * processes on a shared DB/dir" and "retention under load"), on both backends.
 *
 * S1's contentRevisionRace.spec.ts proves one CAS round with capture OFF. These
 * rows run with capture ON, across processes, for many rounds, and then read
 * the history itself: a fork (two revisions displaced from one number, or a
 * capture without its write) would show as a duplicate or missing revision, a
 * broken prevHash chain, a snapshot that is not the previous winner's content,
 * or an integrity finding.
 *
 *   1. CAS rounds: every round, WRITERS processes read the same revision and
 *      all write against it. Exactly one wins per round, and the history is
 *      exactly the sequence of winners.
 *   2. Blind writers (no expectedRevision): writes serialize under the store's
 *      lock or transaction, so every acknowledged write is exactly one
 *      revision, contiguous, with one chain.
 *   3. Retention under load: a pruner process prunes on a loop while writer
 *      processes capture. Pruning stays prefix-only, the anchors carry the
 *      chain, nothing acknowledged is lost, and integrity is clean.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { verifyRevisionIntegrity } from '../../../services/storage/revisionIntegrity';
import { pruneRevisions } from '../../../services/storage/revisionRetention';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import type { IInstructionStore } from '../../../services/storage/types';
import type { InstructionEntry } from '../../../models/instruction';
import type { RevisionRecord } from '../../../services/storage/revisionTypes';
import { buildS12Bundle, childEnv, LineChild, mkWork, OPEN_STORE, rmWork } from '../../helpers/revisionS12Children';

const WRITERS = 5;
const ROUNDS = 6;
let work: string;
let bundle: string;

beforeAll(() => { work = mkWork('race'); bundle = buildS12Bundle(work); }, 60_000);
afterAll(() => rmWork(work));

/**
 * Line protocol: `read <id>` opens a fresh store (no cache from an earlier
 * round) and answers `ready <rev>`; `write <id> <tag>` writes the body
 * `<tag>` against that revision with capture and answers `result <json>`;
 * `blind <ids> <n> <tag>` makes n capture writes with no expectedRevision
 * across the ids, round robin, and answers `result <json>`.
 */
const WRITER = `
  const m = require(process.argv[1]);
  ${OPEN_STORE}
  const [backend, target, tag] = process.argv.slice(2);
  let store = null, cur = null, seq = 0;
  const rl = require('readline').createInterface({ input: process.stdin });
  rl.on('line', line => {
    const [cmd, ...a] = line.split(' ');
    if (cmd === 'read') {
      if (store) store.close();
      store = openStore(m, backend, target);
      cur = store.get(a[0]);
      process.stdout.write('ready ' + cur.contentRevision + '\\n');
    } else if (cmd === 'write') {
      let res;
      try {
        const out = store.write({ ...cur, body: a[1] }, { expectedRevision: cur.contentRevision, capture: { opId: tag + '-' + (++seq), mutationType: 'patch' } });
        res = { tag, ok: true, rev: out.contentRevision, captured: out.captured };
      } catch (e) { res = { tag, ok: false, code: e.code, actual: e.actualRevision, msg: String(e && e.message) }; }
      store.close(); store = null;
      process.stdout.write('result ' + JSON.stringify(res) + '\\n');
    } else if (cmd === 'blind') {
      const ids = a[0].split(','), n = Number(a[1]);
      const s = openStore(m, backend, target);
      const ok = {}, failed = [];
      for (let i = 0; i < n; i++) {
        const id = ids[i % ids.length];
        try {
          const base = s.get(id);
          s.write({ ...base, body: a[2] + ' ' + id + ' #' + i }, { capture: { opId: tag + '-b' + i, mutationType: 'patch' } });
          ok[id] = (ok[id] || 0) + 1;
        } catch (e) { failed.push({ id, code: e.code, msg: String(e && e.message).slice(0, 200) }); }
        // A SQLite write takes well under 1 ms, so without a pause one writer finishes its batch before the
        // next starts and nothing overlaps (measured: five unbroken runs). The pause is outside the lock.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
      }
      s.close();
      process.stdout.write('result ' + JSON.stringify({ tag, ok, failed }) + '\\n');
    } else if (cmd === 'quit') { if (store) store.close(); process.exit(0); }
  });
  process.stdout.write('up\\n');`;

/** Prunes the whole catalog on a loop until `stop`; the clock runs two days ahead so every revision is past RETENTION_DAYS=1. */
const PRUNER = `
  const m = require(process.argv[1]);
  ${OPEN_STORE}
  const [backend, target] = process.argv.slice(2);
  const s = openStore(m, backend, target);
  let stop = false, passes = 0, pruned = 0; const errors = [];
  const rl = require('readline').createInterface({ input: process.stdin });
  rl.on('line', () => { stop = true; });
  const tick = () => {
    if (stop) { s.close(); process.stdout.write('result ' + JSON.stringify({ passes, pruned, errors }) + '\\n'); process.exit(0); }
    try {
      const r = m.pruneRevisions(s, { dryRun: false, now: () => Date.now() + 2 * 86400000 });
      passes++; for (const p of r.pruned) pruned += p.revisions[1] - p.revisions[0] + 1;
    } catch (e) { errors.push(String(e && e.message).slice(0, 200)); }
    setImmediate(tick);
  };
  process.stdout.write('up\\n');
  tick();`;

type Backend = 'json' | 'sqlite';
const BACKENDS: Array<{ backend: Backend; target: (d: string) => string; open: (t: string) => IInstructionStore }> = [
  { backend: 'json', target: d => d, open: t => new JsonFileStore(t) },
  { backend: 'sqlite', target: d => path.join(d, 'index.db'), open: t => new SqliteStore(t) },
];

const now = '2026-11-19T00:00:00.000Z';
const seedEntry = (id: string, body: string): InstructionEntry => ({
  id, title: `race ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['race'],
  contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now,
} as InstructionEntry);

function seed(open: () => IInstructionStore, ids: string[]): void {
  const s = open();
  try { for (const id of ids) s.write(seedEntry(id, `seed ${id}`), { createOnly: true }); } finally { s.close(); }
}

/** History of `id`, ascending, read straight from the store. */
function history(s: IInstructionStore, id: string): RevisionRecord[] {
  const h = s.revisionAccess().history;
  return h.revisionNumbers(id).map(n => h.get(id, n)!);
}

/** Every kept revision links to the one before it, by snapshotHash. */
function expectChain(recs: RevisionRecord[], label: string): void {
  for (let i = 1; i < recs.length; i++) {
    expect(recs[i].prevHash, `${label}: r${recs[i].revision}.prevHash must name r${recs[i - 1].revision}`).toBe(recs[i - 1].snapshotHash);
  }
}

async function spawnWriters(backend: Backend, target: string, n: number, extra: Record<string, string> = {}): Promise<LineChild[]> {
  const kids = Array.from({ length: n }, (_, i) => new LineChild(WRITER, [bundle, backend, target, `w${i}`], childEnv(extra), `w${i}`));
  for (const k of kids) expect(await k.next()).toBe('up');
  return kids;
}

describe.each(BACKENDS)('S12 concurrent capture across processes — $backend', ({ backend, target: targetOf, open }) => {
  it(`${WRITERS} processes x ${ROUNDS} CAS rounds with capture: one winner per round, history is exactly the winners, no fork`, async () => {
    const dir = fs.mkdtempSync(path.join(work, `${backend}-cas-`));
    const target = targetOf(dir);
    seed(() => open(target), ['contested']);
    const kids = await spawnWriters(backend, target, WRITERS);
    const winners: string[] = ['seed contested'];
    try {
      for (let round = 1; round <= ROUNDS; round++) {
        const ready = await Promise.all(kids.map(k => k.request('read contested')));
        expect(ready, `round ${round}: every writer reads the same revision`).toEqual(Array(WRITERS).fill(`ready ${round}`));
        const results = (await Promise.all(kids.map(k => k.request(`write contested r${round}-${k.tag}`)))).map(l => JSON.parse(l.replace(/^result /, '')));
        const won = results.filter(r => r.ok);
        expect(won.length, `round ${round}: ${JSON.stringify(results)}`).toBe(1);
        expect(won[0].rev).toBe(round + 1);
        expect(won[0].captured, 'the winner captured the revision it displaced').toBe(round);
        const lost = results.filter(r => !r.ok);
        expect(lost.map(r => r.code), JSON.stringify(lost)).toEqual(Array(WRITERS - 1).fill('precondition_failed'));
        expect(lost.every(r => r.actual === round + 1), 'each loser sees the winner\'s revision').toBe(true);
        winners.push(`r${round}-${won[0].tag}`);
      }
    } finally { await Promise.all(kids.map(k => k.request('quit').catch(() => ''))); }

    const s = open(target);
    try {
      const cur = s.get('contested')!;
      expect(cur.contentRevision).toBe(ROUNDS + 1);
      expect(cur.body).toBe(winners[ROUNDS]);
      const recs = history(s, 'contested');
      expect(recs.map(r => r.revision), 'contiguous 1..ROUNDS, no duplicate, no hole').toEqual(Array.from({ length: ROUNDS }, (_, i) => i + 1));
      expect(recs.map(r => r.snapshot.body), 'revision k holds the content round k displaced').toEqual(winners.slice(0, ROUNDS));
      expectChain(recs, 'cas');
      expect(new Set(recs.map(r => r.opId)).size, 'one opId per revision').toBe(ROUNDS);
      expect(recs.every(r => r.gap == null), 'no declared gap: every number was captured').toBe(true);
      const report = verifyRevisionIntegrity(s, dir);
      expect(report.findings, JSON.stringify(report.findings)).toEqual([]);
    } finally { s.close(); }
  }, 120_000);

  it('blind writers (no expectedRevision) with capture: every acknowledged write is exactly one revision, one chain', async () => {
    const dir = fs.mkdtempSync(path.join(work, `${backend}-blind-`));
    const target = targetOf(dir);
    const ids = ['b1', 'b2'];
    seed(() => open(target), ids);
    const PER = 24;
    const kids = await spawnWriters(backend, target, WRITERS);
    let results: Array<{ tag: string; ok: Record<string, number>; failed: Array<{ id: string; code?: string; msg: string }> }>;
    try {
      results = (await Promise.all(kids.map(k => k.request(`blind ${ids.join(',')} ${PER} ${k.tag}`)))).map(l => JSON.parse(l.replace(/^result /, '')));
    } finally { await Promise.all(kids.map(k => k.request('quit').catch(() => ''))); }
    const s = open(target);
    try {
      for (const id of ids) {
        const acked = results.reduce((a, r) => a + (r.ok[id] ?? 0), 0);
        const failed = results.flatMap(r => r.failed.filter(f => f.id === id));
        // A lock or busy timeout is a loud refusal, never a silent loss: it must not be counted anywhere.
        expect(acked + failed.length, `${id}: every attempt is accounted for`).toBe(WRITERS * PER / ids.length);
        expect(acked, `${id}: under ${WRITERS} writers most writes land (failures: ${JSON.stringify(failed.slice(0, 3))})`).toBeGreaterThan(0);
        const cur = s.get(id)!;
        expect(cur.contentRevision, `${id}: the revision counts every acknowledged write`).toBe(1 + acked);
        const recs = history(s, id);
        expect(recs.map(r => r.revision), `${id}: one revision per acknowledged write, contiguous`).toEqual(Array.from({ length: acked }, (_, i) => i + 1));
        expectChain(recs, id);
        expect(new Set(recs.map(r => r.snapshot.body)).size, `${id}: every displaced body is distinct (no write captured twice)`).toBe(acked);
        // The writers really overlapped: their revisions interleave, not one writer's batch after another's.
        const writers = recs.slice(1).map(r => String(r.snapshot.body).split(' ')[0]);
        const runs = writers.filter((w, i) => i === 0 || w !== writers[i - 1]).length;
        expect(runs, `${id}: writer order ${writers.join(',')}`).toBeGreaterThan(WRITERS);
      }
      const report = verifyRevisionIntegrity(s, dir);
      expect(report.findings, JSON.stringify(report.findings)).toEqual([]);
    } finally { s.close(); }
  }, 120_000);

  it('retention under load: a pruner loops while writers capture; prefix-only, anchored, nothing acknowledged lost, integrity clean', async () => {
    const dir = fs.mkdtempSync(path.join(work, `${backend}-retention-`));
    const target = targetOf(dir);
    const ids = ['p1', 'p2', 'p3'];
    seed(() => open(target), ids);
    const POLICY = { INDEX_SERVER_REVISION_MAX_PER_ENTRY: '5', INDEX_SERVER_REVISION_RETENTION_DAYS: '1', INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY: '1000' };
    const pruner = new LineChild(PRUNER, [bundle, backend, target], childEnv(POLICY), 'pruner');
    expect(await pruner.next()).toBe('up');
    const PER = 30;
    const kids = await spawnWriters(backend, target, 4, POLICY);
    let results: Array<{ ok: Record<string, number>; failed: unknown[] }>;
    let prunerResult: { passes: number; pruned: number; errors: string[] };
    try {
      results = (await Promise.all(kids.map(k => k.request(`blind ${ids.join(',')} ${PER} ${k.tag}`)))).map(l => JSON.parse(l.replace(/^result /, '')));
    } finally {
      await Promise.all(kids.map(k => k.request('quit').catch(() => '')));
      prunerResult = JSON.parse((await pruner.request('stop')).replace(/^result /, ''));
    }
    expect(prunerResult.errors, 'a prune pass never throws under concurrent capture').toEqual([]);
    expect(prunerResult.pruned, 'the pruner really pruned while the writers ran (the row is not vacuous)').toBeGreaterThan(0);
    // One last pass with the same policy, in-process, then read.
    const saved = { ...process.env };
    Object.assign(process.env, POLICY);
    reloadRuntimeConfig();
    const s = open(target);
    try {
      pruneRevisions(s, { dryRun: false, now: () => Date.now() + 2 * 86400000 });
      for (const id of ids) {
        const acked = results.reduce((a, r) => a + (r.ok[id] ?? 0), 0);
        const cur = s.get(id)!;
        expect(cur.contentRevision, `${id}: every acknowledged write took a number`).toBe(1 + acked);
        const recs = history(s, id);
        expect(recs.map(r => r.revision), `${id}: the newest 5 kept, contiguous up to the current`).toEqual(Array.from({ length: 5 }, (_, i) => acked - 4 + i));
        expectChain(recs, id);
        expect(recs[0].prevHash, `${id}: the oldest kept revision links into the pruned prefix, not to nothing`).not.toBeNull();
        const anchors = s.revisionAccess().history.listEvents(id).filter(e => e.kind === 'pruned');
        expect(anchors.length, `${id}: a pruned anchor carries the chain`).toBeGreaterThan(0);
        expect((anchors[anchors.length - 1].detail as { through: number }).through, `${id}: the newest anchor is the prefix's end`).toBe(acked - 5);
      }
      const report = verifyRevisionIntegrity(s, dir);
      expect(report.findings, JSON.stringify(report.findings)).toEqual([]);
    } finally {
      s.close();
      for (const k of Object.keys(POLICY)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      reloadRuntimeConfig();
    }
  }, 180_000);
});
