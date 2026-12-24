/**
 * index_groom archive-mode tests (Phase D / D1).
 *
 * Verifies:
 *  - removeDeprecated archives deprecated entries (reason 'superseded' when
 *    deprecatedBy resolves to an active id).
 *  - mergeDuplicates + removeDeprecated archives duplicate-body entries with
 *    reason 'duplicate-merge' and restoreEligible=false.
 *  - dryRun reports wouldArchive / wouldArchiveIds.
 *  - mode.purgeArchive permanently deletes archived entries.
 *  - mode.purgeArchive rejects combination with retirement flags.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import Ajv from 'ajv';
import { getHandler } from '../../../server/registry.js';
import { getToolRegistry } from '../../../services/toolRegistry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';

const TMP_DIR = path.join(process.cwd(), 'tmp', 'groom-archive-test');

function writeEntry(id: string, extra: Record<string, unknown> = {}): void {
  const e = {
    id, title: `T:${id}`, body: `Body ${id}`, priority: 50,
    audience: 'all', requirement: 'optional', categories: ['general'],
    schemaVersion: '7', version: '1.0.0', contentType: 'instruction',
    sourceHash: 'a'.repeat(64),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    ...extra,
  };
  fs.writeFileSync(path.join(TMP_DIR, `${id}.json`), JSON.stringify(e, null, 2));
}

async function refresh(): Promise<void> {
  const { invalidate, ensureLoaded } = await import('../../../services/indexContext.js');
  invalidate(); ensureLoaded();
}

describe('index_groom archive paths (Phase D / D1)', () => {
  beforeAll(async () => {
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_DIR = TMP_DIR;
    reloadRuntimeConfig();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TMP_DIR, { recursive: true });
    await import('../../../services/handlers.instructions.js');
    forceBootstrapConfirmForTests('groom-archive-test');
  });

  afterAll(() => { fs.rmSync(TMP_DIR, { recursive: true, force: true }); });

  beforeEach(async () => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TMP_DIR, { recursive: true });
    await refresh();
  });

  it('removeDeprecated archives a superseded entry (not hard-deleted)', async () => {
    writeEntry('parent');
    writeEntry('child', { deprecatedBy: 'parent', requirement: 'deprecated' });
    await refresh();

    const r = await getHandler('index_groom')!({ mode: { removeDeprecated: true } }) as Record<string, unknown>;
    expect(r.dryRun).toBe(false);
    expect(r.archived).toBe(1);
    expect(r.archivedIds).toEqual(['child']);
    expect(typeof r.archiveLocation).toBe('string');
    expect(fs.existsSync(path.join(TMP_DIR, 'child.json'))).toBe(false);
    expect(fs.existsSync(path.join(TMP_DIR, '.archive', 'child.json'))).toBe(true);
  });

  it('dryRun reports wouldArchive / wouldArchiveIds without moving files', async () => {
    writeEntry('parent2');
    writeEntry('child2', { deprecatedBy: 'parent2', requirement: 'deprecated' });
    await refresh();

    const r = await getHandler('index_groom')!({ mode: { dryRun: true, removeDeprecated: true } }) as Record<string, unknown>;
    expect(r.dryRun).toBe(true);
    expect(r.wouldArchive).toBe(1);
    expect(r.wouldArchiveIds).toEqual(['child2']);
    expect(fs.existsSync(path.join(TMP_DIR, 'child2.json'))).toBe(true);
    expect(fs.existsSync(path.join(TMP_DIR, '.archive', 'child2.json'))).toBe(false);
  });

  it('mergeDuplicates+removeDeprecated archives duplicate-body entry as duplicate-merge', async () => {
    const dup = { body: 'identical body', sourceHash: 'b'.repeat(64) };
    writeEntry('a-dup', dup);
    writeEntry('b-dup', { ...dup, createdAt: new Date(Date.now() + 1000).toISOString() });
    await refresh();

    const r = await getHandler('index_groom')!({ mode: { removeDeprecated: true, mergeDuplicates: true } }) as Record<string, unknown>;
    expect(r.archived).toBe(1);
    // Read the archived file to verify reason/restoreEligible metadata.
    const archivedIds = r.archivedIds as string[];
    const archivedId = archivedIds[0];
    const archivedFile = path.join(TMP_DIR, '.archive', `${archivedId}.json`);
    expect(fs.existsSync(archivedFile)).toBe(true);
    const archivedEntry = JSON.parse(fs.readFileSync(archivedFile, 'utf8')) as Record<string, unknown>;
    expect(archivedEntry.archiveReason).toBe('duplicate-merge');
    expect(archivedEntry.restoreEligible).toBe(false);
  });

  it('mode.purgeArchive permanently deletes the archive store', async () => {
    writeEntry('victim');
    await refresh();
    await getHandler('index_archive')!({ ids: ['victim'] });
    expect(fs.existsSync(path.join(TMP_DIR, '.archive', 'victim.json'))).toBe(true);

    const r = await getHandler('index_groom')!({ mode: { purgeArchive: true } }) as Record<string, unknown>;
    expect(r.purgeArchive).toBe(true);
    expect(r.purged).toBe(1);
    expect(fs.existsSync(path.join(TMP_DIR, '.archive', 'victim.json'))).toBe(false);
  });

  // Epic #668 S7 (§8.1), gate on #814: groom's purge reports its erasure like index_purgeArchive.
  it('mode.purgeArchive reports historyWouldErase on dryRun, then historyErased and verified', async () => {
    const priorFlag = process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED;
    process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED = '1';
    reloadRuntimeConfig();
    try {
      writeEntry('hist');
      await refresh();
      const add = await getHandler('index_add')!({ entry: { id: 'hist', title: 'T:hist', body: 'Body hist, edited' }, overwrite: true, lax: true }) as Record<string, unknown>;
      expect(add.error, JSON.stringify(add)).toBeUndefined();
      await getHandler('index_archive')!({ ids: ['hist'] });

      const dry = await getHandler('index_groom')!({ mode: { purgeArchive: true, dryRun: true } }) as Record<string, unknown>;
      expect(dry.wouldPurgeIds).toEqual(['hist']);
      const would = (dry.historyWouldErase as Record<string, number>).hist;
      expect(would).toBeGreaterThan(0);

      const r = await getHandler('index_groom')!({ mode: { purgeArchive: true } }) as Record<string, unknown>;
      expect(r.purgedIds).toEqual(['hist']);
      expect(r.historyErased).toEqual({ hist: would });
      expect(r.verified).toBe(true);
    } finally {
      // Restore what was there: since S11 an unset variable means capture on, not off.
      if (priorFlag === undefined) delete process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED; else process.env.INDEX_SERVER_REVISION_HISTORY_ENABLED = priorFlag;
      reloadRuntimeConfig();
    }
  });

  // #746: index_groom's published outputSchema is closed; the purgeArchive early
  // return has its own shape and must satisfy it too, as must a groom pass.
  it('mode.purgeArchive and a groom pass both satisfy the published outputSchema', async () => {
    const outputSchema = getToolRegistry({ tier: 'admin' }).find(t => t.name === 'index_groom')?.outputSchema;
    expect(outputSchema).toBeDefined();
    const validate = new Ajv({ strict: false }).compile(outputSchema as object);
    const expectValid = (r: Record<string, unknown>) => expect(validate(r), `${JSON.stringify(validate.errors)} for ${JSON.stringify(r)}`).toBe(true);
    writeEntry('shape');
    await refresh();
    await getHandler('index_archive')!({ ids: ['shape'] });

    const dry = await getHandler('index_groom')!({ mode: { purgeArchive: true, dryRun: true } }) as Record<string, unknown>;
    expect(dry.wouldPurgeIds).toEqual(['shape']);
    expectValid(dry);

    const r = await getHandler('index_groom')!({ ids: ['shape', 'not-archived'], force: true, mode: { purgeArchive: true } }) as Record<string, unknown>;
    expect(r.purgedIds).toEqual(['shape']);
    expect(r.purgeErrors).toEqual([{ id: 'not-archived', error: 'not_found_in_archive' }]);
    expectValid(r);
    // Still closed: an undeclared field fails both branches.
    expect(validate({ ...r, undeclared: 1 })).toBe(false);

    expectValid(await getHandler('index_groom')!({ mode: { dryRun: true } }) as Record<string, unknown>);
  });

  it('mode.purgeArchive cannot be combined with retirement flags', async () => {
    const fn = getHandler('index_groom')!;
    await expect(
      Promise.resolve(fn({ mode: { purgeArchive: true, removeDeprecated: true } }))
    ).rejects.toThrow(/purgeArchive cannot be combined/);
  });
});
