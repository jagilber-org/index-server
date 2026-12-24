/**
 * #682 / Epic #668 S1 (design §5.2, Tank): the stale-seed upgrade is a
 * server-driven transform. It writes conditioned on the revision its stale
 * check read (0 when the seed was absent). If another writer changed the seed
 * in between, it must SKIP AND REPORT the seed in `SeedSummary.conflicts`,
 * leave the other writer's content in place, not retry, and carry on with the
 * other seeds.
 *
 * The race is forced by wrapping jsonCasWrite: when armed for one seed id, a
 * competing write lands just before the seeder's own write.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { InstructionEntry } from '../../../models/instruction.js';
import { autoSeedBootstrap, _getCanonicalSeeds } from '../../../services/seedBootstrap.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { invalidate } from '../../../services/indexContext.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';

const race: { id?: string; seederCalls: number } = { seederCalls: 0 };
vi.mock('../../../services/storage/jsonCasWrite.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/storage/jsonCasWrite.js')>();
  return {
    ...real,
    jsonCasWrite: (dir: string, entry: InstructionEntry, opts?: Parameters<typeof real.jsonCasWrite>[2]) => {
      if (race.id && entry.id === race.id) {
        race.seederCalls++;
        const id = race.id;
        race.id = undefined;                       // one competing write, then let the seeder through
        const file = path.join(dir, `${id}.json`);
        const cur = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as InstructionEntry : null;
        real.jsonCasWrite(dir, { ...(cur ?? entry), id, body: 'written by another process', sourceHash: 'c'.repeat(64) } as InstructionEntry);
        race.id = id;                              // stay armed: count any retry by the seeder
      }
      return real.jsonCasWrite(dir, entry, opts);
    },
  };
});


const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-conflict-'));
afterAll(() => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });
const read = (file: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8')) as Record<string, unknown>;

describe('#682 seed upgrade is skip-and-report on conflict (§5.2)', () => {
  beforeEach(() => {
    fs.rmSync(DIR, { recursive: true, force: true }); fs.mkdirSync(DIR, { recursive: true });
    process.env.INDEX_SERVER_DIR = DIR;
    delete process.env.INDEX_SERVER_AUTO_SEED;
    process.env.INDEX_SERVER_MUTATION = '1';
    reloadRuntimeConfig(); invalidate();
    race.id = undefined; race.seederCalls = 0;
  });

  it('upgrade path: another writer changes a stale seed after the stale check read it → reported, not overwritten, not retried', () => {
    const seeds = _getCanonicalSeeds();
    expect(seeds.length, 'precondition: needs two seeds to show the others proceed').toBeGreaterThan(1);
    const [target, other] = seeds;
    autoSeedBootstrap();
    const fresh = read(target.file);
    // Stale (body drift) at revision 4, and the second seed stale too.
    fs.writeFileSync(path.join(DIR, target.file), JSON.stringify({ ...fresh, body: 'an old canonical body', sourceHash: computeBodyIntegrityHash('an old canonical body'), contentRevision: 4 }, null, 2));
    const otherFresh = read(other.file);
    fs.writeFileSync(path.join(DIR, other.file), JSON.stringify({ ...otherFresh, body: 'old', sourceHash: computeBodyIntegrityHash('old') }, null, 2));

    race.id = (fresh.id as string);
    const summary = autoSeedBootstrap();

    expect(summary.conflicts, `the conflict was not reported: ${JSON.stringify(summary)}`).toEqual([target.file]);
    expect(summary.upgraded, 'a conflicted seed was reported as upgraded').not.toContain(target.file);
    expect(race.seederCalls, 'the seeder retried after the conflict (§5.2: no retry)').toBe(1);
    const after = read(target.file);
    expect(after.body, 'the seeder overwrote the other writer').toBe('written by another process');
    expect(after.contentRevision).toBe(5);
    expect(summary.upgraded, 'one conflict stopped the other seeds').toContain(other.file);
  });

  it('create path: a seed absent when checked but created by another writer before the seeder writes → reported, not overwritten', () => {
    const [target] = _getCanonicalSeeds();
    race.id = target.id;
    const summary = autoSeedBootstrap();
    expect(summary.conflicts, `the create-path conflict was not reported: ${JSON.stringify(summary)}`).toEqual([target.file]);
    expect(summary.created).not.toContain(target.file);
    expect(read(target.file).body, 'the seeder overwrote a seed another writer had just created').toBe('written by another process');
  });

  it('control: with no competing writer there are no conflicts', () => {
    const summary = autoSeedBootstrap();
    expect(summary.conflicts ?? []).toEqual([]);
    expect(summary.created.length).toBe(_getCanonicalSeeds().length);
  });
});
