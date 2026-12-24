/**
 * The dependency audit is a real release gate (#867, SR-02).
 *
 * Before this, `prepublishOnly` ran `npm run audit`, but release.yml publishes
 * a tarball and npm skips `prepublishOnly` for a tarball publish, and the only
 * CI audit step ran on a hosted runner that is always skipped. Twelve prod
 * advisories (1 critical) reached main unnoticed.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(__dirname, '..', '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

async function loadEvaluate() {
  const mod = await import(pathToFileURL(path.join(root, 'scripts', 'ci', 'audit-consumer-install.mjs')).href);
  return mod.evaluateAudit as (r: unknown, a: unknown, today?: string) => { failures: Array<{ name: string; advisories: string[] }>; accepted: unknown[]; expired: unknown[] };
}

const report = {
  vulnerabilities: {
    tar: { severity: 'high', range: '<=8.0.1', via: [{ url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' }, { url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff' }] },
    parent: { severity: 'high', range: '*', via: ['tar'] },
    low: { severity: 'low', range: '*', via: [{ url: 'https://github.com/advisories/GHSA-low0-low0-low0' }] },
  },
};

describe('consumer audit decision', () => {
  it('fails on an unlisted high advisory and ignores dependents and lows', async () => {
    const evaluate = await loadEvaluate();
    const r = evaluate(report, { entries: [] }, '2026-12-17');
    expect(r.failures.map((f) => f.name)).toEqual(['tar']);
    expect(r.failures[0].advisories).toEqual(['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff']);
  });

  it('accepts only the advisories an unexpired entry names', async () => {
    const evaluate = await loadEvaluate();
    const partial = evaluate(report, { entries: [{ package: 'tar', advisories: ['GHSA-aaaa-bbbb-cccc'], reason: 'x', expires: '2027-01-31' }] }, '2026-12-17');
    expect(partial.failures[0].advisories).toEqual(['GHSA-dddd-eeee-ffff']);
    const full = evaluate(report, { entries: [{ package: 'tar', advisories: ['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff'], reason: 'x', expires: '2027-01-31' }] }, '2026-12-17');
    expect(full.failures).toEqual([]);
    expect(full.accepted).toHaveLength(1);
  });

  it('an expired entry stops matching', async () => {
    const evaluate = await loadEvaluate();
    const r = evaluate(report, { entries: [{ package: 'tar', advisories: ['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff'], reason: 'x', expires: '2026-12-01' }] }, '2026-12-17');
    expect(r.failures.map((f) => f.name)).toEqual(['tar']);
    expect(r.expired).toHaveLength(1);
  });

  it('every allowlist entry has advisories, a reason and an expiry within 120 days', () => {
    const allow = JSON.parse(read('.audit-consumer-allowlist.json'));
    for (const e of allow.entries) {
      expect(e.package).toBeTruthy();
      expect(Array.isArray(e.advisories) && e.advisories.length > 0).toBe(true);
      expect(String(e.reason).length).toBeGreaterThan(40);
      expect(e.expires).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const days = (Date.parse(e.expires) - Date.parse(e.added)) / 86_400_000;
      expect(days).toBeGreaterThan(0);
      expect(days).toBeLessThanOrEqual(120);
    }
  });
});

describe('audit gates are wired before anything is published', () => {
  it('release.yml audits the lockfile and the packed consumer install before the publish job', () => {
    const wf = read('.github/workflows/release.yml');
    const validate = wf.slice(wf.indexOf('  validate:'), wf.indexOf('  build-npm:'));
    expect(validate).toMatch(/npm run audit\b/);
    const buildNpm = wf.slice(wf.indexOf('  build-npm:'), wf.indexOf('  build-docker:'));
    expect(buildNpm).toMatch(/audit-consumer-install\.mjs --tarball/);
    expect(buildNpm.indexOf('audit-consumer-install')).toBeGreaterThan(buildNpm.indexOf('npm pack'));
  });

  it('the release front door and release:preflight run both audits', () => {
    for (const f of ['scripts/Invoke-ReleaseWorkflow.ps1', 'scripts/release-preflight.ps1']) {
      const s = read(f);
      expect(s, f).toMatch(/npm run audit\b/);
      expect(s, f).toMatch(/audit:consumer/);
    }
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts['audit:consumer']).toMatch(/audit-consumer-install\.mjs/);
  });
});
