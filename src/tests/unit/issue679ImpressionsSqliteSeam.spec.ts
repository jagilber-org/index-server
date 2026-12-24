/**
 * #679 seam: search/get auto-track -> incrementUsage -> pending delta ->
 * SQLite `usage` table. Each piece has its own spec; this one proves the
 * impression actually lands in impression_count (and not in retrieved_count)
 * through the real flush, and that a read-only runtime (#673/#836) serves the
 * persisted impressions without writing any new ones.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'issue679-seam-'));
const INSTR_DIR = path.join(ROOT, 'instructions');
const DB_PATH = path.join(ROOT, 'index.db');
const SNAP_PATH = path.join(ROOT, 'usage-snapshot.json');
fs.mkdirSync(INSTR_DIR, { recursive: true });
process.env.INDEX_SERVER_DIR = INSTR_DIR;
process.env.INDEX_SERVER_STORAGE_BACKEND = 'sqlite';
process.env.INDEX_SERVER_SQLITE_PATH = DB_PATH;
process.env.INDEX_SERVER_SQLITE_MIGRATE_ON_START = '0';
process.env.INDEX_SERVER_USAGE_SNAPSHOT_PATH = SNAP_PATH;
process.env.INDEX_SERVER_USAGE_FLUSH_MS = '10';
process.env.INDEX_SERVER_FEATURES = 'usage';
process.env.INDEX_SERVER_AUTO_USAGE_TRACK = '1';
process.env.INDEX_SERVER_MUTATION = '1';

import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { getHandler } from '../../server/registry';
import { writeEntry, invalidate, loadUsageSnapshot, __testResetUsageState, _resetIndexContextStateForTests } from '../../services/indexContext';
import * as usageModule from '../../services/indexUsage';
import { enableFeature } from '../../services/features';
import { closeUsagePersistence } from '../../services/usagePersistence';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_USAGE_SNAPSHOT_PATH', 'INDEX_SERVER_USAGE_FLUSH_MS', 'INDEX_SERVER_FEATURES', 'INDEX_SERVER_AUTO_USAGE_TRACK', 'INDEX_SERVER_MUTATION'];
const TOKEN = 'zzseamimpression';

type Row = { retrieved_count: number | null; impression_count?: number | null; usage_count: number | null; last_action: string | null; last_used_at: string | null; last_retrieved_at: string | null };
function rowOf(id: string): Row | undefined {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try { return db.prepare('SELECT * FROM usage WHERE instruction_id = ?').get(id) as Row | undefined; } finally { db.close(); }
}

function impressionsOf(id: string): number {
  const fn = (usageModule as unknown as { getImpressionCount?: (id: string) => number }).getImpressionCount;
  return fn ? fn(id) : 0;
}

function setMutation(on: boolean): void {
  process.env.INDEX_SERVER_MUTATION = on ? '1' : '0';
  reloadRuntimeConfig();
  closeUsagePersistence();
}

/** A row as a pre-#679 process left it: counters set, impression_count NULL. */
function seedLegacyRow(id: string): void {
  const db = new DatabaseSync(DB_PATH);
  try {
    db.prepare(`INSERT OR REPLACE INTO usage (instruction_id, usage_count, retrieved_count, applied_count, last_used_at, last_retrieved_at, last_action)
      VALUES (?, 7, 7, 0, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'get')`).run(id);
  } finally { db.close(); }
}

const search = (kw: string) => Promise.resolve(getHandler('index_search')!({ keywords: [kw], mode: 'keyword', limit: 50 }));
const get = (id: string) => Promise.resolve(getHandler('index_dispatch')!({ action: 'get', id }));

beforeAll(async () => {
  reloadRuntimeConfig();
  enableFeature('usage');
  _resetIndexContextStateForTests();
  await import('../../services/handlers.search.js');
  await import('../../services/handlers.instructions.js');
  await import('../../services/instructions.dispatcher.js');
  await import('../../services/handlers.usage.js');
  writeEntry({ id: 'seam-a', title: `Seam A ${TOKEN}`, body: `body ${TOKEN}`, version: '1.0.0', categories: ['testing'] } as never);
  writeEntry({ id: 'seam-legacy-b', title: 'Seam legacy B zzseamlegacyb', body: 'body zzseamlegacyb', version: '1.0.0', categories: ['testing'] } as never);
  writeEntry({ id: 'seam-legacy-c', title: 'Seam legacy C', body: 'body zzseamlegacyc', version: '1.0.0', categories: ['testing'] } as never);
  invalidate();
});

beforeEach(() => { setMutation(true); enableFeature('usage'); });

afterAll(() => {
  __testResetUsageState();
  closeUsagePersistence();
  for (const k of ENV_KEYS) delete process.env[k];
  reloadRuntimeConfig();
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows may hold the DB briefly */ }
});

describe('#679 seam: auto-track -> SQLite usage table', () => {
  it('search then get: impression_count 1 and retrieved_count 1 in the table, no double count', async () => {
    await search(TOKEN);
    await vi.waitFor(() => expect(rowOf('seam-a')?.impression_count).toBe(1), { timeout: 2000, interval: 20 });
    expect(rowOf('seam-a')?.retrieved_count ?? 0, 'an impression reached retrieved_count').toBe(0);
    expect(rowOf('seam-a')?.usage_count ?? 0, 'an impression counted as usage').toBe(0);

    await get('seam-a');
    await vi.waitFor(() => expect(rowOf('seam-a')?.retrieved_count).toBe(1), { timeout: 2000, interval: 20 });
    expect(rowOf('seam-a')).toMatchObject({ impression_count: 1, retrieved_count: 1, usage_count: 1 });
  });

  it('T1: a legacy row (impression_count NULL) hit by one search -> impression 1; retrieved, usage, lastUsedAt, lastAction unchanged', async () => {
    seedLegacyRow('seam-legacy-b');
    await search('zzseamlegacyb');
    await vi.waitFor(() => expect(rowOf('seam-legacy-b')?.impression_count).toBe(1), { timeout: 2000, interval: 20 });
    expect(rowOf('seam-legacy-b')).toMatchObject({ retrieved_count: 7, usage_count: 7, last_used_at: '2026-01-02T00:00:00.000Z', last_retrieved_at: '2026-01-02T00:00:00.000Z', last_action: 'get' });
  });

  it('T2: a legacy row then a get -> retrieved N+1, impression_count still NULL (unknown, not 0)', async () => {
    seedLegacyRow('seam-legacy-c');
    await get('seam-legacy-c');
    await vi.waitFor(() => expect(rowOf('seam-legacy-c')?.retrieved_count).toBe(8), { timeout: 2000, interval: 20 });
    expect(rowOf('seam-legacy-c')?.impression_count).toBeNull();
  });

  it('read-only runtime: serves the persisted impressions and persists no new ones (#673/#836)', async () => {
    const persisted = rowOf('seam-a')?.impression_count ?? 0;
    expect(persisted).toBeGreaterThan(0);

    setMutation(false);
    const snap = loadUsageSnapshot() as Record<string, { impressionCount?: number }>;
    expect(snap['seam-a']?.impressionCount).toBe(persisted);
    expect(impressionsOf('seam-a')).toBe(persisted);

    await search(TOKEN);
    await new Promise(r => setTimeout(r, 100)); // several flush intervals
    expect(rowOf('seam-a')?.impression_count, 'a read-only runtime wrote an impression').toBe(persisted);
  });
});
