#!/usr/bin/env node
/**
 * Keep package-lock.json `resolved` URLs on the public npm registry (#867, SR-21).
 *
 * npm writes the tarball URL its registry returned. Where installs go through
 * the Microsoft CFS proxy (our self-hosted CI and managed workstations), that
 * URL is an internal feed host (ms-feed-*.pkgs.visualstudio.com), and the
 * lockfile is published with the mirror. Public clones should fetch from
 * registry.npmjs.org.
 *
 * This does not weaken the CFS policy: the workflows set NPM_CONFIG_REGISTRY,
 * and npm's default `replace-registry-host=npmjs` rewrites registry.npmjs.org
 * URLs to the configured registry at install time. The tarball bytes, and so
 * the `integrity` hashes, are the same on both hosts.
 *
 * Usage:
 *   node scripts/build/normalize-lockfile-registry.mjs          # rewrite in place
 *   node scripts/build/normalize-lockfile-registry.mjs --check  # exit 1 if any foreign host
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC = 'https://registry.npmjs.org/';
/** Known mirrors of the public registry and the path prefix that precedes the package path. */
const KNOWN_MIRRORS = [
  /^https:\/\/ms-feed-\d+\.pkgs\.visualstudio\.com\/[^/]+\/_packaging\/[^/]+\/npm\/registry\//,
  /^https:\/\/pkgs\.dev\.azure\.com\/[^/]+\/(?:[^/]+\/)?_packaging\/[^/]+\/npm\/registry\//,
  /^https:\/\/packagefeedproxy\.microsoft\.io\/npm\//,
];

export function foreignResolved(lock) {
  return Object.entries(lock.packages || {})
    .filter(([, v]) => typeof v?.resolved === 'string' && /^https?:/.test(v.resolved) && !v.resolved.startsWith(PUBLIC))
    .map(([k]) => k);
}

export function normalizeLock(lock) {
  const out = JSON.parse(JSON.stringify(lock));
  let changed = 0;
  for (const [key, v] of Object.entries(out.packages || {})) {
    if (typeof v?.resolved !== 'string' || !/^https?:/.test(v.resolved) || v.resolved.startsWith(PUBLIC)) continue;
    const mirror = KNOWN_MIRRORS.find((re) => re.test(v.resolved));
    if (!mirror) throw new Error(`${key}: unknown registry host in ${v.resolved}; refusing to guess its public URL`);
    v.resolved = PUBLIC + v.resolved.replace(mirror, '');
    changed++;
  }
  return { lock: out, changed };
}

function main() {
  const file = path.join(repoRoot, 'package-lock.json');
  const text = fs.readFileSync(file, 'utf8');
  const lock = JSON.parse(text);
  if (process.argv.includes('--check')) {
    const bad = foreignResolved(lock);
    if (bad.length) {
      console.error(`[lockfile-registry] FAIL ${bad.length} package(s) resolve outside ${PUBLIC} (first: ${bad[0]}).`);
      console.error('[lockfile-registry] Run `node scripts/build/normalize-lockfile-registry.mjs` and commit package-lock.json.');
      process.exitCode = 1;
    } else {
      console.log(`[lockfile-registry] OK every resolved URL is on ${PUBLIC}`);
    }
    return;
  }
  const { lock: out, changed } = normalizeLock(lock);
  if (changed) fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
  console.log(`[lockfile-registry] rewrote ${changed} resolved URL(s) to ${PUBLIC}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
