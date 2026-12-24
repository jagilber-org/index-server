/**
 * #682 / #793 Trinity B1: a stale-seed upgrade must not reset contentRevision.
 * autoSeedBootstrap used to unlink the stale seed and write a fresh file with
 * no revision, so it read back as 1 and an old token could match the new
 * canonical body (ABA). The upgrade now goes through the catalog lock and
 * compare-and-swap, so it continues from the stale seed's revision.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { autoSeedBootstrap, _getCanonicalSeeds } from '../../../services/seedBootstrap';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { invalidate } from '../../../services/indexContext';
import { computeBodyIntegrityHash } from '../../../services/bodyHash';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-rev-'));
afterAll(() => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });

describe('#682 seed upgrade keeps contentRevision moving forward', () => {
  it('a stale seed at revision 4 is upgraded to revision 5, not reset to 1', () => {
    process.env.INDEX_SERVER_DIR = DIR;
    delete process.env.INDEX_SERVER_AUTO_SEED;
    process.env.INDEX_SERVER_MUTATION = '1';
    reloadRuntimeConfig(); invalidate();
    const seed = _getCanonicalSeeds()[0];
    autoSeedBootstrap();
    const file = path.join(DIR, seed.file);
    const fresh = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(fresh.contentRevision, 'a newly created seed starts at 1').toBe(1);

    // Make it stale (body drift) and pretend it was edited up to revision 4.
    fs.writeFileSync(file, JSON.stringify({ ...fresh, body: 'an old canonical body', sourceHash: computeBodyIntegrityHash('an old canonical body'), contentRevision: 4 }, null, 2));
    const summary = autoSeedBootstrap();
    expect(summary.upgraded, JSON.stringify(summary)).toContain(seed.file);
    const upgraded = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(upgraded.body).toBe(fresh.body);
    expect(upgraded.contentRevision, 'the seed upgrade reset the revision (ABA)').toBe(5);
  });
});
