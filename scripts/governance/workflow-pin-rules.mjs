/**
 * Supply-chain pin rules for workflow files (#867 F012, #872).
 *
 * actionlint checks that a workflow is well formed. It has no opinion on what a
 * `run:` step downloads, so two kinds of mutable install passed it:
 *
 *   - `pip install pre-commit detect-secrets ggshield` (precommit.yml, F012):
 *     whatever the index served that day became the policy tooling, so the
 *     same source could be judged by different scanner versions.
 *   - `curl .../releases/latest/download/...` (release.yml, #872): the
 *     registry publisher binary that holds an OIDC token or PAT was whatever
 *     upstream tagged latest at release time, run without verification.
 *
 * These rules are pure text checks over each workflow file, so they are
 * cheap to test and run before actionlint in check-workflows.mjs.
 *
 * Rules
 *   unpinned-release-download  any `releases/latest/download` URL.
 *   unpinned-pip-install       a `pip install` that names a package without
 *                              `==<version>`. Installs from a requirements
 *                              file (`-r FILE`) must also pass
 *                              `--require-hashes`, so the file's pins are
 *                              enforced rather than advisory.
 *
 * Lines whose first non-blank character is `#` are comments and are skipped,
 * so the explanation next to a pin may quote the old line.
 */

/** pip options that consume the following token as their value. */
const PIP_OPTS_WITH_VALUE = new Set([
  '-r', '--requirement', '-c', '--constraint', '-i', '--index-url',
  '--extra-index-url', '-f', '--find-links', '-t', '--target', '--prefix',
  '--root', '--python-version', '--platform', '--implementation', '--abi',
  '--only-binary', '--no-binary', '--progress-bar', '--src', '-e', '--editable',
  '--retries', '--timeout', '--cache-dir', '--log', '--proxy', '--cert',
  '--client-cert', '--trusted-host', '--upgrade-strategy', '--report',
]);

/**
 * Split the argument list that follows `pip install` on one line. Stops at a
 * shell separator so `pip install x && other` does not read `other` as a
 * package. Quotes are stripped; variables are kept as written.
 */
function pipInstallArgs(line) {
  const m = line.match(/\bpip3?\s+install\b(.*)$/);
  if (!m) return null;
  const rest = m[1].split(/\s(?:&&|\|\||;|\|)\s|\s#/)[0];
  return rest.trim().split(/\s+/).filter(Boolean).map(t => t.replace(/^['"]|['"]$/g, ''));
}

/**
 * Check one pip install argument list.
 * @returns {string|null} a reason, or null when pinned.
 */
function pipInstallProblem(args) {
  const unpinned = [];
  let requirementFile = false;
  let requireHashes = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '--require-hashes') { requireHashes = true; continue; }
    if (t === '-r' || t === '--requirement') { requirementFile = true; i++; continue; }
    if (t.startsWith('--requirement=')) { requirementFile = true; continue; }
    if (PIP_OPTS_WITH_VALUE.has(t)) { i++; continue; }
    if (t.startsWith('-')) continue;
    if (t === '\\') continue;
    if (!/==[^=]/.test(t)) unpinned.push(t);
  }
  if (unpinned.length > 0) return `installs ${unpinned.join(', ')} without an exact ==version pin`;
  if (requirementFile && !requireHashes) return 'installs from a requirements file without --require-hashes';
  return null;
}

/**
 * @param {string} file  label used in findings (usually the workflow file name)
 * @param {string} text  workflow file content
 * @returns {{file: string, line: number, rule: string, message: string, text: string}[]}
 */
export function findWorkflowPinViolations(file, text) {
  const findings = [];
  const physical = text.split(/\r?\n/);
  // Join shell line continuations so a package on the next line is still seen.
  const lines = [];
  for (let i = 0; i < physical.length; i++) {
    const start = i;
    let joined = physical[i];
    while (/\\\s*$/.test(joined) && i + 1 < physical.length && !physical[i].trim().startsWith('#')) {
      joined = joined.replace(/\\\s*$/, ' ') + physical[++i].trim();
    }
    lines.push({ raw: joined, lineNo: start + 1 });
  }
  lines.forEach(({ raw, lineNo }) => {
    const trimmed = raw.trim();
    if (trimmed.startsWith('#')) return;
    const at = { file, line: lineNo, text: trimmed };
    if (/releases\/latest\/download/.test(raw)) {
      findings.push({ ...at, rule: 'unpinned-release-download',
        message: 'downloads from releases/latest; pin a release tag and verify its SHA-256' });
    }
    const args = pipInstallArgs(raw);
    if (args) {
      const problem = pipInstallProblem(args);
      if (problem) findings.push({ ...at, rule: 'unpinned-pip-install', message: problem });
    }
  });
  return findings;
}
