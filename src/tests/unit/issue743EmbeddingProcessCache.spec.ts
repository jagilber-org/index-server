/**
 * Issue #743: under INDEX_SERVER_MUTATION=0 every semantic search re-embedded
 * the whole catalog. getInstructionEmbeddings kept no in-process copy of the
 * vectors it computed and relied on store.save() for reuse, which a read-only
 * runtime skips (#705). Measured on main before the fix: 150 embed calls over
 * 3 searches of 50 entries, against 50 under MUTATION=1.
 *
 * Rows:
 *  (a)  MUTATION=0: N searches run one embed pass. a1 is the issue's own
 *       repro; a2 drives the production seam (getEmbeddingStore() resolving a
 *       read-only sqlite store, and the real embedText through the extractor
 *       test seam); a3 shows an unchanged store is not re-read per search.
 *  (b)  Process B serves vectors process A wrote, without a restart (#750
 *       section 5.2). A is a child process writing through dist/, B is this
 *       process holding the same store open under MUTATION=0. Run for the
 *       sqlite (embedding_generation row) and json (file stat) stores.
 *
 * Falsification (recorded in the PR): drop the in-process cache and every (a)
 * row goes red; drop the generation check (never re-load once cached) and
 * every (b) row goes red, with B embedding A's changed entries itself.
 *
 * (b) needs a fresh `npm run build`: process A runs dist/.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import * as svc from '../../services/embeddingService';
import { resetEmbeddingStore } from '../../services/storage/factory';
import { JsonEmbeddingStore } from '../../services/storage/jsonEmbeddingStore';
import { SqliteEmbeddingStore } from '../../services/storage/sqliteEmbeddingStore';
import type { IEmbeddingStore } from '../../services/storage/types';
import type { InstructionEntry } from '../../models/instruction';
import { hasSqliteVec } from './storage/sqliteVecAvailable';

const ROOT = path.join(process.cwd(), 'tmp', `issue743-${process.pid}-${Date.now()}`);
const DIST = path.join(__dirname, '../../../dist/services');
const DIMS = 384;
const ENV_KEYS = [
  'INDEX_SERVER_MUTATION', 'INDEX_SERVER_STATE_ROOT', 'INDEX_SERVER_LOG_FILE',
  'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_VEC_PATH', 'INDEX_SERVER_SQLITE_VEC_ENABLED',
];
const saved: Record<string, string | undefined> = {};
const itVec = hasSqliteVec ? it : it.skip; // SKIP_OK: environment-gated: sqlite-vec native module required

type Kind = 'sqlite' | 'json';
interface Spec { id: string; title: string; semanticSummary: string }

function entries(specs: Spec[]): InstructionEntry[] {
  return specs.map(s => ({ ...s, body: `body ${s.id}` } as InstructionEntry));
}
const catalog = (n: number): Spec[] => Array.from({ length: n }, (_, i) => ({ id: `e${i}`, title: `t${i}`, semanticSummary: `s${i}` }));

function setEnv(values: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  reloadRuntimeConfig();
}

/** A counting stand-in for embedText that returns `fill` in every component. */
function counter(fill: number) {
  const c = { calls: 0, fn: async () => { c.calls++; return new Float32Array(DIMS).fill(fill); } };
  return c;
}

/** Wrap store.load() with a counter, leaving everything else (generation, save) intact. */
function countLoads(store: IEmbeddingStore): { loads: number } {
  const c = { loads: 0 };
  const load = store.load.bind(store);
  store.load = () => { c.loads++; return load(); };
  return c;
}

const embed = (list: InstructionEntry[], store: IEmbeddingStore, fn: svc.EmbedFn, p: string) =>
  svc.getInstructionEmbeddings(list, 'h', p, 'm', 'c', 'cpu', true, fn, store);

/**
 * Process A: a separate node process, MUTATION=1, that embeds `specs` into the
 * store at `p` and saves. Texts containing "v2" embed to 0.5, all others 0.25.
 * Returns the generation A's store reports after its save.
 */
function processA(kind: Kind, p: string, specs: Spec[], dir: string): string {
  const storeModule = kind === 'sqlite' ? 'storage/sqliteEmbeddingStore.js' : 'storage/jsonEmbeddingStore.js';
  const storeClass = kind === 'sqlite' ? 'SqliteEmbeddingStore' : 'JsonEmbeddingStore';
  const script = `
    const svc = require(${JSON.stringify(path.join(DIST, 'embeddingService.js'))});
    const Store = require(${JSON.stringify(path.join(DIST, storeModule))}).${storeClass};
    const store = new Store(${JSON.stringify(p)});
    const list = JSON.parse(process.argv[1]).map(s => ({ ...s, body: 'body ' + s.id }));
    const fake = async (text) => new Float32Array(${DIMS}).fill(text.includes('v2') ? 0.5 : 0.25);
    svc.getInstructionEmbeddings(list, 'h', ${JSON.stringify(p)}, 'm', 'c', 'cpu', true, fake, store).then(() => {
      const gen = typeof store.generation === 'function' ? store.generation() : null;
      store.close();
      process.stdout.write(JSON.stringify({ gen }));
    }, (err) => { console.error(err); process.exit(2); });
  `;
  expect(fs.existsSync(path.join(DIST, 'embeddingService.js')), 'process A runs dist/: run `npm run build` first').toBe(true);
  const r = spawnSync(process.execPath, ['-e', script, JSON.stringify(specs)], {
    encoding: 'utf8',
    env: {
      ...process.env,
      INDEX_SERVER_MUTATION: '1',
      INDEX_SERVER_STATE_ROOT: path.join(dir, 'state-a'),
      INDEX_SERVER_LOG_FILE: path.join(dir, 'a.log'),
    },
  });
  expect(r.status, `process A failed: ${r.stderr}`).toBe(0);
  const out = JSON.parse(r.stdout) as { gen: string | null };
  return String(out.gen);
}

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  fs.mkdirSync(ROOT, { recursive: true });
});

afterAll(() => {
  setEnv(saved);
  resetEmbeddingStore();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

let dir: string;
let n = 0;
beforeEach(() => {
  dir = path.join(ROOT, `case-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  setEnv({ INDEX_SERVER_STATE_ROOT: path.join(dir, 'state'), INDEX_SERVER_LOG_FILE: path.join(dir, 'b.log') });
});
afterEach(() => {
  svc.__setEmbeddingExtractorForTests(null);
  resetEmbeddingStore();
  setEnv({ INDEX_SERVER_MUTATION: undefined, INDEX_SERVER_STORAGE_BACKEND: undefined, INDEX_SERVER_SQLITE_VEC_PATH: undefined, INDEX_SERVER_SQLITE_VEC_ENABLED: undefined });
});

describe('#743 (a) MUTATION=0: N searches run one embed pass', () => {
  it('a1: the issue repro, a JSON store on an empty path, 3 searches of 50 entries embed 50 texts', async () => {
    setEnv({ INDEX_SERVER_MUTATION: '0' });
    const p = path.join(dir, 'embeddings.json');
    const store = new JsonEmbeddingStore(p);
    const list = entries(catalog(50));
    const c = counter(0.05);
    for (let i = 0; i < 3; i++) {
      const vecs = await embed(list, store, c.fn, p);
      expect(Object.keys(vecs), `search ${i + 1} returns a vector per entry`).toHaveLength(50);
    }
    expect(c.calls, 'one embed pass for 3 searches (main: 150)').toBe(50);
    expect(fs.existsSync(p), 'MUTATION=0 still writes no embeddings.json (#705)').toBe(false);
  });

  itVec('a2: the production seam, getEmbeddingStore() read-only sqlite + embedText, 3 searches embed 50 texts', () => {
    const db = path.join(dir, 'embeddings.db');
    new SqliteEmbeddingStore(db).close(); // the tables exist, no vectors yet
    // A child on dist/: the production build is the seam under test.
    const script = `
      const svc = require(${JSON.stringify(path.join(DIST, 'embeddingService.js'))});
      const { getEmbeddingStore } = require(${JSON.stringify(path.join(DIST, 'storage/factory.js'))});
      let calls = 0;
      svc.__setEmbeddingExtractorForTests(async () => { calls++; return { data: new Float32Array(${DIMS}).fill(0.05) }; });
      const list = Array.from({ length: 50 }, (_, i) => ({ id: 'e' + i, title: 't' + i, semanticSummary: 's' + i, body: 'b' }));
      const classes = [];
      (async () => {
        for (let i = 0; i < 3; i++) {
          const store = getEmbeddingStore();
          classes.push(store.constructor.name);
          await svc.getInstructionEmbeddings(list, 'h', ${JSON.stringify(db)}, 'm', 'c', 'cpu', true, undefined, store);
        }
        process.stdout.write(JSON.stringify({ calls, classes }));
      })().catch((err) => { console.error(err); process.exit(2); });
    `;
    expect(fs.existsSync(path.join(DIST, 'storage/factory.js')), 'the seam runs dist/: run `npm run build` first').toBe(true);
    const r = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        INDEX_SERVER_MUTATION: '0', INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_VEC_PATH: db,
        INDEX_SERVER_STATE_ROOT: path.join(dir, 'state-seam'), INDEX_SERVER_LOG_FILE: path.join(dir, 'seam.log'),
      },
    });
    expect(r.status, `seam process failed: ${r.stderr}`).toBe(0);
    const out = JSON.parse(r.stdout) as { calls: number; classes: string[] };
    expect(out.classes, 'fixture: the read-only sqlite store was resolved, not the JSON fallback').toEqual(Array(3).fill('SqliteEmbeddingStore'));
    expect(out.calls, 'one embed pass for 3 searches through the default embedText (main: 150)').toBe(50);
  });

  itVec('a3: a store whose generation has not moved is read once, not once per search', async () => {
    const db = path.join(dir, 'embeddings.db');
    processA('sqlite', db, catalog(20), dir);
    setEnv({ INDEX_SERVER_MUTATION: '0' });
    const store = new SqliteEmbeddingStore(db, DIMS, { readOnly: true });
    try {
      const loads = countLoads(store);
      const c = counter(0.75);
      for (let i = 0; i < 3; i++) await embed(entries(catalog(20)), store, c.fn, db);
      expect(c.calls, "fixture: every vector came from A's store").toBe(0);
      expect(loads.loads, 'store.load() once for 3 searches (main: 3)').toBe(1);
    } finally {
      store.close();
    }
  });
});

describe('#743 (b) process B serves A\'s newly written vector without a restart', () => {
  for (const kind of ['sqlite', 'json'] as const) {
    const run = kind === 'sqlite' ? itVec : it;
    run(`b (${kind}): B picks up A's write on its next search`, async () => {
      const p = path.join(dir, kind === 'sqlite' ? 'embeddings.db' : 'embeddings.json');
      const v1 = catalog(5);
      const gen1 = processA(kind, p, v1, dir);

      setEnv({ INDEX_SERVER_MUTATION: '0' });
      const store: IEmbeddingStore = kind === 'sqlite'
        ? new SqliteEmbeddingStore(p, DIMS, { readOnly: true })
        : new JsonEmbeddingStore(p);
      try {
        const b = counter(0.75); // B's own embeds are 0.75, so a vector B computed is never mistaken for A's
        const first = await embed(entries(v1), store, b.fn, p);
        expect(b.calls, "fixture: B served A's first write").toBe(0);
        expect(first.e0[0]).toBeCloseTo(0.25);
        expect(svc.embeddingCacheStats(store)?.lastSeenGeneration, 'B recorded the generation it absorbed').toBe(gen1);

        // A changes e0's summary and adds e5, then commits. B is not restarted.
        const v2: Spec[] = [{ ...v1[0], semanticSummary: 's0 v2' }, ...v1.slice(1), { id: 'e5', title: 't5', semanticSummary: 's5 v2' }];
        const gen2 = processA(kind, p, v2, dir);
        expect(gen2, "fixture: A's write moved the generation").not.toBe(gen1);

        const second = await embed(entries(v2), store, b.fn, p);
        expect(b.calls, "B embedded nothing itself: it served A's vectors").toBe(0);
        expect(second.e0[0], "e0 is A's new vector, not the one B cached").toBeCloseTo(0.5);
        expect(second.e5[0], "e5, which B never saw, is A's vector").toBeCloseTo(0.5);
        expect(second.e1[0], 'an unchanged entry keeps its vector').toBeCloseTo(0.25);
        expect(svc.embeddingCacheStats(store)?.lastSeenGeneration, "B's last seen generation is A's").toBe(gen2);
      } finally {
        store.close();
      }
    });
  }

  // Morpheus gate on #853: load() reads `embeddings`, then `embedding_meta`. A
  // commit between the two would pair the old vector with the new text key,
  // and the cache would keep that pair, since an equal key is never re-absorbed.
  itVec('b (sqlite, torn load): a commit landing mid-load never pairs an old vector with a new text key', async () => {
    const p = path.join(dir, 'embeddings.db');
    const v1 = catalog(5);
    processA('sqlite', p, v1, dir);

    setEnv({ INDEX_SERVER_MUTATION: '0' });
    const store = new SqliteEmbeddingStore(p, DIMS, { readOnly: true });
    try {
      const b = counter(0.75);
      await embed(entries(v1), store, b.fn, p);
      expect(b.calls, "fixture: B served A's first write").toBe(0);

      // A writes e0 = "s0 v2" (0.5). B's next load starts on that write, and A
      // commits e0 = "s0 v3" (0.25) after B has read the vectors and before it
      // reads the text keys. B's own catalog already holds the v3 text.
      const v2: Spec[] = [{ ...v1[0], semanticSummary: 's0 v2' }, ...v1.slice(1)];
      const v3: Spec[] = [{ ...v1[0], semanticSummary: 's0 v3' }, ...v1.slice(1)];
      processA('sqlite', p, v2, dir);
      const db = (store as unknown as { db: { prepare: (sql: string) => unknown } }).db;
      const prepare = db.prepare.bind(db);
      let armed = true;
      db.prepare = (sql: string) => {
        if (armed && sql.includes('FROM embedding_meta')) { armed = false; processA('sqlite', p, v3, dir); }
        return prepare(sql);
      };

      const second = await embed(entries(v3), store, b.fn, p);
      expect(armed, 'fixture: A committed v3 in the middle of B\'s load').toBe(false);
      expect(second.e0[0], "e0 is never v2's vector (0.5) under v3's text").not.toBeCloseTo(0.5);
      const third = await embed(entries(v3), store, b.fn, p);
      expect(third.e0[0], "after the next load e0 is still never v2's vector").not.toBeCloseTo(0.5);
      expect(second.e1[0], 'an unchanged entry keeps its vector').toBeCloseTo(0.25);
    } finally {
      store.close();
    }
  });
});

describe('#743 (c) the JSON change token is a hint; the text key is the guarantee (Morpheus ruling on #853)', () => {
  it('c1: a missed generation change costs a re-embed of the new text, never a stale vector', async () => {
    const p = path.join(dir, 'embeddings.json');
    const v1 = catalog(5);
    processA('json', p, v1, dir);

    setEnv({ INDEX_SERVER_MUTATION: '0' });
    const store = new JsonEmbeddingStore(p);
    store.generation = () => 'pinned'; // the token never moves: every later write by A is missed
    // B embeds text containing "v2" as 0.9 and anything else as 0.75, so its vectors differ from A's 0.25/0.5.
    let bCalls = 0;
    const bFn: svc.EmbedFn = async (text) => { bCalls++; return new Float32Array(DIMS).fill(text.includes('v2') ? 0.9 : 0.75); };
    const first = await embed(entries(v1), store, bFn, p);
    expect(bCalls, "fixture: B served A's first write").toBe(0);
    expect(first.e0[0]).toBeCloseTo(0.25);

    const v2: Spec[] = [{ ...v1[0], semanticSummary: 's0 v2' }, ...v1.slice(1)];
    processA('json', p, v2, dir);
    const second = await embed(entries(v2), store, bFn, p);
    expect(second.e0[0], "e0 is B's embed of e0's new text, not the vector B cached for the old text").toBeCloseTo(0.9);
    expect(bCalls, 'B re-embedded exactly the changed entry').toBe(1);
    expect(second.e1[0], 'an unchanged entry keeps its cached vector').toBeCloseTo(0.25);
  });

  it("c2: a missing file reads 'absent', and every save moves the token, even one that keeps the size (#853)", () => {
    const p = path.join(dir, 'embeddings.json');
    const store = new JsonEmbeddingStore(p);
    expect(store.generation(), 'no file').toBe('absent');
    const save = (n: number) => store.save({
      indexHash: 'h', modelName: 'm', derivationVersion: svc.DERIVATION_VERSION,
      entryHashes: Object.fromEntries(Array.from({ length: n }, (_, i) => [`e${i}`, `k${i}`])),
      embeddings: Object.fromEntries(Array.from({ length: n }, (_, i) => [`e${i}`, [0.1, 0.2]])),
    });
    save(1);
    const one = store.generation();
    expect(one, 'a saved file has a token').not.toBe('absent');
    save(2);
    const two = store.generation();
    expect(fs.statSync(p).size, 'fixture: the second save changed the size').not.toBe(Number(one.split(':')[1]));
    expect(two, 'a size-changing save moves the token').not.toBe(one);
    // save() publishes by rename (#853), so the inode moves even when nothing else does.
    // This row does not guard the rename: it stays green under the in-place
    // writeFileSync mutant on NTFS, where mtime has 100 ns resolution and moves
    // the token anyway. r2 in jsonEmbeddingAtomicSave.spec.ts compares inodes
    // and is the deterministic check.
    save(2);
    const three = store.generation();
    expect(three.split(':')[1], 'fixture: the third save kept the size').toBe(two.split(':')[1]);
    expect(three, 'a same-size save moves the token').not.toBe(two);
    fs.rmSync(p);
    expect(store.generation(), 'deleted again').toBe('absent');
  });
});
