/**
 * Epic #668 S4 (design §6.2, §6.3, §14 S4): the S0 crash reproducer's cases
 * against the REAL JSON revision store, plus the two-process recovery case.
 *
 * Each crash row runs the operation in a child process that calls
 * process.exit after its k-th journal step (no finally, no lock release, as
 * a real crash), then runs recovery TWICE, each in a fresh process. A row
 * passes only if the tree after the first recovery is the pre-state (plus a
 * recovered-aborted event) or the post-state, and the second recovery changes
 * nothing. The children load the TypeScript sources through one esbuild
 * bundle, as contentRevisionRace.spec.ts does.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { buildSync } from 'esbuild';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore';
import { buildRevisionRecord } from '../../../services/storage/revisionRecord';
import { _setJournalStepHook, recoverRevisionJournal } from '../../../services/storage/jsonRevisionJournal';
import { revisionFileName } from '../../../services/storage/revisionPaths';
import type { InstructionEntry } from '../../../models/instruction';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';

let work: string;
let bundle: string;

beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'rev668-s4-crash-'));
  bundle = path.join(work, 'journal.cjs');
  buildSync({
    stdin: {
      contents: [
        "export { JsonFileStore } from './src/services/storage/jsonFileStore';",
        "export { _setJournalStepHook, recoverRevisionJournal, journaledReplace } from './src/services/storage/jsonRevisionJournal';",
        "export { withCatalogLock, readPersisted } from './src/services/storage/jsonCasWrite';",
      ].join('\n'),
      resolveDir: process.cwd(), loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: bundle,
    external: ['node:sqlite'], logLevel: 'error',
  });
}, 60_000);

afterAll(() => { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });

const CRASH_EXIT = 99;
/** Children write with capture: the flag is read at write time (design §8.3). */
const CAPTURE_ON = { ...process.env, INDEX_SERVER_REVISION_HISTORY_ENABLED: '1' };
const CHILD = `
  const fs = require('fs'), path = require('path');
  const m = require(process.argv[1]);
  const [mode, dir, id, kStr, goFile] = process.argv.slice(2);
  const k = Number(kStr); let n = 0;
  m._setJournalStepHook(step => {
    n++;
    if (n === k) process.exit(${CRASH_EXIT});
    if (goFile && step === 'pre-image') {
      process.stdout.write('paused\\n');
      while (!fs.existsSync(goFile)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  });
  if (mode === 'recover') { process.stdout.write(JSON.stringify(m.recoverRevisionJournal(dir, { tmpMinAgeMs: 0 }))); process.exit(0); }
  const store = new m.JsonFileStore(dir);
  if (mode === 'update') {
    const cur = store.get(id);
    store.write({ ...cur, body: 'v2 body' }, { capture: { opId: 'op-upd', mutationType: 'patch' } });
  } else if (mode === 'restore') {
    m.withCatalogLock(dir, id, () => {
      const active = m.readPersisted(path.join(dir, id + '.json'), id);
      const arc = m.readPersisted(path.join(dir, '.archive', id + '.json'), id);
      const next = { ...arc, contentRevision: 9 };
      delete next.archivedAt;
      m.journaledReplace(dir, { op: 'restore-overwrite', capture: { opId: 'op-rst', mutationType: 'restore-overwrite' }, displaced: active, next, target: 'active', consumedArchive: arc });
    });
  } else if (mode === 'purge') {
    store.purge(id);
  } else if (mode === 'remove') {
    store.remove(id, { capture: { opId: 'op-rm', mutationType: 'remove' } });
  }
  process.stdout.write('done\\n');
  process.exit(0);`;

const ID = 'x';
const PRE3 = revisionFileName(3); // the update's pre-image file name
const now = '2026-11-14T00:00:00.000Z';
const entry = (rev: number, body: string, extra: Partial<InstructionEntry> = {}): InstructionEntry => ({
  id: ID, title: 't', body, priority: 50, audience: 'all', requirement: 'optional', categories: ['c'],
  contentType: 'instruction', schemaVersion: '10', createdAt: now, updatedAt: now, contentRevision: rev, ...extra,
} as InstructionEntry);
const writeJson = (file: string, v: unknown): void => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(v, null, 2)); };
const keep = (dir: string, rev: number, body: string, opId: string): void => {
  const store = new JsonRevisionStore(dir);
  store.insert(buildRevisionRecord(entry(rev, body), { opId, mutationType: 'patch' }, store.latest(ID), now));
};

type Op = 'update' | 'restore' | 'purge' | 'remove';
const SEED: Record<Op, (dir: string) => void> = {
  update: dir => { keep(dir, 2, 'v0 body', 'seed-2'); writeJson(path.join(dir, `${ID}.json`), entry(3, 'v1 body')); },
  restore: dir => {
    writeJson(path.join(dir, `${ID}.json`), entry(5, 'active body'));
    writeJson(path.join(dir, '.archive', `${ID}.json`), entry(4, 'archived body', { archivedAt: now }));
  },
  purge: dir => {
    keep(dir, 2, 'v0 body', 'seed-2'); keep(dir, 3, 'v1 body', 'seed-3');
    new JsonRevisionStore(dir).appendEvent({ id: ID, ts: now, kind: 'archived', revision: 4, opId: null, actor: null, detail: null });
    writeJson(path.join(dir, '.archive', `${ID}.json`), entry(4, 'archived body', { archivedAt: now }));
    writeJson(path.join(dir, '.revisions', '_hwm', ID), 4);
  },
  // S7: the default index_remove keeps the record as a revision. The high-water mark is raised before the
  // intent (never lowered, content-free), so the seed carries it and the rows compare the journaled files.
  remove: dir => { keep(dir, 2, 'v0 body', 'seed-2'); writeJson(path.join(dir, `${ID}.json`), entry(3, 'v1 body')); writeJson(path.join(dir, '.revisions', '_hwm', ID), 3); },
};
/** Expected outcome after recovery, per crash point (design §6.3: journaled passes everywhere). */
const EXPECTED: Record<Op, Array<'pre' | 'post'>> = {
  update: ['pre', 'pre', 'post', 'post'], // intent, pre-image | commit, done
  restore: ['pre', 'pre', 'post', 'post', 'post'], // intent, pre-image | commit, archive, done
  purge: ['post', 'post', 'post', 'post', 'post'], // the intent is the commit point
  remove: ['pre', 'pre', 'post', 'post'], // intent, pre-image | commit (unlink), done
};
const OP_ID: Record<Op, string> = { update: 'op-upd', restore: 'op-rst', purge: '', remove: 'op-rm' };

/** The tree as comparable text: locks dropped (transient), timestamps dropped (they differ run to run). */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p).split(path.sep).join('/');
      if (rel === '.revisions/_locks') continue;
      if (e.isDirectory()) { walk(p); continue; }
      const raw = fs.readFileSync(p, 'utf8');
      if (rel.endsWith('.jsonl')) {
        out[rel] = raw.split('\n').filter(Boolean).map(l => { const o = JSON.parse(l); delete o.ts; return JSON.stringify(o); }).join('\n');
      } else if (rel.endsWith('.json')) {
        const o = JSON.parse(raw); if (o && typeof o === 'object') { delete o.capturedAt; delete o.at; }
        out[rel] = JSON.stringify(o);
      } else out[rel] = raw.trim();
    }
  };
  walk(dir);
  return out;
}

function run(mode: string, dir: string, k: number): number {
  const r = spawnSync(process.execPath, ['-e', CHILD, bundle, mode, dir, ID, String(k)], { encoding: 'utf8', env: CAPTURE_ON });
  if (r.status !== 0 && r.status !== CRASH_EXIT) throw new Error(`child ${mode} k=${k} exit ${r.status}: ${r.stderr}`);
  return r.status as number;
}

function fresh(op: Op, tag: string): string {
  const dir = path.join(work, `${op}-${tag}`);
  fs.mkdirSync(dir, { recursive: true });
  SEED[op](dir);
  return dir;
}

describe('S4 crash points against the real JSON store (design §6.3)', () => {
  for (const op of ['update', 'restore', 'purge', 'remove'] as Op[]) {
    it(`${op}: every crash point recovers to pre or post, and a second recovery changes nothing`, () => {
      const pre = snapshot(fresh(op, 'pre'));
      const postDir = fresh(op, 'post');
      expect(run(op, postDir, 0)).toBe(0);
      const post = snapshot(postDir);
      expect(post).not.toEqual(pre); // the operation did something

      const got: string[] = [];
      EXPECTED[op].forEach((want, i) => {
        const k = i + 1;
        const dir = fresh(op, `k${k}`);
        const exit = run(op, dir, k);
        expect(exit, `${op} k=${k} should crash`).toBe(CRASH_EXIT); // the last step is "done": crashing there is the post-state
        run('recover', dir, 0);
        const after1 = snapshot(dir);
        run('recover', dir, 0);
        expect(snapshot(dir), `${op} k=${k}: second recovery changed the tree`).toEqual(after1);
        if (JSON.stringify(after1) === JSON.stringify(post)) { got.push('post'); return; }
        // Rolled back: the pre-state, plus exactly one recovered-aborted event for this op.
        const ev = `.revisions/${ID}/events.jsonl`;
        const events = (after1[ev] ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l));
        const aborted = events.filter(e => e.kind === 'recovered-aborted');
        const rest = { ...after1 }; delete rest[ev];
        const preRest = { ...pre }; delete preRest[ev];
        if (JSON.stringify(rest) === JSON.stringify(preRest) && aborted.length === 1 && aborted[0].opId === OP_ID[op]) { got.push('pre'); return; }
        got.push(`neither: ${JSON.stringify(after1)}`);
      });
      expect(got).toEqual(EXPECTED[op]);
      // The list names every crash point: a crash requested one step past the last never fires (Tank gate on #811).
      const over = EXPECTED[op].length + 1;
      expect(run(op, fresh(op, `k${over}`), over), `${op} has a journal step EXPECTED does not list`).toBe(0);
    }, 120_000);
  }

  it('recovery sweeps a crashed atomic write\'s tmp file (a crash between tmp write and rename)', () => {
    const dir = fresh('update', 'tmp');
    const tmp = path.join(dir, `.${ID}.json.0123456789ab.tmp`);
    const tmpRev = path.join(dir, '.revisions', ID, `.${PRE3}.0123456789ab.tmp`);
    fs.writeFileSync(tmp, '{"torn":'); fs.writeFileSync(tmpRev, '{"torn":');
    // Explicit old mtimes (Tank's advisory): with tmpMinAgeMs 0 a just-written file can sit a fraction of a ms past Date.now().
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(tmp, old, old); fs.utimesSync(tmpRev, old, old);
    const pre = snapshot(fresh('update', 'tmp-ref'));
    expect(recoverRevisionJournal(dir, { tmpMinAgeMs: 0 }).tmpSwept).toBe(2);
    expect(snapshot(dir)).toEqual(pre);
  });

  it('a fresh tmp file is left alone by default: it may belong to a live writer in another process', () => {
    const dir = fresh('update', 'tmp-fresh');
    const tmp = path.join(dir, `.${ID}.json.0123456789ab.tmp`);
    fs.writeFileSync(tmp, '{}');
    expect(recoverRevisionJournal(dir).tmpSwept).toBe(0);
    expect(fs.existsSync(tmp)).toBe(true);
  });

  it('a crash during recovery reruns the same decision: one recovered-aborted event, not two', () => {
    const dir = fresh('update', 'rerun');
    expect(run('update', dir, 2)).toBe(CRASH_EXIT);
    const intent = path.join(dir, '.revisions', '_journal', 'op-upd.json');
    const saved = fs.readFileSync(intent);
    expect(recoverRevisionJournal(dir, { tmpMinAgeMs: 0 }).rolledBack).toBe(1);
    fs.writeFileSync(intent, saved); // as if recovery died after its event, before deleting the intent
    expect(recoverRevisionJournal(dir, { tmpMinAgeMs: 0 }).rolledBack).toBe(1);
    expect(new JsonRevisionStore(dir).listEvents(ID).filter(e => e.kind === 'recovered-aborted')).toHaveLength(1);
    expect(fs.existsSync(intent)).toBe(false);
  });

  it('an intent at neither side is quarantined as an integrity finding and its files are left alone', () => {
    const dir = fresh('update', 'neither');
    run('update', dir, 2); // intent + pre-image, then crash
    writeJson(path.join(dir, `${ID}.json`), entry(7, 'someone else')); // neither oldHash@3 nor newHash@4
    const before = snapshot(dir);
    const r = recoverRevisionJournal(dir, { tmpMinAgeMs: 0 });
    expect(r.quarantined).toBe(1);
    expect(r.findings.join()).toMatch(/neither side/);
    const after = snapshot(dir);
    expect(after[`.revisions/x/${PRE3}`]).toBe(before[`.revisions/x/${PRE3}`]);
    expect(Object.keys(after)).toContain('.revisions/_journal/_quarantine/op-upd.json');
    expect(Object.keys(after)).not.toContain('.revisions/_journal/op-upd.json');
  });
});

describe('S7 journaled remove: recovery branches the crash points do not reach (Tank gate on #811)', () => {
  const intentOf = (dir: string): string => path.join(dir, '.revisions', '_journal', 'op-rm.json');

  it('remove: a crash during recovery reruns the same decision: one recovered-aborted event, not two', () => {
    const dir = fresh('remove', 'rerun');
    expect(run('remove', dir, 2)).toBe(CRASH_EXIT); // intent + pre-image, then crash before the unlink
    const saved = fs.readFileSync(intentOf(dir));
    expect(recoverRevisionJournal(dir, { tmpMinAgeMs: 0 }).rolledBack).toBe(1);
    fs.writeFileSync(intentOf(dir), saved); // as if recovery died after its event, before deleting the intent
    expect(recoverRevisionJournal(dir, { tmpMinAgeMs: 0 }).rolledBack).toBe(1);
    expect(new JsonRevisionStore(dir).listEvents(ID).filter(e => e.kind === 'recovered-aborted')).toHaveLength(1);
    expect(fs.existsSync(intentOf(dir))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.revisions', ID, PRE3)), 'the uncommitted pre-image is gone').toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, `${ID}.json`), 'utf8')).body, 'the record was kept').toBe('v1 body');
  });

  it('remove: an intent whose record moved to neither side is quarantined and its files are left alone', () => {
    const dir = fresh('remove', 'neither');
    expect(run('remove', dir, 2)).toBe(CRASH_EXIT);
    writeJson(path.join(dir, `${ID}.json`), entry(7, 'someone else')); // neither the removed record at 3 nor gone
    const before = snapshot(dir);
    const r = recoverRevisionJournal(dir, { tmpMinAgeMs: 0 });
    expect(r.quarantined).toBe(1);
    expect(r.rolledBack + r.rolledForward).toBe(0);
    expect(r.findings.join()).toMatch(/neither side of remove/);
    const after = snapshot(dir);
    expect(after[`.revisions/${ID}/${PRE3}`], 'the pre-image was deleted').toBe(before[`.revisions/${ID}/${PRE3}`]);
    expect(after[`${ID}.json`]).toBe(before[`${ID}.json`]);
    expect(Object.keys(after)).toContain('.revisions/_journal/_quarantine/op-rm.json');
    expect(Object.keys(after)).not.toContain('.revisions/_journal/op-rm.json');
  });

  it('remove: a failure before the commit point undoes the pre-image and the intent, and keeps the record', () => {
    const pre = snapshot(fresh('remove', 'throw-ref'));
    const dir = fresh('remove', 'throw');
    const flag = process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED;
    process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED = '1'; reloadRuntimeConfig();
    _setJournalStepHook(step => { if (step === 'pre-image') throw new Error('injected: the unlink failed'); });
    try {
      expect(() => new JsonFileStore(dir).remove(ID, { capture: { opId: 'op-rm', mutationType: 'remove' } })).toThrow(/injected/);
    } finally {
      _setJournalStepHook(undefined);
      if (flag === undefined) delete process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED; else process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED = flag;
      reloadRuntimeConfig();
    }
    expect(snapshot(dir), 'a failed remove left a pre-image, an intent or no record').toEqual(pre);
  });
});

describe('S4 two-process recovery (design §6.2, Trinity B7)', () => {
  /** Start a writer that pauses after its pre-image, holding the id lock. */
  function pausedWriter(dir: string, goFile: string): { done: Promise<number>; paused: Promise<void>; pid: number } {
    const child = spawn(process.execPath, ['-e', CHILD, bundle, 'update', dir, ID, '0', goFile], { stdio: ['ignore', 'pipe', 'pipe'], env: CAPTURE_ON });
    let out = '';
    const paused = new Promise<void>((resolve, reject) => {
      child.stdout.on('data', d => { out += String(d); if (out.includes('paused')) resolve(); });
      child.once('exit', c => reject(new Error(`writer exited ${c} before pausing`)));
    });
    const done = new Promise<number>(resolve => child.once('exit', c => resolve(c ?? -1)));
    return { done, paused, pid: child.pid as number };
  }

  it('recovery never deletes a live writer\'s pre-image: the intent is skipped, and the writer commits with history', async () => {
    const dir = fresh('update', 'live');
    const go = path.join(work, 'go-live');
    const w = pausedWriter(dir, go);
    await w.paused;
    const preImage = path.join(dir, '.revisions', ID, PRE3);
    expect(fs.existsSync(preImage)).toBe(true);
    // Recovery in THIS process, while the writer holds the lock mid-operation.
    const t0 = Date.now();
    const r = recoverRevisionJournal(dir, { tmpMinAgeMs: 0 });
    expect(Date.now() - t0).toBeLessThan(1_000); // try-acquire: no 3 s wait
    expect(r.skippedHeld).toBe(1);
    expect(r.rolledBack).toBe(0);
    expect(fs.existsSync(preImage)).toBe(true);
    fs.writeFileSync(go, '');
    expect(await w.done).toBe(0);
    const cur = JSON.parse(fs.readFileSync(path.join(dir, `${ID}.json`), 'utf8'));
    expect(cur.contentRevision).toBe(4);
    expect(new JsonRevisionStore(dir).get(ID, 3)?.snapshot.body).toBe('v1 body');
    expect(fs.readdirSync(path.join(dir, '.revisions', '_journal')).filter(n => n.endsWith('.json'))).toEqual([]);
  }, 60_000);

  it('control: the same writer killed at the same point is rolled back (a dead holder\'s lock is broken)', () => {
    const dir = fresh('update', 'dead');
    expect(run('update', dir, 2)).toBe(CRASH_EXIT); // crashed after its pre-image, lock file left behind
    expect(fs.readdirSync(path.join(dir, '.revisions', '_locks')).some(n => n.endsWith('.lock'))).toBe(true);
    const r = recoverRevisionJournal(dir, { tmpMinAgeMs: 0 });
    expect(r).toMatchObject({ skippedHeld: 0, rolledBack: 1 });
    expect(fs.existsSync(path.join(dir, '.revisions', ID, PRE3))).toBe(false);
  });
});

describe('#668 S4 R3 (Morpheus gate): JsonFileStore.load honours the read-only gate, as IndexLoader does', () => {
  const MUT = 'INDEX_SERVER_MUTATION';
  const savedMut = process.env[MUT];
  const restoreMut = (): void => { if (savedMut === undefined) delete process.env[MUT]; else process.env[MUT] = savedMut; reloadRuntimeConfig(); };
  const intentOf = (dir: string): string => path.join(dir, '.revisions', '_journal', 'op-upd.json');
  const preOf = (dir: string): string => path.join(dir, '.revisions', ID, PRE3);

  it('MUTATION disabled + a crashed catalog: the first read leaves the intent and the pre-image in place, and reads the committed-or-old record', () => {
    const dir = fresh('update', 'r3-ro');
    expect(run('update', dir, 2)).toBe(CRASH_EXIT); // intent + pre-image, then crash before commit
    expect(fs.existsSync(intentOf(dir)) && fs.existsSync(preOf(dir)), 'precondition: crash left intent + pre-image').toBe(true);
    const before = snapshot(dir);
    process.env[MUT] = '0'; reloadRuntimeConfig();
    try {
      const loaded = new JsonFileStore(dir).load();
      expect(loaded.entries.find(e => e.id === ID)?.body, 'the read did not see the old (uncommitted-over) record').toBe('v1 body');
    } finally { restoreMut(); }
    expect(fs.existsSync(intentOf(dir)), 'a read-only load consumed the intent').toBe(true);
    expect(fs.existsSync(preOf(dir)), 'a read-only load deleted the pre-image').toBe(true);
    expect(snapshot(dir), 'a read-only load wrote to the catalog').toEqual(before);
  });

  it('control: the same crashed catalog with MUTATION enabled is recovered on its first load (rolled back)', () => {
    const dir = fresh('update', 'r3-rw');
    expect(run('update', dir, 2)).toBe(CRASH_EXIT);
    process.env[MUT] = '1'; reloadRuntimeConfig();
    try { new JsonFileStore(dir).load(); } finally { restoreMut(); }
    expect(fs.existsSync(intentOf(dir)), 'a writing load left the intent').toBe(false);
    expect(fs.existsSync(preOf(dir)), 'a writing load left the uncommitted pre-image').toBe(false);
  });
});
