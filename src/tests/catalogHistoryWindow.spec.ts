/**
 * GET /api/system/resources — catalog history must span the REQUESTED window
 * (#771).
 *
 * The route forwarded the resource-sample `limit` (the client sent 2000) to
 * catalog history, and the store kept the newest `limit` rows. Once a window
 * held more than 2000 observations, 7d/30d/90d/All all returned the identical
 * tail: the live repro returned 2000 rows starting 2026-10-12 for every one of
 * them, while 3,646 rows existed from 2026-10-08.
 *
 * These assertions are on the returned time span, not on row counts alone —
 * the previous green tests could not see the defect because none of them put
 * more than `limit` rows into a window.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import { createStatusRoutes } from '../dashboard/server/routes/status.routes.js';
import { CatalogSampler, setCatalogSampler } from '../dashboard/server/CatalogSampler.js';
import type { MetricsCollector } from '../dashboard/server/MetricsCollector.js';
import { SqliteActivityStore, type CatalogSampleRow } from '../services/storage/sqliteActivityStore.js';
import { requestLoopback } from './util/loopbackHttp.js';

const DAY = 86_400_000;
const MIN5 = 300_000;
const CATALOG = 'json:/catalog-a';

function stubCollector(): MetricsCollector {
  return {
    getResourceHistory: () => ({ samples: [] }),
    getCurrentSnapshot: () => ({ server: { version: '9.9.9-test', uptime: 1, startTime: Date.now() } }),
  } as unknown as MetricsCollector;
}

function row(ts: number, catalog: string | null = CATALOG, indexCount = 280): CatalogSampleRow {
  return {
    ts, indexCount, usageTotal: 0, signalCount: 0,
    sigApplied: 0, sigHelpful: 0, sigNotRelevant: 0, sigOutdated: 0,
    retrievedOnly: 0, neverUsed: indexCount, catalog,
  };
}

interface CatalogWindowBody {
  success: boolean;
  catalogHistory: Array<{ timestamp: number; indexCount: number }>;
  catalogWindow: {
    since: number | null; until: number; maxPoints: number;
    observedCount: number; returnedCount: number; bucketMs: number;
    oldestRetained: number | null; retentionDays: number; source: string | null;
  };
}

describe('GET /api/system/resources — catalog history window (#771)', () => {
  let tmpDir: string;
  let store: SqliteActivityStore;
  let server: import('http').Server | null = null;
  let url = '';
  let now = 0;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-window-'));
    store = new SqliteActivityStore(path.join(tmpDir, 'activity.db'));
    setCatalogSampler(new CatalogSampler({
      getRawIndexState: () => null,
      loadUsageSnapshot: () => ({}),
      recordSample: () => { /* read-only */ },
      readSamples: (o) => store.getSamples(o),
      readSampleWindow: (o) => store.getSampleWindow(o),
      catalogId: CATALOG,
    }));
    now = Date.now();

    const app = express();
    app.use('/api', createStatusRoutes(stubCollector()));
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    setCatalogSampler(null);
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function get(query: string): Promise<{ status: number; body: CatalogWindowBody }> {
    const res = await requestLoopback({ url: `${url}/api/system/resources?${query}` });
    return { status: res.status, body: JSON.parse(res.body) as CatalogWindowBody };
  }

  /** Two processes sampling every 5 min, offset, for `days` days back from now. */
  function seed(days: number): number {
    let n = 0;
    for (let t = now - days * DAY; t <= now - 60_000; t += MIN5) {
      store.recordSample(row(t));
      store.recordSample(row(t + 150_000));
      n += 2;
    }
    return n;
  }

  it('returns a different, correctly bounded span for each window', async () => {
    seed(40);
    const firstTs: Record<string, number> = {};
    for (const days of [1, 7, 30]) {
      const since = now - days * DAY;
      // limit=2000 is what the dashboard sends; it must not touch catalog history.
      const { status, body } = await get(`limit=2000&catalogMaxPoints=1000&since=${since}`);
      expect(status).toBe(200);
      const pts = body.catalogHistory;
      expect(pts.length).toBeGreaterThan(0);
      expect(pts.length).toBeLessThanOrEqual(1000);
      expect(pts[0].timestamp).toBeGreaterThanOrEqual(since);
      // The start of the window is covered: within one bucket (plus cadence).
      expect(pts[0].timestamp - since).toBeLessThanOrEqual(Math.max(body.catalogWindow.bucketMs, MIN5) + MIN5);
      expect(body.catalogWindow.since).toBe(since);
      expect(body.catalogWindow.returnedCount).toBe(pts.length);
      firstTs[days] = pts[0].timestamp;
    }
    expect(firstTs[7]).toBeLessThan(firstTs[1]);
    expect(firstTs[30]).toBeLessThan(firstTs[7]);
  });

  it('reports downsampling against the observations stored in the window', async () => {
    seed(8);
    const since = now - 7 * DAY;
    const { body } = await get(`limit=2000&catalogMaxPoints=1000&since=${since}`);
    // ~4,032 observations over 7 days at two processes' cadence.
    expect(body.catalogWindow.observedCount).toBeGreaterThan(4000);
    expect(body.catalogWindow.bucketMs).toBeGreaterThan(0);
    expect(body.catalogWindow.maxPoints).toBe(1000);
    expect(body.catalogWindow.source).toBe('durable');
    // The chart needs the nominal cadence to tell a gap from ordinary spacing (#770).
    expect((body.catalogWindow as unknown as { sampleIntervalMs: number }).sampleIntervalMs).toBe(300_000);
  });

  it('All (no since) reaches the oldest retained observation', async () => {
    seed(40);
    const oldest = store.getSamples({ limit: 1_000_000, catalog: CATALOG })[0].ts;
    const { body } = await get('limit=2000&catalogMaxPoints=1000');
    expect(body.catalogWindow.since).toBeNull();
    expect(body.catalogWindow.oldestRetained).toBe(oldest);
    expect(body.catalogHistory[0].timestamp - oldest).toBeLessThan(body.catalogWindow.bucketMs + MIN5);
    expect(body.catalogWindow.retentionDays).toBeGreaterThan(0);
  });

  it('keeps an empty requested range empty', async () => {
    seed(2);
    const { status, body } = await get(`limit=2000&since=${now + DAY}`);
    expect(status).toBe(200);
    expect(body.catalogHistory).toEqual([]);
    expect(body.catalogWindow.observedCount).toBe(0);
  });

  it('charts only this catalog, and counts only its observations (#774)', async () => {
    const n = seed(8);
    // Another catalog on the same DB, interleaved, reaching further back; and
    // legacy rows with no catalog, older still.
    for (let t = now - 10 * DAY; t <= now - 60_000; t += MIN5) store.recordSample(row(t + 75_000, 'json:/catalog-b', 17));
    for (let t = now - 20 * DAY; t < now - 19 * DAY; t += MIN5) store.recordSample(row(t + 30_000, null, 999));
    const { body } = await get('limit=2000&catalogMaxPoints=1000');
    expect(new Set(body.catalogHistory.map(p => p.indexCount))).toEqual(new Set([280]));
    expect(body.catalogWindow.observedCount).toBe(n);
    expect(body.catalogWindow.oldestRetained).toBe(store.getSamples({ limit: 1_000_000, catalog: CATALOG })[0].ts);
  });

  it('skips the windowed read for a plain limit poll (the admin resource-trend poll)', async () => {
    seed(2);
    const { status, body } = await get('limit=300');
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('catalogWindow');
    // Catalog history is still served, as the newest `limit` samples.
    expect(body.catalogHistory.length).toBe(300);
  });

  it('rejects a non-numeric catalogMaxPoints', async () => {
    const { status, body } = await get('catalogMaxPoints=lots');
    expect(status).toBe(400);
    expect((body as unknown as { error: string }).error).toMatch(/catalogMaxPoints/);
  });
});
