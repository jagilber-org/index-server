import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { getHandler } from '../../server/registry';
import { ensureLoaded, invalidate } from '../../services/indexContext';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';

const TMP_ROOT = path.join(process.cwd(), 'tmp', 'repair-dryrun');
const INSTRUCTIONS_DIR = path.join(TMP_ROOT, 'instructions');

function writeJson(filename: string, data: Record<string, unknown>): void {
  fs.writeFileSync(path.join(INSTRUCTIONS_DIR, filename), JSON.stringify(data, null, 2));
}

/** Entry whose stored sourceHash is deliberately wrong, so repair has real work to do. */
function staleEntry(id: string): Record<string, unknown> {
  return {
    id, title: `Title ${id}`, body: `body content for ${id}`,
    categories: ['test'], primaryCategory: 'test', owner: 'test',
    contentType: 'instruction', audience: 'all', requirement: 'optional',
    version: '1.0.0', priority: 50,
    sourceHash: 'f'.repeat(64), // never the real hash of the body above
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

/**
 * Force the index to load so the loader's own bookkeeping files (_manifest.json,
 * _skipped.json) already exist before we snapshot. Without this the first load
 * inside the call under test creates them, and they show up as "changes" that
 * have nothing to do with whether the mutation was suppressed.
 */
function warmIndex(): void {
  invalidate();
  ensureLoaded();
}

/** Byte-for-byte snapshot of every JSON file in the instructions dir. */
function snapshotDir(): Map<string, string> {
  const snap = new Map<string, string>();
  for (const f of fs.readdirSync(INSTRUCTIONS_DIR).filter(n => n.endsWith('.json'))) {
    snap.set(f, fs.readFileSync(path.join(INSTRUCTIONS_DIR, f), 'utf8'));
  }
  return snap;
}

function diffKeys(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [name, content] of before) {
    if (after.get(name) !== content) changed.push(name);
  }
  for (const name of after.keys()) if (!before.has(name)) changed.push(`added:${name}`);
  return changed.sort();
}

function resetWorkspace(): void {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(INSTRUCTIONS_DIR, { recursive: true });
  invalidate();
}

type RepairResult = {
  dryRun: boolean;
  repaired: number;
  updated: string[];
  skippedRepaired: string[];
  errors: { id: string; error: string }[];
  migrationCount: number;
  wouldRepair?: number;
  wouldRepairIds?: string[];
  wouldRepairSkippedIds?: string[];
  proposed?: { id: string; oldHash: string; newHash: string; hashChanged: boolean }[];
};

describe('index_repair honors dryRun (#642)', () => {
  let repair: (params?: unknown) => Promise<RepairResult>;

  beforeAll(async () => {
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_DIR = INSTRUCTIONS_DIR;
    reloadRuntimeConfig();
    forceBootstrapConfirmForTests('repair-dryrun');

    await import('../../services/handlers/instructions.groom.js');
    const handler = getHandler('index_repair');
    if (!handler) throw new Error('index_repair handler not registered');
    repair = handler as (params?: unknown) => Promise<RepairResult>;
  });

  beforeEach(() => {
    resetWorkspace();
  });

  afterAll(() => {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    delete process.env.INDEX_SERVER_MUTATION;
    delete process.env.INDEX_SERVER_DIR;
    reloadRuntimeConfig();
  });

  it('dryRun:true writes nothing — catalog is byte-for-byte identical', async () => {
    writeJson('stale-a.json', staleEntry('stale-a'));
    writeJson('stale-b.json', staleEntry('stale-b'));
    warmIndex();

    const before = snapshotDir();
    const result = await repair({ dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(diffKeys(before, snapshotDir())).toEqual([]);
    // No entry was claimed as actually repaired.
    expect(result.repaired).toBe(0);
    expect(result.updated).toEqual([]);
  });

  it('dryRun:true leaves version and updatedAt untouched (the #642 side effect)', async () => {
    writeJson('stale-a.json', staleEntry('stale-a'));
    invalidate();

    await repair({ dryRun: true });

    const after = JSON.parse(fs.readFileSync(path.join(INSTRUCTIONS_DIR, 'stale-a.json'), 'utf8'));
    expect(after.version).toBe('1.0.0');
    expect(after.updatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(after.sourceHash).toBe('f'.repeat(64));
  });

  it('dryRun:true reports proposed old/new hashes for each target (#643 ask 2)', async () => {
    writeJson('stale-a.json', staleEntry('stale-a'));
    invalidate();

    const result = await repair({ dryRun: true });

    expect(result.wouldRepair).toBe(1);
    expect(result.wouldRepairIds).toEqual(['stale-a']);
    const proposal = (result.proposed || []).find(p => p.id === 'stale-a');
    expect(proposal).toBeDefined();
    expect(proposal!.oldHash).toBe('f'.repeat(64));
    expect(proposal!.newHash).toMatch(/^[0-9a-f]{64}$/);
    expect(proposal!.newHash).not.toBe(proposal!.oldHash);
    expect(proposal!.hashChanged).toBe(true);
  });

  // FALSIFICATION: the byte-equality assertion above is only meaningful if a
  // real repair DOES change those bytes. Break the input on purpose (drop the
  // flag) and confirm the same comparison goes red.
  it('a real repair mutates the very bytes the dry run left alone', async () => {
    writeJson('stale-a.json', staleEntry('stale-a'));
    writeJson('stale-b.json', staleEntry('stale-b'));
    warmIndex();

    const before = snapshotDir();
    const result = await repair();

    expect(result.dryRun).toBe(false);
    const changed = diffKeys(before, snapshotDir());
    expect(result.repaired).toBe(2);
    // The exact files the dry run left byte-identical.
    expect(changed).toContain('stale-a.json');
    expect(changed).toContain('stale-b.json');
    // And the manifest rewrite the dry run must also suppress.
    expect(changed).toContain('_manifest.json');
  });

  it('dry run and real run target the same set', async () => {
    writeJson('stale-a.json', staleEntry('stale-a'));
    writeJson('stale-b.json', staleEntry('stale-b'));
    invalidate();

    const preview = await repair({ dryRun: true });
    invalidate();
    const applied = await repair();

    expect([...(preview.wouldRepairIds || [])].sort()).toEqual([...applied.updated].sort());
  });

  // The bug was reported against index_dispatch, not the handler. The
  // dispatcher strips `action` and spreads the rest through
  // (instructions.dispatcher.ts:294), but that is the seam the user actually
  // hit -- assert the literal reported call, not just the unit underneath it.
  it('index_dispatch { action:"repair", dryRun:true } writes nothing', async () => {
    await import('../../services/instructions.dispatcher.js');
    const dispatch = getHandler('index_dispatch') as (p: unknown) => Promise<RepairResult>;

    writeJson('stale-a.json', staleEntry('stale-a'));
    warmIndex();

    const before = snapshotDir();
    const result = await dispatch({ action: 'repair', dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(diffKeys(before, snapshotDir())).toEqual([]);
    expect(result.repaired).toBe(0);

    // FALSIFICATION: same call without the flag must mutate.
    const applied = await dispatch({ action: 'repair' });
    expect(applied.dryRun).toBe(false);
    expect(diffKeys(before, snapshotDir())).toContain('stale-a.json');
  });

  it('omitting dryRun defaults to a real repair (no accidental preview-by-default)', async () => {
    writeJson('stale-a.json', staleEntry('stale-a'));
    invalidate();

    const result = await repair({});

    expect(result.dryRun).toBe(false);
    expect(result.repaired).toBe(1);
    const after = JSON.parse(fs.readFileSync(path.join(INSTRUCTIONS_DIR, 'stale-a.json'), 'utf8'));
    expect(after.sourceHash).not.toBe('f'.repeat(64));
  });
});
