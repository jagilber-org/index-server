import crypto from 'crypto';
import { hashBody } from './canonical';
import { getRuntimeConfig } from '../config/runtimeConfig';

/**
 * THE definition of an instruction's integrity hash.
 *
 * #642/#643 were caused by this rule being re-implemented independently in six
 * places, which then drifted: the integrity readers hashed the canonical body
 * while the repair writers hashed raw bytes, so `index_repair` corrupted
 * exactly what `integrity_verify` vouched for. Every producer of an entry's
 * `sourceHash` must call this function rather than reaching for `createHash`.
 *
 * Deliberately NOT placed in `canonical.ts`: that module has zero project
 * imports, and several callers (including a CJS migration script mirrored by a
 * parity test) depend on it staying a pure, dependency-free implementation of
 * the normalization rules. This module is the thin policy layer on top.
 *
 * Honors `INDEX_SERVER_CANONICAL_DISABLE`. The flag is read per call, never
 * hoisted to module scope: `instructions.shared` <-> `indexContext` <->
 * `indexLoader` is a pre-existing import cycle that only survives because
 * config reads happen at call time.
 *
 * @param body - Raw instruction body text
 * @returns Hex-encoded SHA-256 digest of the canonical body (or the raw body
 *          when canonicalization is disabled)
 */
export function computeBodyIntegrityHash(body: string): string {
  const text = typeof body === 'string' ? body : String(body ?? '');
  if (getRuntimeConfig().instructions.canonicalDisable) {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  }
  return hashBody(text);
}

/**
 * Return a copy of `entry` whose `sourceHash` is recomputed from its body.
 *
 * #684: for write paths that persist an entry without going through
 * `ClassificationService.normalize` -- archive edits (`updateArchivedEntry`)
 * and restore (archive -> active). A caller-supplied hash must never be stored
 * against a body it does not describe, or a later `promote_from_repo` treats
 * the poisoned body as already in sync and skips it. Never use on the load
 * path: `integrity_verify` relies on loads keeping the stored hash.
 */
export function withRecomputedSourceHash<T extends { body: string; sourceHash?: string }>(entry: T): T {
  return { ...entry, sourceHash: computeBodyIntegrityHash(entry.body) };
}
