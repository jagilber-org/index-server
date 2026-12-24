/**
 * Behavioural coverage for the changelog freshness gate (#651).
 *
 * These run the REAL script, as a process, against a synthetic git repo built
 * per-test — not a source-level string assertion. That distinction is the
 * point of the issue: the gate had an escape hatch that source inspection
 * would not reveal, and reading the file would have shown a `console.warn`
 * that looks perfectly reasonable in isolation.
 *
 * The headline case is `#651: an un-numbered feat/fix commit cannot opt out`.
 * Before the fix, that test fails — the gate exits 0 and prints a WARN.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'governance', 'check-changelog-freshness.mjs');

let workRoot: string;

beforeAll(() => {
  workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-gate-'));
});

afterAll(() => {
  fs.rmSync(workRoot, { recursive: true, force: true });
});

let seq = 0;

/**
 * Hermetic git. GIT_CONFIG_GLOBAL/SYSTEM are pointed at a path that does not
 * exist so the synthetic repo cannot inherit the developer's own config — a
 * machine with `tag.forceSignAnnotated` or `commit.gpgsign` set globally would
 * otherwise fail these tests for a reason that has nothing to do with the gate.
 */
function git(dir: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: path.join(workRoot, 'no-such-gitconfig'),
      GIT_CONFIG_SYSTEM: path.join(workRoot, 'no-such-gitconfig'),
    },
  }).trim();
}

/**
 * Build a throwaway repo with a `v1.0.0` tag and then one commit per subject.
 * Returns the short SHA of each commit, in order, so a test can cite one.
 */
function makeRepo(subjects: string[]): { dir: string; shas: string[] } {
  const dir = path.join(workRoot, `repo-${seq++}`);
  fs.mkdirSync(dir, { recursive: true });

  git(dir, ['init', '--quiet', '--initial-branch', 'main']);
  git(dir, ['config', 'user.email', 'gate-test@example.invalid']); // pii-allowlist: synthetic identity for a throwaway test repo; .invalid is reserved by RFC 2606 and can never resolve
  git(dir, ['config', 'user.name', 'Gate Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);

  fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', 'chore: seed']);
  git(dir, ['tag', 'v1.0.0']);

  const shas: string[] = [];
  for (const [i, subject] of subjects.entries()) {
    fs.writeFileSync(path.join(dir, `f${i}.txt`), `change ${i}\n`);
    git(dir, ['add', '.']);
    git(dir, ['commit', '--quiet', '-m', subject]);
    shas.push(git(dir, ['rev-parse', '--short', 'HEAD']));
  }
  return { dir, shas };
}

/** Write the `[Unreleased]` body. Not committed — the gate reads from disk. */
function writeChangelog(dir: string, unreleasedBody: string): void {
  fs.writeFileSync(
    path.join(dir, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n${unreleasedBody}\n\n## [1.0.0] - 2026-01-01\n\n- seeded\n`,
  );
}

function runGate(dir: string): { code: number; out: string } {
  const r = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, CHANGELOG_FRESHNESS_REPO_ROOT: dir },
  });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

describe('changelog freshness gate: the #651 escape hatch', () => {
  it('#651: an un-numbered feat/fix commit cannot opt out of the requirement', () => {
    // THE FALSIFICATION BAR FROM THE ISSUE. Verbatim: "a commit `fix:
    // something with no number` on a test branch must not pass the gate
    // silently — today it does, and the gate prints a WARN and returns
    // success." This test is red on the pre-fix script.
    const { dir } = makeRepo(['fix: something with no number']);
    writeChangelog(dir, '- nothing relevant here');

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('FAIL');
    expect(out).toContain('carries no issue or PR number');
  });

  it('#651: citing the short SHA satisfies an un-numbered commit', () => {
    // The requirement has to be SATISFIABLE, or the gate just gets bypassed
    // rather than obeyed. A SHA is a real reference, unlike a made-up issue.
    const { dir, shas } = makeRepo(['fix: something with no number']);
    writeChangelog(dir, `- Fixed a thing in \`${shas[0]}\`.`);

    const { code, out } = runGate(dir);
    expect(code).toBe(0);
    expect(out).toContain('matched by SHA');
  });

  it('#651: the full 40-character hash is accepted too', () => {
    const { dir } = makeRepo(['fix: something with no number']);
    const full = git(dir, ['rev-parse', 'HEAD']);
    writeChangelog(dir, `- Fixed a thing in ${full}.`);

    expect(runGate(dir).code).toBe(0);
  });

  it('#651: a hex word that is not a prefix of the commit does not satisfy it', () => {
    // Falsifies the SHA matcher itself. If any 7-hex run counted, this would
    // pass and the new rule would be as vacuous as the WARN it replaced.
    const { dir } = makeRepo(['fix: something with no number']);
    writeChangelog(dir, '- Unrelated reference to deadbeef which is not this commit.');

    const { code } = runGate(dir);
    expect(code).toBe(1);
  });
});

describe('changelog freshness gate: numbered commits (pre-existing behaviour)', () => {
  it('fails when a numbered commit is not cited', () => {
    const { dir } = makeRepo(['fix(571): a numbered fix']);
    writeChangelog(dir, '- unrelated');

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('looked for: #571');
  });

  it('passes when the scope number is cited as #571', () => {
    const { dir } = makeRepo(['fix(571): a numbered fix']);
    writeChangelog(dir, '- Fixed the thing ([#571](https://example.invalid/issues/571)).');

    expect(runGate(dir).code).toBe(0);
  });

  it('passes when the trailing PR reference is cited instead of the issue', () => {
    const { dir } = makeRepo(['fix: a squash-merged fix (#615)']);
    writeChangelog(dir, '- Fixed the thing (#615).');

    expect(runGate(dir).code).toBe(0);
  });

  it('a bare number in prose does not satisfy the citation', () => {
    // Preserves the existing guard: "684 files scanned" must not document #684.
    const { dir } = makeRepo(['fix(684): a numbered fix']);
    writeChangelog(dir, '- Scanned 684 files and found nothing.');

    expect(runGate(dir).code).toBe(1);
  });
});

describe('changelog freshness gate: exempt commit types', () => {
  it('chore/docs/ci/refactor commits are still exempt even with no number', () => {
    // The narrowness is deliberate — a gate demanding an entry per dependency
    // bump gets bypassed rather than satisfied. Closing the escape hatch for
    // feat/fix must not quietly widen the scope to everything else.
    const { dir } = makeRepo([
      'chore(deps): bump something',
      'docs: rewrite a page',
      'ci: retune a workflow',
      'refactor: move a module',
      'test: add coverage',
    ]);
    writeChangelog(dir, '- nothing');

    const { code, out } = runGate(dir);
    expect(code).toBe(0);
    expect(out).toContain('0 feat/fix requiring an entry');
  });

  it('reports OK when there are no commits since the tag at all', () => {
    const { dir } = makeRepo([]);
    writeChangelog(dir, '- nothing');

    const { code, out } = runGate(dir);
    expect(code).toBe(0);
    expect(out).toContain('no feat/fix commits since the last release tag');
  });
});

/**
 * A changelog with `[Unreleased]` above a stamped `[1.1.0]`, and a
 * package.json at `pkgVersion`. Neither is committed: the gate reads from disk.
 */
function writeStamped(dir: string, opts: { unreleased: string; stamped: string; pkgVersion: string }): void {
  fs.writeFileSync(
    path.join(dir, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n${opts.unreleased}\n\n## [1.1.0] - 2026-02-01\n\n${opts.stamped}\n\n## [1.0.0] - 2026-01-01\n\n- seeded\n`,
  );
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: opts.pkgVersion }));
}

describe('changelog freshness gate: a release stamped but not yet tagged (1.50.0)', () => {
  it('a commit cited only in the stamped [package.json version] section passes while that tag does not exist', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    writeStamped(dir, { unreleased: '', stamped: '- Fixed it (#7).', pkgVersion: '1.1.0' });

    const { code, out } = runGate(dir);
    expect(code).toBe(0);
    expect(out).toContain('1.1.0 is stamped in CHANGELOG.md but v1.1.0 is not tagged');
    expect(out).toContain('cited in [Unreleased] or [1.1.0]');
  });

  it('a commit cited only in [Unreleased] still passes while a stamped release is pending', () => {
    // A PR merged between the stamp and the tag may land its entry in either.
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    writeStamped(dir, { unreleased: '- Fixed it (#7).', stamped: '- unrelated', pkgVersion: '1.1.0' });

    expect(runGate(dir).code).toBe(0);
  });

  it('a stamped section for a version other than package.json does not count', () => {
    // Otherwise any older release section could absorb a new commit's entry.
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    writeStamped(dir, { unreleased: '', stamped: '- Fixed it (#7).', pkgVersion: '1.2.0' });

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('absent from [Unreleased]:');
  });

  it('once v<package.json version> is tagged, a later commit cited only in that section fails', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    git(dir, ['tag', 'v1.1.0']);
    fs.writeFileSync(path.join(dir, 'after.txt'), 'after\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '--quiet', '-m', 'fix(8): a fix after the release']);
    writeStamped(dir, { unreleased: '', stamped: '- Fixed it (#7). Fixed (#8).', pkgVersion: '1.1.0' });

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('since v1.1.0 are absent from [Unreleased]:');
    expect(out).toContain('looked for: #8');
  });

  it('a release candidate (1.1.0-rc.1) reads the [1.1.0] section it is a pre-release of', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    writeStamped(dir, { unreleased: '', stamped: '- Fixed it (#7).', pkgVersion: '1.1.0-rc.1' });

    const { code, out } = runGate(dir);
    expect(code).toBe(0);
    expect(out).toContain('1.1.0 is stamped in CHANGELOG.md but v1.1.0 is not tagged');
  });

  it('a release candidate of another version (1.2.0-rc.1) does not read [1.1.0]', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    writeStamped(dir, { unreleased: '', stamped: '- Fixed it (#7).', pkgVersion: '1.2.0-rc.1' });

    expect(runGate(dir).code).toBe(1);
  });

  it('a release candidate still has to cite the commit', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    writeStamped(dir, { unreleased: '', stamped: '- unrelated', pkgVersion: '1.1.0-rc.1' });

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('absent from [Unreleased] or [1.1.0]:');
  });

  it('the stamped section still has to cite the commit', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    writeStamped(dir, { unreleased: '', stamped: '- unrelated', pkgVersion: '1.1.0' });

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('absent from [Unreleased] or [1.1.0]:');
  });
});

/** Write specs/changelog/<version>_engineering.md. Not committed: the gate reads from disk. */
function writeEngineering(dir: string, version: string, body: string): void {
  fs.mkdirSync(path.join(dir, 'specs', 'changelog'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'specs', 'changelog', `${version}_engineering.md`), `# engineering\n\n${body}\n`);
}

describe('changelog freshness gate: the maintainers\' engineering changelog (1.50.0)', () => {
  it('a commit cited only in specs/changelog/<version>_engineering.md passes while v<version> is untagged', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    writeStamped(dir, { unreleased: '', stamped: '- A user-facing summary with no private number.', pkgVersion: '1.1.0' });
    writeEngineering(dir, '1.1.0', '- Fixed it (#7), with the test names and measurements.');

    const { code, out } = runGate(dir);
    expect(code).toBe(0);
    expect(out).toContain('specs/changelog/1.1.0_engineering.md counts too');
    expect(out).toContain('cited in [Unreleased], [1.1.0] or specs/changelog/1.1.0_engineering.md');
  });

  it('a commit cited nowhere still fails, with the engineering file present', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut', 'fix: un-numbered and uncited']);
    writeStamped(dir, { unreleased: '', stamped: '- summary', pkgVersion: '1.1.0' });
    writeEngineering(dir, '1.1.0', '- Fixed it (#7).');

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('1 feat/fix commit(s) since v1.0.0 are absent from [Unreleased], [1.1.0] or specs/changelog/1.1.0_engineering.md');
    expect(out).toContain('fix: un-numbered and uncited');
  });

  it('once v<version> is tagged, its engineering file no longer counts', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    git(dir, ['tag', 'v1.1.0']);
    fs.writeFileSync(path.join(dir, 'after.txt'), 'after\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '--quiet', '-m', 'fix(8): a fix after the release']);
    writeStamped(dir, { unreleased: '', stamped: '- summary', pkgVersion: '1.1.0' });
    writeEngineering(dir, '1.1.0', '- Fixed it (#7). Fixed (#8).');

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('since v1.1.0 are absent from [Unreleased]:');
  });

  it('an engineering file for a version other than package.json does not count', () => {
    const { dir } = makeRepo(['fix(7): a fix in the release being cut']);
    writeStamped(dir, { unreleased: '', stamped: '- summary', pkgVersion: '1.1.0' });
    writeEngineering(dir, '1.0.0', '- Fixed it (#7).');

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('absent from [Unreleased] or [1.1.0]:');
  });

  it('on the published mirror (no specs/, publish history) the gate is skipped and says what it skipped', () => {
    const { dir } = makeRepo(['fix(7): a commit no public changelog entry cites']);
    writeStamped(dir, { unreleased: '', stamped: '- summary', pkgVersion: '1.1.0' });
    fs.writeFileSync(path.join(dir, '.publish-manifest.json'), '{}\n');

    const { code, out } = runGate(dir);
    expect(code).toBe(0);
    expect(out).toContain('published clean-room mirror');
    expect(out).toContain('specs/changelog/<version>_engineering.md');
    expect(out).toContain('SKIPPED');
    expect(fs.existsSync(path.join(dir, 'specs'))).toBe(false);
  });
});

describe('changelog freshness gate: cannot pass by scanning nothing', () => {
  it('fails loudly when CHANGELOG.md has no [Unreleased] heading', () => {
    const { dir } = makeRepo(['fix(1): a fix']);
    fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0]\n\n- seeded\n');

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('no `## [Unreleased]` heading');
  });

  it('fails loudly when CHANGELOG.md is missing entirely', () => {
    const { dir } = makeRepo(['fix(1): a fix']);

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('not found');
  });

  it('fails loudly when there is no v* tag, rather than reporting a clean run', () => {
    // #579's failure mode: an empty range is not a pass.
    const dir = path.join(workRoot, `repo-untagged-${seq++}`);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, ['init', '--quiet', '--initial-branch', 'main']);
    git(dir, ['config', 'user.email', 'gate-test@example.invalid']); // pii-allowlist: synthetic identity for a throwaway test repo; .invalid is reserved by RFC 2606 and can never resolve
    git(dir, ['config', 'user.name', 'Gate Test']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '--quiet', '-m', 'fix: untagged repo']);
    writeChangelog(dir, '- nothing');

    const { code, out } = runGate(dir);
    expect(code).toBe(1);
    expect(out).toContain('no v* tag found');
  });
});
