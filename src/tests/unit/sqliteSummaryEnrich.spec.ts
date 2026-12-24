/**
 * #791 F1 (Morpheus's ruling): no automatic backfill for a SQLite catalog that
 * was migrated before F1, whose rows hold no semanticSummary where the JSON
 * loader derives one; `index_enrich` is the explicit fix the CHANGELOG names.
 * It was not one: on sqlite the in-memory entry is the raw row, so enrich found
 * no summary to copy and skipped it (index_repair and index_normalize too;
 * measured with a correct sourceHash). Enrich now takes the loader-derived
 * summary; this row pins that, and that FTS then indexes it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getHandler } from '../../server/registry';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';
import { _resetIndexContextStateForTests } from '../../services/indexContext';
import { closeStoreHandles } from '../../services/storage/storeHandles';
import { ClassificationService } from '../../services/classificationService';
import { SqliteStore } from '../../services/storage/sqliteStore';
import type { InstructionEntry } from '../../models/instruction';
import { computeSourceHash } from '../../services/handlers/instructions.shared';

const KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_MUTATION',
  'INDEX_SERVER_AUTO_SEED', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_SEMANTIC_ENABLED'] as const;
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich791-'));
const dir = path.join(root, 'catalog');
const dbPath = path.join(root, 'index.db');
const now = '2026-11-14T00:00:00.000Z';
const body = 'Okapiword handling explained in enough detail for a derived summary.';
// A correct sourceHash, so the summary is the only thing enrich could find to fix.
const legacy = {
  id: 'legacy-x', title: 'Legacy entry', body,
  priority: 50, audience: 'all', requirement: 'recommended', categories: ['general'], contentType: 'instruction',
  sourceHash: computeSourceHash(body), schemaVersion: '10', createdAt: now, updatedAt: now, version: '1.0.0', owner: 'tester',
} as InstructionEntry;

beforeAll(async () => {
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_MUTATION: '1',
    INDEX_SERVER_AUTO_SEED: '0', INDEX_SERVER_SQLITE_MIGRATE_ON_START: '0', INDEX_SERVER_SEMANTIC_ENABLED: '0',
  });
  fs.mkdirSync(dir, { recursive: true });
  // What a pre-F1 migrateJsonToSqlite left: the raw file, no semanticSummary.
  const s = new SqliteStore(dbPath);
  try { s.write(legacy, { preserveRevision: true }); } finally { s.close(); }
  reloadRuntimeConfig();
  _resetIndexContextStateForTests();
  await import('../../services/handlers.instructions.js');
  forceBootstrapConfirmForTests('enrich791');
});
afterAll(() => {
  closeStoreHandles();
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  _resetIndexContextStateForTests();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
});

describe('#791 F1: index_enrich backfills the summary of a row migrated before F1', () => {
  it('on sqlite, index_enrich writes the loader-derived semanticSummary into a summary-less row', async () => {
    const want = new ClassificationService().normalize(legacy).semanticSummary;
    expect(want, 'precondition: the loader derives a summary').toBeTruthy();
    const before = new SqliteStore(dbPath);
    try { expect(before.get('legacy-x')?.semanticSummary ?? null, 'precondition: the row has no summary').toBeNull(); } finally { before.close(); }
    const h = getHandler('index_enrich');
    expect(h, 'index_enrich is not registered').toBeTruthy();
    const res = await h!({}) as { updated: string[]; errors?: unknown[] };
    expect(res.errors ?? [], JSON.stringify(res)).toEqual([]);
    expect(res.updated, JSON.stringify(res)).toContain('legacy-x');
    closeStoreHandles();
    const after = new SqliteStore(dbPath);
    try {
      expect(after.get('legacy-x')?.semanticSummary, 'index_enrich did not write the derived summary').toBe(want);
      expect(after.ftsMatchIds('{semantic_summary} : okapiword'), 'FTS does not index the enriched summary').toEqual(['legacy-x']);
    } finally { after.close(); }
  });
});
