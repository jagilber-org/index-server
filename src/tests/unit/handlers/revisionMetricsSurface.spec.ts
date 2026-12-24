/**
 * Epic #668 S10: the revision metrics on the published surfaces, on BOTH
 * backends (plan S10: "exposed through the existing metrics surface"; design
 * §11.2: counts, bytes and durations only, no id, actor or body labels).
 *
 *  metrics_snapshot     carries `revisions`, the same object the store-level
 *                       rows pin (revisionMetrics.spec.ts), with capture on or off
 *  GET /api/metrics     the dashboard metrics carry the same `revisions`
 *  restored             counted once per index_dispatch restoreRevision that
 *                       writes, with the restored revision's snapshot bytes; the
 *                       displaced current counts once as captured. A noop or a
 *                       precondition_failed restore counts nothing.
 *  labels               neither surface carries an id or body written through
 *                       the real handlers
 *
 * Written red-first (TS-8): the metrics module is loaded through a path held in
 * a variable, so `tsc` stays green while it is missing.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import http from 'node:http';
import path from 'path';
import express from 'express';
import Ajv from 'ajv';
import { schemas } from '../../../schemas/index.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { createMetricsRoutes } from '../../../dashboard/server/routes/metrics.routes.js';
import type { MetricsCollector } from '../../../dashboard/server/MetricsCollector.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { getCatalogSqliteStore } from '../../../services/storage/storeHandles.js';
import type { IRevisionStore } from '../../../services/storage/revisionTypes.js';
import {
  ENV_KEYS, TMP, call, closeAll, dispatch, enterCatalog, mut, setFlag, withHistory, type BackendName, type Catalog, type Rec,
} from '../../helpers/revisionS9Harness.js';

interface MetricsModule { getRevisionMetrics(): Record<string, Record<string, number | null>> }
const MODULE = '../../../services/storage/revisionMetrics.js';
const metricsModule = async (): Promise<MetricsModule> => (await import(/* @vite-ignore */ MODULE)) as MetricsModule;

/** Counter deltas as `bucket.field`; the cleanup gauges (lastMs, maxMs) are not deltas. */
function flat(m: Record<string, Record<string, number | null>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [bucket, fields] of Object.entries(m)) {
    for (const [field, v] of Object.entries(fields)) {
      if (bucket === 'cleanup' && (field === 'lastMs' || field === 'maxMs')) continue;
      out[`${bucket}.${field}`] = v as number;
    }
  }
  return out;
}

async function expectDelta(act: () => Promise<unknown>, want: Record<string, number>): Promise<void> {
  const { getRevisionMetrics } = await metricsModule();
  const before = flat(getRevisionMetrics());
  await act();
  const after = flat(getRevisionMetrics());
  const keys = Object.keys(before);
  expect(keys.length, 'the metrics object has counters').toBeGreaterThan(0);
  for (const k of Object.keys(want)) expect(keys, `${k} is a metrics counter`).toContain(k);
  expect(Object.fromEntries(keys.map(k => [k, after[k] - before[k]]))).toEqual(Object.fromEntries(keys.map(k => [k, want[k] ?? 0])));
}

const PROBE_ID = 'zqsurfaceidmk';
const PROBE_BODY = 'zqsurfacebodymk';

const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.metrics.js');
  await import('../../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('s10-revision-metrics');
});

afterAll(() => {
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
});

/** GET /api/metrics from the real router over a stub collector (the collector's own snapshot is passed through). */
async function dashboardMetrics(): Promise<Rec> {
  const collector = { getCurrentSnapshot: () => ({ timestamp: 1, server: {}, tools: {}, connections: {}, performance: {} }) } as unknown as MetricsCollector;
  const app = express();
  app.use('/api', createMetricsRoutes(collector));
  const server = await new Promise<http.Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const { port } = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/api/metrics`);
    expect(res.status).toBe(200);
    return await res.json() as Rec;
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

const BACKENDS: BackendName[] = ['json', 'sqlite'];

for (const backend of BACKENDS) {
  describe(`S10 #668 revision metrics surfaces (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;

    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `s10-metrics-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      setFlag(true);
      cat = enterCatalog(sandbox, 'cat', backend);
    });

    afterEach(() => {
      closeAll();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    function revs(): IRevisionStore {
      if (cat.backend === 'json') return new JsonRevisionStore(cat.dir);
      const s = getCatalogSqliteStore(cat.dir, { open: true });
      if (!s) throw new Error('the SQLite catalog store did not open: the row is not running on the SQLite backend');
      return s.revisions();
    }

    it('metrics_snapshot carries `revisions`, equal to the metrics object, with capture on and off', async () => {
      const { getRevisionMetrics } = await metricsModule();
      for (const on of [true, false]) {
        setFlag(on);
        const snap = await call('metrics_snapshot', {});
        expect(snap.revisions, `metrics_snapshot.revisions (capture ${on ? 'on' : 'off'})`).toEqual(getRevisionMetrics());
        expect(snap.generatedAt).toBeTypeOf('string');
      }
    });

    it('metrics_snapshot `revisions` validates against its published output schema, which is closed at every level', async () => {
      const schema = ((schemas as Record<string, { properties: Record<string, object> }>)['metrics_snapshot']).properties.revisions;
      const validate = new Ajv({ strict: false }).compile(schema);
      const snap = await call('metrics_snapshot', {});
      expect(validate(snap.revisions), JSON.stringify(validate.errors)).toBe(true);
      const stray = { ...(snap.revisions as Rec), journalRecoveries: { ...((snap.revisions as Rec).journalRecoveries as Rec), id: 'x' } };
      expect(validate(stray), 'a counter object accepts no extra key').toBe(false);
    });

    it('GET /api/metrics carries `revisions` beside the collector snapshot', async () => {
      const { getRevisionMetrics } = await metricsModule();
      const body = await dashboardMetrics();
      expect(body.timestamp, 'the collector snapshot is passed through').toBe(1);
      expect(body.revisions).toEqual(getRevisionMetrics());
    });

    it('restored: a writing restoreRevision counts once with the restored bytes, and its displaced current once as captured', async () => {
      await withHistory('rb', 2); // revisions 1 and 2 kept, current at 3
      const { getRevisionMetrics } = await metricsModule();
      const before = flat(getRevisionMetrics());
      const r = await mut('restoreRevision', { id: 'rb', revision: 1, expectedRevision: 3, reason: 's10 metrics row' });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      const after = flat(getRevisionMetrics());
      const displaced = revs().get('rb', 3);
      expect(displaced?.mutationType, 'ground truth: the displaced current was captured').toBe('restore-revision');
      for (const k of Object.keys(before)) {
        const want = k === 'restored.count' ? 1 : k === 'restored.bytes' ? revs().get('rb', 1)!.snapshotBytes
          : k === 'captured.count' ? 1 : k === 'captured.bytes' ? displaced!.snapshotBytes : 0;
        expect(after[k] - before[k], k).toBe(want);
      }
    });

    it('restored: a noop and a precondition_failed restore count nothing', async () => {
      await withHistory('rn', 1); // revision 1 kept, current at 2
      const ok = await mut('restoreRevision', { id: 'rn', revision: 1, expectedRevision: 2, reason: 'first' });
      expect(ok.error, JSON.stringify(ok)).toBeUndefined();
      await expectDelta(async () => {
        const r = await mut('restoreRevision', { id: 'rn', revision: 1, expectedRevision: ok.contentRevision as number, reason: 'again' });
        expect(r.error, 'ground truth').toBe('noop');
      }, {});
      await expectDelta(async () => {
        const r = await mut('restoreRevision', { id: 'rn', revision: 1, expectedRevision: 1, reason: 'stale' });
        expect(r.error, 'ground truth').toBe('precondition_failed');
      }, {});
    });

    it('labels: neither surface carries an id or body written through the real handlers', async () => {
      await withHistory(PROBE_ID, 2, PROBE_BODY);
      const listed = await dispatch('listRevisions', { id: PROBE_ID });
      expect(JSON.stringify(listed), 'ground truth: history exists for the secret id').toContain(PROBE_ID);
      await mut('restoreRevision', { id: PROBE_ID, revision: 1, expectedRevision: 3, reason: 'label row' });
      await mut('pruneRevisions', { id: PROBE_ID, dryRun: false, keepLatest: 1 });
      await call('integrity_verify', {});
      const surfaces = JSON.stringify({ snapshot: await call('metrics_snapshot', {}), dashboard: await dashboardMetrics() });
      for (const token of [PROBE_ID, PROBE_BODY]) expect(surfaces.includes(token), `a metrics surface carries ${token}`).toBe(false);
    });
  });
}
