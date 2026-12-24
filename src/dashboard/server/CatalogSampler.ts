import path from 'path';
import type { IndexState } from '../../services/indexContext.js';
import type { UsagePersistRecord } from '../../services/indexUsage.js';
import type { CatalogSample } from './metricsAggregation.js';
import { BufferRing, OverflowStrategy } from '../../utils/BufferRing.js';
import {
  getCatalogSampleWindow,
  getCatalogSamples,
  getInstanceId,
  recordCatalogSample,
  type CatalogSampleRow,
  type CatalogSampleWindow,
} from '../../services/activityLog.js';
import { ensureLoaded, getInstructionsDir, isIndexSettling } from '../../services/indexContext.js';
import { readVersionSignal } from '../../services/indexVersionSignal.js';
import { sqliteDbPath } from '../../services/storage/storeHandles.js';
import { catalogReadiness } from '../../services/storage/catalogPreparation.js';
import { getRuntimeConfig } from '../../config/runtimeConfig.js';
import { USAGE_SIGNALS } from '../../services/protocolEnums.js';

/**
 * Identity of the catalog this process serves: the storage backend plus the
 * location that backend reads (the sqlite DB, or the instructions dir).
 *
 * Every server sharing a metrics DB writes catalog_samples into the same
 * table. Without this key the chart read them all back as one series, and
 * instances pointed at different catalogs interleaved into a count that
 * bounced 1543 <-> 1727 every few seconds (#774).
 */
export function resolveCatalogId(): string {
  const backend = getRuntimeConfig().storage?.backend ?? 'json';
  let location = path.resolve(backend === 'sqlite' ? sqliteDbPath() : getInstructionsDir());
  if (process.platform === 'win32') location = location.toLowerCase();
  return `${backend}:${location}`;
}

/**
 * Index state validated against the persisted catalog, for sampling.
 *
 * `getRawIndexState()` is whatever this process last loaded; another process's
 * add or archive never refreshes it. Sampling it let a stale instance keep
 * writing the old count next to a current instance's new one (#774).
 * `ensureLoaded()` checks the shared version signal and reloads only when it
 * moved, so an unchanged catalog costs a stat, not a reload.
 */
export function currentIndexState(): IndexState | null {
  try {
    return ensureLoaded();
  } catch {
    return null;
  }
}

/** The catalog's start-up preparation is still running (or has not started yet). */
export function isBeingPrepared(): boolean {
  const state = catalogReadiness().state;
  return state === 'idle' || state === 'preparing' || state === 'waiting';
}

/**
 * How long the shared version signal must have been still before a sample is
 * taken. Another process's bulk import moves it once per entry (an
 * `index_import` of 600 entries took ~8 s, so ~13 ms apart), and only catalog
 * mutations move it, not usage tracking, so a quiet catalog is never skipped.
 */
export const SIGNAL_QUIET_MS = 15_000;

/**
 * Current token of the shared version signal for this process's catalog: the
 * `.index-version` file (json) or the catalog DB's `index_version` row
 * (sqlite). Every process writing the catalog moves it; '' when there is none,
 * null when it is caught mid-write (see readVersionSignal).
 */
export function readCatalogSignal(): string | null {
  try {
    return readVersionSignal(getInstructionsDir());
  } catch {
    return '';
  }
}

/**
 * Milliseconds since a version token was written, or null when it carries no
 * time. Tokens are `<Date.now()>-<random>` on both backends
 * (indexVersionSignal.ts), so the age needs no mtime, which sqlite lacks.
 */
export function signalAgeMs(token: string, now: number): number | null {
  const match = /^(\d{10,})-/.exec(token);
  return match ? now - Number(match[1]) : null;
}

/**
 * The options DashboardServer builds its sampler from. Exported so the
 * production wiring is pinned by a row rather than only by review (#778).
 */
export function productionSamplerOptions(
  deps: Pick<CatalogSamplerOptions, 'loadUsageSnapshot' | 'onLogWarn' | 'onTrace'>,
): CatalogSamplerOptions {
  return { getRawIndexState: currentIndexState, readSignal: readCatalogSignal, ...deps };
}

/**
 * Map a usage signal to its CatalogSample bucket field: `not-relevant` ->
 * `sigNotRelevant`. Derived rather than hand-listed so the sampler cannot
 * drift from src/services/protocolEnums.ts (USAGE_SIGNALS).
 *
 * catalogSampler.spec.ts asserts the derived names match the declared
 * CatalogSample fields, so renaming a field without updating the enum (or vice
 * versa) fails loudly instead of silently zeroing a bucket.
 */
export function signalBucketKey(signal: string): string {
  return 'sig' + signal
    .split('-')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join('');
}

const DEFAULT_CAPACITY = 72;
const SAMPLE_INTERVAL_MS = 300_000;
/**
 * Nominal sampling cadence, published so the chart can tell a gap in
 * observations from ordinary spacing between them (#770).
 */
export const CATALOG_SAMPLE_INTERVAL_MS = SAMPLE_INTERVAL_MS;
const PRIMING_RETRY_MS = 10_000;
/** Past the quiet period, so a retry is not skipped by the write that caused it. */
const BUSY_RETRY_SLACK_MS = 1_000;

export interface CatalogSamplerOptions {
  /**
   * Index state to sample. Production passes `currentIndexState` so samples
   * describe the persisted catalog rather than this process's last load.
   */
  getRawIndexState: () => IndexState | null;
  loadUsageSnapshot: () => Record<string, UsagePersistRecord>;
  capacity?: number;
  /**
   * @deprecated Ignored. Sample history is persisted to SQLite via
   * `recordCatalogSample`; the ring is now in-memory only. Retained so
   * existing callers keep compiling.
   */
  persistPath?: string;
  onLogWarn?: (msg: string) => void;
  onTrace?: (msg: string) => void;
  /**
   * Durable-store seams (DI-1). Default to the process-global activity log;
   * tests inject to stay off the real metrics database.
   */
  recordSample?: (sample: CatalogSampleRow) => void;
  readSamples?: (opts: { since?: number; limit?: number; catalog?: string }) => CatalogSampleRow[];
  /** Windowed read; null means the store is unavailable (see getCatalogSampleWindow). */
  readSampleWindow?: (opts: { since?: number; until?: number; maxPoints: number; catalog?: string }) => CatalogSampleWindow | null;
  /**
   * Catalog the samples describe; history is read back for this catalog only.
   * Defaults to `resolveCatalogId()`, re-resolved per call so a repinned
   * instructions dir starts its own series.
   */
  catalogId?: string;
  /** Writer attribution stored on each row. Defaults to `getInstanceId()`. */
  instanceId?: string;
  /**
   * "Is the index mid-rebuild?" seam. Defaults to the process-global guard in
   * indexContext; tests inject to drive both branches without a real import.
   */
  isSettling?: () => boolean;
  /**
   * Cross-process settling seam (#778). `isSettling` sees only this process's
   * bulk mutations; another process's import moves the shared version signal
   * per entry, and reloading then reads a partial catalog. When set, a sample
   * is skipped while the signal moved within `signalQuietMs`, and discarded if
   * it moved during the state read. Production passes `readCatalogSignal`
   * (see `productionSamplerOptions`). Not defaulted, because a stubbed
   * `getRawIndexState` has no relation to the real catalog's signal.
   * null means the signal is being written; the sample is skipped as busy.
   */
  readSignal?: () => string | null;
  /** Quiet period for `readSignal`. Defaults to `SIGNAL_QUIET_MS`. */
  signalQuietMs?: number;
}

/** One requested time window of catalog history, as the chart consumes it. */
export interface CatalogHistoryWindow {
  /** Ascending by timestamp; real observations only. */
  samples: CatalogSample[];
  /** Observations inside the window before downsampling. */
  observedCount: number;
  /** Downsampling bucket width; 0 when every observation is returned. */
  bucketMs: number;
  /** Oldest retained observation, or null when nothing is retained. */
  oldestRetained: number | null;
  /** `durable` = SQLite; `memory` = this process's ring (store unavailable). */
  source: 'durable' | 'memory';
}

function rowToSample(r: CatalogSampleRow): CatalogSample {
  return {
    timestamp: r.ts,
    indexCount: r.indexCount,
    usageTotal: r.usageTotal,
    signalCount: r.signalCount,
    sigApplied: r.sigApplied,
    sigHelpful: r.sigHelpful,
    sigNotRelevant: r.sigNotRelevant,
    sigOutdated: r.sigOutdated,
    retrievedOnly: r.retrievedOnly,
    neverUsed: r.neverUsed,
  };
}

let _instance: CatalogSampler | null = null;

export function getCatalogSampler(): CatalogSampler | null {
  return _instance;
}

export function setCatalogSampler(sampler: CatalogSampler | null): void {
  _instance = sampler;
}

export class CatalogSampler {
  private ring: BufferRing<CatalogSample>;
  private opts: CatalogSamplerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private busyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private nullStateLogged = false;

  constructor(options: CatalogSamplerOptions) {
    this.opts = options;
    const capacity = options.capacity ?? DEFAULT_CAPACITY;
    // In-memory only. Durable history lives in SQLite (see recordCatalogSample).
    //
    // The ring previously persisted to metrics/catalog-history.json in append
    // mode, which rewrote ring state on every add: the on-disk file reached
    // 17,094 records representing only 312 distinct samples (2.0 MB for three
    // days of 5-minute sampling) and was never compacted.
    this.ring = new BufferRing<CatalogSample>({
      capacity,
      overflowStrategy: OverflowStrategy.DROP_OLDEST,
      maxPersistEntries: 0,
      enableIntegrityCheck: false,
      suppressPersistLog: true,
    });
  }

  private catalogId(): string {
    return this.opts.catalogId ?? resolveCatalogId();
  }

  /**
   * Take one catalog sample.
   * @returns `'recorded'` when a sample landed, `'busy'` when it was skipped
   *   because the catalog was mid-write (only waiting clears that), and
   *   `'failed'` when the state or usage snapshot could not be read.
   */
  sample(): 'recorded' | 'busy' | 'failed' {
    this.opts.onTrace?.('CatalogSampler: enter sample cycle');

    // A bulk import or backup restore grows the live state.list one entry at a
    // time, so its length mid-loop is a count the catalog never actually had.
    // Persisting one would put a permanent full-height spike on the chart (we
    // recorded index_count=2 and 112 against a real catalog of 284), and unlike
    // a missing point a wrong point cannot be distinguished from real data
    // later. A skipped tick is retried once the catalog is quiet (see tick()).
    // Checked before reading state, so the getter cannot reload mid-bulk.
    if ((this.opts.isSettling ?? isIndexSettling)()) {
      this.opts.onTrace?.('CatalogSampler: index settling (bulk mutation) — skipping sample');
      this.opts.onTrace?.('CatalogSampler: exit sample cycle');
      return 'busy';
    }

    // Start-up preparation (#867): until it ends, ensureLoaded() refuses with
    // the retryable CatalogPreparingError. On the first start of a new catalog
    // the first cycle always lands here; that is a busy catalog, not a failed
    // read, so it is retried without a WARN. A preparation that failed is a
    // real problem and still falls through to the failed read below.
    if (isBeingPrepared()) {
      this.opts.onTrace?.('CatalogSampler: catalog is being prepared — skipping sample');
      this.opts.onTrace?.('CatalogSampler: exit sample cycle');
      return 'busy';
    }

    // The same hazard from another process (#778): its import moves the shared
    // signal per entry, and the getter (ensureLoaded) would reload the partial
    // catalog it has written so far. Also checked before reading state.
    const readSignal = this.opts.readSignal;
    const signalBefore = readSignal?.();
    // Caught mid-write: '' on both sides of the read used to compare equal and
    // record another process's partial import (#829).
    if (signalBefore === null) {
      this.opts.onTrace?.('CatalogSampler: catalog signal is mid-write — skipping sample');
      this.opts.onTrace?.('CatalogSampler: exit sample cycle');
      return 'busy';
    }
    if (signalBefore !== undefined) {
      const age = signalAgeMs(signalBefore, Date.now());
      if (age !== null && Math.abs(age) < (this.opts.signalQuietMs ?? SIGNAL_QUIET_MS)) {
        this.opts.onTrace?.(`CatalogSampler: catalog changed ${age} ms ago — skipping sample`);
        this.opts.onTrace?.('CatalogSampler: exit sample cycle');
        return 'busy';
      }
    }

    const state = this.opts.getRawIndexState();

    // A write that lands between the check above and the read is still a
    // partial catalog. Discard the read if the signal moved during it.
    if (readSignal && readSignal() !== signalBefore) {
      this.opts.onTrace?.('CatalogSampler: catalog changed during the read — skipping sample');
      this.opts.onTrace?.('CatalogSampler: exit sample cycle');
      return 'busy';
    }

    if (state === null) {
      if (!this.nullStateLogged) {
        this.opts.onLogWarn?.('CatalogSampler: getRawIndexState() returned null — skipping sample');
        this.nullStateLogged = true;
      }
      this.opts.onTrace?.('CatalogSampler: exit sample cycle');
      return 'failed';
    }

    let snapshot: Record<string, UsagePersistRecord>;
    try {
      snapshot = this.opts.loadUsageSnapshot();
    } catch (err) {
      this.opts.onLogWarn?.(
        `CatalogSampler: loadUsageSnapshot failed — ${(err as Error).message}`,
      );
      this.opts.onTrace?.('CatalogSampler: exit sample cycle');
      return 'failed';
    }

    // Walk the index (not the snapshot) so every bucket shares one
    // denominator. The snapshot retains records for ids that have since been
    // removed; counting its keys made signalCount exceed indexCount.
    const indexCount = state.list.length;
    let usageTotal = 0;
    let retrievedOnly = 0;
    let neverUsed = 0;

    // Buckets are derived from USAGE_SIGNALS rather than hand-listed, so a new
    // signal value added to the protocol enum gets counted here automatically
    // instead of falling through to "unsignalled" and quietly deflating the
    // signal total.
    const signalBuckets: Record<string, number> = {};
    for (const signal of USAGE_SIGNALS) signalBuckets[signalBucketKey(signal)] = 0;

    for (const entry of state.list) {
      const used = (entry.retrievedCount || 0) + (entry.appliedCount || 0);
      usageTotal += used;

      const signal = snapshot[entry.id]?.lastSignal;
      const bucket = signal ? signalBucketKey(signal) : null;
      if (bucket !== null && bucket in signalBuckets) {
        signalBuckets[bucket]++;
      } else if (used > 0) {
        // Unsignalled: split by whether it has ever been exercised at all.
        retrievedOnly++;
      } else {
        neverUsed++;
      }
    }

    let signalCount = 0;
    for (const key of Object.keys(signalBuckets)) signalCount += signalBuckets[key];

    const sample = {
      timestamp: Date.now(),
      indexCount,
      usageTotal,
      signalCount,
      retrievedOnly,
      neverUsed,
      ...signalBuckets,
    } as CatalogSample;

    this.ring.add(sample);

    // Durable history. The ring is a hot cache bounded at DEFAULT_CAPACITY;
    // SQLite is what survives a restart and what the chart actually reads.
    (this.opts.recordSample ?? recordCatalogSample)({
      ts: sample.timestamp,
      indexCount,
      usageTotal,
      signalCount,
      retrievedOnly,
      neverUsed,
      ...signalBuckets,
      catalog: this.catalogId(),
      instance: this.opts.instanceId ?? getInstanceId(),
    } as CatalogSampleRow);

    this.opts.onTrace?.('CatalogSampler: exit sample cycle');
    return 'recorded';
  }

  /**
   * One interval tick. A sample skipped because the catalog was busy or
   * settling is retried once the quiet period has passed, until one lands; the
   * next tick cancels any retry still pending. Without it, a catalog written
   * more often than every SIGNAL_QUIET_MS skipped every 5-minute tick, and the
   * chart showed a gap nothing explained (#780). A failed read is not retried:
   * waiting does not fix it, and each retry would log another WARN.
   */
  private tick(): void {
    this.clearBusyRetry();
    this.sampleOrRetry();
  }

  private sampleOrRetry(): void {
    this.busyRetryTimer = null;
    // The outcome, not the ring length: a full ring drops its oldest sample,
    // so its length stops changing once a sample lands.
    if (this.sample() !== 'busy') return;
    const wait = (this.opts.signalQuietMs ?? SIGNAL_QUIET_MS) + BUSY_RETRY_SLACK_MS;
    this.busyRetryTimer = setTimeout(() => this.sampleOrRetry(), wait);
  }

  private clearBusyRetry(): void {
    if (this.busyRetryTimer) {
      clearTimeout(this.busyRetryTimer);
      this.busyRetryTimer = null;
    }
  }

  private primingRetry(): void {
    this.retryTimer = setTimeout(() => {
      const before = this.ring.getAll().length;
      this.sample();
      if (this.ring.getAll().length === before) {
        this.primingRetry();
      } else {
        this.retryTimer = null;
      }
    }, PRIMING_RETRY_MS);
  }

  start(): void {
    this.sample();
    if (this.ring.getAll().length === 0) {
      this.primingRetry();
    }
    this.timer = setInterval(() => this.tick(), SAMPLE_INTERVAL_MS);
  }

  stop(): void {
    this.clearBusyRetry();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * In-memory ring contents, oldest first — only the last `capacity` samples,
   * and empty after a restart.
   *
   * Deliberately NOT the durable series: `getDurableHistory()` is what the
   * chart reads. Keeping these separate matters because they answer different
   * questions ("what has this process seen" vs "what has ever been sampled"),
   * and silently widening this one would make ring capacity untestable.
   */
  getHistory(limit?: number): CatalogSample[] {
    const all = this.ring.getAll();
    if (limit !== undefined) {
      return all.slice(-limit);
    }
    return all;
  }

  /**
   * Durable sample history, oldest first.
   *
   * Reads SQLite so history survives restarts. Falls back to the ring when the
   * store is unavailable (disabled, or failed to open) so the chart degrades
   * to "since this restart" rather than to empty.
   *
   * Only this catalog's samples: other servers sharing the metrics DB write
   * their own catalogs' counts into the same table (#774).
   */
  getDurableHistory(limit?: number, since?: number): CatalogSample[] {
    const query = { since, limit, catalog: this.catalogId() };
    const rows = this.opts.readSamples
      ? this.opts.readSamples(query)
      : getCatalogSamples(query);

    if (rows.length) return rows.map(rowToSample);

    // The fallback must answer the same question that was asked: returning the
    // ring unfiltered put an older in-memory sample into a window that had
    // none, so an empty requested range came back non-empty (#771).
    const ring = since === undefined ? this.getHistory() : this.getHistory().filter((s) => s.timestamp >= since);
    return limit !== undefined ? ring.slice(-limit) : ring;
  }

  /**
   * Catalog history spanning the whole requested window, downsampled to at
   * most `maxPoints` (latest observation per bucket — see
   * SqliteActivityStore.getSampleWindow). This is what the chart reads; unlike
   * `getDurableHistory(limit)` it cannot return the same tail for every
   * window.
   *
   * Falls back to the ring only when the store is unavailable, and applies the
   * same bounds to it, so an empty window stays empty.
   *
   * Only this catalog's samples, as in getDurableHistory (#774); the counts
   * and oldest retained observation are this catalog's too.
   */
  getDurableWindow(opts: { since?: number; until?: number; maxPoints: number }): CatalogHistoryWindow {
    const read = this.opts.readSampleWindow ?? getCatalogSampleWindow;
    const win = read({ ...opts, catalog: this.catalogId() });
    if (win) {
      return {
        samples: win.rows.map(rowToSample),
        observedCount: win.total,
        bucketMs: win.bucketMs,
        oldestRetained: win.oldestTs,
        source: 'durable',
      };
    }

    const ring = this.getHistory();
    const inWindow = ring.filter((s) =>
      (opts.since === undefined || s.timestamp >= opts.since) &&
      (opts.until === undefined || s.timestamp <= opts.until));
    // The ring is small (DEFAULT_CAPACITY), so a point budget below its size
    // only happens with an explicit tiny maxPoints; keep the newest.
    return {
      samples: inWindow.slice(-Math.max(1, opts.maxPoints)),
      observedCount: inWindow.length,
      bucketMs: 0,
      oldestRetained: ring.length ? ring[0].timestamp : null,
      source: 'memory',
    };
  }
}
