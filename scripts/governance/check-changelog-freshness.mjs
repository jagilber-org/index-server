#!/usr/bin/env node
/**
 * Changelog freshness gate (#575, mechanism asked for by #561).
 *
 * Fails when a `feat:` or `fix:` commit landed since the last release tag and
 * neither its issue number nor its PR number appears in the `[Unreleased]`
 * section of CHANGELOG.md.
 *
 * Why this exists: `specs/internal/release-checklist.md` already required `[Unreleased]`
 * to cover every commit since the last release, but nothing enforced it, so the
 * requirement was advisory. #561 fixed one instance of the omission by hand and
 * asked for a gate; the gate did not land, and 1.41.2 shipped with an empty
 * changelog section above six commits and +3,840 lines.
 *
 * Deliberately narrow:
 *  - Only `feat` and `fix` commits are required to appear. `chore`, `docs`,
 *    `test`, `ci`, `build`, `refactor`, `perf` and `style` are exempt -- a
 *    changelog is for consumers, and a gate that demands an entry for every
 *    dependency bump gets bypassed rather than satisfied.
 *  - A commit passes if ANY of these is cited: the issue number in its scope
 *    (`fix(571):`), a trailing PR reference (`(#615)`), or its commit SHA. A
 *    squash merge carries the PR number while the changelog usually cites the
 *    issue, and requiring the wrong one of the two would make this
 *    unsatisfiable.
 *
 * #651: un-numbered commits used to be an ESCAPE HATCH, not an exemption.
 *
 *    Previously a `feat:`/`fix:` commit carrying no issue or PR number was
 *    downgraded to a WARN and passed. The stated reason was sound as far as it
 *    went -- such a commit cannot be matched by number, so failing on it would
 *    force a fake reference into the changelog -- but the conclusion did not
 *    follow. It meant ANY commit could opt out of the changelog requirement by
 *    omitting a number from its subject line: no waiver, no allowlist, no
 *    record. That is not theoretical. `0c75900`, the fix that ended three
 *    months of silent non-publication to npm, took exactly that exit: the
 *    single most release-relevant change since v1.42.4 was the one the gate
 *    declined to enforce.
 *
 *    The fix is to give those commits something honest to be matched BY rather
 *    than to stop checking them. A changelog entry may cite the short SHA
 *    (`0c75900`), which is a real, verifiable reference to the commit -- so the
 *    requirement is now satisfiable for every commit, and un-numbered commits
 *    are a hard failure like any other. A WARN that nobody reads is
 *    indistinguishable from a pass, which is the "check that cannot fail"
 *    family this repo keeps re-filing (#556, #558, #579, #582, #584, #650).
 *
 * A release that is stamped but not yet tagged (1.50.0).
 *
 *    The gate assumed the stamp and the tag land together, as
 *    `scripts/build/bump-version.mjs` does: HEAD then describes as the new tag
 *    and the range is empty. A release PR that stamps `[Unreleased]` to
 *    `[X.Y.Z]` and leaves tagging to the release owner moved every cited
 *    commit out of `[Unreleased]` while the range still started at the old
 *    tag. The 1.50.0 cut measured 165 of 165 feat/fix commits "absent". So
 *    while `v<package.json version>` does not exist, the `## [<that version>]`
 *    section counts alongside `[Unreleased]`. Only that one section counts: an
 *    older release's section never does, and once the tag exists the range
 *    starts there and `[Unreleased]` stands alone again.
 *
 * The maintainers' engineering changelog (1.50.0, #867).
 *
 *    The public CHANGELOG.md carries no private issue numbers: on the public
 *    mirror they would point at unrelated items. The detailed entries, with
 *    their issue, PR and SHA citations, live in
 *    `specs/changelog/<version>_engineering.md`, which .publish-exclude keeps
 *    out of the mirror and the npm package. While `v<package.json version>`
 *    is untagged, that file counts alongside `[Unreleased]` and
 *    `[<version>]`, under exactly the same rule as the stamped section: it
 *    is optional, a commit must still be cited in one of them, and once the
 *    tag exists neither counts.
 *
 * On the published mirror the gate is skipped. Its inputs are the source
 * repository's commit history and `specs/changelog/`, and the mirror has
 * neither: its history is publish commits and `specs/` is stripped. The
 * gate runs in full in the source repository (scripts/lib/published-mirror.mjs).
 *
 * Exit codes: 0 = OK or skipped on the mirror, 1 = undocumented commits found
 * or the gate cannot run.
 *
 * CHANGELOG_FRESHNESS_REPO_ROOT overrides the repository this runs against.
 * It exists so the gate can be exercised end-to-end against a synthetic repo
 * in tests -- a gate whose own behaviour is only asserted by reading its source
 * is the thing it was written to prevent.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { skipOnPublishedMirror } from '../lib/published-mirror.mjs';

const repoRoot = process.env.CHANGELOG_FRESHNESS_REPO_ROOT
  ? path.resolve(process.env.CHANGELOG_FRESHNESS_REPO_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const changelogPath = path.join(repoRoot, 'CHANGELOG.md');

/** The maintainers' engineering changelog for a version (repo-relative). */
function engineeringRel(version) {
  return path.posix.join('specs', 'changelog', `${version}_engineering.md`);
}

const DOCUMENTED_TYPES = /^(feat|fix)(\(|!|:)/;

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
}

function lastReleaseTag() {
  // --abbrev=0 gives the nearest tag; restrict to v* so a non-release tag
  // cannot silently shrink the range and make this gate pass by scanning
  // nothing -- the failure mode guard:env had (#579).
  try {
    return git(['describe', '--tags', '--abbrev=0', '--match', 'v*']);
  } catch {
    return null;
  }
}

/** Extract the `## [Unreleased]` body, up to the next `## [` heading. */
function unreleasedSection(text) {
  const start = text.search(/^## \[Unreleased\]/m);
  if (start === -1) return null;
  const rest = text.slice(start + 1);
  const nextHeading = rest.search(/^## \[/m);
  return nextHeading === -1 ? rest : rest.slice(0, nextHeading);
}

/** Extract the body of `## [version]`, up to the next `## [` heading. */
function releaseSection(text, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = text.search(new RegExp(`^## \\[${escaped}\\]`, 'm'));
  if (start === -1) return null;
  const rest = text.slice(start + 1);
  const nextHeading = rest.search(/^## \[/m);
  return nextHeading === -1 ? rest : rest.slice(0, nextHeading);
}

/** package.json's version, or null when there is no readable one. */
function packageVersion() {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

function tagExists(name) {
  try {
    git(['rev-parse', '--quiet', '--verify', `refs/tags/${name}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Numbers referenced by a commit subject: the conventional-commit scope when
 * it is numeric (`fix(571):`) and any `(#123)` / `#123` reference.
 */
function referencedNumbers(subject) {
  const out = new Set();
  const scope = subject.match(/^[a-z]+\((\d+)\)/i);
  if (scope) out.add(scope[1]);
  for (const m of subject.matchAll(/#(\d+)/g)) out.add(m[1]);
  return [...out];
}

/**
 * Is `n` cited in the section, as an actual reference?
 *
 * Deliberately NOT a bare-number match. Changelog prose is full of incidental
 * numbers -- line references, file counts, percentages, byte sizes -- and this
 * section alone contains 127, 358, 363, 400, 449, 475, 500, 509, 521, 524, 560
 * and 684 as ordinary text. Matching bare digits would let "684 files scanned"
 * satisfy a requirement to document issue #684: a gate that passes for a reason
 * unrelated to what it checks, which is the failure this gate exists to catch.
 *
 * Accepted forms: `#123`, `issues/123`, `pull/123`.
 */
function cited(section, n) {
  return new RegExp(`(?:#|issues/|pull/)${n}(?![0-9])`).test(section);
}

/**
 * Is the commit cited by SHA in the section?
 *
 * Accepts any hex run of 7+ characters that is a prefix of this commit's full
 * hash. Matching on a prefix rather than on `%h` exactly means the entry stays
 * valid whichever abbreviation length git chose, and a longer prefix — or the
 * full 40-character hash — is equally acceptable.
 *
 * Unlike the bare-number case this needs no guard against incidental prose: a
 * 7+ character hex run that also happens to prefix the exact commit being
 * checked is not something that occurs by accident.
 */
function citedBySha(section, fullHash) {
  for (const m of section.matchAll(/\b([0-9a-f]{7,40})\b/g)) {
    if (fullHash.startsWith(m[1])) return true;
  }
  return false;
}

if (skipOnPublishedMirror(repoRoot, 'changelog-freshness',
  'Not checked here: the feat/fix commits since the last v* tag (the mirror holds publish commits, not the source history) ' +
  'and specs/changelog/<version>_engineering.md (stripped by .publish-exclude).')) {
  process.exit(0);
}

const tag = lastReleaseTag();
if (!tag) {
  console.error('[changelog-freshness] FAIL no v* tag found; cannot determine the release range.');
  console.error('[changelog-freshness] This is a bug in the gate or an unexpected repo state, not a clean result.');
  process.exit(1);
}

if (!fs.existsSync(changelogPath)) {
  console.error(`[changelog-freshness] FAIL ${changelogPath} not found.`);
  process.exit(1);
}

const changelog = fs.readFileSync(changelogPath, 'utf8');
const unreleased = unreleasedSection(changelog);
if (unreleased === null) {
  console.error('[changelog-freshness] FAIL CHANGELOG.md has no `## [Unreleased]` heading.');
  process.exit(1);
}

let section = unreleased;
let sectionLabel = '[Unreleased]';
// A release candidate (1.50.0-rc.1) is a pre-release of the release it names:
// its entries are in `[1.50.0]` and `1.50.0_engineering.md`, and it is still
// pending until `v1.50.0` itself is tagged. Without this, stamping an rc moved
// every cited commit out of scope, the same failure as the untagged stamp above.
const pendingVersion = (packageVersion() ?? '').replace(/-.*$/, '') || null;
if (pendingVersion && !tagExists(`v${pendingVersion}`)) {
  const pending = releaseSection(changelog, pendingVersion);
  if (pending !== null) {
    section = `${unreleased}\n${pending}`;
    sectionLabel = `[Unreleased] or [${pendingVersion}]`;
    console.log(`[changelog-freshness] ${pendingVersion} is stamped in CHANGELOG.md but v${pendingVersion} is not tagged; [${pendingVersion}] counts with [Unreleased].`);
  }
  const engRel = engineeringRel(pendingVersion);
  const engPath = path.join(repoRoot, ...engRel.split('/'));
  if (fs.existsSync(engPath)) {
    section = `${section}\n${fs.readFileSync(engPath, 'utf8')}`;
    sectionLabel = `${sectionLabel.replace(/ or /, ', ')} or ${engRel}`;
    console.log(`[changelog-freshness] v${pendingVersion} is not tagged; ${engRel} counts too.`);
  }
}

const raw = git(['log', `${tag}..HEAD`, '--no-merges', '--format=%h%x1f%H%x1f%s']);
const commits = raw ? raw.split('\n').map(l => {
  const [hash, fullHash, subject] = l.split('\x1f');
  return { hash, fullHash, subject };
}) : [];

const relevant = commits.filter(c => DOCUMENTED_TYPES.test(c.subject));
const undocumented = [];
const shaCited = [];

for (const c of relevant) {
  const nums = referencedNumbers(c.subject);
  if (nums.some(n => cited(section, n))) continue;
  if (citedBySha(section, c.fullHash)) { shaCited.push(c); continue; }
  undocumented.push({ ...c, nums });
}

console.log(`[changelog-freshness] range ${tag}..HEAD — ${commits.length} commit(s), ${relevant.length} feat/fix requiring an entry.`);

if (shaCited.length) {
  console.log(`[changelog-freshness] ${shaCited.length} commit(s) matched by SHA rather than by issue/PR number:`);
  for (const c of shaCited) console.log(`  ${c.hash} ${c.subject}`);
}

if (undocumented.length) {
  console.error(`\n[changelog-freshness] FAIL ${undocumented.length} feat/fix commit(s) since ${tag} are absent from ${sectionLabel}:\n`);
  for (const c of undocumented) {
    console.error(`  ${c.hash} ${c.subject}`);
    console.error(c.nums.length
      ? `    looked for: ${c.nums.map(n => `#${n}`).join(' or ')}, or the SHA ${c.hash}\n`
      : `    carries no issue or PR number; looked for the SHA ${c.hash}\n`);
  }
  console.error('Add an entry citing the issue or PR number, or -- when the commit has');
  console.error('neither -- its short SHA, which is a real reference to the commit and');
  console.error('not a fabricated issue number. A changelog that omits the change');
  console.error('consumers will notice is worse than no changelog, because it looks');
  console.error('complete.');
  process.exit(1);
}

if (relevant.length === 0) {
  console.log('[changelog-freshness] OK no feat/fix commits since the last release tag.');
} else {
  console.log(`[changelog-freshness] OK all ${relevant.length} feat/fix commit(s) are cited in ${sectionLabel}.`);
}
