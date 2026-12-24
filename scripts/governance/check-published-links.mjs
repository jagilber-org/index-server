#!/usr/bin/env node
/**
 * No published file may link to a file the publish strips (#867, SR-22).
 *
 * Scans every Markdown and HTML file that reaches the public mirror (the
 * index minus .publish-exclude and the private root dot-items) for relative
 * links, and fails on any link whose target is a committed file or directory
 * that the publish removes. On the mirror those links are dead; on npmjs.com
 * (README, CHANGELOG, SECURITY, CONTRIBUTING ship in the tarball) they resolve
 * against the public repository, so they are dead there too.
 *
 * With --npm it also checks that every Markdown file in `npm pack --dry-run`
 * is itself published, so the tarball cannot carry a document the mirror
 * does not have. That needs a build (dist/) and is used by the release gates.
 *
 * Usage: node scripts/governance/check-published-links.mjs [--npm] [--json]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { markdownRefs, resolveRef } from './docs-graph.mjs';
import { readExcludePatterns, isUnpublished } from './check-publish-exclude.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function htmlRefs(absFile) {
  const refs = [];
  fs.readFileSync(absFile, 'utf8').split(/\r?\n/).forEach((line, i) => {
    for (const m of line.matchAll(/\b(?:href|src)\s*=\s*["']([^"'#?]+)[^"']*["']/gi)) {
      const t = m[1].trim();
      if (!t || /^(https?:|mailto:|data:|javascript:|\/\/|\/)/i.test(t)) continue;
      refs.push({ target: t, line: i + 1, raw: t });
    }
  });
  return refs;
}

export function findExcludedLinks({ cwd = repoRoot } = {}) {
  const patterns = readExcludePatterns(cwd);
  const tracked = execFileSync('git', ['ls-files'], { cwd, encoding: 'utf8' }).split('\n').filter(Boolean);
  const trackedSet = new Set(tracked);
  const published = tracked.filter((f) => !isUnpublished(patterns, f));
  const sources = published.filter((f) => /\.(md|html)$/i.test(f));
  const isTrackedPath = (rel) => trackedSet.has(rel) || tracked.some((f) => f.startsWith(rel.replace(/\/$/, '') + '/'));
  const findings = [];
  for (const file of sources) {
    const abs = path.join(cwd, file);
    if (!fs.existsSync(abs)) continue;
    const refs = file.endsWith('.md') ? markdownRefs(abs) : htmlRefs(abs);
    for (const ref of refs) {
      if (!ref.target) continue;
      let rel;
      try { rel = resolveRef(cwd, abs, ref.target); } catch { continue; }
      if (!rel || !isTrackedPath(rel)) continue; // dead or external: other gates own those
      if (isUnpublished(patterns, rel)) findings.push({ file, line: ref.line, target: rel });
    }
  }
  return { findings, scanned: sources.length, published };
}

function npmPackedMarkdown(cwd) {
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.status !== 0) throw new Error(`npm pack --dry-run failed\n${r.stderr}`);
  const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')));
  return json[0].files.map((f) => f.path.replace(/\\/g, '/')).filter((f) => /\.md$/i.test(f));
}

function main() {
  const argv = process.argv.slice(2);
  const { findings, scanned, published } = findExcludedLinks({ cwd: repoRoot });
  let failed = false;
  if (argv.includes('--json')) process.stdout.write(JSON.stringify(findings, null, 2) + '\n');
  console.log(`[published-links] scanned ${scanned} published Markdown/HTML files`);
  if (findings.length) {
    failed = true;
    for (const f of findings) console.error(`[published-links] ${f.file}:${f.line} links ${f.target}, which .publish-exclude removes from the public repository`);
  }
  if (argv.includes('--npm')) {
    const pub = new Set(published);
    const packed = npmPackedMarkdown(repoRoot);
    const notPublished = packed.filter((f) => !pub.has(f));
    console.log(`[published-links] npm pack ships ${packed.length} Markdown files`);
    for (const f of notPublished) { failed = true; console.error(`[published-links] npm package ships ${f}, which the public repository does not have`); }
  }
  if (failed) {
    console.error('[published-links] Remove or reword the link, or publish the target. Internal docs must not be linked from public ones.');
    process.exitCode = 1;
  } else {
    console.log('[published-links] OK: no published file links to an unpublished one');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
