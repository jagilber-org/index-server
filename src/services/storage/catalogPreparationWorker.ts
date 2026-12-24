/**
 * Worker thread entry for catalog preparation (#867 storage round 3): runs
 * the steps (catalogPreparationSteps.ts) off the main thread, so the server
 * keeps answering `initialize`, `tools/list`, `ping`, prompts and
 * `health_check` while a large catalog is snapshotted, upgraded or imported
 * (review N4, S7: `tools/list` waited 89 s behind a 20,000-record import).
 *
 * The main thread holds the preparation lock and passes the catalog it
 * resolved (backend, paths) in `workerData`; the worker's own configuration
 * must resolve to the same catalog or it refuses. Messages to the parent:
 * `{ type: 'progress', progress }`, then `{ type: 'done', importedRows }` or
 * `{ type: 'failed', error }`.
 */
import path from 'path';
import { parentPort, workerData } from 'worker_threads';
import { getRuntimeConfig } from '../../config/runtimeConfig';
import { markInsidePreparationWorker } from './catalogPreparation';
import { runPreparationSteps, runPreparedMaintenance, type PreparationProgress } from './catalogPreparationSteps';
import { autoSeedBootstrap } from '../seedBootstrap';
import type { PreUpgradeInputs } from './preUpgradeSnapshot';

interface Job { inputs: PreUpgradeInputs; task: 'prepare' | 'maintain' }

function sameCatalog(i: PreUpgradeInputs): string | null {
  const cfg = getRuntimeConfig();
  const backend = (cfg.storage?.backend ?? 'json') === 'sqlite' ? 'sqlite' : 'json';
  const same = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  if (backend !== i.backend) return `backend ${backend} instead of ${i.backend}`;
  if (!same(cfg.index.baseDir, i.instructionsDir)) return `catalog folder ${cfg.index.baseDir} instead of ${i.instructionsDir}`;
  if (i.backend === 'sqlite' && !same(cfg.storage.sqlitePath, i.sqlitePath)) return `SQLite path ${cfg.storage.sqlitePath} instead of ${i.sqlitePath}`;
  return null;
}

function run(): void {
  const job = workerData as Job;
  markInsidePreparationWorker();
  try {
    const mismatch = sameCatalog(job.inputs);
    if (mismatch) throw new Error(`the preparation worker resolved a different catalog (${mismatch}); nothing was changed`);
    if (job.task === 'maintain') {
      runPreparedMaintenance(job.inputs);
      parentPort?.postMessage({ type: 'done', importedRows: 0 });
      return;
    }
    let last = 0;
    const report = (progress: PreparationProgress): void => {
      // At most every 200 ms, plus every step change and the last row: an import reports each row.
      const now = Date.now();
      if (progress.done !== undefined && progress.done !== progress.total && now - last < 200) return;
      last = now;
      parentPort?.postMessage({ type: 'progress', progress });
    };
    const out = runPreparationSteps(job.inputs, () => autoSeedBootstrap(), report);
    parentPort?.postMessage({ type: 'done', importedRows: out.importedRows, ...(out.readOnlyFallback ? { readOnlyFallback: out.readOnlyFallback } : {}) });
  } catch (err) {
    // The message and its code for clients; the stack only as `detail`, which the main thread logs (review R4-2).
    const e = err as { code?: unknown; folder?: unknown };
    parentPort?.postMessage({
      type: 'failed', error: err instanceof Error ? err.message : String(err),
      ...(typeof e?.code === 'string' ? { code: e.code } : {}), ...(typeof e?.folder === 'string' ? { folder: e.folder } : {}),
      ...(err instanceof Error && err.stack ? { detail: err.stack } : {}),
    });
  }
}

run();
