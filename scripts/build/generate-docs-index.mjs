#!/usr/bin/env node
/**
 * Generate `docs/docs_index.md` from the tracked file set (#586).
 *
 * The hand-maintained index had rotted to 28 dead references out of 45 rows
 * while 41 docs were reachable from nothing, because every rename had to be
 * mirrored by hand and nothing checked that it was. Deriving the file from
 * `git ls-files` removes the manual step; `scripts/governance/
 * check-docs-reachability.mjs` fails CI if it drifts anyway.
 *
 * Titles and one-line summaries come from each document's own first heading
 * and first prose line, so a doc describes itself and no second copy of its
 * description exists to go stale.
 *
 * Usage:
 *   node scripts/build/generate-docs-index.mjs        # write
 *   node scripts/build/generate-docs-index.mjs --check # diff only, exit 1 on drift
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { trackedFiles, docSummary } from '../governance/docs-graph.mjs';
import { readExcludePatterns, isUnpublished } from '../governance/check-publish-exclude.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = 'docs/docs_index.md';

/**
 * The documents a new user needs first, in reading order (#867). They are
 * listed once, in "Start here", and left out of the sections below.
 */
const START_HERE = [
  'docs/quickstart.md',
  'docs/copilot_setup.md',
  'docs/use_cases.md',
  'docs/tools.md',
  'docs/configuration.md',
  'docs/migration.md',
];

/**
 * Path-pattern categories, first match wins.
 *
 * Pattern rules rather than a filename list on purpose: a new doc lands in a
 * sensible section without anyone editing this file, and a doc that matches
 * nothing falls to "Reference" instead of silently disappearing.
 */
const CATEGORIES = [
  [/^docs\/panels\//, 'Dashboard Panels'],
  [/^docs\/examples\//, 'Examples'],
  [
    /^docs\/(interactive_setup_walkthrough|mcp_configuration|cert_init|network_privacy)\.md$/,
    'Setup & Clients',
  ],
  [
    /^docs\/(tools_generated|content_guidance|graph|messaging|revision_history|lifecycle_hooks|versioning|knowledge_api_spec|client_scripts|sqlite_admin_api)\.md$/,
    'Using Index Server',
  ],
  [
    /^docs\/(dashboard|deployment|docker_deployment|tracing|release_notes_.*)\.md$/,
    'Operating & Upgrading',
  ],
  [
    /^docs\/(architecture|multi_instance_design|manifest|index_normalization|mcp_stdio_logging)\.md$/,
    'Architecture & Internals',
  ],
  [
    /^docs\/(testing|stress_testing|pr_review_checklist|security_guards)\.md$/,
    'Contributing',
  ],
  [/^specs\//, 'Specifications'],
  [/^[^/]+\.md$/, 'Repository Root'],
];

const SECTION_ORDER = [
  'Start Here',
  'Setup & Clients',
  'Using Index Server',
  'Operating & Upgrading',
  'Architecture & Internals',
  'Contributing',
  'Dashboard Panels',
  'Examples',
  'Repository Root',
  'Specifications',
  'Reference',
];

function categoryOf(rel) {
  if (START_HERE.includes(rel)) return 'Start Here';
  for (const [re, label] of CATEGORIES) if (re.test(rel)) return label;
  return 'Reference';
}

const tracked = trackedFiles(repoRoot);

// The index is published, so it lists only published documents (#867): files
// that .publish-exclude strips (specs/, internal reviews, design history) would
// be dead links on the public mirror. On the mirror .publish-exclude is absent
// and so are those files, so the generator yields the same index in both
// trees and `--check` can run in both.
const excludePatterns = readExcludePatterns(repoRoot);

// Everything the index is responsible for linking.
const subjects = [...tracked]
  .filter(
    (f) =>
      f.endsWith('.md') &&
      f !== OUT &&
      (f.startsWith('docs/') || f.startsWith('specs/') || !f.includes('/')) &&
      !isUnpublished(excludePatterns, f),
  )
  .sort();

if (subjects.length < 20) {
  console.error(
    `[docs-index] FAIL only ${subjects.length} candidate docs found; refusing to write a near-empty index.`,
  );
  process.exit(1);
}

const bySection = new Map();
for (const rel of subjects) {
  const section = categoryOf(rel);
  if (!bySection.has(section)) bySection.set(section, []);
  bySection.get(section).push(rel);
}

if (bySection.has('Start Here')) {
  bySection.get('Start Here').sort((a, b) => START_HERE.indexOf(a) - START_HERE.indexOf(b));
}
for (const rel of START_HERE) {
  if (!subjects.includes(rel)) {
    console.error(`[docs-index] FAIL START_HERE names ${rel}, which is not a published tracked document.`);
    process.exit(1);
  }
}

const sections = [...bySection.keys()].sort((a, b) => {
  const ia = SECTION_ORDER.indexOf(a);
  const ib = SECTION_ORDER.indexOf(b);
  return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib) || a.localeCompare(b);
});

const lines = [];
lines.push('# Documentation Index');
lines.push('');
lines.push('<!-- GENERATED FILE — do not edit by hand.');
lines.push("     Source: `git ls-files` + each document's own first heading and first prose line.");
lines.push('     Regenerate: `npm run docs:index`   Verify: `npm run guard:docs` -->');
lines.push('');
lines.push(
  'Every published Markdown document in `docs/` and the repository root, with the title and',
);
lines.push(
  'summary each file gives itself. `npm run guard:docs` fails CI when a link here does not resolve',
);
lines.push(
  '(case-sensitively) or when a document under `docs/` is linked from neither this index nor',
);
lines.push('[README.md](../README.md), or when a file name under `docs/` breaks the lowercase_underscore rule.');
lines.push('');
lines.push('**New to Index Server?** Read the six documents under [Start Here](#start-here) in order: install,');
lines.push('connect a client, see what it is for, learn the tools, tune the configuration, and upgrade.');
lines.push('');
lines.push(`Documents indexed: ${subjects.length}.`);
lines.push('');

for (const section of sections) {
  lines.push(`## ${section}`);
  lines.push('');
  lines.push('| Document | Summary |');
  lines.push('|----------|---------|');
  for (const rel of bySection.get(section)) {
    const { title, summary } = docSummary(path.join(repoRoot, rel));
    const href = path.relative('docs', rel).replace(/\\/g, '/');
    // Square brackets inside a link label terminate the label early, which
    // silently produced a non-link for `mcp_stdio_logging.md` (its title
    // contains `[warning] [server stderr]`) and made the doc read as orphaned.
    const label = (title || path.basename(rel))
      .replace(/[\\|[\]]/g, '\\$&');
    lines.push(`| [${label}](${href}) | ${summary || '—'} |`);
  }
  lines.push('');
}

const output = lines.join('\n').replace(/\n+$/, '\n');
const outPath = path.join(repoRoot, OUT);
const existing = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : null;

if (process.argv.includes('--check')) {
  // Runs on the mirror too: the index lists only published documents, so the
  // copy there must match exactly (#867).
  if (existing !== output) {
    console.error('[docs-index] FAIL docs/docs_index.md is stale. Run `npm run docs:index`.');
    process.exit(1);
  }
  console.log(`[docs-index] OK index is current (${subjects.length} documents).`);
  process.exit(0);
}

fs.writeFileSync(outPath, output, 'utf8');
console.log(
  `[docs-index] wrote ${OUT}: ${subjects.length} documents across ${sections.length} sections.`,
);
