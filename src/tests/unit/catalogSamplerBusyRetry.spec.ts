/**
 * #780 advisory: a busy catalog must not cost a whole sampling interval.
 *
 * Since #778 a sample is skipped while the shared version signal moved within
 * SIGNAL_QUIET_MS (15 s). With a 5-minute tick, a catalog written more often
 * than every 15 s around each tick skipped every tick, and the chart showed a
 * gap nothing explained. A skipped tick now retries once the catalog is quiet.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IndexState } from '../../services/indexContext';
import { CatalogSampler, CATALOG_SAMPLE_INTERVAL_MS, SIGNAL_QUIET_MS } from '../../dashboard/server/CatalogSampler.js';

const TICK = CATALOG_SAMPLE_INTERVAL_MS;

function makeIndexState(count: number): IndexState {
  const list = Array.from({ length: count }, (_, i) => ({ id: `entry-${i}`, retrievedCount: 0, appliedCount: 0 }));
  return {
    loadedAt: '2026-01-01T00:00:00Z',
    hash: 'h',
    byId: new Map(list.map((e) => [e.id, e as never])),
    list: list as never[],
    fileCount: count,
    versionMTime: 0,
    versionToken: '',
  };
}

let lastWrite: number;
let recorded: number[];

function makeSampler() {
  return new CatalogSampler({
    getRawIndexState: () => makeIndexState(5),
    loadUsageSnapshot: () => ({}),
    isSettling: () => false,
    readSignal: () => `${lastWrite}-w`,
    recordSample: (s) => recorded.push(s.ts),
  });
}

/** Another process writing the catalog every `everyMs` until `untilTs`. */
function writeEvery(everyMs: number, untilTs: number) {
  const writer = setInterval(() => {
    if (Date.now() > untilTs) { clearInterval(writer); return; }
    lastWrite = Date.now();
  }, everyMs);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 14, 12, 0, 0));
  lastWrite = Date.now() - 60_000;
  recorded = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('#780 a tick skipped because the catalog is busy is retried', () => {
  it('records the tick once a 10-second writer goes quiet, not at the next tick', () => {
    const sampler = makeSampler();
    sampler.start();
    expect(recorded).toHaveLength(1);
    const t0 = Date.now();

    // Busy from 30 s before the tick to 2 minutes after it.
    vi.advanceTimersByTime(TICK - 30_000);
    lastWrite = Date.now();
    writeEvery(10_000, t0 + TICK + 120_000);
    vi.advanceTimersByTime(30_000);
    expect(recorded).toHaveLength(1); // the tick itself was skipped

    // Retries are one quiet period + 1 s apart, so the first quiet one lands
    // within two spacings of the last write.
    vi.advanceTimersByTime(120_000 + 2 * (SIGNAL_QUIET_MS + 1_000));
    expect(recorded).toHaveLength(2);
    expect(recorded[1] - lastWrite).toBeGreaterThanOrEqual(SIGNAL_QUIET_MS);
    expect(recorded[1] - lastWrite).toBeLessThanOrEqual(2 * (SIGNAL_QUIET_MS + 1_000));
    expect(recorded[1]).toBeLessThan(t0 + 2 * TICK);
    sampler.stop();
  });

  it('a catalog busy for whole intervals keeps at most one pending retry', () => {
    const sampler = makeSampler();
    sampler.start();
    const t0 = Date.now();
    vi.advanceTimersByTime(TICK - 10_000);
    writeEvery(5_000, t0 + 10 * TICK);
    const baseline = vi.getTimerCount();

    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(TICK);
      // The interval, the writer and one retry: a tick cancels the previous
      // tick's retry chain instead of starting a second one beside it.
      expect(vi.getTimerCount()).toBeLessThanOrEqual(baseline + 1);
    }
    expect(recorded).toHaveLength(1); // never quiet, never sampled: no wrong point either
    sampler.stop();
  });

  it('retries a tick skipped while the index is settling', () => {
    let settling = false;
    const sampler = new CatalogSampler({
      getRawIndexState: () => makeIndexState(5),
      loadUsageSnapshot: () => ({}),
      isSettling: () => settling,
      readSignal: () => `${lastWrite}-w`,
      recordSample: (s) => recorded.push(s.ts),
    });
    sampler.start();
    settling = true;
    vi.advanceTimersByTime(TICK);
    expect(recorded).toHaveLength(1);
    settling = false;
    vi.advanceTimersByTime(SIGNAL_QUIET_MS + 1_000);
    expect(recorded).toHaveLength(2);
    sampler.stop();
  });

  it('retries a tick whose read was discarded because the catalog changed during it', () => {
    let writeDuringRead = false;
    const sampler = new CatalogSampler({
      getRawIndexState: () => {
        // Another process writes while the state is read. Still older than the
        // quiet period, so only the during-read check can catch it.
        if (writeDuringRead) { lastWrite = Date.now() - 20_000; writeDuringRead = false; }
        return makeIndexState(5);
      },
      loadUsageSnapshot: () => ({}),
      isSettling: () => false,
      readSignal: () => `${lastWrite}-w`,
      recordSample: (s) => recorded.push(s.ts),
    });
    sampler.start();
    writeDuringRead = true;
    vi.advanceTimersByTime(TICK);
    expect(recorded).toHaveLength(1);
    vi.advanceTimersByTime(SIGNAL_QUIET_MS + 1_000);
    expect(recorded).toHaveLength(2);
    sampler.stop();
  });

  it('a full ring does not read as a skipped tick', () => {
    // The ring drops its oldest sample at capacity (72 = 6 h), so its length
    // stops changing. A landed sample must not start a retry chain then.
    const sampler = makeSampler();
    sampler.start();
    const ticks = 80;
    vi.advanceTimersByTime(ticks * TICK);
    expect(recorded).toHaveLength(1 + ticks);
    sampler.stop();
  });

  it('a failed snapshot read is not retried before the next tick', () => {
    // Only a busy catalog clears by waiting. Retrying a failing read every
    // quiet period would log a WARN each time.
    let failing = false;
    const warns: string[] = [];
    const sampler = new CatalogSampler({
      getRawIndexState: () => makeIndexState(5),
      loadUsageSnapshot: () => {
        if (failing) throw new Error('usage file unreadable');
        return {};
      },
      isSettling: () => false,
      readSignal: () => `${lastWrite}-w`,
      recordSample: (s) => recorded.push(s.ts),
      onLogWarn: (m) => warns.push(m),
    });
    sampler.start();
    failing = true;
    vi.advanceTimersByTime(TICK + 120_000);
    expect(warns).toHaveLength(1); // the tick's own failure, no retries after it
    expect(recorded).toHaveLength(1);
    sampler.stop();
  });

  it('stop() cancels a pending retry', () => {
    const sampler = makeSampler();
    sampler.start();
    const t0 = Date.now();
    vi.advanceTimersByTime(TICK - 5_000);
    lastWrite = Date.now();
    vi.advanceTimersByTime(5_000); // tick skipped, retry pending
    expect(recorded).toHaveLength(1);
    sampler.stop();
    vi.advanceTimersByTime(TICK);
    expect(recorded).toHaveLength(1);
    expect(Date.now()).toBeGreaterThan(t0 + TICK);
  });
});
