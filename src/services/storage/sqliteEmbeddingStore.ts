/**
 * SqliteEmbeddingStore — IEmbeddingStore backed by sqlite-vec (vec0 virtual table).
 *
 * Uses node:sqlite (DatabaseSync) with sqlite-vec extension for KNN vector search.
 * Vectors stored as BLOB (Float32Array buffer), metadata in a companion table.
 *
 * Requires: Node.js ≥22.13.0, sqlite-vec npm package.
 *
 * Body chunks (#676, design #750 section 7) live in the same file, in
 * `embedding_chunks` (vec0) and `embedding_chunk_meta`. They are written only
 * through the chunk methods, never by save(), so a summary save by this or an
 * older server leaves them alone.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { getLoadablePath } from 'sqlite-vec';
import type {
  IEmbeddingStore, EmbeddingCacheData, EmbeddingSearchResult,
  EmbeddingChunkRow, EmbeddingChunkMeta, EmbeddingChunkSnapshot, EmbeddingChunkStamp, ChunkWriteResult,
} from './types.js';
import { MAX_CHUNK_ROWS_PER_TX } from './types.js';
import { log, logWarn } from '../logger.js';
import { openSqliteReadOnly, sqliteTableNames } from './sqliteReadOnly.js';
import { BUSY_TIMEOUT_MS } from './sqliteSchema.js';
import { isSqliteCorruption, quarantineCorruptDatabase, quarantineInProgress, quarantineLockPath } from './sqliteQuarantine.js';

const DEFAULT_VECTOR_DIMS = 384;
const MAX_VECTOR_DIMS = 65536;

/**
 * `source_hash` holds the per-entry cache key (`EmbeddingCacheData.entryHashes`).
 * Since #675 that is the embedded-text key, not the body sourceHash; the column
 * name is kept so existing databases need no migration (old values simply never
 * match, forcing one re-embed).
 */
const EMBEDDING_META_DDL = `CREATE TABLE IF NOT EXISTS embedding_meta (
  instruction_id TEXT PRIMARY KEY,
  model_name TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  index_hash TEXT NOT NULL,
  computed_at TEXT NOT NULL
)`;

/** Cache metadata stored in the SQLite metadata table. */
const META_INDEX_HASH_KEY = 'embedding_index_hash';
const META_MODEL_NAME_KEY = 'embedding_model_name';
/**
 * Issue #674: the embedder-input derivation version (see DERIVATION_VERSION in
 * embeddingService). getInstructionEmbeddings only reuses a cache whose
 * derivationVersion matches; this store used to drop it, so every semantic
 * search re-embedded the whole catalog. Stored as a key in the existing
 * key/value `metadata` table, so no DDL migration is needed: a pre-#674 DB
 * simply lacks the key, load() reports `undefined`, and the service treats that
 * as stale -- one full re-embed, which stamps the key, then cache hits.
 */
const META_DERIVATION_VERSION_KEY = 'embedding_derivation_version';
/**
 * Issue #743 (#750 section 5.2): an integer bumped in the same transaction as
 * every vector write. A process holding vectors in memory reads it per query
 * and re-loads only when it moved. Also a key in `metadata`, so no migration:
 * a DB written before #743 lacks it and reads as '0' until its next save.
 */
const META_GENERATION_KEY = 'embedding_generation';
const EMBEDDING_TABLES = ['metadata', 'embeddings', 'embedding_meta'];

/**
 * #676 (design section 7.2): embeddings.db's own schema version. Absent means
 * 1, the summary-only layout; 2 adds the chunk tables. Not index.db's
 * SCHEMA_VERSION, which is unchanged.
 */
const META_SCHEMA_VERSION_KEY = 'embedding_schema_version';
const EMBEDDING_SCHEMA_VERSION = 2;
/**
 * The chunk set's stamps, one `metadata` key per EmbeddingChunkStamp field
 * (amendment D: chunks are versioned here, not by DERIVATION_VERSION).
 */
const META_CHUNK_STAMP_KEYS: Readonly<Record<keyof EmbeddingChunkStamp, string>> = {
  geometry: 'embedding_chunk_geometry',
  derivation: 'embedding_chunk_derivation',
  model: 'embedding_chunk_model',
};
const CHUNK_STAMP_FIELDS = Object.keys(META_CHUNK_STAMP_KEYS) as Array<keyof EmbeddingChunkStamp>;
const CHUNK_TABLES = ['embedding_chunks', 'embedding_chunk_meta'];

/**
 * #743: bumped inside every write transaction, so a reader never sees the new
 * generation without the rows it stands for.
 */
const BUMP_GENERATION_SQL =
  "INSERT INTO metadata (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)";

const chunkId = (instructionId: string, chunkIx: number): string => `${instructionId}#${chunkIx}`;

interface ChunkMetaRow { chunk_id: string; instruction_id: string; chunk_ix: number; text_key: string; token_start: number; token_end: number }

/** Real path, or null when it does not exist. */
function realOrNull(p: string): string | null {
  try { return fs.realpathSync(p); } catch { return null; }
}

/**
 * Whether `extPath` is the sqlite-vec native binary that Node's own module
 * resolution from the sqlite-vec package would load (#867 F002).
 *
 * It used to require the binary under `<index-server>/node_modules`, which no
 * npm install has: npm hoists sqlite-vec and `sqlite-vec-<os>-<arch>` to the
 * consumer's `node_modules`, so every installed copy refused the extension and
 * fell back to JSON vectors. Now the binary's real path must equal the real
 * path of `<nm>/<platformPkg>/vec0.<dll|so|dylib>` for some `<nm>` =
 * `<ancestor>/node_modules` of the real sqlite-vec directory: nested, hoisted
 * and workspace-root layouts pass, and symlinked (pnpm) ones through realpath.
 * NODE_PATH and the global folders are not on that chain, so a binary planted
 * there, or anywhere outside a node_modules on the chain, is refused.
 * @param extPath - Path returned by sqlite-vec's getLoadablePath().
 * @param vecDir - Directory of the sqlite-vec package (its index.cjs).
 * @param platformPkg - Platform package name, e.g. `sqlite-vec-windows-x64`.
 */
export function isTrustedSqliteVecPath(extPath: string, vecDir: string, platformPkg: string): boolean {
  const file = path.basename(extPath);
  if (!/^vec0\.(dll|so|dylib)$/.test(file)) return false;
  const realExt = realOrNull(extPath);
  const realVec = realOrNull(vecDir);
  if (!realExt || !realVec) return false;
  for (let dir = realVec; ; dir = path.dirname(dir)) {
    const nm = path.basename(dir) === 'node_modules' ? dir : path.join(dir, 'node_modules');
    if (realOrNull(path.join(nm, platformPkg, file)) === realExt) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

export class SqliteEmbeddingStore implements IEmbeddingStore {
  private db: DatabaseSync;
  private readonly dims: number;
  private readonly dbPath: string;
  /** False only on a read-only open of a DB that never had the embedding tables. */
  private hasTables = true;
  /** False only on a read-only open of a DB no writer has migrated to schema 2 yet. */
  private hasChunkTables = true;
  private readonly readOnly: boolean;

  private readonly busyTimeoutMs: number;

  /**
   * `readOnly` (#705, INDEX_SERVER_MUTATION=0): open without writing. No
   * integrity check or quarantine, no PRAGMAs, no DDL.
   * `busyTimeoutMs`: test seam; defaults to the shared BUSY_TIMEOUT_MS.
   */
  constructor(dbPath: string, dims: number = DEFAULT_VECTOR_DIMS, opts: { readOnly?: boolean; busyTimeoutMs?: number } = {}) {
    if (!Number.isInteger(dims) || dims < 1 || dims > MAX_VECTOR_DIMS) {
      throw new Error(
        `Invalid vector dimensions: ${dims}. Must be an integer between 1 and ${MAX_VECTOR_DIMS}.`,
      );
    }
    this.dims = dims;
    this.dbPath = dbPath;
    this.busyTimeoutMs = opts.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
    this.readOnly = opts.readOnly === true;
    // #702: another process is quarantining this DB right now. Not available;
    // the factory falls back to JSON rather than open a file about to move. A
    // lock a crashed quarantine left behind is reclaimed, not honoured (#729).
    if (quarantineInProgress(dbPath)) {
      throw new Error(`${path.basename(dbPath)} is being quarantined (${path.basename(quarantineLockPath(dbPath))} present); not available now`);
    }
    if (opts.readOnly) {
      this.db = openSqliteReadOnly(dbPath, { allowExtension: true });
      this.initExtension(this.db);
      // #676: no DDL and no stamp, ever (design section 7.3). A schema-1 DB
      // stays summary-only for this process until a writer migrates it.
      const tables = sqliteTableNames(this.db);
      this.hasTables = EMBEDDING_TABLES.every(t => tables.has(t));
      this.hasChunkTables = CHUNK_TABLES.every(t => tables.has(t));
      return;
    }
    // #702: a corrupt DB is copied aside under an exclusive lock and the
    // original moved out of the way, never unlinked; quarantine throws, with
    // every file untouched, if another process has the DB open. A lock is not
    // corruption: verifyIntegrity rethrows it.
    if (fs.existsSync(dbPath) && !this.verifyIntegrity()) {
      quarantineCorruptDatabase(dbPath, { busyTimeoutMs: this.busyTimeoutMs });
    }
    this.db = new DatabaseSync(dbPath, { allowExtension: true } as Record<string, unknown>);
    this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`); // first statement (#702)
    this.initExtension(this.db);
    this.initSchema();
  }

  private initExtension(db: DatabaseSync): void {
    const extPath = getLoadablePath();
    // Security: load only the binary Node's own resolution from sqlite-vec finds (#867 F002).
    const vecDir = path.dirname(require.resolve('sqlite-vec'));
    const platformPkg = path.basename(path.dirname(extPath));
    if (!platformPkg.startsWith('sqlite-vec-') || !isTrustedSqliteVecPath(extPath, vecDir, platformPkg)) {
      throw new Error(`sqlite-vec extension path is not the ${platformPkg} package on sqlite-vec's node_modules chain: ${path.resolve(extPath)}`);
    }
    (db as unknown as { loadExtension(path: string): void }).loadExtension(extPath);
  }

  /**
   * Run PRAGMA integrity_check on a READ-ONLY connection (busy_timeout first).
   * Read-only, because closing a read-write connection to a damaged DB makes
   * SQLite checkpoint and delete its -wal/-shm (measured), destroying exactly
   * what quarantine must keep.
   * @returns true if intact, false if corrupt (a non-"ok" result, or
   *   SQLITE_CORRUPT / SQLITE_NOTADB).
   * @throws Any other error, e.g. "database is locked" after busy_timeout: a
   *   lock is not corruption (#702), so the caller must not quarantine.
   */
  private verifyIntegrity(): boolean {
    const db = openSqliteReadOnly(this.dbPath, { allowExtension: true, busyTimeoutMs: this.busyTimeoutMs });
    try {
      this.initExtension(db);
      const result = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
      if (result.length === 1 && result[0].integrity_check === 'ok') return true;
      logWarn(`[embedding-store] Integrity check failed: ${result.map(r => r.integrity_check).join('; ')}`);
      return false;
    } catch (err) {
      if (!isSqliteCorruption(err)) throw err;
      logWarn(`[embedding-store] Integrity check found corruption: ${err instanceof Error ? err.message : 'unknown'}`);
      return false;
    } finally {
      db.close();
    }
  }

  private initSchema(): void {
    this.db.exec('PRAGMA journal_mode = WAL');

    // Ensure metadata table exists (may already exist from SqliteStore)
    this.db.exec('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT)');

    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS embeddings USING vec0(
      instruction_id TEXT PRIMARY KEY,
      embedding float[${this.dims}]
    )`);
    this.db.exec(EMBEDDING_META_DDL);

    // #676 (design sections 7.1, 7.3): the chunk tables, then the schema
    // stamp, in one transaction, so a reader never sees schema 2 without its
    // tables. DDL only: no existing row is rewritten. The stamp never moves
    // down, and an already-stamped DB is left byte-for-byte as it was.
    // `instruction_id` is a vec0 metadata column, never a partition key
    // (section 3: 609.7 MB at 400 entries).
    this.inWriteTransaction(() => {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS embedding_chunks USING vec0(
        chunk_id TEXT PRIMARY KEY,
        embedding float[${this.dims}],
        instruction_id TEXT,
        chunk_ix INTEGER
      )`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS embedding_chunk_meta (
        chunk_id TEXT PRIMARY KEY,
        instruction_id TEXT NOT NULL,
        chunk_ix INTEGER NOT NULL,
        text_key TEXT NOT NULL,
        token_start INTEGER NOT NULL,
        token_end INTEGER NOT NULL,
        computed_at TEXT NOT NULL
      )`);
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_chunk_meta_instruction ON embedding_chunk_meta(instruction_id)');
      this.db.prepare(
        'INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(value AS INTEGER) < CAST(excluded.value AS INTEGER)',
      ).run(META_SCHEMA_VERSION_KEY, String(EMBEDDING_SCHEMA_VERSION));
    });
  }

  /** BEGIN IMMEDIATE: the write lock is taken up front, so a diff read inside cannot go stale. */
  private inWriteTransaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* rollback may fail if tx already aborted */ }
      throw err;
    }
  }

  /**
   * One read transaction, so every row comes from the same commit (#743).
   * Joins a transaction the caller already holds. isTransaction is absent on
   * Node < 22.16 and read as "none".
   */
  private inReadTransaction<T>(read: () => T): T {
    const own = (this.db as unknown as { isTransaction?: boolean }).isTransaction !== true;
    if (!own) return read();
    this.db.exec('BEGIN');
    try {
      return read();
    } finally {
      try { this.db.exec('COMMIT'); } catch { /* read-only: nothing to commit */ }
    }
  }

  private bumpGeneration(): void {
    this.db.prepare(BUMP_GENERATION_SQL).run(META_GENERATION_KEY);
  }

  private metaValue(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  /**
   * One read transaction, so every row comes from the same commit (#743). Read
   * statement by statement, a save committed between the `embeddings` and
   * `embedding_meta` reads paired an old vector with a new text key, and the
   * process cache kept that pair.
   */
  load(): EmbeddingCacheData | null {
    if (!this.hasTables) return null;
    return this.inReadTransaction(() => this.readCache());
  }

  private readCache(): EmbeddingCacheData | null {
    // Read cache metadata
    const hashRow = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(META_INDEX_HASH_KEY) as { value: string } | undefined;
    const modelRow = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(META_MODEL_NAME_KEY) as { value: string } | undefined;
    const derivationRow = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(META_DERIVATION_VERSION_KEY) as { value: string } | undefined;

    if (!hashRow) return null;

    // Absent (legacy DB) or unparseable -> undefined, which the service treats
    // as "derivation unknown, recompute". Never guess a version for old vectors.
    const parsedDerivation = derivationRow ? Number(derivationRow.value) : NaN;
    const derivationVersion = Number.isInteger(parsedDerivation) ? parsedDerivation : undefined;

    // Read all embeddings
    const rows = this.db.prepare('SELECT instruction_id, embedding FROM embeddings').all() as Array<{
      instruction_id: string;
      embedding: Buffer;
    }>;

    if (rows.length === 0) {
      // CodeQL flagged the original `&& !hashRow` as dead code (already
      // null-guarded at L115). We cannot upgrade to `if (rows.length === 0) return null`
      // because the public contract (see embeddingStore.contract.spec.ts
      // "save() with empty embeddings map succeeds") requires a non-null cache
      // when hashRow exists but no embeddings have been persisted. Fall through
      // to return { indexHash, entryHashes, embeddings: {} } so subsequent saves
      // can layer onto the same metadata.
    }

    const embeddings: Record<string, number[]> = {};
    for (const row of rows) {
      // Validate buffer bounds before creating Float32Array view
      const expectedBytes = this.dims * 4;
      if (row.embedding.byteLength !== expectedBytes) {
        logWarn(
          `[embedding-store] Skipping entry '${row.instruction_id}': buffer size ${row.embedding.byteLength} bytes, expected ${expectedBytes} (${this.dims} dims × 4 bytes)`,
        );
        continue;
      }
      embeddings[row.instruction_id] = Array.from(new Float32Array(
        row.embedding.buffer,
        row.embedding.byteOffset,
        this.dims,
      ));
    }

    // Read entry hashes from embedding_meta
    const metaRows = this.db.prepare('SELECT instruction_id, source_hash FROM embedding_meta').all() as Array<{
      instruction_id: string;
      source_hash: string;
    }>;
    const entryHashes: Record<string, string> = {};
    for (const m of metaRows) {
      entryHashes[m.instruction_id] = m.source_hash;
    }

    return {
      indexHash: hashRow.value,
      modelName: modelRow?.value,
      entryHashes,
      embeddings,
      ...(derivationVersion !== undefined ? { derivationVersion } : {}),
    };
  }

  save(data: EmbeddingCacheData): void {
    // TODO: Replace full-table clear+reinsert with incremental upsert for large datasets.
    // Use a diff of entryHashes to INSERT OR REPLACE only changed entries and DELETE removed ones.

    // Use a transaction for atomicity
    const tx = this.db.prepare('BEGIN');
    const commit = this.db.prepare('COMMIT');
    const rollback = this.db.prepare('ROLLBACK');

    try {
      tx.run();

      // Clear existing data
      this.db.exec('DELETE FROM embeddings');
      this.db.exec('DELETE FROM embedding_meta');

      // Upsert cache metadata
      const upsertMeta = this.db.prepare(
        'INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)',
      );
      upsertMeta.run(META_INDEX_HASH_KEY, data.indexHash);
      if (data.modelName) {
        upsertMeta.run(META_MODEL_NAME_KEY, data.modelName);
      }
      // #674: persist the derivation version. When the caller supplies none,
      // remove any previous stamp so a stale version can never vouch for
      // vectors written without one.
      if (data.derivationVersion !== undefined) {
        upsertMeta.run(META_DERIVATION_VERSION_KEY, String(data.derivationVersion));
      } else {
        this.db.prepare('DELETE FROM metadata WHERE key = ?').run(META_DERIVATION_VERSION_KEY);
      }
      // #743: inside the transaction, so a reader never sees the new
      // generation without the vectors it stands for.
      this.bumpGeneration();

      // Insert embeddings
      const insertVec = this.db.prepare(
        'INSERT INTO embeddings (instruction_id, embedding) VALUES (?, ?)',
      );
      const insertMeta = this.db.prepare(
        'INSERT INTO embedding_meta (instruction_id, model_name, source_hash, index_hash, computed_at) VALUES (?, ?, ?, ?, ?)',
      );

      const now = new Date().toISOString();
      for (const [id, vec] of Object.entries(data.embeddings)) {
        if (vec.length !== this.dims) {
          throw new Error(
            `Vector dimension mismatch for '${id}': expected ${this.dims}, got ${vec.length}`,
          );
        }
        for (let i = 0; i < vec.length; i++) {
          if (!Number.isFinite(vec[i])) {
            throw new Error(
              `Invalid vector value for '${id}' at index ${i}: ${vec[i]}. Vectors must contain only finite numbers.`,
            );
          }
        }
        const buf = Buffer.from(new Float32Array(vec).buffer);
        insertVec.run(id, buf);
        insertMeta.run(
          id,
          data.modelName ?? 'unknown',
          data.entryHashes?.[id] ?? '',
          data.indexHash,
          now,
        );
      }

      commit.run();
    } catch (err) {
      try { rollback.run(); } catch { /* rollback may fail if tx already aborted */ }
      throw err;
    }
  }

  /**
   * The `embedding_generation` value (#743): one indexed read per query.
   * 'absent' while a read-only open still has no embedding tables; they are
   * re-checked here, so a writer creating them later is noticed.
   */
  generation(): string {
    if (!this.hasTables) {
      const tables = sqliteTableNames(this.db);
      this.hasTables = EMBEDDING_TABLES.every(t => tables.has(t));
      if (!this.hasTables) return 'absent';
    }
    return this.metaValue(META_GENERATION_KEY) ?? '0';
  }

  // ── Body chunks (#676) ─────────────────────────────────────────────────

  /**
   * True when the chunk tables exist. A read-only open re-checks until they
   * appear, so a writer that migrates the DB later is noticed without a restart.
   */
  chunksAvailable(): boolean {
    if (!this.hasChunkTables) {
      const tables = sqliteTableNames(this.db);
      this.hasChunkTables = CHUNK_TABLES.every(t => tables.has(t));
    }
    return this.hasChunkTables;
  }

  /**
   * Every chunk row in one read transaction (#743's torn-load rule): metadata
   * and vectors are separate reads, and read outside one transaction a writer
   * committing between them would pair one commit's keys with another's
   * vectors. The generation is read in the same transaction, so it names
   * exactly the commit the rows came from.
   */
  loadChunks(): EmbeddingChunkSnapshot | null {
    if (!this.chunksAvailable()) return null;
    return this.inReadTransaction(() => this.readChunks());
  }

  private readChunks(): EmbeddingChunkSnapshot {
    const generation = this.metaValue(META_GENERATION_KEY) ?? '0';
    const stamp: Partial<EmbeddingChunkStamp> = {};
    for (const f of CHUNK_STAMP_FIELDS) {
      const v = this.metaValue(META_CHUNK_STAMP_KEYS[f]);
      if (v !== undefined) stamp[f] = v;
    }

    const metaRows = this.db.prepare(
      'SELECT chunk_id, instruction_id, chunk_ix, text_key, token_start, token_end FROM embedding_chunk_meta ORDER BY instruction_id, chunk_ix',
    ).all() as unknown as ChunkMetaRow[];
    const vecById = new Map<string, Uint8Array>();
    for (const r of this.db.prepare('SELECT chunk_id, embedding FROM embedding_chunks').all() as Array<{ chunk_id: string; embedding: Uint8Array }>) {
      vecById.set(r.chunk_id, r.embedding);
    }

    // Packed: one Float32Array for every vector (design section 5.1), filled
    // byte-wise so a BLOB at any byteOffset is copied without an alignment fault.
    const bytes = this.dims * 4;
    const vectors = new Float32Array(metaRows.length * this.dims);
    const packed = new Uint8Array(vectors.buffer);
    const rows: EmbeddingChunkMeta[] = [];
    let skipped = 0;
    for (const m of metaRows) {
      const vec = vecById.get(m.chunk_id);
      if (!vec || vec.byteLength !== bytes) { skipped++; continue; }
      packed.set(vec, rows.length * bytes);
      rows.push({
        instructionId: m.instruction_id, chunkIx: m.chunk_ix, textKey: m.text_key,
        tokenStart: m.token_start, tokenEnd: m.token_end,
      });
    }
    if (skipped > 0) {
      log('WARN', `[embedding-store] Skipped ${skipped} chunk row(s) with a missing or ${this.dims}-dim-mismatched vector`);
    }
    return {
      generation,
      dims: this.dims,
      stamp,
      rows,
      vectors: skipped > 0 ? vectors.slice(0, rows.length * this.dims) : vectors,
    };
  }

  /**
   * Make `rows` the complete chunk set of `instructionId`, in one transaction
   * that also bumps the generation. Diffed by chunkIx: a row identical to the
   * stored one (key, token window and vector bytes) is left untouched, a
   * changed row is replaced, and a stored chunkIx absent from `rows` is
   * deleted. Nothing changed means nothing written and no bump.
   */
  replaceChunksForEntry(instructionId: string, rows: EmbeddingChunkRow[]): ChunkWriteResult {
    this.assertWritable('replaceChunksForEntry');
    const encoded = this.validateChunkRows(instructionId, rows);
    return this.inWriteTransaction(() => {
      const stored = this.db.prepare(
        'SELECT chunk_id, instruction_id, chunk_ix, text_key, token_start, token_end FROM embedding_chunk_meta WHERE instruction_id = ?',
      ).all(instructionId) as unknown as ChunkMetaRow[];
      const storedByIx = new Map(stored.map(s => [s.chunk_ix, s]));
      const getVec = this.db.prepare('SELECT embedding FROM embedding_chunks WHERE chunk_id = ?');
      const delVec = this.db.prepare('DELETE FROM embedding_chunks WHERE chunk_id = ?');
      const delMeta = this.db.prepare('DELETE FROM embedding_chunk_meta WHERE chunk_id = ?');
      // chunk_ix bound as a BigInt: node:sqlite binds a JS number as REAL, and
      // vec0 refuses REAL for an INTEGER metadata column (section 7.1).
      const insVec = this.db.prepare('INSERT INTO embedding_chunks (chunk_id, embedding, instruction_id, chunk_ix) VALUES (?, ?, ?, ?)');
      const insMeta = this.db.prepare(
        'INSERT INTO embedding_chunk_meta (chunk_id, instruction_id, chunk_ix, text_key, token_start, token_end, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );

      let written = 0;
      let deleted = 0;
      const wanted = new Set(rows.map(r => r.chunkIx));
      for (const s of stored) {
        if (wanted.has(s.chunk_ix)) continue;
        delVec.run(s.chunk_id);
        delMeta.run(s.chunk_id);
        deleted++;
      }
      const now = new Date().toISOString();
      rows.forEach((r, i) => {
        const buf = encoded[i];
        const old = storedByIx.get(r.chunkIx);
        if (old) {
          if (old.text_key === r.textKey && old.token_start === r.tokenStart && old.token_end === r.tokenEnd) {
            const vec = getVec.get(old.chunk_id) as { embedding: Uint8Array } | undefined;
            if (vec && Buffer.from(vec.embedding).equals(buf)) return;
          }
          delVec.run(old.chunk_id);
          delMeta.run(old.chunk_id);
        }
        const id = chunkId(instructionId, r.chunkIx);
        insVec.run(id, buf, instructionId, BigInt(r.chunkIx));
        insMeta.run(id, instructionId, r.chunkIx, r.textKey, r.tokenStart, r.tokenEnd, now);
        written++;
      });
      if (written + deleted > 0) this.bumpGeneration();
      return { written, deleted };
    });
  }

  /**
   * Prune by entry: delete every chunk of each id. Entries are grouped into
   * transactions of at most MAX_CHUNK_ROWS_PER_TX deleted rows, an entry's
   * rows never split across two (one entry over the limit goes alone). Each
   * transaction that deleted a row bumps the generation.
   */
  deleteChunksForEntries(instructionIds: string[]): ChunkWriteResult {
    this.assertWritable('deleteChunksForEntries');
    const ids = [...new Set(instructionIds)];
    let deleted = 0;
    let next = 0;
    while (next < ids.length) {
      deleted += this.inWriteTransaction(() => {
        const list = this.db.prepare('SELECT chunk_id FROM embedding_chunk_meta WHERE instruction_id = ?');
        const delVec = this.db.prepare('DELETE FROM embedding_chunks WHERE chunk_id = ?');
        const delMeta = this.db.prepare('DELETE FROM embedding_chunk_meta WHERE chunk_id = ?');
        let inTx = 0;
        for (; next < ids.length; next++) {
          const chunks = list.all(ids[next]) as Array<{ chunk_id: string }>;
          if (inTx > 0 && inTx + chunks.length > MAX_CHUNK_ROWS_PER_TX) break;
          for (const c of chunks) {
            delVec.run(c.chunk_id);
            delMeta.run(c.chunk_id);
          }
          inTx += chunks.length;
        }
        if (inTx > 0) this.bumpGeneration();
        return inTx;
      });
    }
    return { written: 0, deleted };
  }

  /**
   * Record the chunk set's geometry, derivation and model stamps. A difference
   * in any of them (or none stored yet) deletes every chunk row in the same
   * transaction, so no row cut, keyed or embedded under another stamp is ever
   * served under this one. This is the one chunk write not bounded by
   * MAX_CHUNK_ROWS_PER_TX: it runs only when a stamp field changes.
   */
  setChunkStamp(stamp: EmbeddingChunkStamp): ChunkWriteResult {
    this.assertWritable('setChunkStamp');
    for (const f of CHUNK_STAMP_FIELDS) {
      const v: unknown = stamp[f];
      if (typeof v !== 'string' || v.length === 0) throw new Error(`Invalid chunk stamp ${f}: ${String(v)}`);
    }
    return this.inWriteTransaction(() => {
      if (CHUNK_STAMP_FIELDS.every(f => this.metaValue(META_CHUNK_STAMP_KEYS[f]) === stamp[f])) {
        return { written: 0, deleted: 0 };
      }
      const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM embedding_chunk_meta').get() as { n: number };
      this.db.exec('DELETE FROM embedding_chunks');
      this.db.exec('DELETE FROM embedding_chunk_meta');
      const upsert = this.db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
      for (const f of CHUNK_STAMP_FIELDS) upsert.run(META_CHUNK_STAMP_KEYS[f], stamp[f]);
      this.bumpGeneration();
      return { written: 0, deleted: n };
    });
  }

  private assertWritable(op: string): void {
    if (this.readOnly) {
      throw new Error(`${op} refused: ${path.basename(this.dbPath)} is open read-only (INDEX_SERVER_MUTATION=0)`);
    }
  }

  /** Validate every row before a transaction opens; returns each row's vector as float32 bytes. */
  private validateChunkRows(instructionId: string, rows: EmbeddingChunkRow[]): Buffer[] {
    if (typeof instructionId !== 'string' || instructionId.length === 0) {
      throw new Error('Invalid chunk instructionId: must be a non-empty string');
    }
    if (rows.length > MAX_CHUNK_ROWS_PER_TX) {
      throw new Error(`Too many chunks for '${instructionId}': ${rows.length}, at most ${MAX_CHUNK_ROWS_PER_TX} per write`);
    }
    const seen = new Set<number>();
    return rows.map(r => {
      const where = `chunk ${instructionId}#${r.chunkIx}`;
      if (r.instructionId !== instructionId) throw new Error(`Invalid ${where}: belongs to '${r.instructionId}'`);
      if (!Number.isInteger(r.chunkIx) || r.chunkIx < 0) throw new Error(`Invalid ${where}: chunkIx must be a non-negative integer`);
      if (seen.has(r.chunkIx)) throw new Error(`Invalid ${where}: duplicate chunkIx`);
      seen.add(r.chunkIx);
      if (typeof r.textKey !== 'string' || r.textKey.length === 0) throw new Error(`Invalid ${where}: textKey must be a non-empty string`);
      if (!Number.isInteger(r.tokenStart) || !Number.isInteger(r.tokenEnd) || r.tokenStart < 0 || r.tokenEnd < r.tokenStart) {
        throw new Error(`Invalid ${where}: token window [${r.tokenStart}, ${r.tokenEnd})`);
      }
      if (r.vector.length !== this.dims) throw new Error(`Vector dimension mismatch for ${where}: expected ${this.dims}, got ${r.vector.length}`);
      const vec = Float32Array.from(r.vector);
      for (let i = 0; i < vec.length; i++) {
        if (!Number.isFinite(vec[i])) throw new Error(`Invalid vector value for ${where} at index ${i}: ${vec[i]}`);
      }
      return Buffer.from(vec.buffer);
    });
  }

  search(queryVector: Float32Array, limit: number): EmbeddingSearchResult[] {
    if (limit <= 0) return [];
    if (queryVector.length !== this.dims) {
      logWarn(
        `[embedding-store] Search query dimension mismatch: expected ${this.dims}, got ${queryVector.length}`,
      );
      return [];
    }

    try {
      const buf = Buffer.from(queryVector.buffer, queryVector.byteOffset, queryVector.byteLength);
      const rows = this.db.prepare(
        'SELECT instruction_id, distance FROM embeddings WHERE embedding MATCH ? ORDER BY distance LIMIT ?',
      ).all(buf, limit) as Array<{ instruction_id: string; distance: number }>;

      return rows.map(r => ({
        id: r.instruction_id,
        distance: r.distance,
      }));
    } catch (err) {
      logWarn(`[embedding-store] search failed: ${err instanceof Error ? err.message : 'unknown'}`);
      return [];
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Already closed
    }
  }
}
