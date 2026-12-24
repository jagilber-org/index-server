/**
 * #682 / #793 B3: with the JSON backend, a write whose store cannot be created
 * is REFUSED (CatalogStoreUnavailableError, nothing written), as #769 already
 * does for sqlite. The former "no-store fallbacks" wrote the file directly,
 * around the per-id lock and the compare-and-swap, so a factory failure
 * silently turned CAS off.
 *
 * createStore is made to throw while the catalog directory stays writable:
 * exactly the case where the old fallback wrote and reported success.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../../../services/storage/factory', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/storage/factory')>();
  return { ...real, createStore: () => { throw new Error('simulated store construction failure'); } };
});

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'store-refusal-'));

describe('#682 no-store fallback refuses (JSON backend)', () => {
  beforeAll(async () => {
    process.env.INDEX_SERVER_DIR = DIR;
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json';
    process.env.INDEX_SERVER_MUTATION = '1';
    const { reloadRuntimeConfig } = await import('../../../config/runtimeConfig.js');
    reloadRuntimeConfig();
  });
  afterAll(() => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });

  it('writeEntry throws CatalogStoreUnavailableError and writes no file', async () => {
    const { writeEntry } = await import('../../../services/indexContext.js');
    const { CatalogStoreUnavailableError } = await import('../../../services/storage/storeHandles.js');
    const now = new Date().toISOString();
    let caught: unknown;
    try {
      writeEntry({ id: 'refused', title: 'T', body: 'b', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
        contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now } as never);
    } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(CatalogStoreUnavailableError);
    expect(fs.existsSync(path.join(DIR, 'refused.json')), 'the fallback wrote around the store').toBe(false);
  });

  it('archive, restore, purge and updateArchived refuse too', async () => {
    const ctx = await import('../../../services/indexContext.js');
    const { CatalogStoreUnavailableError } = await import('../../../services/storage/storeHandles.js');
    for (const [name, op] of [
      ['archive', () => ctx.archiveEntry('x')],
      ['restore', () => ctx.restoreEntry('x')],
      ['purge', () => ctx.purgeEntry('x')],
      ['updateArchived', () => ctx.updateArchivedEntry({ id: 'x' } as never)],
    ] as const) {
      expect(op, name).toThrow(CatalogStoreUnavailableError);
    }
  });
});
