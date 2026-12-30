#!/usr/bin/env node
/**
 * Audit what a user actually installs (#867, SR-01/SR-02).
 *
 * `npm run audit` audits this repo's package-lock.json, which our `overrides`
 * shape. A user who runs `npm install -g @jagilber-org/index-server` gets none
 * of those overrides and no lockfile: npm resolves the published ranges fresh.
 * This script installs the packed tarball into an empty directory with
 * `--omit=dev`, audits that tree, and fails on any high or critical advisory
 * that is not listed in `.audit-consumer-allowlist.json`.
 *
 * Allowlist entries must name the package, the advisory ids, why the issue is
 * accepted, and an `expires` date (YYYY-MM-DD). Expired entries stop matching,
 * so an accepted risk is re-reviewed rather than forgotten.
 *
 * Usage:
 *   node scripts/ci/audit-consumer-install.mjs [--tarball <path.tgz>] [--keep]
 * Without --tarball the script runs `npm pack --ignore-scripts` itself.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditWithRetry } from './audit-lockfile.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BLOCKING = new Set(['high', 'critical']);

/** Advisory ids (GHSA-…) behind one `npm audit --json` vulnerability entry. */
function advisoryIds(vuln) {
  return (vuln.via || [])
    .filter((v) => v && typeof v === 'object' && typeof v.url === 'string')
    .map((v) => v.url.split('/').pop());
}

/**
 * Decide the gate from an `npm audit --json` report. Only entries with their
 * own advisories count; parents that merely depend on a vulnerable package
 * ("via" strings) are reported through the package that carries the advisory.
 * Returns { failures, accepted, expired }.
 */
export function evaluateAudit(report, allowlist, today = new Date().toISOString().slice(0, 10)) {
  const failures = [];
  const accepted = [];
  const expired = [];
  for (const [name, vuln] of Object.entries(report.vulnerabilities || {})) {
    const ids = advisoryIds(vuln);
    if (!ids.length || !BLOCKING.has(vuln.severity)) continue;
    const entry = (allowlist.entries || []).find((e) => e.package === name);
    const live = entry && typeof entry.expires === 'string' && entry.expires >= today;
    if (entry && !live) expired.push({ name, expires: entry.expires });
    const uncovered = live ? ids.filter((id) => !(entry.advisories || []).includes(id)) : ids;
    if (uncovered.length) failures.push({ name, severity: vuln.severity, range: vuln.range, advisories: uncovered });
    else accepted.push({ name, severity: vuln.severity, reason: entry.reason });
  }
  return { failures, accepted, expired };
}

// Only npm is ever run here, with arguments this script builds itself; the command is fixed, not a parameter.
function npm(args, opts = {}) {
  const r = spawnSync('npm', args, { encoding: 'utf8', shell: process.platform === 'win32', ...opts });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`, stdout: r.stdout || '' };
}

function main() {
  const argv = process.argv.slice(2);
  const keep = argv.includes('--keep');
  const ti = argv.indexOf('--tarball');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-consumer-audit-'));
  try {
    let tarball = ti >= 0 ? path.resolve(argv[ti + 1]) : null;
    if (!tarball) {
      const p = npm(['pack', '--ignore-scripts', '--pack-destination', work], { cwd: repoRoot });
      if (p.status !== 0) throw new Error(`npm pack failed\n${p.out}`);
      tarball = path.join(work, fs.readdirSync(work).find((f) => f.endsWith('.tgz')));
    }
    const inst = path.join(work, 'consumer');
    fs.mkdirSync(inst);
    fs.writeFileSync(path.join(inst, 'package.json'), JSON.stringify({ name: 'consumer-audit', version: '0.0.0', private: true }));
    // --ignore-scripts: the audit needs the resolved tree, not native postinstalls.
    const i = npm(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', tarball], { cwd: inst });
    if (i.status !== 0) throw new Error(`consumer install failed\n${i.out}`);
    // Uses the configured registry, so a machine that must go through a feed proxy does.
    const a = auditWithRetry(['--json'], { cwd: inst });
    const report = JSON.parse(a.stdout || '{}');
    // An endpoint error also yields JSON, but no counts. Without this it would pass as clean.
    if (!report.metadata?.vulnerabilities) throw new Error(`npm audit returned no report\n${a.out}`);
    const allowPath = path.join(repoRoot, '.audit-consumer-allowlist.json');
    const allowlist = fs.existsSync(allowPath) ? JSON.parse(fs.readFileSync(allowPath, 'utf8')) : { entries: [] };
    const { failures, accepted, expired } = evaluateAudit(report, allowlist);
    const counts = report.metadata?.vulnerabilities || {};
    console.log(`[consumer-audit] ${path.basename(tarball)}: installed tree has ${JSON.stringify(counts)}`);
    for (const x of accepted) console.log(`[consumer-audit] accepted ${x.severity} ${x.name}: ${x.reason}`);
    for (const x of expired) console.log(`[consumer-audit] allowlist entry for ${x.name} expired ${x.expires}; it no longer applies`);
    if (failures.length) {
      for (const f of failures) console.error(`[consumer-audit] FAIL ${f.severity} ${f.name} ${f.range}: ${f.advisories.join(', ')}`);
      console.error('[consumer-audit] A user installing this tarball gets the advisories above. Fix the dependency, or add a reviewed, expiring entry to .audit-consumer-allowlist.json.');
      process.exitCode = 1;
    } else {
      console.log('[consumer-audit] OK: no unaccepted high/critical advisory in the consumer install');
    }
  } finally {
    if (!keep) fs.rmSync(work, { recursive: true, force: true });
    else console.log(`[consumer-audit] kept ${work}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error(`[consumer-audit] ERROR ${e.message}`); process.exitCode = 2; }
}
