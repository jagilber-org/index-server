/**
 * A Node runtime without node:sqlite (outside the engines range, or started
 * with --no-experimental-sqlite) used to crash at module load with a bare
 * ERR_UNKNOWN_BUILTIN_MODULE stack, on EITHER backend: the activity DB, the
 * usage store and the catalog store all import node:sqlite statically. The
 * server now stops first, with one sentence that names the cause and the fix.
 *
 * Real built server, real runtime flag (Node >= 22.13 accepts
 * --no-experimental-sqlite and then has no node:sqlite).
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const entry = path.join(process.cwd(), 'dist', 'server', 'index-server.js');

describe('server start without node:sqlite', () => {
  it('exits 1 with a clear message instead of a module-load stack', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'no-sqlite-'));
    try {
      const r = spawnSync(process.execPath, ['--no-experimental-sqlite', entry], {
        env: { ...process.env, INDEX_SERVER_STATE_ROOT: path.join(tmp, 'state'), INDEX_SERVER_DIR: path.join(tmp, 'instructions'), INDEX_SERVER_DASHBOARD: '0', INDEX_SERVER_STORAGE_BACKEND: 'json' },
        input: '', encoding: 'utf8', timeout: 30_000,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/index-server needs node:sqlite/);
      const engines = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).engines.node as string;
      expect(r.stderr).toContain(`Node ${engines}`);
      expect(r.stderr).not.toMatch(/ERR_UNKNOWN_BUILTIN_MODULE[\s\S]*at /);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 40_000);
});
