#!/usr/bin/env node
/**
 * Documentation reachability and naming gate (#586, #867).
 *
 * Four failures, one gate:
 *
 *   1. DEAD REFERENCE — a relative path referenced by `docs/docs_index.md`
 *      (or by `README.md`) that does not exist, matched case-sensitively.
 *   2. ORPHAN — a tracked markdown file under `docs/` reachable from neither
 *      README nor the index, so nothing in the doc set links to it.
 *   3. BAD NAME — a markdown file under `docs/` whose name breaks constitution
 *      rule G-6 (lowercase_underscore: `[a-z0-9_.]`, ending `.md`). Two
 *      exemptions, both names other code depends on: `README.md`, and
 *      `docs/panels/`, whose file names are the dashboard's panel ids and are
 *      served by name at `/api/docs/<panel>`. Before this check (#867) docs/
 *      held `TOOLS-GENERATED.md`, `network-privacy.md` and four other names
 *      G-6 forbids, because the rule was prose only.
 *   4. LEGACY MCP EXAMPLE — a published doc (README.md or docs/) with a JSON
 *      code block whose top-level key is `"servers"`, the VS Code Local
 *      harness format, without a label saying so (#872). Copilot, Claude Code
 *      and Claude Desktop read `mcpServers`; an unlabelled `servers` example
 *      is copied into `.mcp.json` and silently loads nothing. A block is
 *      labelled when one of the three non-blank lines above its fence names
 *      both "legacy" and "VS Code". docs/lifecycle_hooks.md had one.
 *
 * Why case sensitivity is load-bearing: before this gate, `docs_index.md`
 * carried 28 SCREAMING-KEBAB references (`TOOLS.md`, `SECURITY-GUARDS.md`,
 * `GRAPH.md`) for files that are lowercase_underscore per constitution G-6.
 * On the maintainer's Windows filesystem every one of those answers
 * `fs.existsSync() === true`, so any check written against the filesystem
 * would have reported a clean index for months. Resolution here goes through
 * the exact-case `git ls-files` set instead, which is identical on every OS.
 *
 * Baseline at the commit that added this gate: 28 dead references and 41
 * orphans, both driven to 0 in the same PR.
 *
 * Exit codes: 0 = OK, 1 = violations found or the gate cannot run.
 */
import fs from 'fs';
import path from 'path';
import { parse as parseJsonc } from 'jsonc-parser';
import { fileURLToPath, pathToFileURL } from 'url';
import { trackedFiles, markdownRefs, resolveRef, existsTracked, docFiles } from './docs-graph.mjs';
import { skipOnPublishedMirror } from '../lib/published-mirror.mjs';
import { readExcludePatterns, isUnpublished } from './check-publish-exclude.mjs';

const indexRel = 'docs/docs_index.md';
const readmeRel = 'README.md';

/** Constitution G-6: lowercase_underscore documentation file names. */
export const DOC_NAME_RE = /^[a-z0-9][a-z0-9_.]*\.md$/;

/** Names other code depends on, exempt from G-6 (see the header). */
export function isNameExempt(rel) {
  return path.posix.basename(rel) === 'README.md' || rel.startsWith('docs/panels/');
}

/** A fence that opens a JSON or JSONC block. */
const JSON_FENCE = /^\s*(`{3,}|~{3,})\s*(json|jsonc|json5)\b/i;
const LEGACY_LABEL = (line) => /legacy/i.test(line) && /vs\s*code/i.test(line);

/**
 * JSON code blocks in `text` whose top level has a `"servers"` key and no
 * legacy label above the fence. Returns `{ line }` (1-based, the fence line).
 * A block that does not parse as JSONC is skipped: it is not a config example.
 */
export function unlabelledLegacyServerBlocks(text) {
  const lines = text.split(/\r?\n/);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const open = JSON_FENCE.exec(lines[i]);
    if (!open) continue;
    const fence = open[1];
    let end = i + 1;
    while (end < lines.length && !lines[end].trim().startsWith(fence)) end++;
    const body = lines.slice(i + 1, end).join('\n');
    const errors = [];
    const value = parseJsonc(body, errors, { allowTrailingComma: true, disallowComments: false });
    const isLegacy = errors.length === 0 && value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'servers');
    if (isLegacy) {
      const above = [];
      for (let j = i - 1; j >= 0 && above.length < 3; j--) if (lines[j].trim()) above.push(lines[j]);
      if (!above.some(LEGACY_LABEL)) found.push({ line: i + 1 });
    }
    i = end;
  }
  return found;
}

/**
 * Run the four checks over the tracked tree at `repoRoot`.
 * Returns `{ error }` when the gate cannot run, otherwise
 * `{ dead, orphans, badNames, docs }`.
 */
export function checkDocs({ repoRoot, minTracked = 50 }) {
  const tracked = trackedFiles(repoRoot);

  // A gate that silently scans nothing is worse than no gate (#579). Refuse to
  // pass when the inputs are missing or the tracked set is implausibly small.
  if (tracked.size < minTracked) {
    return { error: `git ls-files returned ${tracked.size} paths; refusing to report a clean result.` };
  }
  for (const rel of [indexRel, readmeRel]) {
    if (!tracked.has(rel)) return { error: `${rel} is not tracked; the gate has nothing to check.` };
  }

  const sources = [
    { rel: indexRel, codeSpans: true },
    { rel: readmeRel, codeSpans: false },
  ];

  const dead = [];
  const reachable = new Set();

  for (const src of sources) {
    const abs = path.join(repoRoot, src.rel);
    for (const ref of markdownRefs(abs, { codeSpans: src.codeSpans })) {
      const resolved = resolveRef(repoRoot, abs, ref.target);
      if (resolved === null) {
        dead.push({ ...ref, src: src.rel, reason: 'escapes the repository root' });
        continue;
      }
      if (!existsTracked(tracked, resolved)) {
        dead.push({ ...ref, src: src.rel, reason: `no tracked path \`${resolved}\`` });
        continue;
      }
      reachable.add(resolved);
    }
  }

  // Documents .publish-exclude keeps internal are not in the published index
  // (#867), so they are exempt from the orphan and naming rules.
  const excludePatterns = readExcludePatterns(repoRoot);
  const docs = docFiles(tracked).filter((d) => !isUnpublished(excludePatterns, d));
  const orphans = docs.filter((d) => d !== indexRel && !reachable.has(d));
  const badNames = docs.filter((d) => !isNameExempt(d) && !DOC_NAME_RE.test(path.posix.basename(d)));
  const legacyExamples = [];
  for (const rel of [readmeRel, ...docs]) {
    for (const hit of unlabelledLegacyServerBlocks(fs.readFileSync(path.join(repoRoot, rel), 'utf8'))) legacyExamples.push({ rel, line: hit.line });
  }

  return { dead, orphans, badNames, legacyExamples, docs, sources: sources.length };
}

function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

  // .publish-exclude strips internal docs, so on the mirror references to them
  // cannot resolve; the gate runs in full in the source repo.
  if (skipOnPublishedMirror(repoRoot, 'docs-reachability',
    'Docs removed by .publish-exclude are absent here, so references to them cannot resolve.')) {
    process.exit(0);
  }

  const result = checkDocs({ repoRoot });
  if (result.error) {
    console.error(`[docs-reachability] FAIL ${result.error}`);
    process.exit(1);
  }
  const { dead, orphans, badNames, legacyExamples, docs } = result;

  console.log(
    `[docs-reachability] scanned ${result.sources} entry point(s) over ${docs.length} tracked docs/**/*.md`,
  );

  let failed = false;

  if (dead.length) {
    failed = true;
    console.error(`\n[docs-reachability] FAIL ${dead.length} dead reference(s):\n`);
    for (const d of dead) console.error(`  ${d.src}:${d.line}  ${d.raw}  — ${d.reason}`);
    console.error(
      '\nFix the reference, or if the file was renamed, run `npm run docs:index` to regenerate.',
    );
  }

  if (orphans.length) {
    failed = true;
    console.error(
      `\n[docs-reachability] FAIL ${orphans.length} orphaned doc(s) — linked from neither ${readmeRel} nor ${indexRel}:\n`,
    );
    for (const o of orphans) console.error(`  ${o}`);
    console.error('\nRun `npm run docs:index` to add them, or delete the doc if it is dead.');
  }

  if (badNames.length) {
    failed = true;
    console.error(
      `\n[docs-reachability] FAIL ${badNames.length} doc name(s) break constitution G-6 (lowercase_underscore, [a-z0-9_.]):\n`,
    );
    for (const b of badNames) console.error(`  ${b}`);
    console.error('\nRename with `git mv` (case-only renames too: CI is Linux) and fix every reference.');
  }

  if (legacyExamples.length) {
    failed = true;
    console.error(
      `\n[docs-reachability] FAIL ${legacyExamples.length} JSON example(s) with a top-level "servers" key and no legacy label:\n`,
    );
    for (const l of legacyExamples) console.error(`  ${l.rel}:${l.line}`);
    console.error(
      '\nCopilot, Claude Code and Claude Desktop read "mcpServers"; use it. If the example really is the VS Code Local' +
        ' format (.vscode/mcp.json), say "legacy VS Code Local format" in a line just above the code block.',
    );
  }

  if (failed) {
    // Written to help the next agent: an unreachable doc is not a cosmetic
    // problem. `docs/messaging.md` was the only documentation of 11 messaging
    // tools and was reachable from nothing for months.
    process.exit(1);
  }

  console.log(
    `[docs-reachability] OK 0 dead references, 0 orphans, 0 bad names, 0 unlabelled legacy MCP examples across ${docs.length} docs.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
