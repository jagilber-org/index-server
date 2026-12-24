/**
 * SqliteActivityStore — persistent telemetry for dashboard time-series.
 *
 * Two tables, one database, deliberately independent of
 * INDEX_SERVER_STORAGE_BACKEND so the dashboard charts have real history in
 * both the `json` (default) and `sqlite` instruction-storage modes:
 *
 *   activity        append-only semantic events (added / modified / archived /
 *                   restored / removed / signaled). This is the *flow* series
 *                   and the only place a signal's history survives — the usage
 *                   snapshot keeps a last-write-wins `lastSignal` with no
 *                   timestamp, so `helpful` followed by `applied` erases the
 *                   `helpful` and no history can be reconstructed from it.
 *
 *   catalog_samples periodic *stock* snapshots (how many entries exist, how
 *                   they break down by signal / coverage). Each row names the
 *                   catalog it describes and the instance that wrote it
 *                   (#774): several servers share one metrics DB, and reading
 *                   their rows back as one series made the count bounce
 *                   between unrelated snapshots. Keyed on (catalog, ts) so a
 *                   re-sample of one catalog at the same millisecond replaces
 *                   rather than duplicates, while another catalog sampling in
 *                   that millisecond keeps its own row (#781).
 *
 * Replaces the previous BufferRing JSONL persistence for catalog history,
 * which appended the whole ring on every write: the on-disk file had grown to
 * 17,094 records carrying only 312 distinct samples (2.0 MB for three days).
 *
 * Uses the Node.js built-in node:sqlite (DatabaseSync). No third-party deps.
 */

import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

/** Semantic activity event types. Keep in sync with ACTIVITY_TYPES. */
export type ActivityType =
  | 'added'
  | 'modified'
  | 'archived'
  | 'restored'
  | 'removed'
  | 'signaled';

export const ACTIVITY_TYPES: readonly ActivityType[] = Object.freeze([
  'added',
  'modified',
  'archived',
  'restored',
  'removed',
  'signaled',
]);

export interface ActivityEvent {
  /** Epoch milliseconds. */
  ts: number;
  type: ActivityType;
  instructionId?: string | null;
  /** Only meaningful for type='signaled'. */
  signal?: string | null;
  /** Previous signal value, so signal *transitions* are recoverable. */
  prevSignal?: string | null;
  /** Server instance identifier, for per-instance attribution. */
  instance?: string | null;
  correlationId?: string | null;
}

export interface CatalogSampleRow {
  ts: number;
  indexCount: number;
  usageTotal: number;
  /** Entries carrying any signal. Equals the sum of the four sig* buckets. */
  signalCount: number;
  sigApplied: number;
  sigHelpful: number;
  sigNotRelevant: number;
  sigOutdated: number;
  /** Entries retrieved at least once but carrying no signal. */
  retrievedOnly: number;
  /** Entries never retrieved and never signaled. */
  neverUsed: number;
  /**
   * Which catalog this sample describes (see `resolveCatalogId`). Null on rows
   * written before #774, which cannot be attributed to any catalog.
   */
  catalog?: string | null;
  /** Server instance that took the sample (`getInstanceId()`), for diagnosis. */
  instance?: string | null;
}

/**
 * Catalog samples covering one requested time window, downsampled to a point
 * budget (see `SqliteActivityStore.getSampleWindow`).
 */
export interface CatalogSampleWindow {
  /** Ascending by ts. Every row is a real stored observation. */
  rows: CatalogSampleRow[];
  /** Observations stored inside the window (for the requested catalog), before downsampling. */
  total: number;
  /** Bucket width used to downsample; 0 when every observation is returned. */
  bucketMs: number;
  /** Oldest retained observation for the requested catalog (or the whole table without one); null when none. */
  oldestTs: number | null;
}

/** One time bucket of activity counts. */
export interface ActivityBucket {
  /** Bucket start, epoch ms. */
  ts: number;
  added: number;
  modified: number;
  archived: number;
  restored: number;
  removed: number;
  signaled: number;
  /** Signaled split by signal value. */
  signals: Record<string, number>;
}

export const ACTIVITY_DDL = `
CREATE TABLE IF NOT EXISTS activity (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  instruction_id TEXT,
  signal TEXT,
  prev_signal TEXT,
  instance TEXT,
  correlation_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity(ts);
CREATE INDEX IF NOT EXISTS idx_activity_type_ts ON activity(type, ts);
CREATE INDEX IF NOT EXISTS idx_activity_instance_ts ON activity(instance, ts);

${catalogSamplesDdl('catalog_samples')}

CREATE INDEX IF NOT EXISTS idx_catalog_samples_ts ON catalog_samples(ts);
`;

/**
 * Stored catalog of a sample that names none: rows written before #774, which
 * no catalog can claim. A key column cannot usefully hold NULL (SQLite treats
 * every NULL as distinct, so they would never upsert), so the store keeps them
 * under '' and reads them back as null. No catalog id resolves to ''.
 */
const UNATTRIBUTED = '';

/** Columns of catalog_samples, in table order. */
const SAMPLE_COLUMNS = [
  'ts', 'index_count', 'usage_total', 'signal_count',
  'sig_applied', 'sig_helpful', 'sig_not_relevant', 'sig_outdated',
  'retrieved_only', 'never_used', 'catalog', 'instance',
] as const;

function catalogSamplesDdl(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
  ts INTEGER NOT NULL,
  index_count INTEGER NOT NULL,
  usage_total INTEGER NOT NULL,
  signal_count INTEGER NOT NULL,
  sig_applied INTEGER NOT NULL DEFAULT 0,
  sig_helpful INTEGER NOT NULL DEFAULT 0,
  sig_not_relevant INTEGER NOT NULL DEFAULT 0,
  sig_outdated INTEGER NOT NULL DEFAULT 0,
  retrieved_only INTEGER NOT NULL DEFAULT 0,
  never_used INTEGER NOT NULL DEFAULT 0,
  catalog TEXT NOT NULL DEFAULT '',
  instance TEXT,
  PRIMARY KEY (catalog, ts)
);`;
}

// busy_timeout first, so the WAL switch waits for another process (see PRAGMAS in sqliteSchema.ts).
const ACTIVITY_PRAGMAS = `
PRAGMA busy_timeout=5000;
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
`;

function toSampleRow(r: Record<string, unknown>): CatalogSampleRow {
  return {
    ts: Number(r.ts),
    indexCount: Number(r.index_count) || 0,
    usageTotal: Number(r.usage_total) || 0,
    signalCount: Number(r.signal_count) || 0,
    sigApplied: Number(r.sig_applied) || 0,
    sigHelpful: Number(r.sig_helpful) || 0,
    sigNotRelevant: Number(r.sig_not_relevant) || 0,
    sigOutdated: Number(r.sig_outdated) || 0,
    retrievedOnly: Number(r.retrieved_only) || 0,
    neverUsed: Number(r.never_used) || 0,
    catalog: (r.catalog as string | null | undefined) || null,
    instance: (r.instance as string | null | undefined) ?? null,
  };
}

function sampleColumnNames(db: DatabaseSync): string[] {
  return (db.prepare('PRAGMA table_info(catalog_samples)').all() as Array<{ name: string }>).map((c) => c.name);
}

/** True once catalog_samples carries the (catalog, ts) key; false for the ts-only key it had before #781. */
function samplesKeyedByCatalog(db: DatabaseSync): boolean {
  const cols = db.prepare('PRAGMA table_info(catalog_samples)').all() as Array<{ name: string; pk: number }>;
  return cols.some((c) => c.name === 'catalog' && c.pk > 0);
}

function activityParams(ev: ActivityEvent) {
  return [
    Math.round(ev.ts),
    ev.type,
    ev.instructionId ?? null,
    ev.signal ?? null,
    ev.prevSignal ?? null,
    ev.instance ?? null,
    ev.correlationId ?? null,
  ] as const;
}

export class SqliteActivityStore {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    // Create the parent directory first — a configured path whose directory
    // does not exist otherwise fails with "unable to open database file".
    const dir = path.dirname(dbPath);
    if (dir && dir !== '.' && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(ACTIVITY_PRAGMAS);
    this.db.exec(ACTIVITY_DDL);
    this.rekeySamples();
  }

  /**
   * Bring an older catalog_samples table up to the (catalog, ts) key (#781).
   * `CREATE TABLE IF NOT EXISTS` leaves an existing table alone, and SQLite
   * cannot alter a primary key, so a table keyed on ts alone — with or without
   * #774's identity columns — is rebuilt: copy into the new shape, drop, rename.
   * Rows without a catalog move to UNATTRIBUTED; none is dropped.
   *
   * The rebuild runs under BEGIN IMMEDIATE, which waits on busy_timeout for
   * another process's write lock, and re-reads the shape once it holds the
   * lock: a process that lost the race finds the table already rekeyed and
   * does nothing. Opening an up-to-date table only reads PRAGMA table_info.
   */
  private rekeySamples(): void {
    if (samplesKeyedByCatalog(this.db)) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!samplesKeyedByCatalog(this.db)) {
        const have = new Set(sampleColumnNames(this.db));
        const source = SAMPLE_COLUMNS.map((c) => {
          if (c === 'catalog') return have.has(c) ? `COALESCE(catalog, '${UNATTRIBUTED}')` : `'${UNATTRIBUTED}'`;
          if (have.has(c)) return c;
          return c === 'instance' ? 'NULL' : '0';
        });
        this.db.exec(catalogSamplesDdl('catalog_samples_rekey'));
        this.db.exec(
          `INSERT INTO catalog_samples_rekey (${SAMPLE_COLUMNS.join(', ')})
           SELECT ${source.join(', ')} FROM catalog_samples`,
        );
        // Drops the old table's indexes with it, including #774's (catalog, ts)
        // index, which the new primary key makes redundant.
        this.db.exec('DROP TABLE catalog_samples');
        this.db.exec('ALTER TABLE catalog_samples_rekey RENAME TO catalog_samples');
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_catalog_samples_ts ON catalog_samples(ts)');
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  }

  /** Append one activity event. */
  recordActivity(ev: ActivityEvent): void {
    this.prepareInsert().run(...activityParams(ev));
  }

  /**
   * Append many events in one transaction: all or none are stored.
   *
   * Each `recordActivity` is its own autocommit transaction, so a 10k-id bulk
   * import made 10k commits on the event loop (#776).
   */
  recordActivities(events: readonly ActivityEvent[]): void {
    if (!events.length) return;
    const ins = this.prepareInsert();
    this.db.exec('BEGIN');
    try {
      for (const ev of events) ins.run(...activityParams(ev));
      this.db.exec('COMMIT');
    } catch (error) {
      // `isTransaction` needs node >= 22.16; engines is advisory, so an older 22 can still run this.
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  }

  private prepareInsert() {
    return this.db.prepare(
      `INSERT INTO activity (ts, type, instruction_id, signal, prev_signal, instance, correlation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  /** Raw events, newest first. Primarily for the activity table / drill-down. */
  listActivity(opts: { since?: number; until?: number; type?: ActivityType; instance?: string; limit?: number } = {}): ActivityEvent[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts.since !== undefined) { conditions.push('ts >= ?'); params.push(Math.round(opts.since)); }
    if (opts.until !== undefined) { conditions.push('ts <= ?'); params.push(Math.round(opts.until)); }
    if (opts.type) { conditions.push('type = ?'); params.push(opts.type); }
    if (opts.instance) { conditions.push('instance = ?'); params.push(opts.instance); }

    let sql = 'SELECT * FROM activity';
    if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ' ORDER BY ts DESC, seq DESC LIMIT ?';
    params.push(Math.max(1, Math.min(opts.limit ?? 500, 10_000)));

    return this.db.prepare(sql).all(...params).map((r) => ({
      ts: Number(r.ts),
      type: r.type as ActivityType,
      instructionId: (r.instruction_id as string | null) ?? null,
      signal: (r.signal as string | null) ?? null,
      prevSignal: (r.prev_signal as string | null) ?? null,
      instance: (r.instance as string | null) ?? null,
      correlationId: (r.correlation_id as string | null) ?? null,
    }));
  }

  /**
   * Activity aggregated into fixed-width time buckets — the *flow* series.
   *
   * Buckets are aligned to absolute epoch multiples of bucketMs (not to
   * `since`), so the same wall-clock interval always lands in the same bucket
   * regardless of the query window. Empty buckets are omitted; callers that
   * need a dense series should fill gaps against the requested range.
   */
  bucketActivity(opts: { since: number; until?: number; bucketMs: number; instance?: string }): ActivityBucket[] {
    const bucketMs = Math.max(1, Math.round(opts.bucketMs));
    const until = opts.until ?? Date.now();

    const conditions = ['ts >= ?', 'ts <= ?'];
    const params: unknown[] = [Math.round(opts.since), Math.round(until)];
    if (opts.instance) { conditions.push('instance = ?'); params.push(opts.instance); }

    // CAST(... AS INTEGER) is load-bearing: node:sqlite binds JS numbers as
    // REAL, so a bare `(ts / ?) * ?` is floating-point division and returns
    // the original timestamp (off by ~1e-4). Every event then lands in its own
    // bucket and no aggregation happens at all.
    const rows = this.db
      .prepare(
        `SELECT CAST(ts / ? AS INTEGER) * ? AS bucket, type, signal, COUNT(*) AS n
         FROM activity
         WHERE ${conditions.join(' AND ')}
         GROUP BY bucket, type, signal
         ORDER BY bucket ASC`,
      )
      .all(bucketMs, bucketMs, ...params);

    const byBucket = new Map<number, ActivityBucket>();
    for (const r of rows) {
      const ts = Number(r.bucket);
      let b = byBucket.get(ts);
      if (!b) {
        b = { ts, added: 0, modified: 0, archived: 0, restored: 0, removed: 0, signaled: 0, signals: {} };
        byBucket.set(ts, b);
      }
      const type = r.type as ActivityType;
      const n = Number(r.n) || 0;
      // Whitelist rather than `type in b`: an unrecognised type must not be
      // able to clobber `ts` or `signals` via property injection.
      if (ACTIVITY_TYPES.includes(type)) {
        (b as unknown as Record<string, number>)[type] += n;
      }
      if (type === 'signaled') {
        const sig = (r.signal as string | null) ?? 'unspecified';
        b.signals[sig] = (b.signals[sig] || 0) + n;
      }
    }
    return [...byBucket.values()].sort((a, b) => a.ts - b.ts);
  }

  /** Per-instance activity totals over a window — powers the instance report. */
  summarizeByInstance(opts: { since: number; until?: number }): Array<{ instance: string } & Omit<ActivityBucket, 'ts'>> {
    const until = opts.until ?? Date.now();
    const rows = this.db
      .prepare(
        `SELECT COALESCE(instance, 'unknown') AS instance, type, signal, COUNT(*) AS n
         FROM activity
         WHERE ts >= ? AND ts <= ?
         GROUP BY instance, type, signal`,
      )
      .all(Math.round(opts.since), Math.round(until));

    const byInstance = new Map<string, { instance: string } & Omit<ActivityBucket, 'ts'>>();
    for (const r of rows) {
      const instance = String(r.instance);
      let acc = byInstance.get(instance);
      if (!acc) {
        acc = { instance, added: 0, modified: 0, archived: 0, restored: 0, removed: 0, signaled: 0, signals: {} };
        byInstance.set(instance, acc);
      }
      const type = r.type as ActivityType;
      const n = Number(r.n) || 0;
      if (ACTIVITY_TYPES.includes(type)) {
        (acc as unknown as Record<string, number>)[type] += n;
      }
      if (type === 'signaled') {
        const sig = (r.signal as string | null) ?? 'unspecified';
        acc.signals[sig] = (acc.signals[sig] || 0) + n;
      }
    }
    return [...byInstance.values()].sort((a, b) => a.instance.localeCompare(b.instance));
  }

  /**
   * Upsert a catalog stock sample. Keyed on (catalog, ts), so re-sampling one
   * catalog is idempotent and another catalog's sample in the same
   * millisecond is kept (#781).
   */
  recordSample(s: CatalogSampleRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO catalog_samples (
           ts, index_count, usage_total, signal_count,
           sig_applied, sig_helpful, sig_not_relevant, sig_outdated,
           retrieved_only, never_used, catalog, instance
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Math.round(s.ts),
        s.indexCount,
        s.usageTotal,
        s.signalCount,
        s.sigApplied,
        s.sigHelpful,
        s.sigNotRelevant,
        s.sigOutdated,
        s.retrievedOnly,
        s.neverUsed,
        s.catalog || UNATTRIBUTED,
        s.instance ?? null,
      );
  }

  /**
   * Catalog samples in ascending time order.
   *
   * `limit` keeps the most RECENT n samples (the tail), then returns them
   * oldest-first for direct plotting — a plain `ORDER BY ts ASC LIMIT n` would
   * return the oldest n instead, which silently pins the chart to ancient
   * history as the table grows.
   *
   * `catalog` restricts the series to one catalog's samples (#774). Rows
   * without a catalog predate attribution and are excluded: they mix every
   * instance that ever shared this DB, so no single catalog can claim them.
   * Unscoped, rows sharing a millisecond come back in catalog order (#781).
   */
  getSamples(opts: { since?: number; until?: number; limit?: number; catalog?: string } = {}): CatalogSampleRow[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts.catalog !== undefined) { conditions.push('catalog = ?'); params.push(opts.catalog); }
    if (opts.since !== undefined) { conditions.push('ts >= ?'); params.push(Math.round(opts.since)); }
    if (opts.until !== undefined) { conditions.push('ts <= ?'); params.push(Math.round(opts.until)); }

    let sql = 'SELECT * FROM catalog_samples';
    if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ' ORDER BY ts DESC, catalog DESC';
    if (opts.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(Math.max(1, Math.min(opts.limit, 100_000)));
    }

    const rows = this.db.prepare(sql).all(...params).map(toSampleRow);
    return rows.reverse();
  }

  /**
   * Catalog samples spanning the WHOLE requested window, downsampled to at
   * most `maxPoints`.
   *
   * `getSamples({ limit })` keeps the most recent n rows, so a 7d, 30d, 90d and
   * "all" request each returned the same tail once the window held more than n
   * observations (#771) — the selector changed and the chart did not. Here the
   * window is split into equal buckets and the LATEST observation in each one
   * is kept. Values are never averaged: these are stock counts, and a mean of
   * 278 and 281 is a catalog size that never existed. A bucket with no
   * observation yields no row, so missing coverage stays missing rather than
   * being filled in.
   *
   * `catalog` restricts every figure to one catalog's samples, as in
   * `getSamples` (#774): the rows, `total` and `oldestTs` all describe that
   * catalog alone. Legacy rows with a null catalog never match `catalog = ?`.
   */
  getSampleWindow(opts: { since?: number; until?: number; maxPoints: number; catalog?: string }): CatalogSampleWindow {
    const conditions: string[] = [];
    const params: Array<number | string> = [];
    if (opts.catalog !== undefined) { conditions.push('catalog = ?'); params.push(opts.catalog); }
    if (opts.since !== undefined) { conditions.push('ts >= ?'); params.push(Math.round(opts.since)); }
    if (opts.until !== undefined) { conditions.push('ts <= ?'); params.push(Math.round(opts.until)); }
    const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
    const maxPoints = Math.max(1, Math.min(Math.floor(opts.maxPoints) || 1, 100_000));

    const stats = this.db
      .prepare(`SELECT COUNT(*) AS n, MIN(ts) AS mn, MAX(ts) AS mx FROM catalog_samples${where}`)
      .get(...params) as { n?: number; mn?: number | null; mx?: number | null } | undefined;
    // Retention reach ignores the window bounds but not the catalog: another
    // catalog's older rows say nothing about how far this one's history goes.
    const oldest = (opts.catalog !== undefined
      ? this.db.prepare('SELECT MIN(ts) AS mn FROM catalog_samples WHERE catalog = ?').get(opts.catalog)
      : this.db.prepare('SELECT MIN(ts) AS mn FROM catalog_samples').get()) as { mn?: number | null } | undefined;
    const total = Number(stats?.n) || 0;
    const oldestTs = oldest?.mn === null || oldest?.mn === undefined ? null : Number(oldest.mn);

    if (total <= maxPoints) {
      const rows = this.db
        .prepare(`SELECT * FROM catalog_samples${where} ORDER BY ts ASC, catalog ASC`)
        .all(...params)
        .map(toSampleRow);
      return { rows, total, bucketMs: 0, oldestTs };
    }

    // Buckets start at the requested bound (or the first observation for an
    // open-ended request), so (ts - origin) is never negative and the CAST
    // floors. CAST is load-bearing for the same reason as in bucketActivity:
    // node:sqlite binds JS numbers as REAL, so a bare `/` never truncates.
    const origin = opts.since !== undefined ? Math.round(opts.since) : Number(stats?.mn);
    const end = opts.until !== undefined ? Math.round(opts.until) : Number(stats?.mx);
    const bucketMs = Math.max(1, Math.ceil((end - origin + 1) / maxPoints));
    // The outer query matches the whole (catalog, ts) key, never ts alone:
    // another catalog may hold a row at the same millisecond (#781). With a
    // single bare MAX(), SQLite takes `catalog` from a row holding that
    // maximum, so each pair names exactly one row per bucket, and that row
    // already passed the catalog/window filter.
    const rows = this.db
      .prepare(
        `SELECT * FROM catalog_samples WHERE (catalog, ts) IN (
           SELECT catalog, MAX(ts) FROM catalog_samples${where}
           GROUP BY CAST((ts - ?) / ? AS INTEGER)
         ) ORDER BY ts ASC`,
      )
      .all(...params, origin, bucketMs)
      .map(toSampleRow);
    return { rows, total, bucketMs, oldestTs };
  }

  /** Total sample count — used by health/diagnostics. */
  countSamples(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM catalog_samples').get() as { n?: number } | undefined;
    return Number(row?.n) || 0;
  }

  /** Total activity event count — used by health/diagnostics. */
  countActivity(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM activity').get() as { n?: number } | undefined;
    return Number(row?.n) || 0;
  }

  /**
   * Delete rows older than `cutoffMs`. Returns rows removed per table.
   * Retention is time-based rather than count-based so the chart's x-range is
   * predictable regardless of sampling cadence or event volume.
   */
  prune(cutoffMs: number): { activity: number; samples: number } {
    const cutoff = Math.round(cutoffMs);
    const activity = this.db.prepare('DELETE FROM activity WHERE ts < ?').run(cutoff).changes;
    const samples = this.db.prepare('DELETE FROM catalog_samples WHERE ts < ?').run(cutoff).changes;
    return { activity, samples };
  }

  /**
   * Checkpoint the WAL into the main database file.
   *
   * node:sqlite's DatabaseSync never auto-checkpoints, so without this call
   * ALL data lives in the WAL file exclusively. That has two consequences:
   *   1. External tools (sqlite3 CLI from a different build, backup scripts)
   *      that open the database may not see WAL-only data if the SHM state
   *      is stale or the SQLite version differs.
   *   2. The WAL grows without bound until the connection closes.
   *
   * PASSIVE never blocks writers — it checkpoints only pages that are not
   * currently in use. Called alongside prune so the cadence is automatic.
   */
  checkpoint(): void {
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }

  /**
   * Import rows from another activity database (e.g. a legacy database left
   * behind after a STATE_ROOT migration). Only rows older than the target's
   * oldest are taken, so re-running is idempotent: for activity, older than
   * the oldest event; for samples, older than the oldest sample of the same
   * catalog (#827).
   */
  importFrom(sourcePath: string): { activity: number; samples: number } {
    if (!fs.existsSync(sourcePath)) return { activity: 0, samples: 0 };

    let sourceDb: DatabaseSync;
    try {
      sourceDb = new DatabaseSync(sourcePath, { readOnly: true } as never);
    } catch {
      return { activity: 0, samples: 0 };
    }

    let activity = 0;
    let samples = 0;
    try {
      const hasTables = sourceDb
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('activity','catalog_samples')")
        .all()
        .map((r) => (r as { name: string }).name);

      if (hasTables.includes('activity')) {
        const minTs = this.db.prepare('SELECT MIN(ts) AS mn FROM activity').get() as { mn: number | null } | undefined;
        const cutoff = minTs?.mn ?? Number.MAX_SAFE_INTEGER;
        const rows = sourceDb.prepare('SELECT * FROM activity WHERE ts < ? ORDER BY ts ASC').all(cutoff);
        const ins = this.db.prepare(
          `INSERT OR IGNORE INTO activity (ts, type, instruction_id, signal, prev_signal, instance, correlation_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of rows) {
          ins.run(r.ts, r.type, r.instruction_id ?? null, r.signal ?? null, r.prev_signal ?? null, r.instance ?? null, r.correlation_id ?? null);
          activity++;
        }
      }

      if (hasTables.includes('catalog_samples')) {
        // Cut off per catalog: the table holds several catalogs' series, so one
        // catalog's history (or one old unattributed row) must not hide another's.
        const oldest = new Map(
          (this.db.prepare('SELECT catalog, MIN(ts) AS mn FROM catalog_samples GROUP BY catalog').all() as Array<{ catalog: string; mn: number }>)
            .map((r) => [r.catalog, r.mn]),
        );
        const rows = sourceDb.prepare('SELECT * FROM catalog_samples ORDER BY ts ASC').all()
          .filter((r) => Number(r.ts) < (oldest.get((r.catalog as string | null | undefined) || UNATTRIBUTED) ?? Number.MAX_SAFE_INTEGER));
        const ins = this.db.prepare(
          `INSERT OR IGNORE INTO catalog_samples (
             ts, index_count, usage_total, signal_count,
             sig_applied, sig_helpful, sig_not_relevant, sig_outdated,
             retrieved_only, never_used, catalog, instance
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of rows) {
          ins.run(r.ts, r.index_count, r.usage_total, r.signal_count,
            r.sig_applied ?? 0, r.sig_helpful ?? 0, r.sig_not_relevant ?? 0, r.sig_outdated ?? 0,
            r.retrieved_only ?? 0, r.never_used ?? 0, r.catalog || UNATTRIBUTED, r.instance ?? null);
          samples++;
        }
      }
    } finally {
      try { sourceDb.close(); } catch { /* already closed */ }
    }
    return { activity, samples };
  }

  /** Timestamp of the oldest activity event, or null when there is none. */
  oldestActivityTs(): number | null {
    const row = this.db.prepare('SELECT MIN(ts) AS mn FROM activity').get() as { mn: number | null } | undefined;
    return row?.mn ?? null;
  }

  /**
   * Count activity events in another database, opened read-only, at or after
   * `since` that this database does not hold (#638). Events match on the merge
   * script's key, `(ts, type, instruction_id, instance, correlation_id)` with
   * NULL and '' equal, so the count is what `merge-activity-dbs.mjs` would add
   * and falls to 0 once it has run. 0 when the source is absent or has no
   * activity table.
   */
  countActivityMissingFrom(sourcePath: string, since: number): number {
    if (!fs.existsSync(sourcePath)) return 0;
    const sourceDb = new DatabaseSync(sourcePath, { readOnly: true } as never);
    try {
      const hasActivity = sourceDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='activity'").get();
      if (!hasActivity) return 0;
      const rows = sourceDb.prepare('SELECT ts, type, instruction_id, instance, correlation_id FROM activity WHERE ts >= ?')
        .all(Math.round(since)) as Array<{ ts: number; type: string; instruction_id: string | null; instance: string | null; correlation_id: string | null }>;
      const present = this.db.prepare(
        `SELECT 1 FROM activity WHERE ts = ? AND type = ? AND COALESCE(instruction_id, '') = ?
           AND COALESCE(instance, '') = ? AND COALESCE(correlation_id, '') = ? LIMIT 1`,
      );
      let missing = 0;
      for (const r of rows) {
        if (!present.get(r.ts, r.type, r.instruction_id ?? '', r.instance ?? '', r.correlation_id ?? '')) missing++;
      }
      return missing;
    } finally {
      try { sourceDb.close(); } catch { /* already closed */ }
    }
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }
}
