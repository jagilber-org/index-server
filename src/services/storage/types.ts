/**
 * IInstructionStore — Storage abstraction for instruction persistence.
 *
 * Implementations:
 * - JsonFileStore: JSON-file-per-instruction (default, current behavior)
 * - SqliteStore: SQLite database (opt-in via INDEX_SERVER_STORAGE_BACKEND=sqlite)
 *
 * IndexContext delegates all storage I/O through this interface.
 * Queries, search, and usage tracking are backend-agnostic.
 */

import { InstructionEntry, ArchiveReason, ArchiveSource } from '../../models/instruction.js';
import type { CaptureMeta, RevisionAccess } from './revisionTypes.js';

// ── Query & Filter Types ─────────────────────────────────────────────────────

/** Options for listing instructions with filters. */
export interface ListOptions {
  category?: string;
  contentType?: string;
}

/** Options for complex multi-filter queries. */
export interface QueryOptions {
  text?: string;
  categoriesAny?: string[];
  categoriesAll?: string[];
  excludeCategories?: string[];
  contentType?: string;
  priorityMin?: number;
  priorityMax?: number;
  priorityTiers?: string[];
  requirements?: string[];
  offset?: number;
  limit?: number;
}

/** Options for scoped listing (workspace/user/team). */
export interface ScopedListOptions {
  userId?: string;
  workspaceId?: string;
  teamIds?: string[];
}

/** Options for keyword search. */
export interface SearchOptions {
  keywords: string[];
  includeCategories?: boolean;
  caseSensitive?: boolean;
  limit?: number;
}

/** A single search result with relevance score. */
export interface SearchResult {
  id: string;
  score: number;
}

// ── Usage Types ──────────────────────────────────────────────────────────────

/** Persisted usage record for an instruction. */
export interface UsagePersistRecord {
  usageCount?: number;
  firstSeenTs?: string;
  lastUsedAt?: string;
  lastAction?: string;
  lastSignal?: string;
  lastComment?: string;
}

/** Options for tracking a usage event. */
export interface UsageTrackOptions {
  action?: string;
  signal?: string;
  comment?: string;
}

// ── Load Result ──────────────────────────────────────────────────────────────

/** Result of loading the full instruction set. */
export interface LoadResult {
  entries: InstructionEntry[];
  hash: string;
  errors: { file: string; error: string }[];
  debug?: {
    scanned: number;
    accepted: number;
    skipped: number;
    trace?: { file: string; accepted: boolean; reason?: string }[];
  };
  summary?: {
    scanned: number;
    accepted: number;
    skipped: number;
    reasons: Record<string, number>;
    cacheHits?: number;
    hashHits?: number;
  };
}

// ── Archive Types ────────────────────────────────────────────────────────────

/**
 * Metadata supplied to {@link IInstructionStore.archive} when archiving an
 * instruction. All fields are optional; the store fills sensible defaults
 * (`archivedAt = now`, `restoreEligible = true`) when fields are omitted.
 *
 * @remarks
 * - `archivedBy` identifies the agent/operator that triggered the archive.
 * - `archiveReason` is the closed taxonomy describing *why* the entry was
 *   archived (deprecated, superseded, duplicate-merge, manual, legacy-scope).
 * - `archiveSource` identifies the lifecycle pathway (groom, remove, archive,
 *   import-migration).
 * - `restoreEligible: false` permanently locks the entry out of `restore()`.
 */
export interface ArchiveMeta {
  /** Identifier of the agent / operator that archived this entry. */
  archivedBy?: string;
  /** Closed-enum reason for the archive event. */
  archiveReason?: ArchiveReason;
  /** Which lifecycle pathway produced the archive event. */
  archiveSource?: ArchiveSource;
  /** Whether the entry may be restored. Default `true`. */
  restoreEligible?: boolean;
  /** Override timestamp (ISO 8601). Defaults to current time when omitted. */
  archivedAt?: string;
}

/**
 * Options for listing archived entries.
 * Filters are AND-combined; omitted filters do not constrain the result.
 */
export interface ListArchivedOpts {
  /** Filter by archive reason. */
  reason?: ArchiveReason;
  /** Filter by archive source. */
  source?: ArchiveSource;
  /** Filter by archiver identity. */
  archivedBy?: string;
  /** Filter by restore eligibility flag. */
  restoreEligible?: boolean;
  /** Maximum results to return. */
  limit?: number;
  /** Pagination offset. */
  offset?: number;
}

/**
 * Restore conflict-resolution mode.
 * - `reject` (default): throw when an active entry with the same id exists.
 * - `overwrite`: replace the active entry with the archived payload.
 */
export type RestoreMode = 'reject' | 'overwrite';

/** Options for {@link IInstructionStore.restore} (Epic #668 S5). */
export interface RestoreOptions {
  /**
   * With mode 'overwrite' and capture on, the displaced active record is kept
   * as a revision in the restore's own critical section, when its content
   * differs from the restored payload (design §8).
   */
  capture?: CaptureMeta;
}

/**
 * Options for {@link IInstructionStore.remove} (Epic #668 S7, design §8.1). Both
 * act in the delete's own critical section; the high-water record is raised
 * either way. Callers pass at most one, and only for an id that passes the
 * §6.1 path function (revisionPaths.isRevisionId).
 */
export interface RemoveOptions {
  /** The default index_remove: with capture on, the deleted record is kept as a revision. */
  capture?: CaptureMeta;
  /** An explicit purge: every revision and event of the id is deleted with the record (journaled on JSON). */
  eraseHistory?: boolean;
}

/** Options for {@link IInstructionStore.updateArchived} (Epic #668 S5). */
export interface ArchivedEditOptions {
  /** Compare-and-swap against the archived record's contentRevision (design §5.2). */
  expectedRevision?: number;
  /** On a material change with capture on, the displaced archived record is kept as a revision. */
  capture?: CaptureMeta;
}

// ── Write Types (#682) ───────────────────────────────────────────────────────

/** Options for {@link IInstructionStore.write}. */
export interface WriteOptions {
  /** Fail (duplicate) instead of replacing an existing id. */
  createOnly?: boolean;
  /**
   * Compare-and-swap: write only if the persisted row is at this
   * contentRevision. A missing row never matches.
   */
  expectedRevision?: number;
  /**
   * Migration only (JSON<->SQLite): persist entry.contentRevision verbatim
   * instead of computing it, so moving a catalog does not renumber it.
   */
  preserveRevision?: boolean;
  /**
   * Revision capture (Epic #668 S3/S4): on a material change to an existing
   * row, the displaced pre-image is stored as a revision in the same critical
   * section as the write. Ignored unless INDEX_SERVER_REVISION_HISTORY_ENABLED
   * is on, on a no-op write, on a create, and with preserveRevision.
   */
  capture?: CaptureMeta;
}

/** Result of {@link IInstructionStore.write}. */
export interface WriteOutcome {
  /** The contentRevision now persisted for the entry. */
  contentRevision: number;
  /** False when the canonical content projection did not change (no bump). */
  contentChanged: boolean;
  /** The revision number captured as history by this write, when one was. */
  captured?: number;
}

// ── Storage Interface ────────────────────────────────────────────────────────

/**
 * Storage backend interface for the instruction index.
 *
 * All methods are synchronous unless otherwise noted (matching current
 * IndexContext behavior). Async methods are marked with Promise return types.
 *
 * @remarks
 * Implementations must ensure:
 * - `load()` is idempotent and safe to call multiple times
 * - `write()` is atomic (entry is fully written or not at all)
 * - `remove()` tolerates missing IDs (no-op, no throw)
 * - `computeHash()` returns identical hashes for identical entry sets
 * - `get()` returns null for missing IDs (no throw)
 */
export interface IInstructionStore {
  // ── Lifecycle ────────────────────────────────────────────────────────

  /**
   * Load all instructions from the backing store.
   * @returns Load result with entries, hash, and diagnostics.
   */
  load(): LoadResult;

  /**
   * Close the store and release resources (e.g., DB connections).
   * No-op for file-based stores.
   */
  close(): void;

  // ── CRUD ─────────────────────────────────────────────────────────────

  /**
   * Get a single instruction by ID.
   * @param id - Instruction ID.
   * @returns The entry, or null if not found.
   */
  get(id: string): InstructionEntry | null;

  /**
   * Write (create or update) an instruction. The store assigns contentRevision
   * (see contentRevision.ts) in the same critical section as the write.
   * @param entry - The instruction to persist. Its contentRevision is ignored
   *   unless `opts.preserveRevision` is set.
   * @param opts - See {@link WriteOptions}.
   * @returns The persisted revision and whether the content changed.
   * @throws PreconditionFailedError when `opts.expectedRevision` does not match
   *   the persisted row; nothing is written.
   */
  write(entry: InstructionEntry, opts?: WriteOptions): WriteOutcome;

  /**
   * Remove an instruction by ID. No-op if not found.
   * @param id - Instruction ID to remove.
   * @param opts - Keep or erase the id's history (Epic #668 S7); see {@link RemoveOptions}.
   */
  remove(id: string, opts?: RemoveOptions): void;

  // ── Queries ──────────────────────────────────────────────────────────

  /**
   * List instructions with optional category/contentType filter.
   * @param opts - Filter options.
   * @returns Array of matching entries.
   */
  list(opts?: ListOptions): InstructionEntry[];

  /**
   * Complex multi-filter query with pagination.
   * @param opts - Query options.
   * @returns Array of matching entries (paginated).
   */
  query(opts: QueryOptions): InstructionEntry[];

  /**
   * List instructions scoped to a user, workspace, or team.
   * @param opts - Scoping options.
   * @returns Array of matching entries.
   */
  listScoped(opts: ScopedListOptions): InstructionEntry[];

  /**
   * Search instructions by keywords with relevance scoring.
   * @param opts - Search options with keywords.
   * @returns Array of { id, score } sorted by relevance descending.
   */
  search(opts: SearchOptions): SearchResult[];

  /**
   * Get all unique categories with occurrence counts.
   * @returns Map of category name → count.
   */
  categories(): Map<string, number>;

  // ── Integrity ────────────────────────────────────────────────────────

  /**
   * Compute deterministic governance hash over all entries.
   * Must return identical hash for identical entry sets regardless of backend.
   * @returns SHA256 hex string.
   */
  computeHash(): string;

  /**
   * Get the count of loaded instructions.
   */
  count(): number;

  // ── Archive Lifecycle ────────────────────────────────────────────────

  /**
   * Move an active entry to the archive store. Atomic: the entry must vanish
   * from active storage and appear in archive storage in the same operation,
   * or neither.
   *
   * @param id - Active instruction id to archive.
   * @param meta - Archive metadata (reason, source, archivedBy, etc.).
   * @returns The archived entry (with archive metadata populated).
   * @throws If no active entry exists with the given id.
   * @throws If the archive write fails (active entry is left intact).
   */
  archive(id: string, meta?: ArchiveMeta): InstructionEntry;

  /**
   * Move an archived entry back to active storage. Atomic.
   *
   * @param id - Archived instruction id to restore.
   * @param mode - Collision behaviour when an active entry with the same id
   *   already exists. Defaults to `'reject'`.
   * @param opts - See {@link RestoreOptions}.
   * @returns The restored active entry (archive metadata cleared).
   * @throws If no archived entry exists with the given id.
   * @throws If `restoreEligible === false` on the archived entry.
   * @throws If an active entry with the same id already exists and
   *   `mode !== 'overwrite'`.
   */
  restore(id: string, mode?: RestoreMode, opts?: RestoreOptions): InstructionEntry;

  /**
   * Delete an archived entry and, on both backends, every revision and event
   * of its id (design §8.1). No-op if the id is not present in the archive store.
   *
   * @param id - Archived instruction id to purge.
   */
  purge(id: string): void;

  /**
   * Update an archived entry in place without round-tripping through the
   * active surface. The entry must already exist in the archive store. The
   * archive metadata fields (archivedAt, archivedBy, archiveReason,
   * archiveSource, restoreEligible) on the supplied payload are honored;
   * callers are expected to preserve them from the original archived record.
   *
   * @param entry - The full archived entry to persist.
   * @param opts - See {@link ArchivedEditOptions}.
   * @returns The persisted archived entry, with its contentRevision.
   * @throws If no archived entry exists with `entry.id`.
   * @throws PreconditionFailedError when `opts.expectedRevision` does not match; nothing is written.
   */
  updateArchived(entry: InstructionEntry, opts?: ArchivedEditOptions): InstructionEntry;

  /**
   * Get a single archived entry by id.
   *
   * @param id - Archived instruction id.
   * @returns The entry, or `null` if not found in the archive store.
   */
  getArchived(id: string): InstructionEntry | null;

  /**
   * List archived entries with optional filters.
   *
   * @param opts - Filter / pagination options.
   * @returns Array of matching archived entries.
   */
  listArchived(opts?: ListArchivedOpts): InstructionEntry[];

  /**
   * Count entries in the archive store.
   *
   * @returns Number of archived entries.
   */
  countArchived(): number;

  /**
   * Compute deterministic hash over the archive set.
   * Must match across backends for the same archive content (same projection
   * ordering as {@link computeHash}).
   *
   * @returns SHA256 hex string.
   */
  computeArchiveHash(): string;

  // ── Revision history (Epic #668) ─────────────────────────────────────

  /**
   * Revision history with this store's per-id critical section, for the
   * retention engine (S8, revisionRetention.ts).
   * @returns The store's {@link RevisionAccess}.
   */
  revisionAccess(): RevisionAccess;
}

// ── Embedding Store Interface ────────────────────────────────────────────────

/**
 * Persisted embedding cache format (backwards-compatible: entryHashes is optional).
 */
export interface EmbeddingCacheData {
  indexHash: string;
  modelName?: string;
  /**
   * Per-entry cache keys: sha256(derivationVersion + the exact text that was
   * embedded), see embeddingKeyFor (#675). A vector is reused only when its key
   * matches the current text. Stores written before #675 hold body sourceHash
   * values here, which never match, so they are re-embedded once.
   */
  entryHashes?: Record<string, string>;
  embeddings: Record<string, number[]>;
  derivationVersion?: number;
}

// ── Body chunks (#676, design #750 section 7) ────────────────────────────────

/**
 * The #716-style key of one chunk's embedded text (design section 7.2):
 * sha256 over the chunk derivation version, the geometry and the chunk text.
 * The chunker computes it; the store only stores and compares it.
 */
export type ChunkTextKey = string;

/**
 * Most rows one chunk write transaction inserts or deletes (design section
 * 7.4): a short write lock never delays a #702 quarantine for long. 100 vec0
 * inserts take about 5 ms. Here rather than in the SQLite store so the config
 * layer can bound INDEX_SERVER_SEMANTIC_MAX_CHUNKS without loading the store.
 */
export const MAX_CHUNK_ROWS_PER_TX = 100;

/** One body-chunk vector, as written through {@link IEmbeddingStore.replaceChunksForEntry}. */
export interface EmbeddingChunkRow {
  instructionId: string;
  /** 0-based window index within the entry's body. */
  chunkIx: number;
  textKey: ChunkTextKey;
  /** Token window [tokenStart, tokenEnd) of the body the chunk was cut from. */
  tokenStart: number;
  tokenEnd: number;
  vector: ArrayLike<number>;
}

/** Chunk metadata as loaded: an {@link EmbeddingChunkRow} without its vector. */
export type EmbeddingChunkMeta = Omit<EmbeddingChunkRow, 'vector'>;

/**
 * Version stamps of the chunk set (design section 7.2; amendment D: chunks
 * are versioned on their own key, not DERIVATION_VERSION). A change to any
 * field discards every chunk row; see {@link IEmbeddingStore.setChunkStamp}.
 * The chunk text key covers derivation and geometry but not the model, so
 * the model is stamped here (S2 gate). A later field (S8's model revision)
 * joins the same comparison.
 */
export interface EmbeddingChunkStamp {
  /** chunkGeometryKey(geometry) from embeddingChunker. */
  geometry: string;
  /** String(CHUNK_DERIVATION_VERSION) from embeddingChunker. */
  derivation: string;
  /** The embedding model the chunk vectors were computed with. */
  model: string;
}

/**
 * Every chunk row from one read transaction, packed: row `i`'s vector is
 * `vectors.subarray(i * dims, (i + 1) * dims)`. `generation` is read in the
 * same transaction, so it names exactly the commit these rows came from.
 */
export interface EmbeddingChunkSnapshot {
  generation: string;
  dims: number;
  /** Absent keys read as undefined: no chunk set has been stamped yet. */
  stamp: Partial<EmbeddingChunkStamp>;
  /** Sorted by instructionId, then chunkIx. */
  rows: EmbeddingChunkMeta[];
  vectors: Float32Array;
}

/** What a chunk write changed. Both zero is a no-op: nothing written, generation unchanged. */
export interface ChunkWriteResult {
  written: number;
  deleted: number;
}

/** A single embedding search result with distance score. */
export interface EmbeddingSearchResult {
  id: string;
  distance: number;
}

/**
 * Storage backend interface for embedding vectors.
 *
 * Implementations:
 * - JsonEmbeddingStore: Flat JSON file (default, current behavior)
 * - SqliteEmbeddingStore: sqlite-vec vec0 virtual table
 */
export interface IEmbeddingStore {
  /**
   * Load cached embedding data from the backing store.
   * @returns The cached data, or null if no data exists.
   */
  load(): EmbeddingCacheData | null;

  /**
   * Save embedding data to the backing store.
   * @param data - The embedding cache data to persist.
   */
  save(data: EmbeddingCacheData): void;

  /**
   * Cheap change token for the persisted vectors (issue #743), read on every
   * search so a process that holds vectors in memory calls {@link load} again
   * only when the token moved. SqliteEmbeddingStore moves it on every save, by
   * any process, in the same transaction as the vectors; for other stores it
   * is best-effort and can miss a change. A miss costs re-embeds, never a
   * stale vector: reuse is gated by the #716 text key, not by this token.
   * Optional: a store without it is re-loaded on every call.
   */
  generation?(): string;

  /**
   * Search for the nearest vectors to a query vector (KNN).
   * @param queryVector - The query embedding vector.
   * @param limit - Maximum number of results to return.
   * @returns Array of { id, distance } sorted by distance ascending.
   */
  search(queryVector: Float32Array, limit: number): EmbeddingSearchResult[];

  // ── Body chunks (#676). Optional: a store without them is summary-only
  // (JsonEmbeddingStore, design section 3). Every write below moves
  // generation() in the same transaction as its rows, and only when a row
  // changed.

  /**
   * True when the chunk tables exist. A read-only open never creates them
   * (#705); it re-checks, so tables a writer creates later are noticed.
   */
  chunksAvailable?(): boolean;

  /**
   * Every chunk row, in one read transaction. Null when the chunk tables do
   * not exist (a read-only open of a DB no writer has migrated).
   */
  loadChunks?(): EmbeddingChunkSnapshot | null;

  /**
   * Make `rows` the complete chunk set of `instructionId`, atomically: stored
   * rows whose chunkIx is absent from `rows` are deleted, and rows identical
   * to the stored ones are left untouched. At most MAX_CHUNK_ROWS_PER_TX rows.
   * @throws On a read-only store, invalid rows, or too many rows; nothing is written.
   */
  replaceChunksForEntry?(instructionId: string, rows: EmbeddingChunkRow[]): ChunkWriteResult;

  /**
   * Delete every chunk of each id (prune by entry), in transactions of at most
   * MAX_CHUNK_ROWS_PER_TX deleted rows; one entry's rows are never split.
   * @throws On a read-only store.
   */
  deleteChunksForEntries?(instructionIds: string[]): ChunkWriteResult;

  /**
   * Record the chunk stamp. When it differs from the stored one, every chunk
   * row is deleted in the same transaction, so rows of an old geometry,
   * derivation or model are never served under a new stamp. An equal stamp is
   * a no-op.
   * @throws On a read-only store.
   */
  setChunkStamp?(stamp: EmbeddingChunkStamp): ChunkWriteResult;

  /**
   * Close the store and release resources.
   */
  close(): void;
}
