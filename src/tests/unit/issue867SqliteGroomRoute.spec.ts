/**
 * POST /api/sqlite/groom (#867 follow-up from the reference-docs review).
 *
 * Before:
 *  - its orphaned-message step joined `messages.recipient`, a column the
 *    schema does not have (it is `recipients`, a JSON list of agents, never
 *    instruction ids), and its deprecated-entry step read `instructions.data`,
 *    which does not exist either. Both always reported "skipped".
 *  - its usage step deleted every usage row whose id was not ACTIVE, so an
 *    archived entry restored later, or a removed one restored from its kept
 *    revisions, came back with no counts.
 * Now the two steps that could never work are gone, and usage is kept for any
 * id that is active, archived, or still has kept revisions to restore from.
 * Only rows for ids in none of those (purged, or never existed) are removed.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { _resetIndexContextStateForTests } from '../../services/indexContext';
import { SqliteStore } from '../../services/storage/sqliteStore';
import { createSqliteRoutes } from '../../dashboard/server/routes/sqlite.routes.js';
import type { InstructionEntry } from '../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_ADMIN_API_KEY', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START'] as const;

function entry(id: string): InstructionEntry {
  const now = '2026-10-01T00:00:00.000Z';
  return { id, title: `T ${id}`, body: `b ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'], contentType: 'instruction', sourceHash: '', schemaVersion: '4', version: '1.0.0', createdAt: now, updatedAt: now } as InstructionEntry;
}

describe('POST /sqlite/groom keeps usage that a restore needs', () => {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  let root: string, dbPath: string;
  const cleanup: Array<() => void> = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-groom-'));
    dbPath = path.join(root, 'index.db');
    Object.assign(process.env, { INDEX_SERVER_DIR: path.join(root, 'instructions'), INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_MUTATION: '1', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0' });
    delete process.env.INDEX_SERVER_ADMIN_API_KEY;
    reloadRuntimeConfig();
    _resetIndexContextStateForTests();
  });
  afterEach(() => {
    for (const c of cleanup.splice(0).reverse()) { try { c(); } catch { /* best effort */ } }
    _resetIndexContextStateForTests();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  async function groom(): Promise<{ status: number; body: { success: boolean; results: string[] } }> {
    const app = express();
    app.use('/api', createSqliteRoutes());
    const server = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    cleanup.push(() => server.close());
    const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/sqlite/groom`, { method: 'POST' });
    return { status: res.status, body: await res.json() as { success: boolean; results: string[] } };
  }

  it('keeps usage of active, archived and removed-with-revisions ids; drops it for ids with nothing to restore', async () => {
    const s = new SqliteStore(dbPath);
    s.load();
    for (const id of ['active', 'arch', 'rem']) s.write(entry(id));
    s.archive('arch', { archiveReason: 'manual' } as never);
    s.remove('rem');
    s.close();
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(`INSERT INTO instruction_revisions (instruction_id, revision, op_id, captured_at, mutation_type, source_hash, projection_hash, snapshot_hash, snapshot_bytes, snapshot)
        VALUES ('rem', 1, 'op-rem-1', '2026-10-01T00:00:00.000Z', 'remove', 'h', 'h', 'h', 2, '{}')`).run();
      const ins = db.prepare('INSERT INTO usage (instruction_id, usage_count) VALUES (?, ?)');
      for (const id of ['active', 'arch', 'rem', 'ghost']) ins.run(id, 7);
    } finally { db.close(); }

    const r = await groom();
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    const after = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const kept = (after.prepare('SELECT instruction_id AS id FROM usage ORDER BY instruction_id').all() as Array<{ id: string }>).map(x => x.id);
      expect(kept, 'groom deleted usage a restore needs, or kept a true orphan').toEqual(['active', 'arch', 'rem']);
    } finally { after.close(); }
  });

  it('reports no step that can never run', async () => {
    new SqliteStore(dbPath).close();
    const r = await groom();
    expect(r.body.results.join('\n'), 'a step that always skips is still reported').not.toMatch(/skipped/i);
    expect(r.body.results.join('\n')).not.toMatch(/messages|Deprecated/i);
  });
});
