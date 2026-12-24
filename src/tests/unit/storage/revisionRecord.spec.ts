/**
 * Epic #668 S3/S4 R1 (Morpheus gates on #797 and #798): the one shared
 * revision-record builder.
 *
 * This file is byte-identical on #797 (SQLite) and #798 (JSON). The
 * backends persist exactly what buildRevisionRecord returns, so the golden
 * snapshot hash below pins cross-backend parity: if either branch's builder
 * drifts, its copy of this row goes red. A stale stored sourceHash used to give
 * 4f2298… on S3 and 8cf4a2… on S4 for the same pre-image (Morpheus probe).
 */
import { describe, it, expect, afterAll } from 'vitest';
import crypto from 'crypto';
import * as rr from '../../../services/storage/revisionRecord.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';
import { canonicalJson } from '../../../services/storage/contentRevision.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { CaptureMeta, RevisionRecord, RevisionSummary } from '../../../services/storage/revisionTypes.js';

/** The unified exports, typed loosely so this file compiles on both branches before R1 lands. */
const R = rr as unknown as {
  buildRevisionRecord(pre: InstructionEntry, meta: CaptureMeta, latest: RevisionSummary | null, capturedAt?: string): RevisionRecord;
  snapshotHashOf?: (s: unknown) => string;
  revisionCaptureEnabled?: () => boolean;
  OP_ID_PATTERN?: RegExp;
};

const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const savedFlag = process.env[FLAG];
afterAll(() => { if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag; reloadRuntimeConfig(); });

const STALE = 'a'.repeat(64);
const AT = '2026-11-14T00:00:00.000Z';
/** The parity pre-image. Its stored sourceHash is stale on purpose (§7: recomputed, never copied; #684). */
const PRE = (): InstructionEntry => ({
  id: 'parity-x', title: 'Parity pre-image', body: 'parity body\nline two\n', priority: 40, audience: 'all',
  requirement: 'recommended', categories: ['alpha', 'beta'], primaryCategory: 'alpha', contentType: 'instruction',
  sourceHash: STALE, schemaVersion: '10', createdAt: AT, updatedAt: AT, version: '1.2.0', status: 'approved',
  owner: 'tester', contentRevision: 3,
} as InstructionEntry);
const META: CaptureMeta = { opId: 'parity-op-1', mutationType: 'patch' };
/**
 * sha256(canonicalJson(snapshot)) of PRE with its sourceHash recomputed.
 * Pinned from the S4 builder at 60fff0d (the one that already recomputes),
 * and by hand: the same digest as `sha256(canonicalJson({...projectSnapshot(PRE), sourceHash: recomputed}))`.
 */
const GOLDEN_SNAPSHOT_HASH = 'df949dafdf5f1e9c5991e2550d84c47bc776cd3b59421d1e8979f4a290cd193e'; // pragma: allowlist secret -- sha256 test golden, not a credential

const sha = (s: string): string => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

describe('#668 R1: the snapshot never holds a stale sourceHash', () => {
  it('a stale stored sourceHash is recomputed in the record AND in the snapshot', () => {
    const rec = R.buildRevisionRecord(PRE(), META, null, AT);
    const recomputed = computeBodyIntegrityHash(PRE().body);
    expect(recomputed).not.toBe(STALE);
    expect(rec.sourceHash, 'record.sourceHash was copied, not recomputed').toBe(recomputed);
    expect(rec.snapshot.sourceHash, 'snapshot.sourceHash was copied from the stale stored value').toBe(recomputed);
  });

  it('snapshotHash is sha256 of the canonical snapshot, and equals the cross-backend golden', () => {
    const rec = R.buildRevisionRecord(PRE(), META, null, AT);
    expect(rec.snapshotHash, 'snapshotHash is not sha256(canonicalJson(snapshot))').toBe(sha(canonicalJson(rec.snapshot)));
    expect(rec.snapshotBytes).toBe(Buffer.byteLength(canonicalJson(rec.snapshot), 'utf8'));
    expect(rec.snapshotHash, 'this builder hashes the parity pre-image differently from the other backend').toBe(GOLDEN_SNAPSHOT_HASH);
  });

  it('snapshotHashOf is exported and agrees with the builder', () => {
    expect(typeof R.snapshotHashOf, 'snapshotHashOf is not exported').toBe('function');
    const rec = R.buildRevisionRecord(PRE(), META, null, AT);
    expect(R.snapshotHashOf!(rec.snapshot)).toBe(rec.snapshotHash);
  });

  it('the hash does not depend on capturedAt, actor or summary (they are record fields, not snapshot fields)', () => {
    const a = R.buildRevisionRecord(PRE(), META, null, AT);
    const b = R.buildRevisionRecord(PRE(), { ...META, opId: 'parity-op-2', actor: 'someone', summary: 'why' }, null, '2030-01-01T00:00:00.000Z');
    expect(b.snapshotHash).toBe(a.snapshotHash);
  });

  // undefined and null already hash as '' inside computeBodyIntegrityHash; a number or an object does not
  // (String(42) is '42'), so those two rows are what pin the builder's own guard.
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an object', { text: 'x' }],
  ])('a non-string body (%s) does not throw: it hashes as the empty body', (_why, body) => {
    const pre = { ...PRE(), body } as unknown as InstructionEntry;
    const rec = R.buildRevisionRecord(pre, META, null, AT);
    expect(rec.sourceHash).toBe(computeBodyIntegrityHash(''));
    expect(rec.snapshot.sourceHash).toBe(rec.sourceHash);
  });

  it('capturedAt defaults to now', () => {
    const t0 = Date.now();
    const rec = R.buildRevisionRecord(PRE(), META, null);
    expect(typeof rec.capturedAt, 'capturedAt has no default').toBe('string');
    const t = Date.parse(rec.capturedAt);
    expect(t).toBeGreaterThanOrEqual(t0 - 1);
    expect(t).toBeLessThanOrEqual(Date.now() + 1);
  });
});

describe('#668 R1: opId format is checked once, in the builder (both backends accept and refuse the same opIds)', () => {
  it('OP_ID_PATTERN is exported with the S4 path-safe shape', () => {
    expect(R.OP_ID_PATTERN, 'OP_ID_PATTERN is not exported from revisionRecord').toBeInstanceOf(RegExp);
    expect(R.OP_ID_PATTERN!.source).toBe('^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$');
  });

  it.each([
    ['path traversal', '../x'],
    ['129 characters', 'a'.repeat(129)],
    ['empty', ''],
    ['leading dash', '-x'],
    ['leading underscore', '_x'],
    ['slash', 'a/b'],
    ['backslash', 'a\\b'],
    ['dot', 'a.b'],
    ['space', 'a b'],
    ['non-ASCII', 'op-é'],
    ['trailing newline', 'op\n'],
  ])('refuses an opId with %s', (_why, opId) => {
    expect(() => R.buildRevisionRecord(PRE(), { ...META, opId }, null, AT)).toThrow(/opId/);
  });

  it.each([
    ['a number', 7],
    ['undefined', undefined],
    ['null', null],
  ])('refuses an opId that is %s', (_why, opId) => {
    expect(() => R.buildRevisionRecord(PRE(), { ...META, opId } as unknown as CaptureMeta, null, AT)).toThrow(/opId/);
  });

  it.each([
    ['128 characters', 'a'.repeat(128)],
    ['a UUID', '0f8b3c1e-9d2a-4c5b-8e7f-1a2b3c4d5e6f'],
    ['mixed', 'A_b-9'],
    ['one character', 'z'],
  ])('accepts an opId with %s', (_why, opId) => {
    expect(R.buildRevisionRecord(PRE(), { ...META, opId }, null, AT).opId).toBe(opId);
  });
});

describe('#668 R1: S3 guards kept in the unified builder', () => {
  it('refuses an unknown mutationType', () => {
    expect(() => R.buildRevisionRecord(PRE(), { ...META, mutationType: 'bogus' } as unknown as CaptureMeta, null, AT)).toThrow(/mutationType/);
  });

  it.each([3, 4])('refuses when history already holds revision %i, at or above the displaced revision 3', kept => {
    const latest = { revision: kept, snapshotHash: 'f'.repeat(64) } as RevisionSummary;
    expect(() => R.buildRevisionRecord(PRE(), META, latest, AT)).toThrow(/already/);
  });

  it('below the displaced revision: chains prevHash and declares the gap', () => {
    const latest = { revision: 1, snapshotHash: 'f'.repeat(64) } as RevisionSummary;
    const rec = R.buildRevisionRecord(PRE(), META, latest, AT);
    expect({ revision: rec.revision, prevHash: rec.prevHash, gap: rec.gap }).toEqual({ revision: 3, prevHash: 'f'.repeat(64), gap: { from: 2, to: 2 } });
  });

  it('revisionCaptureEnabled is exported and reads the flag at call time', () => {
    expect(typeof R.revisionCaptureEnabled, 'revisionCaptureEnabled is not exported').toBe('function');
    process.env[FLAG] = '1'; reloadRuntimeConfig();
    expect(R.revisionCaptureEnabled!()).toBe(true);
    process.env[FLAG] = '0'; reloadRuntimeConfig();
    expect(R.revisionCaptureEnabled!()).toBe(false);
  });
});
