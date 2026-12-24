import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { ensureLoaded, invalidate } from '../../services/indexContext';
import {
  computeManifestDrift,
  manifestFastLoadEnabled,
  repairManifest,
  writeManifestFromIndex,
} from '../../services/manifestManager';

const TMP_ROOT = path.join(process.cwd(), 'tmp', 'manifest-fastload-verified');
const INSTRUCTIONS_DIR = path.join(TMP_ROOT, 'instructions');
const MANIFEST_PATH = path.join(TMP_ROOT, 'index-manifest.json');

function entry(id: string, body: string): Record<string, unknown> {
  return {
    id, title: `Title ${id}`, body,
    categories: ['test'], primaryCategory: 'test', owner: 'test',
    contentType: 'instruction', audience: 'all', requirement: 'optional',
    version: '1.0.0', priority: 50, sourceHash: 'a'.repeat(64),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function writeEntryFile(id: string, body: string): void {
  fs.writeFileSync(path.join(INSTRUCTIONS_DIR, `${id}.json`), JSON.stringify(entry(id, body), null, 2));
}

/**
 * Set the flag AND reload. `getRuntimeConfig()` memoizes, so mutating
 * process.env alone is a no-op -- which is precisely why the pre-existing
 * manifestFastload.spec.ts never actually exercised the shortcut it claims
 * to cover. Each test asserts manifestFastLoadEnabled() to prove the flag took.
 */
function setFastload(on: boolean): void {
  if (on) process.env.INDEX_SERVER_MANIFEST_FASTLOAD = '1';
  else delete process.env.INDEX_SERVER_MANIFEST_FASTLOAD;
  reloadRuntimeConfig();
}

describe('manifest fastload reports drift:0 as unverified (#643)', () => {
  beforeAll(() => {
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_MANIFEST_WRITE = '1';
    process.env.INDEX_SERVER_DIR = INSTRUCTIONS_DIR;
    process.env.INDEX_SERVER_MANIFEST_PATH = MANIFEST_PATH;
    setFastload(false);
  });

  afterAll(() => {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    delete process.env.INDEX_SERVER_MUTATION;
    delete process.env.INDEX_SERVER_MANIFEST_WRITE;
    delete process.env.INDEX_SERVER_DIR;
    delete process.env.INDEX_SERVER_MANIFEST_PATH;
    setFastload(false);
  });

  beforeEach(() => {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    fs.mkdirSync(INSTRUCTIONS_DIR, { recursive: true });
    setFastload(false);

    // Two entries, snapshotted into a clean manifest.
    writeEntryFile('entry-a', 'original body a');
    writeEntryFile('entry-b', 'original body b');
    invalidate();
    ensureLoaded();
    writeManifestFromIndex();

    // Tamper with one body, leaving the ENTRY COUNT unchanged. This is the
    // exact shape of corruption the count-only shortcut cannot see.
    writeEntryFile('entry-a', 'TAMPERED body a');
    invalidate();
    ensureLoaded();
  });

  // FALSIFICATION: if the full path could not see this tampering either, every
  // assertion below would be meaningless. Prove the drift IS detectable first.
  it('full path detects the tampering (proves the corruption is visible at all)', () => {
    expect(manifestFastLoadEnabled()).toBe(false);
    const report = computeManifestDrift();
    expect(report.verified).toBe(true);
    expect(report.drift).toBeGreaterThanOrEqual(1);
    expect(report.details.some(d => d.id === 'entry-a' && d.change === 'hash-mismatch')).toBe(true);
  });

  it('fastload path returns drift:0 for that same tampered catalog — but flags it unverified', () => {
    setFastload(true);
    expect(manifestFastLoadEnabled()).toBe(true);

    const report = computeManifestDrift();
    // The shortcut still cannot see the tampering: that is its documented
    // trade-off. What it must not do is present that as a clean bill of health.
    expect(report.drift).toBe(0);
    expect(report.verified).toBe(false);
  });

  it('an unverified zero does not make manifest repair a permanent no-op', () => {
    setFastload(true);
    expect(manifestFastLoadEnabled()).toBe(true);

    const result = repairManifest();
    expect(result.repaired).toBe(true);

    // And the rewrite really did reconcile the manifest: re-check on the full path.
    setFastload(false);
    const after = computeManifestDrift();
    expect(after.verified).toBe(true);
    expect(after.drift).toBe(0);
  });

  it('a verified zero still short-circuits repair (no pointless rewrites)', () => {
    expect(manifestFastLoadEnabled()).toBe(false);
    repairManifest();               // reconcile the tampering
    const second = repairManifest(); // now genuinely clean
    expect(second.repaired).toBe(false);
    expect(second.driftBefore).toBe(0);
  });

  it('verified is true whenever the manifest is absent (nothing was skipped)', () => {
    fs.rmSync(MANIFEST_PATH, { force: true });
    const report = computeManifestDrift();
    expect(report.present).toBe(false);
    expect(report.verified).toBe(true);
  });
});
