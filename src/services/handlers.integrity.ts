import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { registerHandler } from '../server/registry';
import { ensureLoaded, getInstructionsDir } from './indexContext';
import { featureStatus } from './features';
import { hashBody } from './canonical';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { getManifestPath } from './manifestManager';
import { log } from './logger';
import { getStoreForDir } from './storage/storeHandles';
import { verifyRevisionIntegrity } from './storage/revisionIntegrity';

/**
 * Epic #668 S9: the revision history check, a section of its own with its own
 * digest. History never feeds `hash` (the catalog) or the governance hash.
 */
function revisionSection(): Record<string, unknown> {
  const dir = getInstructionsDir();
  try {
    const store = getStoreForDir(dir);
    if (!store) return { error: 'catalog_store_unavailable', reason: 'the catalog store could not be opened; see the server log' };
    return { ...verifyRevisionIntegrity(store, dir) };
  } catch (err) {
    // Store errors can carry absolute paths: log them, return none.
    log('ERROR', `[integrity] revision history check failed: ${err instanceof Error ? err.message : String(err)}`);
    return { error: 'revision_integrity_failed', reason: 'checking revision history failed; see the server log' };
  }
}

registerHandler('integrity_verify', () => {
  const st = ensureLoaded();
  const canonicalDisable = getRuntimeConfig().instructions.canonicalDisable;
  const issues: { id: string; expected: string; actual: string }[] = [];
  for (const e of st.list) {
    const actual = canonicalDisable
      ? crypto.createHash('sha256').update(e.body, 'utf8').digest('hex')
      : hashBody(e.body);
    if (actual !== e.sourceHash) {
      issues.push({ id: e.id, expected: e.sourceHash, actual });
    }
  }
  return { hash: st.hash, count: st.list.length, issues, issueCount: issues.length, revisions: revisionSection() };
});

registerHandler('integrity_manifest', () => {
  // Single source of truth, shared with the writers in manifestManager. Do not
  // rebuild this path locally: reader/writer divergence here is silent (the
  // reader simply reports `missing`) and is exactly what #577 introduced.
  const manifestPath = getManifestPath();
  if (!fs.existsSync(manifestPath)) return { manifest: 'missing' };

  let manifest: { entries?: { id: string; sourceHash?: string; bodyHash?: string }[] };
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    return { manifest: 'invalid', error: e instanceof Error ? e.message : String(e) };
  }

  const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
  const map = new Map(entries.map(e => [e.id, e] as const));
  const st = ensureLoaded();
  const drift: { id: string; change: string }[] = [];

  for (const e of st.list) {
    const entry = map.get(e.id);
    // `bodyHash` is deliberately a RAW sha256, NOT the canonical hash used for
    // `sourceHash`. The two fields answer different questions:
    //   sourceHash -> "is this entry's body still the one we vouched for?"
    //                 (canonical, so whitespace/line-ending churn is ignored)
    //   bodyHash   -> "have the stored bytes changed since the snapshot?"
    //                 (raw, so whitespace-only edits DO show as drift)
    // Canonicalizing bodyHash here would mask exactly the changes drift exists
    // to catch, and would disagree with every writer of this field:
    // manifestManager.ts:91, indexLoader.ts:683, scripts/build/generate-manifest.mjs
    // and the CI gate scripts/governance/verify-manifest.mjs -- all raw. This
    // reader was the lone canonical outlier (#643), which is why
    // `integrity_manifest` and `manifest_status` could disagree on one catalog.
    const bodyHash = crypto.createHash('sha256').update(e.body, 'utf8').digest('hex');
    if (!entry) {
      drift.push({ id: e.id, change: 'added' });
    } else if (entry.sourceHash !== e.sourceHash || entry.bodyHash !== bodyHash) {
      drift.push({ id: e.id, change: 'hash-mismatch' });
    }
  }

  for (const id of map.keys()) {
    if (!st.byId.has(id)) drift.push({ id, change: 'removed' });
  }

  return { manifest: 'present', drift: drift.length, details: drift };
});
// Phase 0: feature flags status
registerHandler('feature_status', ()=> featureStatus());

export {};
