import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { getHandler } from '../../server/registry';
import { ensureLoaded, invalidate } from '../../services/indexContext';
import { forceBootstrapConfirmForTests } from '../../services/bootstrapGating';
import { hashBody } from '../../services/canonical';

const TMP_ROOT = path.join(process.cwd(), 'tmp', 'repair-integrity-convergence');
const INSTRUCTIONS_DIR = path.join(TMP_ROOT, 'instructions');

/**
 * A body that canonicalization actually changes: CRLF line endings, a trailing
 * tab, and outer blank lines. For a CLEAN body raw and canonical hashing agree,
 * which is exactly why this class of bug survived so long in the test suite.
 */
const DIRTY_BODY = '\n\nfirst line\r\nsecond line   \t\r\nthird line\n\n';

/**
 * Same kind of dirt (CRLF + trailing spaces) but no LEADING/TRAILING
 * whitespace, so `String.prototype.trim()` is the identity on it.
 *
 * This matters because the loader stores `body.trim()`, a normalization
 * distinct from both raw hashing and `canonicalizeBody`. Canonical mode is
 * unaffected (canonicalizeBody already trims outer blank lines, so it is
 * idempotent over trim), but under INDEX_SERVER_CANONICAL_DISABLE the verifier
 * hashes the TRIMMED loaded body against a hash taken of the UNTRIMMED source
 * -- so raw mode cannot verify a body with outer whitespace at all. That is a
 * pre-existing defect in the escape hatch, independent of #642/#643; this
 * fixture sidesteps it so the test below measures what it claims to.
 */
const DIRTY_NO_OUTER = 'first line\r\nsecond line   \nthird line';

function rawHash(body: string): string {
  return crypto.createHash('sha256').update(body, 'utf8').digest('hex');
}

function writeEntryFile(id: string, body: string, sourceHash: string): void {
  fs.writeFileSync(path.join(INSTRUCTIONS_DIR, `${id}.json`), JSON.stringify({
    id, title: `Title ${id}`, body,
    categories: ['test'], primaryCategory: 'test', owner: 'test',
    contentType: 'instruction', audience: 'all', requirement: 'optional',
    version: '1.0.0', priority: 50, sourceHash,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }, null, 2));
}

function storedHash(id: string): string {
  return JSON.parse(fs.readFileSync(path.join(INSTRUCTIONS_DIR, `${id}.json`), 'utf8')).sourceHash;
}

type IntegrityResult = { issues: { id: string }[]; issueCount: number };
type RepairResult = { repaired: number; updated: string[] };

describe('repair converges with integrity_verify (#642, #643)', () => {
  let repair: (p?: unknown) => Promise<RepairResult>;
  let groom: (p?: unknown) => Promise<Record<string, unknown>>;
  let normalize: (p?: unknown) => Promise<Record<string, unknown>>;
  let verify: () => Promise<IntegrityResult>;

  beforeAll(async () => {
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_DIR = INSTRUCTIONS_DIR;
    delete process.env.INDEX_SERVER_CANONICAL_DISABLE;
    reloadRuntimeConfig();
    forceBootstrapConfirmForTests('repair-integrity-convergence');

    await import('../../services/handlers/instructions.groom.js');
    await import('../../services/handlers.integrity.js');
    repair = getHandler('index_repair') as typeof repair;
    groom = getHandler('index_groom') as typeof groom;
    normalize = getHandler('index_normalize') as typeof normalize;
    verify = getHandler('integrity_verify') as typeof verify;
  });

  beforeEach(() => {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    fs.mkdirSync(INSTRUCTIONS_DIR, { recursive: true });
    invalidate();
  });

  afterAll(() => {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    delete process.env.INDEX_SERVER_MUTATION;
    delete process.env.INDEX_SERVER_DIR;
    reloadRuntimeConfig();
  });

  // Guard: if raw and canonical agreed on this body, every test below would be
  // vacuous. Prove the fixture actually discriminates.
  it('the fixture body distinguishes raw from canonical hashing', () => {
    expect(rawHash(DIRTY_BODY)).not.toBe(hashBody(DIRTY_BODY));
  });

  it('repairs a raw-hashed entry that verify flags — the stuck-249 case', async () => {
    // An entry written by the old raw-hashing repair/groom path.
    writeEntryFile('stuck', DIRTY_BODY, rawHash(DIRTY_BODY));
    invalidate(); ensureLoaded();

    // FALSIFICATION: the "clean afterwards" assertion is only meaningful if it
    // was dirty beforehand.
    const before = await verify();
    expect(before.issues.some(i => i.id === 'stuck')).toBe(true);

    const result = await repair();
    expect(result.updated).toContain('stuck');

    invalidate(); ensureLoaded();
    const after = await verify();
    expect(after.issues.some(i => i.id === 'stuck')).toBe(false);
    expect(storedHash('stuck')).toBe(hashBody(DIRTY_BODY));
  });

  it('does not touch an entry that already verifies — the 249->250 case', async () => {
    writeEntryFile('healthy', DIRTY_BODY, hashBody(DIRTY_BODY));
    invalidate(); ensureLoaded();

    expect((await verify()).issueCount).toBe(0);

    const result = await repair();
    expect(result.updated).not.toContain('healthy');

    invalidate(); ensureLoaded();
    // The old raw-hashing repair overwrote this correct hash with a raw one,
    // turning a passing entry into a new mismatch.
    expect((await verify()).issueCount).toBe(0);
    expect(storedHash('healthy')).toBe(hashBody(DIRTY_BODY));
  });

  it('repair reaches a fixed point — a second run has nothing to do', async () => {
    writeEntryFile('stuck', DIRTY_BODY, rawHash(DIRTY_BODY));
    invalidate(); ensureLoaded();

    const first = await repair();
    expect(first.repaired).toBeGreaterThanOrEqual(1);

    invalidate(); ensureLoaded();
    const second = await repair();
    expect(second.repaired).toBe(0);
    expect((await verify()).issueCount).toBe(0);
  });

  it('groom and normalize no longer fight over the same entry', async () => {
    writeEntryFile('churn', DIRTY_BODY, hashBody(DIRTY_BODY));
    invalidate(); ensureLoaded();
    const original = storedHash('churn');

    // Previously: groom wrote the raw hash, normalize wrote it back to
    // canonical, and the next groom flipped it again -- rewriting the file and
    // bumping updatedAt forever.
    await groom({});
    invalidate(); ensureLoaded();
    const afterGroom = storedHash('churn');

    await normalize({});
    invalidate(); ensureLoaded();
    const afterNormalize = storedHash('churn');

    expect(afterGroom).toBe(original);
    expect(afterNormalize).toBe(original);
    expect((await verify()).issueCount).toBe(0);
  });

  it('honors INDEX_SERVER_CANONICAL_DISABLE so verify and repair stay in step', async () => {
    process.env.INDEX_SERVER_CANONICAL_DISABLE = '1';
    reloadRuntimeConfig();
    try {
      // Guard: the fixture must still discriminate raw from canonical, or the
      // assertions below prove nothing.
      expect(rawHash(DIRTY_NO_OUTER)).not.toBe(hashBody(DIRTY_NO_OUTER));

      // In raw mode a raw-hashed entry is correct and must be left alone.
      writeEntryFile('rawmode', DIRTY_NO_OUTER, rawHash(DIRTY_NO_OUTER));
      invalidate(); ensureLoaded();

      expect((await verify()).issueCount).toBe(0);
      const result = await repair();
      expect(result.updated).not.toContain('rawmode');
      expect(storedHash('rawmode')).toBe(rawHash(DIRTY_NO_OUTER));
    } finally {
      delete process.env.INDEX_SERVER_CANONICAL_DISABLE;
      reloadRuntimeConfig();
    }
  });
});
