/**
 * Mint the capture request for one write (Epic #668 S5; design §5.2, §11.4).
 *
 * One fresh opId per (id, write), never per request or batch (Morpheus, #798
 * ruling 3): SQLite stores opId UNIQUE catalog-wide, so a shared one would
 * abort the second write of a batch, and JSON checks it only per id.
 * No actor is set: S5 has no explicit caller input for one, and an actor must
 * never come from the OS account, hostname or IP address (§11.4).
 */
import { randomUUID } from 'crypto';
import type { CaptureMeta, MutationType } from './revisionTypes.js';

/** Maximum length of a revision `summary` (the bound `restoreRevision`'s `reason` uses, §9). */
export const REVISION_SUMMARY_MAX_CHARS = 500;

/**
 * A capture request for exactly one write of one id.
 * @param mutationType - The §5.3 path performing the write.
 * @param summary - Optional caller-supplied summary; trimmed and cut to {@link REVISION_SUMMARY_MAX_CHARS}.
 * @returns A new CaptureMeta with a fresh UUID opId.
 */
export function mintCapture(mutationType: MutationType, summary?: string): CaptureMeta {
  const s = typeof summary === 'string' ? summary.trim().slice(0, REVISION_SUMMARY_MAX_CHARS) : '';
  return s ? { opId: randomUUID(), mutationType, summary: s } : { opId: randomUUID(), mutationType };
}
