/**
 * #867 round 4: GET /api/status carries what the header needs to show the
 * storage state: the warning (entries not shown), `storageBackendUnusable`
 * (this catalog's database cannot be used; health_check says degraded) and
 * `storageNote` (plain information, e.g. another catalog on this machine), the
 * same values health_check reports.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import type { MetricsCollector } from '../../../dashboard/server/MetricsCollector.js';
import { createStatusRoutes } from '../../../dashboard/server/routes/status.routes.js';

const state = vi.hoisted(() => ({ unusable: undefined as string | undefined, warning: undefined as string | undefined, note: undefined as string | undefined }));

vi.mock('../../../config/runtimeConfig.js', async (orig) => {
  const real = await orig<typeof import('../../../config/runtimeConfig.js')>();
  return {
    ...real,
    getRuntimeConfig: () => {
      const cfg = real.getRuntimeConfig();
      return { ...cfg, storage: { ...cfg.storage, backendWarning: state.warning, backendUnusable: state.unusable } };
    },
  };
});
vi.mock('../../../config/pathResolution.js', async (orig) => {
  const real = await orig<typeof import('../../../config/pathResolution.js')>();
  return { ...real, describeInstructionsDir: () => ({ ...real.describeInstructionsDir(), ...(state.note ? { note: state.note } : {}) }) };
});


function collector(): MetricsCollector {
  return { getCurrentSnapshot: () => ({ server: { version: '9.9.9-test', uptime: 1, startTime: Date.now() } }) } as unknown as MetricsCollector;
}

async function status(): Promise<Record<string, any>> {
  const app = express();
  app.use('/api', createStatusRoutes(collector()));
  const server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const port = (server.address() as { port: number }).port;
    return await (await fetch(`http://127.0.0.1:${port}/api/status`)).json() as Record<string, any>;
  } finally { await new Promise((r) => server.close(r)); }
}

afterEach(() => { state.unusable = undefined; state.warning = undefined; state.note = undefined; });

describe('/api/status storage fields (#867 round 4)', () => {
  it('reports the unusable reason and the note when they are set', async () => {
    state.unusable = 'database is locked by another process';
    state.note = 'Another catalog on this machine holds 12 entries.';
    state.warning = 'Entries not shown: 3 in <dir>; set INDEX_SERVER_DIR to show them.';
    const p = (await status()).paths;
    expect(p.storageBackendUnusable).toBe(state.unusable);
    expect(p.storageNote).toBe(state.note);
    expect(p.storageBackendWarning).toBe(state.warning);
  });

  it('leaves them out when there is nothing to say', async () => {
    const p = (await status()).paths;
    expect(p.storageBackendUnusable).toBeUndefined();
    expect(p.storageNote).toBeUndefined();
  });
});
