/**
 * Issue #676 slice S3 (design #750 section 7.1-7.3): body-chunk tables in
 * embeddings.db and the SqliteEmbeddingStore chunk API.
 *
 * Rows:
 *  M   forward migration: a writable open of a schema-1 DB (no chunk tables)
 *      adds the tables and stamps embedding_schema_version, leaving every
 *      summary row and metadata value byte-equal.
 *  RT  chunk write/read round trip, packed, across a reopen.
 *  A   replaceChunksForEntry is atomic: a failure mid-write leaves the old set
 *      and the old generation; a reader probing at every statement of the
 *      write sees the old set with the old generation or the new set with the
 *      new one, never a mix.
 *  P   prune by entry, in transactions of at most 100 deleted rows.
 *  G   the generation moves on every chunk write that changed a row, and not
 *      on a no-op; a summary save() leaves chunk rows alone; a change of any
 *      stamp field (geometry, derivation, model) discards every chunk row.
 *  RO  a read-only process (INDEX_SERVER_MUTATION=0, through the factory) reads
 *      chunks and never writes: no DDL, no stamp, every write refused.
 *  T   torn read: a writer committing in the middle of loadChunks() never
 *      yields a mixed chunk set.
 *
 * Falsifying mutants (each turns a row red; evidence in the PR):
 *  bind chunk_ix as a Number (RT), bump the generation outside the
 *  transaction (A), save() clears the chunk tables (G), DDL or stamp under
 *  readOnly (RO), loadChunks outside a transaction (T), one prune transaction
 *  for every entry (P), a no-op write bumps (G).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { DatabaseSync } from 'node:sqlite';
import { hasSqliteVec } from './sqliteVecAvailable';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { SqliteEmbeddingStore } from '../../../services/storage/sqliteEmbeddingStore';
import type { EmbeddingChunkRow, EmbeddingChunkSnapshot, EmbeddingChunkStamp, IEmbeddingStore } from '../../../services/storage/types';
import { CHUNK_DERIVATION_VERSION, chunkGeometryKey } from '../../../services/embeddingChunker';
import { DEFAULT_CHUNK_GEOMETRY } from '../../../config/featureConfig';

const DIMS = 384; // the factory opens with the default dims
const DIST = path.join(__dirname, '../../../../dist');
const ROOT =path.join(process.cwd(), 'tmp', `issue676-s3-${process.pid}-${Date.now()}`);
/** The S2 default stamp, from S2's own exports: no restated '1' or geometry literal (S2 gate condition 3). */
const STAMP: EmbeddingChunkStamp = {
  geometry: chunkGeometryKey(DEFAULT_CHUNK_GEOMETRY),
  derivation: String(CHUNK_DERIVATION_VERSION),
  model: 'model-a',
};
const ENV_KEYS = ['INDEX_SERVER_MUTATION', 'INDEX_SERVER_STATE_ROOT', 'INDEX_SERVER_LOG_FILE'];
const saved: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  reloadRuntimeConfig();
}

type Db = DatabaseSync & { loadExtension(p: string): void };
function loadVec(db: DatabaseSync): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getLoadablePath } = require('sqlite-vec') as { getLoadablePath: () => string };
  (db as Db).loadExtension(getLoadablePath());
}

/**
 * A schema-1 embeddings.db exactly as main writes it before S3: the DDL of
 * SqliteEmbeddingStore.initSchema/EMBEDDING_META_DDL at 9cc0ce50
 * (sqliteEmbeddingStore.ts:29-35, :146-157), with three summary rows.
 */
function writeSchema1Db(p: string): void {
  const db = new DatabaseSync(p, { allowExtension: true } as Record<string, unknown>);
  try {
    loadVec(db);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT)');
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS embeddings USING vec0(instruction_id TEXT PRIMARY KEY, embedding float[${DIMS}])`);
    db.exec(`CREATE TABLE IF NOT EXISTS embedding_meta (
      instruction_id TEXT PRIMARY KEY, model_name TEXT NOT NULL, source_hash TEXT NOT NULL,
      index_hash TEXT NOT NULL, computed_at TEXT NOT NULL)`);
    const meta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
    for (const [k, v] of [['embedding_index_hash', 'ih'], ['embedding_model_name', 'm'], ['embedding_derivation_version', '2'], ['embedding_generation', '7'], ['schema_version', '3']]) meta.run(k, v);
    const vecIns = db.prepare('INSERT INTO embeddings (instruction_id, embedding) VALUES (?, ?)');
    const metaIns = db.prepare('INSERT INTO embedding_meta VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < 3; i++) {
      const v = new Float32Array(DIMS).map((_, j) => Math.fround(Math.sin(i * 1000 + j)));
      vecIns.run(`s${i}`, Buffer.from(v.buffer));
      metaIns.run(`s${i}`, 'm', `key-s${i}`, 'ih', '2026-11-21T00:00:00.000Z');
    }
  } finally {
    db.close();
  }
}

/** Every summary-side row, vectors as hex, read through a separate read-only connection. */
function dumpSummary(p: string): { metadata: Array<{ key: string; value: string }>; embeddings: string[]; meta: unknown[]; tables: string[] } {
  const db = new DatabaseSync(p, { allowExtension: true, readOnly: true } as Record<string, unknown>);
  try {
    loadVec(db);
    const metadata = db.prepare('SELECT key, value FROM metadata ORDER BY key').all() as Array<{ key: string; value: string }>;
    const embeddings = (db.prepare('SELECT instruction_id, embedding FROM embeddings ORDER BY instruction_id').all() as Array<{ instruction_id: string; embedding: Uint8Array }>)
      .map(r => `${r.instruction_id}:${Buffer.from(r.embedding).toString('hex')}`);
    const meta = db.prepare('SELECT * FROM embedding_meta ORDER BY instruction_id').all();
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name);
    return { metadata, embeddings, meta, tables };
  } finally {
    db.close();
  }
}

const sha = (p: string): string => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/** Chunk set: key `${tag}${ix}` and every component `base + ix/1024` (exact in float32). */
const BASE: Record<string, number> = { A: 0.25, B: 0.5, C: 0.125 };
function chunkSet(id: string, tag: string, n: number): EmbeddingChunkRow[] {
  return Array.from({ length: n }, (_, ix) => ({
    instructionId: id, chunkIx: ix, textKey: `${tag}${ix}`,
    tokenStart: ix * 222, tokenEnd: ix * 222 + 254,
    vector: new Float32Array(DIMS).fill(BASE[tag] + ix / 1024),
  }));
}

/** The chunk sets per entry in a snapshot, as `tag` strings, after checking every row's vector matches its key. */
function setsOf(snap: EmbeddingChunkSnapshot): Record<string, string> {
  expect(snap.vectors.length, 'one packed vector per row').toBe(snap.rows.length * snap.dims);
  const out: Record<string, string> = {};
  snap.rows.forEach((r, i) => {
    const tag = r.textKey[0];
    const v = snap.vectors.subarray(i * snap.dims, (i + 1) * snap.dims);
    expect(v[0], `${r.instructionId}#${r.chunkIx} key ${r.textKey} carries its own vector`).toBe(BASE[tag] + r.chunkIx / 1024);
    expect(v[DIMS - 1]).toBe(BASE[tag] + r.chunkIx / 1024);
    out[r.instructionId] = (out[r.instructionId] ?? '') + r.textKey;
  });
  return out;
}

/**
 * Call `onStatement` before every statement the store's connection executes:
 * each exec, and each run/get/all/iterate of a prepared statement, so the
 * probe does not depend on how the store caches its statements.
 */
function probeStatements(store: IEmbeddingStore, onStatement: (sql: string) => void): () => void {
  const db = (store as unknown as { db: Record<string, unknown> & DatabaseSync }).db;
  const prepare = db.prepare.bind(db);
  const exec = db.exec.bind(db);
  const EXECUTES = new Set(['run', 'get', 'all', 'iterate']);
  db.prepare = ((sql: string) => new Proxy(prepare(sql), {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== 'function') return v;
      if (!EXECUTES.has(String(prop))) return v.bind(target);
      return (...args: unknown[]) => { onStatement(sql); return (v as (...a: unknown[]) => unknown).apply(target, args); };
    },
  })) as DatabaseSync['prepare'];
  db.exec = ((sql: string) => { onStatement(sql); return exec(sql); }) as DatabaseSync['exec'];
  return () => { delete (db as Record<string, unknown>).prepare; delete (db as Record<string, unknown>).exec; };
}

const gen = (s: IEmbeddingStore): number => Number(s.generation!());

interface ReadOnlyReport {
  cls: string;
  available: boolean | null;
  summaries: number;
  snap: (Omit<EmbeddingChunkSnapshot, 'vectors'> & { vectors: number[] }) | null;
  writes: string[];
}

/**
 * A separate node process with INDEX_SERVER_MUTATION=0 that resolves the store
 * through the production factory (dist/), reads, then tries each chunk write.
 * Needs a fresh `npm run build`.
 */
function readOnlyProcess(p: string): ReadOnlyReport {
  const factory = path.join(DIST, 'services', 'storage', 'factory.js');
  expect(fs.existsSync(factory), 'the read-only process runs dist/: run `npm run build` first').toBe(true);
  const script = `
    const { getEmbeddingStore } = require(${JSON.stringify(factory)});
    const s = getEmbeddingStore();
    const out = { cls: s.constructor.name, available: s.chunksAvailable ? s.chunksAvailable() : null, summaries: 0, snap: null, writes: [] };
    out.summaries = Object.keys((s.load() || { embeddings: {} }).embeddings).length;
    const snap = s.loadChunks ? s.loadChunks() : null;
    if (snap) out.snap = { ...snap, vectors: Array.from(snap.vectors) };
    const row = { instructionId: 'x', chunkIx: 0, textKey: 'B0', tokenStart: 0, tokenEnd: 254, vector: new Array(${DIMS}).fill(0.5) };
    for (const op of [() => s.replaceChunksForEntry('x', [row]), () => s.deleteChunksForEntries(['x']), () => s.setChunkStamp(${JSON.stringify(STAMP)})]) {
      try { op(); out.writes.push('WROTE'); } catch (e) { out.writes.push(e.message); }
    }
    s.close();
    process.stdout.write(JSON.stringify(out));
  `;
  const r = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      INDEX_SERVER_MUTATION: '0', INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_VEC_PATH: p,
      INDEX_SERVER_STATE_ROOT: path.join(dir, 'state-ro'), INDEX_SERVER_LOG_FILE: path.join(dir, 'ro.log'),
    },
  });
  expect(r.status, `read-only process failed: ${r.stderr}`).toBe(0);
  return JSON.parse(r.stdout) as ReadOnlyReport;
}

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  fs.mkdirSync(ROOT, { recursive: true });
});
afterAll(() => {
  setEnv(saved);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

let dir: string;
let n = 0;
const open: IEmbeddingStore[] = [];
function store(p: string, readOnly = false): SqliteEmbeddingStore {
  const s = new SqliteEmbeddingStore(p, DIMS, { readOnly });
  open.push(s);
  return s;
}
beforeEach(() => {
  dir = path.join(ROOT, `case-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  setEnv({ INDEX_SERVER_STATE_ROOT: path.join(dir, 'state'), INDEX_SERVER_LOG_FILE: path.join(dir, 'log.txt'), INDEX_SERVER_MUTATION: undefined });
});
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

describe.skipIf(!hasSqliteVec)('#676 S3: SqliteEmbeddingStore body chunks', () => { // SKIP_OK: environment-gated: requires sqlite-vec native module
  it('M: a writable open migrates a schema-1 DB forward, DDL and stamp only; summary rows byte-equal', () => {
    const p = path.join(dir, 'embeddings.db');
    writeSchema1Db(p);
    const before = dumpSummary(p);
    expect(before.tables, 'fixture: schema 1 has no chunk tables').not.toContain('embedding_chunk_meta');

    const w = store(p);
    expect(w.chunksAvailable!()).toBe(true);
    const summary = w.load();
    w.close();

    const after = dumpSummary(p);
    expect(after.embeddings, 'summary vectors byte-equal').toEqual(before.embeddings);
    expect(after.meta, 'embedding_meta byte-equal').toEqual(before.meta);
    expect(after.metadata.filter(r => r.key !== 'embedding_schema_version'), 'every pre-existing metadata value unchanged (generation included)').toEqual(before.metadata);
    expect(after.metadata.find(r => r.key === 'embedding_schema_version')?.value).toBe('2');
    expect(after.tables).toEqual(expect.arrayContaining(['embedding_chunks', 'embedding_chunk_meta']));
    expect(Object.keys(summary!.embeddings).sort()).toEqual(['s0', 's1', 's2']);
    expect(summary!.derivationVersion).toBe(2);

    // Reopening an already-migrated DB rewrites nothing.
    const again = store(p);
    again.close();
    expect(dumpSummary(p)).toEqual(after);
  });

  it('RT: chunks round-trip, packed and ordered, across a reopen', () => {
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    const empty = w.loadChunks!()!;
    expect(empty.rows).toEqual([]);
    expect(empty.stamp, 'no chunk set stamped yet').toEqual({});
    expect(empty.dims).toBe(DIMS);

    expect(w.replaceChunksForEntry!('b', chunkSet('b', 'B', 2))).toEqual({ written: 2, deleted: 0 });
    expect(w.replaceChunksForEntry!('a', chunkSet('a', 'A', 3))).toEqual({ written: 3, deleted: 0 });
    w.close();

    const r = store(p);
    const snap = r.loadChunks!()!;
    expect(snap.rows).toEqual([
      ...chunkSet('a', 'A', 3), ...chunkSet('b', 'B', 2),
    ].map(({ vector: _v, ...meta }) => meta));
    expect(typeof snap.rows[0].chunkIx, 'chunkIx is a number, not a BigInt').toBe('number');
    expect(setsOf(snap)).toEqual({ a: 'A0A1A2', b: 'B0B1' });
    expect(snap.generation).toBe(r.generation!());
  });

  it('RT: invalid rows are refused before anything is written', () => {
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    w.replaceChunksForEntry!('a', chunkSet('a', 'A', 2));
    const g = gen(w);
    const bad: Array<[string, EmbeddingChunkRow[]]> = [
      ['dims', [{ ...chunkSet('a', 'B', 1)[0], vector: new Float32Array(DIMS - 1) }]],
      ['NaN', [{ ...chunkSet('a', 'B', 1)[0], vector: new Float32Array(DIMS).fill(NaN) }]],
      ['duplicate chunkIx', [...chunkSet('a', 'B', 1), ...chunkSet('a', 'B', 1)]],
      ['other id', chunkSet('z', 'B', 1)],
      ['fractional chunkIx', [{ ...chunkSet('a', 'B', 1)[0], chunkIx: 0.5 }]],
      ['token window', [{ ...chunkSet('a', 'B', 1)[0], tokenStart: 10, tokenEnd: 5 }]],
      ['over 100 rows', chunkSet('a', 'B', 101)],
    ];
    for (const [why, rows] of bad) {
      expect(() => w.replaceChunksForEntry!('a', rows), why).toThrow();
    }
    expect(setsOf(w.loadChunks!()!)).toEqual({ a: 'A0A1' });
    expect(gen(w)).toBe(g);
  });

  it('A: replace-all-chunks-for-entry is atomic: a failure mid-write keeps the old set and generation', () => {
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    w.replaceChunksForEntry!('x', chunkSet('x', 'A', 3));
    const g = gen(w);

    let inserts = 0;
    const restore = probeStatements(w, (sql) => {
      if (/INSERT INTO embedding_chunk_meta/.test(sql) && ++inserts === 2) throw new Error('injected mid-write failure');
    });
    try {
      expect(() => w.replaceChunksForEntry!('x', chunkSet('x', 'B', 2))).toThrow(/injected/);
    } finally { restore(); }
    expect(inserts, 'fixture: the failure landed after the first row').toBe(2);
    expect(setsOf(w.loadChunks!()!), 'the old set, whole').toEqual({ x: 'A0A1A2' });
    expect(gen(w), 'the generation did not move').toBe(g);
  });

  it('A: a reader at every statement of a replace sees old rows with the old generation or new rows with the new one', () => {
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    w.replaceChunksForEntry!('x', chunkSet('x', 'A', 3));
    w.replaceChunksForEntry!('y', chunkSet('y', 'C', 1));
    const g0 = w.generation!();
    const reader = store(p, true);

    const seen: Array<[string, string]> = [];
    const restore = probeStatements(w, () => {
      const snap = reader.loadChunks!()!;
      seen.push([snap.generation, setsOf(snap).x]);
    });
    try {
      w.replaceChunksForEntry!('x', chunkSet('x', 'B', 2));
    } finally { restore(); }
    const g1 = w.generation!();
    seen.push([reader.loadChunks!()!.generation, setsOf(reader.loadChunks!()!).x]);

    expect(g1, 'the write moved the generation').not.toBe(g0);
    expect(seen.length, 'fixture: probed at several statements').toBeGreaterThan(3);
    for (const [g, set] of seen) {
      expect([[g0, 'A0A1A2'], [g1, 'B0B1']], `reader saw generation ${g} with set ${set}`).toContainEqual([g, set]);
    }
    expect(seen.at(-1)).toEqual([g1, 'B0B1']);
  });

  it('A: a replace diffs by chunkIx: identical rows untouched, a shrunk set deletes its tail', () => {
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    w.replaceChunksForEntry!('x', chunkSet('x', 'A', 3));
    const next = chunkSet('x', 'A', 2);
    next[1] = chunkSet('x', 'B', 2)[1];
    expect(w.replaceChunksForEntry!('x', next)).toEqual({ written: 1, deleted: 1 });
    expect(setsOf(w.loadChunks!()!)).toEqual({ x: 'A0B1' });
  });

  it('P: prune by entry deletes only those entries, never splitting one, in transactions of at most 100 rows', () => {
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    for (const id of ['a', 'b', 'c']) w.replaceChunksForEntry!(id, chunkSet(id, 'A', 40));
    w.replaceChunksForEntry!('keep', chunkSet('keep', 'C', 2));
    const g = gen(w);

    expect(w.deleteChunksForEntries!(['a', 'b', 'c', 'never-had-chunks'])).toEqual({ written: 0, deleted: 120 });
    expect(Object.keys(setsOf(w.loadChunks!()!))).toEqual(['keep']);
    // 40 + 40 fit one transaction; the third entry's 40 would make 120.
    expect(gen(w) - g, 'two transactions, each moving the generation once').toBe(2);
  });

  it('G: the generation moves on a chunk write that changed a row, and on nothing else', () => {
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    let g = gen(w);
    const step = (label: string, fn: () => unknown, moves: boolean): void => {
      fn();
      const now = gen(w);
      if (moves) expect(now, `${label} moves the generation`).toBe(g + 1);
      else expect(now, `${label} is a no-op`).toBe(g);
      g = now;
    };
    step('first write', () => w.replaceChunksForEntry!('x', chunkSet('x', 'A', 3)), true);
    step('identical rewrite', () => expect(w.replaceChunksForEntry!('x', chunkSet('x', 'A', 3))).toEqual({ written: 0, deleted: 0 }), false);
    const moved = chunkSet('x', 'A', 3);
    moved[2] = { ...moved[2], tokenEnd: moved[2].tokenEnd - 1 };
    step('a changed token window', () => w.replaceChunksForEntry!('x', moved), true);
    const revec = chunkSet('x', 'A', 3);
    revec[0] = { ...revec[0], vector: new Float32Array(DIMS).fill(0.25 + 1 / 2048) };
    step('a changed vector under the same key', () => w.replaceChunksForEntry!('x', revec), true);
    step('prune of an entry with no chunks', () => expect(w.deleteChunksForEntries!(['nope'])).toEqual({ written: 0, deleted: 0 }), false);
    step('first stamp', () => expect(w.setChunkStamp!(STAMP)).toEqual({ written: 0, deleted: 3 }), true);
    expect(setsOf(w.loadChunks!()!), 'a first stamp discards the unstamped rows').toEqual({});
    w.replaceChunksForEntry!('x', chunkSet('x', 'A', 3));
    g = gen(w);
    step('same stamp', () => expect(w.setChunkStamp!(STAMP)).toEqual({ written: 0, deleted: 0 }), false);
    const regeometry = { ...STAMP, geometry: chunkGeometryKey({ tokens: 96, overlap: 16, maxChunks: 32 }) };
    step('new geometry', () => expect(w.setChunkStamp!(regeometry)).toEqual({ written: 0, deleted: 3 }), true);
    expect(w.loadChunks!()!.stamp).toEqual(regeometry);
    expect(w.loadChunks!()!.rows).toEqual([]);
    w.replaceChunksForEntry!('x', chunkSet('x', 'A', 3));
    g = gen(w);
    step('new chunk derivation', () => expect(w.setChunkStamp!({ ...regeometry, derivation: String(CHUNK_DERIVATION_VERSION + 1) })).toEqual({ written: 0, deleted: 3 }), true);
  });

  it('G: a model change discards every chunk row in one transaction (S2 gate, amendment D)', () => {
    // The chunk text key covers derivation and geometry, not the model, so a
    // row embedded by model A would otherwise be served as model B's.
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    w.setChunkStamp!(STAMP);
    for (const id of ['a', 'b']) w.replaceChunksForEntry!(id, chunkSet(id, 'A', 3));
    const g = gen(w);

    const modelB = { ...STAMP, model: 'model-b' };
    expect(w.setChunkStamp!(modelB)).toEqual({ written: 0, deleted: 6 });
    const snap = w.loadChunks!()!;
    expect(snap.rows, 'no row embedded by model-a survives').toEqual([]);
    expect(snap.stamp).toEqual(modelB);
    expect(gen(w), 'one transaction, one generation move').toBe(g + 1);
    expect(() => w.setChunkStamp!({ ...STAMP, model: '' }), 'a stamp without a model is refused').toThrow(/Invalid chunk stamp model/);
    expect(() => w.setChunkStamp!({ geometry: STAMP.geometry, derivation: STAMP.derivation } as EmbeddingChunkStamp)).toThrow(/Invalid chunk stamp model/);
    expect(gen(w), 'a refused stamp moves nothing').toBe(g + 1);
  });

  it('G: a summary save() moves the generation and leaves every chunk row byte-equal', () => {
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    w.replaceChunksForEntry!('x', chunkSet('x', 'A', 3));
    const before = w.loadChunks!()!;
    w.save({ indexHash: 'h2', modelName: 'm', embeddings: { s: Array.from(new Float32Array(DIMS).fill(0.75)) }, derivationVersion: 2 });
    const after = w.loadChunks!()!;
    expect(Number(after.generation)).toBe(Number(before.generation) + 1);
    expect(after.rows).toEqual(before.rows);
    expect(Buffer.from(after.vectors.buffer).equals(Buffer.from(before.vectors.buffer)), 'chunk vectors byte-equal').toBe(true);
  });

  it('RO: a MUTATION=0 process on a schema-1 DB runs no DDL, writes no stamp, and refuses chunk writes', () => {
    const p = path.join(dir, 'embeddings.db');
    writeSchema1Db(p);
    const before = { db: sha(p), dump: dumpSummary(p) };

    const out = readOnlyProcess(p);
    expect(out.cls, 'the factory resolved sqlite read-only, not the JSON fallback').toBe('SqliteEmbeddingStore');
    expect(out.available).toBe(false);
    expect(out.snap).toBeNull();
    expect(out.summaries, 'summary vectors still served').toBe(3);
    expect(out.writes).toEqual([expect.stringMatching(/read-only/), expect.stringMatching(/read-only/), expect.stringMatching(/read-only/)]);

    expect(sha(p), 'embeddings.db bytes unchanged').toBe(before.db);
    expect(dumpSummary(p), 'no chunk tables, no embedding_schema_version').toEqual(before.dump);
  });

  it('RO: a MUTATION=0 process reads the chunks a writer stored and writes nothing', () => {
    const p = path.join(dir, 'embeddings.db');
    writeSchema1Db(p);
    const w = store(p);
    w.replaceChunksForEntry!('x', chunkSet('x', 'A', 2));
    const g = w.generation!();
    w.close();
    const bytes = sha(p);

    const out = readOnlyProcess(p);
    expect(out.cls).toBe('SqliteEmbeddingStore');
    expect(out.available).toBe(true);
    expect(out.snap!.generation).toBe(g);
    expect(setsOf({ ...out.snap!, vectors: Float32Array.from(out.snap!.vectors) })).toEqual({ x: 'A0A1' });
    expect(out.writes).toEqual([expect.stringMatching(/read-only/), expect.stringMatching(/read-only/), expect.stringMatching(/read-only/)]);
    expect(sha(p), 'the read-only process wrote nothing').toBe(bytes);
  });

  it('RO: a read-only open notices chunk tables a writer creates after it opened', () => {
    const p = path.join(dir, 'embeddings.db');
    writeSchema1Db(p);
    const ro = store(p, true); // how the factory opens it under MUTATION=0 (factory.ts:96-103)
    expect(ro.chunksAvailable!(), 'fixture: schema 1').toBe(false);
    expect(ro.loadChunks!()).toBeNull();

    const w = store(p);
    w.replaceChunksForEntry!('x', chunkSet('x', 'A', 2));

    expect(ro.chunksAvailable!(), 'the read-only store re-checks for the tables').toBe(true);
    const snap = ro.loadChunks!()!;
    expect(setsOf(snap)).toEqual({ x: 'A0A1' });
    expect(snap.generation).toBe(w.generation!());
  });

  it('T: a writer committing in the middle of loadChunks() never yields a mixed chunk set', () => {
    const p = path.join(dir, 'embeddings.db');
    const w = store(p);
    w.replaceChunksForEntry!('x', chunkSet('x', 'A', 3));
    const g0 = w.generation!();
    const reader = store(p, true);

    // After the reader has read the chunk metadata and before it reads the
    // vectors, the writer replaces x's three A chunks with two B chunks.
    let armed = true;
    const restore = probeStatements(reader, (sql) => {
      if (armed && /FROM embedding_chunks\b/.test(sql)) { armed = false; w.replaceChunksForEntry!('x', chunkSet('x', 'B', 2)); }
    });
    let snap: EmbeddingChunkSnapshot;
    try { snap = reader.loadChunks!()!; } finally { restore(); }
    expect(armed, 'fixture: the writer committed in the middle of the load').toBe(false);
    expect(setsOf(snap), "the reader's set is the one its generation names").toEqual({ x: 'A0A1A2' });
    expect(snap.generation).toBe(g0);

    const next = reader.loadChunks!()!;
    expect(setsOf(next)).toEqual({ x: 'B0B1' });
    expect(next.generation).toBe(w.generation!());
  });
});
