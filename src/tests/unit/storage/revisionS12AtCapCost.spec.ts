/**
 * Epic #668 S12 R-A(4) and R-A(3a) (Morpheus round 2 on #818,
 * items 1 and 3a): what one capture at the hard cap
 * reads, and the unit of the `revisions:hardCap` counter.
 *
 * The JSON at-cap capture ran +201.5 ms over §3 row 2 (p99 <= today + 5 ms):
 * insert() read and parsed every kept revision to check its opId, and the
 * capture path parsed the whole events.jsonl three times (capAfterCapture,
 * applyPrune, appendEvent). These rows pin the fix by what a capture reads,
 * not by a timing; Tank's re-measure is the timing.
 *
 *  - ruling 1: a JSON capture at 1,000 kept reads two kept revisions at most
 *    (the newest, for prevHash, and the one it prunes): an unreadable middle
 *    revision does not fail it;
 *  - ruling 3: a JSON capture at the cap with 3,000 anchors in its log never
 *    reads events.jsonl whole (no readFileSync of it, no listEvents), and the
 *    anchor and seq it appends are the ones a full read gives;
 *  - newestEvent, the tail read both backends now serve, agrees with
 *    listEvents: chunk boundaries, a line longer than a chunk (JSON), a torn
 *    last line (JSON), a kind filter that walks back past other events, no log;
 *  - ruling 3a: a retention pass counts the revisions it prunes in
 *    `revisions:hardCap`, as capture does, not one per capped id.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore';
import { buildRevisionRecord } from '../../../services/storage/revisionRecord';
import { eventsFile, revisionFile } from '../../../services/storage/revisionPaths';
import { pruneRevisions } from '../../../services/storage/revisionRetention';
import { getCounters } from '../../../services/processCounters';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import type { InstructionEntry } from '../../../models/instruction';
import type { IInstructionStore } from '../../../services/storage/types';
import type { IRevisionStore, RevisionEvent, RevisionRecord, RevisionSummary } from '../../../services/storage/revisionTypes';

const ENV_KEYS = ['INDEX_SERVER_MUTATION', 'INDEX_SERVER_REVISION_HISTORY_ENABLED', 'INDEX_SERVER_REVISION_MAX_PER_ENTRY', 'INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY'];
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
const dirs: string[] = [];
const closers: Array<() => void> = [];

function setEnv(vars: Record<string, string>): void {
  for (const [k, v] of Object.entries(vars)) process.env[k] = v;
  reloadRuntimeConfig();
}

beforeEach(() => { setEnv({ INDEX_SERVER_MUTATION: '1', INDEX_SERVER_REVISION_HISTORY_ENABLED: '1' }); });
afterEach(() => {
  vi.restoreAllMocks();
  for (const c of closers.splice(0)) { try { c(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  reloadRuntimeConfig();
});

const tmpDir = (tag: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `rev668-s12-ra4-${tag}-`)); dirs.push(d); return d; };

function entry(id: string, rev: number, body: string): InstructionEntry {
  const at = new Date().toISOString();
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: at, updatedAt: at,
    version: '1.0.0', contentRevision: rev } as InstructionEntry;
}

/** Revisions `from..to` of `id`, chained the way capture builds them, captured now (inside every window). */
function chain(id: string, from: number, to: number): RevisionRecord[] {
  const out: RevisionRecord[] = [];
  let latest: RevisionSummary | null = null;
  for (let rev = from; rev <= to; rev++) {
    const rec = buildRevisionRecord(entry(id, rev, `body ${id} ${rev}`), { opId: `op-${id}-${rev}`, mutationType: 'patch' }, latest, new Date().toISOString());
    const { snapshot: _s, ...summary } = rec;
    latest = summary;
    out.push(rec);
  }
  return out;
}

/** A JSON id at the cap: revisions `from..from+999` on disk, the current record at the next revision. */
function jsonAtCap(dir: string, id: string, from: number): JsonFileStore {
  const store = new JsonFileStore(dir);
  for (const r of chain(id, from, from + 999)) {
    const file = revisionFile(dir, r.id, r.revision); // the store's own format at its own path: 1,000 inserts are slower
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(r));
  }
  store.write(entry(id, from + 1000, `current ${id}`), { preserveRevision: true });
  return store;
}

/** One captured edit of `id` through the store's public write. */
function captureEdit(store: IInstructionStore, id: string, opId: string): void {
  const cur = store.get(id)!;
  store.write({ ...cur, body: `${cur.body} +` }, { expectedRevision: cur.contentRevision, capture: { opId, mutationType: 'patch' } });
}

const anchor = (id: string, through: number): Omit<RevisionEvent, 'seq'> => ({
  id, ts: new Date().toISOString(), kind: 'pruned', revision: through, opId: `prune-a-${through}`, actor: null,
  detail: { through, lastPrunedHash: 'h'.repeat(64) },
});
const other = (id: string, n: number, pad = 0): Omit<RevisionEvent, 'seq'> => ({
  id, ts: new Date().toISOString(), kind: 'restored', revision: n, opId: `ev-${n}`, actor: null,
  detail: pad ? { pad: 'x'.repeat(pad) } : null,
});

describe('S12 R-A(4) ruling 1: a JSON capture at the cap does not read the kept revisions', () => {
  it('1,000 kept, one unreadable middle revision: the capture lands, prunes the oldest, and reads at most two kept revisions', () => {
    const dir = tmpDir('r1');
    const store = jsonAtCap(dir, 'hot', 1);
    fs.writeFileSync(revisionFile(dir, 'hot', 500), '{ torn'); // any read of it throws
    const get = vi.spyOn(JsonRevisionStore.prototype, 'get');

    captureEdit(store, 'hot', 's12-ra4-r1');

    const read = get.mock.calls.map(c => c[1] as number);
    expect(read, `get() calls: ${read.length}`).toEqual(expect.arrayContaining([1000, 1]));
    expect(read.length).toBeLessThanOrEqual(2);
    get.mockRestore();
    const history = new JsonRevisionStore(dir);
    expect(history.revisionNumbers('hot')).toHaveLength(1000);
    expect(history.revisionNumbers('hot')[0]).toBe(2);
    expect(history.get('hot', 1001)?.opId).toBe('s12-ra4-r1');
  });
});

describe('S12 R-A(4) ruling 3: a JSON capture at the cap reads the tail of events.jsonl, not the whole log', () => {
  it('3,000 anchors already logged: no readFileSync of events.jsonl and no listEvents, and the appended anchor is what a full read gives', () => {
    const dir = tmpDir('r3');
    const store = jsonAtCap(dir, 'hot', 3001); // kept 3001..4000: the steady state after 4,000 lifetime edits
    const file = eventsFile(dir, 'hot');
    fs.writeFileSync(file, Array.from({ length: 3000 }, (_, i) => JSON.stringify({ ...anchor('hot', i + 1), seq: i + 1 })).join('\n') + '\n');
    const listEvents = vi.spyOn(JsonRevisionStore.prototype, 'listEvents');
    const readFileSync = vi.spyOn(fs, 'readFileSync');

    captureEdit(store, 'hot', 's12-ra4-r3');

    const wholeReads = readFileSync.mock.calls.filter(c => path.resolve(String(c[0])) === path.resolve(file));
    expect(wholeReads, 'events.jsonl read whole during the capture').toHaveLength(0);
    expect(listEvents, 'listEvents during the capture').not.toHaveBeenCalled();
    vi.restoreAllMocks();
    const events = new JsonRevisionStore(dir).listEvents('hot');
    expect(events).toHaveLength(3001);
    expect(events.map(e => e.seq)).toEqual(Array.from({ length: 3001 }, (_, i) => i + 1));
    expect(events[3000]).toMatchObject({ kind: 'pruned', seq: 3001, revision: 3001, detail: { through: 3001 } });
    expect(new JsonRevisionStore(dir).revisionNumbers('hot')[0]).toBe(3002);
  });
});

type Opened = { history: IRevisionStore; raw?: string };
const BACKENDS: Array<{ name: string; open: () => Opened }> = [
  { name: 'sqlite', open: () => { const s = new SqliteStore(path.join(tmpDir('sql'), 'index.db')); closers.push(() => s.close()); return { history: s.revisions() }; } },
  { name: 'json', open: () => { const d = tmpDir('json'); return { history: new JsonRevisionStore(d), raw: d }; } },
];

describe.each(BACKENDS)('S12 R-A(4) newestEvent agrees with listEvents ($name)', ({ name, open }) => {
  const agree = (h: IRevisionStore, id: string): void => {
    const all = h.listEvents(id);
    expect(h.newestEvent(id)).toEqual(all.length ? all[all.length - 1] : null);
    const pruned = all.filter(e => e.kind === 'pruned');
    expect(h.newestEvent(id, 'pruned')).toEqual(pruned.length ? pruned[pruned.length - 1] : null);
    expect(h.newestEvent(id, 'removed')).toBeNull();
  };

  it('no log: null', () => {
    const { history } = open();
    expect(history.newestEvent('none')).toBeNull();
    expect(history.newestEvent('none', 'pruned')).toBeNull();
  });

  it('across many chunks: the kind filter walks back past 120 newer events of another kind', () => {
    const { history } = open();
    for (let i = 1; i <= 50; i++) history.appendEvent(anchor('x', i));
    for (let i = 1; i <= 120; i++) history.appendEvent(other('x', i, 2000)); // ~250 kB of log after the newest anchor on JSON
    expect(history.newestEvent('x', 'pruned')?.detail?.through).toBe(50);
    expect(history.newestEvent('x')?.seq).toBe(170);
    agree(history, 'x');
  });

  if (name === 'json') {
    it('a line longer than a chunk, at the start of the log and as the newest anchor', () => {
      const { history } = open();
      const big = { ...anchor('x', 1), detail: { through: 1, lastPrunedHash: 'h'.repeat(64), pad: 'p'.repeat(200_000) } };
      history.appendEvent(big);
      expect(history.newestEvent('x', 'pruned')).toMatchObject({ seq: 1, detail: { through: 1 } });
      history.appendEvent(other('x', 2, 70_000));
      history.appendEvent({ ...big, detail: { ...big.detail, through: 3 } });
      for (let i = 4; i <= 6; i++) history.appendEvent(other('x', i, 90_000));
      expect(history.newestEvent('x', 'pruned')).toMatchObject({ seq: 3, detail: { through: 3 } });
      agree(history, 'x');
    });

    it('a torn last line is skipped, and the next append numbers past the last whole event', () => {
      const { history, raw } = open();
      history.appendEvent(anchor('x', 1));
      history.appendEvent(other('x', 2));
      fs.appendFileSync(eventsFile(raw!, 'x'), '{"id":"x","seq":3,"kind":"prun');
      expect(history.newestEvent('x')?.seq).toBe(2);
      expect(history.newestEvent('x', 'pruned')?.seq).toBe(1);
      expect(history.appendEvent(anchor('x', 3)).seq).toBe(3);
      agree(history, 'x');
    });
  }
});

describe.each(BACKENDS)('S12 R-A(3a): a retention pass counts pruned revisions in revisions:hardCap ($name)', ({ name }) => {
  it('8 kept, cap 5, one real pass: the counter adds 3, not 1', () => {
    setEnv({ INDEX_SERVER_REVISION_MAX_PER_ENTRY: '2', INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY: '5' });
    let store: IInstructionStore;
    let history: IRevisionStore;
    if (name === 'sqlite') {
      const s = new SqliteStore(path.join(tmpDir('pass-sql'), 'index.db')); closers.push(() => s.close());
      store = s; history = s.revisions();
    } else {
      const d = tmpDir('pass-json');
      store = new JsonFileStore(d); history = new JsonRevisionStore(d);
    }
    store.write(entry('p', 9, 'current p'), { preserveRevision: true });
    for (const r of chain('p', 1, 8)) history.insert(r);
    const before = getCounters()['revisions:hardCap'] ?? 0;

    const report = pruneRevisions(store, { dryRun: false });

    expect(report.hardCapped).toEqual(['p']);
    expect(history.revisionNumbers('p')).toEqual([4, 5, 6, 7, 8]);
    expect((getCounters()['revisions:hardCap'] ?? 0) - before).toBe(3);
  });
});
