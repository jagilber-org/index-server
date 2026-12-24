import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { computeBodyIntegrityHash } from '../../services/bodyHash';
import { computeSourceHash } from '../../services/handlers/instructions.shared';
import { ClassificationService } from '../../services/classificationService';
import { hashBody } from '../../services/canonical';
import type { InstructionEntry } from '../../models/instruction';

/** A body canonicalization actually changes. Clean bodies hide this whole bug class. */
const DIRTY = '\n\nfirst line\r\nsecond line   \t\r\nthird line\n\n';

function raw(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

describe('one definition of the instruction body integrity hash (#642, #643)', () => {
  beforeAll(() => {
    delete process.env.INDEX_SERVER_CANONICAL_DISABLE;
    reloadRuntimeConfig();
  });

  afterAll(() => {
    delete process.env.INDEX_SERVER_CANONICAL_DISABLE;
    reloadRuntimeConfig();
  });

  // Guard: every assertion below is vacuous if the fixture does not actually
  // distinguish the two hashing rules.
  it('the fixture body distinguishes raw from canonical hashing', () => {
    expect(raw(DIRTY)).not.toBe(hashBody(DIRTY));
  });

  it('computeBodyIntegrityHash is the canonical hash', () => {
    expect(computeBodyIntegrityHash(DIRTY)).toBe(hashBody(DIRTY));
    expect(computeBodyIntegrityHash(DIRTY)).not.toBe(raw(DIRTY));
  });

  it('computeSourceHash delegates to it rather than keeping its own copy', () => {
    expect(computeSourceHash(DIRTY)).toBe(computeBodyIntegrityHash(DIRTY));
  });

  it('honors INDEX_SERVER_CANONICAL_DISABLE', () => {
    process.env.INDEX_SERVER_CANONICAL_DISABLE = '1';
    reloadRuntimeConfig();
    try {
      expect(computeBodyIntegrityHash(DIRTY)).toBe(raw(DIRTY));
      expect(computeSourceHash(DIRTY)).toBe(raw(DIRTY));
    } finally {
      delete process.env.INDEX_SERVER_CANONICAL_DISABLE;
      reloadRuntimeConfig();
    }
  });

  it('ClassificationService.normalize backfills a canonical hash, not a trimmed-raw one', () => {
    const svc = new ClassificationService();
    const entry = {
      id: 'classify-dirty', title: 'Classify dirty', body: DIRTY,
      categories: ['test'], primaryCategory: 'test', owner: 'test',
      contentType: 'instruction', audience: 'all', requirement: 'optional',
      version: '1.0.0', priority: 50,
    } as unknown as InstructionEntry;

    const normalized = svc.normalize(entry);

    // The loader stores body.trim(), and normalize hashes that trimmed body.
    expect(normalized.sourceHash).toBe(hashBody(DIRTY.trim()));
    // The old behaviour: raw sha256 of the trimmed body. Its comment claimed
    // stability "across innocuous whitespace differences" but CRLF and trailing
    // whitespace still changed the digest.
    expect(normalized.sourceHash).not.toBe(raw(DIRTY.trim()));
  });

  // #684 reversed the old "a caller-supplied 64-char hash is still preserved
  // verbatim" contract: on write it let a body be stored under a hash that
  // does not match it. Writes recompute; only the loader keeps the stored hash.
  const suppliedEntry = (sourceHash: string) => ({
    id: 'classify-supplied', title: 'Supplied', body: DIRTY,
    categories: ['test'], primaryCategory: 'test', owner: 'test',
    contentType: 'instruction', audience: 'all', requirement: 'optional',
    version: '1.0.0', priority: 50, sourceHash,
  } as unknown as InstructionEntry);

  it('a caller-supplied 64-char hash is NOT trusted on write: it is recomputed (#684)', () => {
    const normalized = new ClassificationService().normalize(suppliedEntry('a'.repeat(64)));
    expect(normalized.sourceHash).toBe(computeBodyIntegrityHash(DIRTY.trim()));
  });

  it('the load path keeps a stored 64-char hash verbatim (preserveStoredSourceHash, #684)', () => {
    const normalized = new ClassificationService().normalize(suppliedEntry('a'.repeat(64)), { preserveStoredSourceHash: true });
    expect(normalized.sourceHash).toBe('a'.repeat(64));
  });
});

/**
 * ANTI-REGRESSION GUARD.
 *
 * #642/#643 were not caused by one wrong line; they were caused by the hashing
 * rule being re-implemented in six places that then drifted apart. Fixing the
 * six occurrences without preventing a seventh leaves the bug class intact.
 *
 * This scans production source for a raw digest being assigned to sourceHash.
 */
describe('no second definition of the body hash can be introduced', () => {
  const SRC = path.join(process.cwd(), 'src');

  function walk(dir: string, acc: string[] = []): string[] {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) {
        if (name === 'tests' || name === 'node_modules') continue;
        walk(full, acc);
      } else if (name.endsWith('.ts')) {
        acc.push(full);
      }
    }
    return acc;
  }

  // `sourceHash` assigned (`:` or `=`) from a raw digest call on the same line.
  const OFFENDER = /sourceHash[^=\n]*[:=][^=\n]*(createHash|sha256\()/;

  const files = walk(SRC);

  it('scans a meaningful number of production files', () => {
    // If the walker silently returned nothing, the guard below could not fail.
    expect(files.length).toBeGreaterThan(50);
  });

  it('the guard pattern actually matches the shape it is meant to catch', () => {
    // Falsification: prove the regex fires on the exact code that caused #643,
    // so a green result below means "absent", not "undetectable".
    expect(OFFENDER.test("sourceHash: sha256(content),")).toBe(true);
    expect(OFFENDER.test("mutRaw.sourceHash = crypto.createHash('sha256').update(b).digest('hex')")).toBe(true);
    expect(OFFENDER.test('sourceHash: computeBodyIntegrityHash(content),')).toBe(false);
  });

  it('no production file assigns a raw digest to sourceHash', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (line.trimStart().startsWith('//') || line.trimStart().startsWith('*')) return;
        if (OFFENDER.test(line)) {
          offenders.push(`${path.relative(process.cwd(), file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
