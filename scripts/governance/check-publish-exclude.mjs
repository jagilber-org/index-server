#!/usr/bin/env node
/**
 * .publish-exclude must describe the tree it filters (#867).
 *
 * The clean room is built from the committed tree (git archive), so an entry
 * that matches no committed path does nothing. Twenty-plus entries named
 * scripts that had moved into subfolders: the "internal" scripts were being
 * published while the exclude file looked correct.
 *
 * An entry passes when it matches at least one committed path, or when the
 * path it names is gitignored (a defensive entry for local artefacts such as
 * .env or logs/, which can never be committed without -f). Everything else is
 * stale and fails the check.
 *
 * Matching is identical to New-CleanRoomCopy.ps1 and publish-direct-to-remote.cjs:
 *   "dir/"  -> path starts with dir/ (or is dir)
 *   "pre*"  -> path starts with pre
 *   other   -> exact relative path
 *
 * Usage: node scripts/governance/check-publish-exclude.mjs [--ref <commit>] [--json]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function parseExclude(text) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

/**
 * Entries directly preceded by a `# allow-unmatched: <reason>` comment may
 * match nothing: they guard paths that tooling creates later (for example the
 * squad CLI writes .github/workflows/squad-*.yml). The reason is required.
 */
export function allowUnmatched(text) {
  const out = new Set();
  let armed = false;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (/^#\s*allow-unmatched:\s*\S/.test(l)) { armed = true; continue; }
    if (!l || l.startsWith('#')) { continue; }
    if (armed) out.add(l);
    armed = false;
  }
  return out;
}

export function matches(pattern, rel) {
  const p = pattern.replace(/\\/g, '/');
  if (p.endsWith('/')) return rel.startsWith(p) || `${rel}/` === p;
  if (p.endsWith('*')) return rel.startsWith(p.slice(0, -1));
  return rel === p;
}

/** True when `rel` (or any path under it) is excluded by the pattern list. */
export function isExcluded(patterns, rel) {
  const parts = rel.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join('/');
    if (patterns.some((p) => matches(p, prefix))) return true;
  }
  return false;
}

/**
 * Root dot-items New-CleanRoomCopy.ps1 and publish-direct-to-remote.cjs strip
 * before .publish-exclude applies. Keep in sync with $privateRootDotItems.
 */
export const PRIVATE_ROOT_DOT_ITEMS = ['.certs', '.codeql', '.copilot', '.devsandbox', '.env', '.private', '.specify', '.squad', '.squad-templates', '.vscode', '.publish-exclude'];

/** Read the exclude patterns from the working copy; [] when the file is absent (as on the mirror). */
export function readExcludePatterns(cwd = repoRoot) {
  const f = path.join(cwd, '.publish-exclude');
  return fs.existsSync(f) ? parseExclude(fs.readFileSync(f, 'utf8')) : [];
}

/** True when `rel` would not reach the public mirror. */
export function isUnpublished(patterns, rel) {
  return PRIVATE_ROOT_DOT_ITEMS.includes(rel.split('/')[0]) || isExcluded(patterns, rel);
}

/** Indexed files that a clean room of the index would publish. */
export function publishedFiles(cwd = repoRoot) {
  const patterns = readExcludePatterns(cwd);
  return execFileSync('git', ['ls-files'], { cwd, encoding: 'utf8' }).split('\n').filter(Boolean).filter((f) => !isUnpublished(patterns, f));
}

function isGitIgnored(cwd, pattern) {
  const probe = pattern.replace(/\*$/, 'x').replace(/\/$/, '/x');
  const r = spawnSync('git', ['check-ignore', '--no-index', '-q', probe], { cwd });
  return r.status === 0;
}

/**
 * With `ref`, read .publish-exclude and the file list from that commit (what a
 * clean room of the commit would use). Without it, read the working-copy
 * .publish-exclude against the index, so the check works before a commit.
 */
export function checkExclude({ cwd = repoRoot, ref } = {}) {
  const text = ref
    ? execFileSync('git', ['show', `${ref}:.publish-exclude`], { cwd, encoding: 'utf8' })
    : fs.readFileSync(path.join(cwd, '.publish-exclude'), 'utf8');
  const files = (ref
    ? execFileSync('git', ['ls-tree', '-r', '--name-only', ref], { cwd, encoding: 'utf8' })
    : execFileSync('git', ['ls-files'], { cwd, encoding: 'utf8' })).split('\n').filter(Boolean);
  const patterns = parseExclude(text);
  const exempt = allowUnmatched(text);
  const rows = patterns.map((pattern) => {
    const hits = files.filter((f) => {
      const parts = f.split('/');
      for (let i = 1; i <= parts.length; i++) if (matches(pattern, parts.slice(0, i).join('/'))) return true;
      return false;
    }).length;
    const ignored = hits === 0 && isGitIgnored(cwd, pattern);
    return { pattern, hits, status: hits > 0 ? 'matches' : ignored ? 'defensive' : exempt.has(pattern) ? 'allowed-unmatched' : 'stale' };
  });
  return { rows, stale: rows.filter((r) => r.status === 'stale'), files, patterns };
}

function main() {
  const argv = process.argv.slice(2);
  const ri = argv.indexOf('--ref');
  const ref = ri >= 0 ? argv[ri + 1] : undefined;
  // The published mirror has no .publish-exclude: the file strips itself, and
  // every path it names is already gone. Nothing here can be checked there.
  if (!ref && fs.existsSync(path.join(repoRoot, '.publish-manifest.json'))) {
    console.log('[publish-exclude] .publish-manifest.json present — this is a published clean-room mirror, not the governed repo.');
    console.log('[publish-exclude] SKIPPED — this gate is enforced in the source repo.');
    return;
  }
  const { rows, stale } = checkExclude({ ref });
  if (argv.includes('--json')) { process.stdout.write(JSON.stringify(rows, null, 2) + '\n'); }
  const by = (s) => rows.filter((r) => r.status === s).length;
  console.log(`[publish-exclude] ${rows.length} entries at ${ref ?? 'index'}: ${by('matches')} match committed paths, ${by('defensive')} cover gitignored paths, ${stale.length} stale`);
  if (stale.length) {
    for (const r of stale) console.error(`[publish-exclude] STALE: "${r.pattern}" matches no committed path and is not gitignored`);
    console.error('[publish-exclude] Point each entry at the current path, or delete it if the file is gone or meant to be public.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && fs.existsSync(repoRoot)) main();
