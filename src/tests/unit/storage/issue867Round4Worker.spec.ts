/**
 * #867 storage round 4, smaller items from the review:
 *  - the record upgrade reports "N of M" (it ran about 90 s at 20,000
 *    records with no count), from the worker, so the event loop stays free;
 *  - a worker that never finishes is stopped after a stall limit, and the
 *    catalog reports a failure that is retried (it stayed "preparing" until
 *    a restart).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { invalidate, _resetIndexContextProcessLatches } from '../../../services/indexContext';
import { preUpgradeInputs, preparationLockPath } from '../../../services/storage/preUpgradeSnapshot';
import { runPreparationSteps, type PreparationProgress } from '../../../services/storage/catalogPreparationSteps';
import { PreparationLock } from '../../../services/storage/preparationLock';
import {
  armCatalogPreparation, startCatalogPreparation, waitForCatalogReady, catalogReadiness, describeReadiness,
  _resetCatalogPreparationForTests, _setPreparationStallMsForTests, _setPreparationWorkerScriptForTests, _loseHeldLockForTests,
} from '../../../services/storage/catalogPreparation';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BACKUPS_DIR'] as const;
let saved: Record<string, string | undefined> = {};
let root: string, dir: string;

function legacy(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r4w-'));
  dir = path.join(root, 'instructions');
  fs.mkdirSync(dir);
  Object.assign(process.env, { INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_MUTATION: '1', INDEX_SERVER_BACKUPS_DIR: path.join(root, 'backups') });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();
  _resetCatalogPreparationForTests();
});
afterEach(() => {
  _resetCatalogPreparationForTests();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a file briefly */ }
});

describe('the record upgrade reports N of M', () => {
  it('"upgrading records" carries done and total, rising to the total', () => {
    for (let n = 0; n < 250; n++) fs.writeFileSync(path.join(dir, `r${n}.json`), JSON.stringify(legacy(`r${n}`)));
    const seen: PreparationProgress[] = [];
    runPreparationSteps(preUpgradeInputs(), () => undefined, p => { if (p.step === 'upgrading records') seen.push(p); });
    const counted = seen.filter(p => p.total !== undefined);
    expect(counted.length, 'no "N of M" during the record upgrade').toBeGreaterThan(2);
    expect(counted[counted.length - 1]).toMatchObject({ done: counted[counted.length - 1].total });
    expect(counted[counted.length - 1].total).toBeGreaterThanOrEqual(250);
    expect(counted.some(p => (p.done ?? 0) > 0 && (p.done ?? 0) < (p.total ?? 0)), 'no intermediate count').toBe(true);
  });
});

describe('a worker that never finishes', () => {
  it('is stopped after the stall limit; the catalog reports a retryable failure and the lock is free', async () => {
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(legacy('a')));
    const prevScript = _setPreparationWorkerScriptForTests(path.resolve(__dirname, '../../fixtures/preparation/hangingWorker.cjs'));
    const prevStall = _setPreparationStallMsForTests(400);
    try {
      armCatalogPreparation({ seed: () => undefined });
      startCatalogPreparation();
      expect(catalogReadiness().state).toBe('preparing');
      expect(await waitForCatalogReady(5_000)).toBe(false);
      const r = catalogReadiness();
      expect(r.state, describeReadiness(r)).toBe('failed');
      expect(r.failure?.code).toBe('worker_timeout');
      expect(describeReadiness(r)).toMatch(/no progress .* stopped.*retried/);
      const l = PreparationLock.tryAcquire(preparationLockPath(preUpgradeInputs()));
      expect(l, 'the stuck worker\'s lock was never released').not.toBeNull();
      l?.release();
    } finally {
      _setPreparationWorkerScriptForTests(prevScript);
      _setPreparationStallMsForTests(prevStall);
    }
  });
});

describe('round 5: a lost lock is noticed on a timer, not only when the worker reports', () => {
  it('a worker that sends nothing (the record rewrite) is stopped within about a second of the lock file being replaced', async () => {
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(legacy('a')));
    const prevScript = _setPreparationWorkerScriptForTests(path.resolve(__dirname, '../../fixtures/preparation/hangingWorker.cjs'));
    const prevStall = _setPreparationStallMsForTests(60_000);
    try {
      armCatalogPreparation({ seed: () => undefined });
      startCatalogPreparation();
      expect(catalogReadiness().state).toBe('preparing');
      const t0 = Date.now();
      _loseHeldLockForTests(); // what deleting the file and another process creating it again looks like to the holder
      expect(await waitForCatalogReady(3_000)).toBe(false);
      const r = catalogReadiness();
      expect(r.state, describeReadiness(r)).toBe('failed');
      expect(r.failure?.code).toBe('lock_lost');
      expect(Date.now() - t0, 'the loss was noticed only by the stall limit').toBeLessThan(2_000);
    } finally {
      _setPreparationWorkerScriptForTests(prevScript);
      _setPreparationStallMsForTests(prevStall);
    }
  });
});
