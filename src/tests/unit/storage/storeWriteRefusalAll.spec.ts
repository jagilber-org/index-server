/**
 * #682 / Epic #668 S1 (§14 S1, Tank): ALL SIX no-store fallbacks refuse WITH
 * an ERROR log (OB-5), and none writes a file. storeWriteRefusal.spec.ts
 * covers five of the six by exception type; this adds writeEntryAsync, the
 * ERROR log on every refusal, and the no-file check for the lifecycle paths.
 * A refusal that throws but logs nothing is the silent failure §5.2 forbids.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const errors: string[] = [];
vi.mock('../../../services/storage/factory', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/storage/factory')>();
  return { ...real, createStore: () => { throw new Error('simulated store construction failure'); } };
});
vi.mock('../../../services/logger.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/logger.js')>();
  return {
    ...real,
    log: (level: string, msg: string, ...rest: unknown[]) => { if (level === 'ERROR') errors.push(msg); return (real.log as (...a: unknown[]) => unknown)(level, msg, ...rest); },
    logError: (msg: string, ...rest: unknown[]) => { errors.push(msg); return (real.logError as (...a: unknown[]) => unknown)(msg, ...rest); },
  };
});

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'store-refusal-all-'));

function rec(id: string): Record<string, unknown> {
  const now = new Date().toISOString();
  return { id, title: 'T', body: 'b', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now };
}

/** Every file under DIR, so a refusal that wrote anywhere (active, .archive, .revisions) is caught. */
function files(): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(path.relative(DIR, p));
    }
  };
  walk(DIR);
  return out.sort();
}

describe('#682 all six no-store fallbacks refuse with an ERROR log (JSON backend)', () => {
  beforeAll(async () => {
    process.env.INDEX_SERVER_DIR = DIR;
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json';
    process.env.INDEX_SERVER_MUTATION = '1';
    const { reloadRuntimeConfig } = await import('../../../config/runtimeConfig.js');
    reloadRuntimeConfig();
  });
  afterAll(() => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });

  it.each([
    ['writeEntry', async (ctx: typeof import('../../../services/indexContext.js')) => ctx.writeEntry(rec('w-sync') as never)],
    ['writeEntryAsync', async (ctx: typeof import('../../../services/indexContext.js')) => ctx.writeEntryAsync(rec('w-async') as never)],
    ['archiveEntry', async (ctx: typeof import('../../../services/indexContext.js')) => ctx.archiveEntry('x')],
    ['restoreEntry', async (ctx: typeof import('../../../services/indexContext.js')) => ctx.restoreEntry('x')],
    ['purgeEntry', async (ctx: typeof import('../../../services/indexContext.js')) => ctx.purgeEntry('x')],
    ['updateArchivedEntry', async (ctx: typeof import('../../../services/indexContext.js')) => ctx.updateArchivedEntry({ ...rec('x'), archivedAt: new Date().toISOString() } as never)],
  ])('%s refuses, logs at ERROR, and writes nothing', async (name, op) => {
    const ctx = await import('../../../services/indexContext.js');
    const { CatalogStoreUnavailableError } = await import('../../../services/storage/storeHandles.js');
    const before = files();
    errors.splice(0);
    let caught: unknown;
    try { await op(ctx); } catch (e) { caught = e; }
    expect(caught, `${name} did not refuse`).toBeInstanceOf(CatalogStoreUnavailableError);
    expect(errors.length, `${name} refused without an ERROR log (OB-5)`).toBeGreaterThan(0);
    // The store-construction failure logs its own ERROR (CQ-6, getStoreForDir), which must not stand in for
    // the refusal's: every refused write logs that IT was refused (OB-5), even once the construction failure is old news.
    expect(errors.some(m => /The write was refused/.test(m)), `${name}: no ERROR names the refused write (only: ${JSON.stringify(errors)})`).toBe(true);
    expect(files(), `${name} wrote around the store`).toEqual(before);
  });
});
