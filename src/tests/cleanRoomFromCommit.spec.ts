/**
 * New-CleanRoomCopy.ps1 builds the clean room from committed files (#867, SR-14).
 *
 * It used to copy the working DISK. Gitignored local files (secrets/, *.local.json,
 * *.tgz, *.db …) passed the release's clean-tree check, were copied, hashed and
 * PII-scanned, and were shown to the reviewer as "the public content". Only a later
 * `git add -A` happened to drop them. The v1.42.4 manifest says fileCount 3157 while
 * the mirror tree holds 1108 files. Now the clean room is `git archive <ref>` minus
 * .publish-exclude, so what is reviewed, hashed and scanned is what is committed.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const script = path.join(repoRoot, 'scripts', 'deploy', 'New-CleanRoomCopy.ps1');

let hasPwsh = false;
try { execFileSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }); hasPwsh = true; } catch { /* pwsh not available */ }
const itPwsh = hasPwsh ? it : it.skip;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanroom-commit-'));
  const w = (rel: string, body: string) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
  git(dir, 'init', '--quiet');
  git(dir, 'config', 'user.email', 'fixture@example.com');
  git(dir, 'config', 'user.name', 'Fixture');
  git(dir, 'config', 'core.autocrlf', 'false');
  w('package.json', '{"name":"fixture"}\n');
  w('README.md', 'committed text\n');
  w('src/a.ts', 'export const a = 1;\n');
  w('internal/notes.md', 'private\n');
  w('.gitignore', 'secrets/\n*.local.json\n*.tgz\n');
  w('.publish-exclude', 'internal/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '--quiet', '-m', 'fixture');
  // Local, uncommitted state that must never reach the clean room.
  w('secrets/token.txt', 'do-not-publish\n');
  w('.publish-config.local.json', '{"x":1}\n');
  w('pkg-1.0.0.tgz', 'tarball\n');
  w('README.md', 'UNCOMMITTED EDIT\n');
  w('untracked-new.md', 'not committed\n');
  return dir;
}

describe('clean room is built from committed files', () => {
  itPwsh('excludes ignored, untracked and uncommitted content and records the commit', () => {
    const fixture = makeFixture();
    const target = path.join(os.tmpdir(), `cleanroom-commit-target-${process.pid}`);
    try {
      const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, '-LocalPath', target, '-Force'], { cwd: fixture, encoding: 'utf8' });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      const files: string[] = [];
      const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(path.relative(target, p).replace(/\\/g, '/')); } };
      walk(target);
      expect(files.sort()).toEqual(['.gitignore', '.publish-manifest.json', 'README.md', 'package.json', 'src/a.ts']);
      expect(fs.readFileSync(path.join(target, 'README.md'), 'utf8')).toBe('committed text\n');
      const manifest = JSON.parse(fs.readFileSync(path.join(target, '.publish-manifest.json'), 'utf8').replace(/^\uFEFF/, ''));
      expect(manifest.commitSha).toBe(git(fixture, 'rev-parse', 'HEAD'));
      expect(manifest.fileCount).toBe(4);
      expect(manifest.source).toBe('git-archive');
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  /**
   * -MatchRemoteRef (1.50.0 project review). The clean room is built from the
   * LOCAL clone's commit. A clone that was 400 commits behind origin would
   * have been published under the release tag; nothing compared the two.
   */
  function withRemote(): { fixture: string; remote: string; branch: string } {
    const fixture = makeFixture();
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanroom-remote-'));
    git(remote, 'init', '--quiet', '--bare');
    const branch = git(fixture, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(fixture, 'remote', 'add', 'origin', remote);
    git(fixture, 'push', '--quiet', 'origin', branch);
    return { fixture, remote, branch };
  }
  function commit(dir: string, file: string) {
    fs.writeFileSync(path.join(dir, file), `${file}\n`);
    git(dir, 'add', file);
    git(dir, 'commit', '--quiet', '-m', `add ${file}`);
  }
  function runMatch(fixture: string, target: string, match: string) {
    return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, '-LocalPath', target, '-MatchRemoteRef', match, '-Force'], { cwd: fixture, encoding: 'utf8' });
  }
  const clean = (...dirs: string[]) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };

  itPwsh('-MatchRemoteRef: prepares the clean room when the commit is the remote branch tip', () => {
    const { fixture, remote, branch } = withRemote();
    const target = path.join(os.tmpdir(), `cleanroom-match-ok-${process.pid}`);
    try {
      const r = runMatch(fixture, target, `origin/${branch}`);
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      expect(r.stdout).toContain(`is the tip of origin/${branch}`);
      expect(fs.existsSync(path.join(target, '.publish-manifest.json'))).toBe(true);
    } finally { clean(fixture, remote, target); }
  });

  itPwsh('-MatchRemoteRef: refuses a clone that is behind the remote, and prepares nothing', () => {
    const { fixture, remote, branch } = withRemote();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanroom-other-'));
    const target = path.join(os.tmpdir(), `cleanroom-match-behind-${process.pid}`);
    try {
      git(other, 'clone', '--quiet', remote, '.');
      git(other, 'config', 'user.email', 'fixture@example.com');
      git(other, 'config', 'user.name', 'Fixture');
      commit(other, 'newer.md');
      git(other, 'push', '--quiet', 'origin', branch);
      const r = runMatch(fixture, target, `origin/${branch}`);
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(2);
      expect(`${r.stdout}${r.stderr}`.replace(/\s+/g, ' ')).toContain(`is not the tip of origin/${branch}`);
      expect(fs.existsSync(target)).toBe(false);
    } finally { clean(fixture, remote, other, target); }
  });

  itPwsh('-MatchRemoteRef: refuses a commit that was never pushed', () => {
    const { fixture, remote, branch } = withRemote();
    const target = path.join(os.tmpdir(), `cleanroom-match-ahead-${process.pid}`);
    try {
      commit(fixture, 'unpushed.md');
      const r = runMatch(fixture, target, `origin/${branch}`);
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(2);
      expect(fs.existsSync(target)).toBe(false);
    } finally { clean(fixture, remote, target); }
  });

  itPwsh('-MatchRemoteRef: refuses when the remote branch cannot be read', () => {
    const { fixture, remote } = withRemote();
    const target = path.join(os.tmpdir(), `cleanroom-match-missing-${process.pid}`);
    try {
      const r = runMatch(fixture, target, 'origin/no-such-branch');
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(2);
      expect(fs.existsSync(target)).toBe(false);
    } finally { clean(fixture, remote, target); }
  });

  it('the release wrapper always passes -MatchRemoteRef to the clean-room script', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'scripts', 'Invoke-ReleaseWorkflow.ps1'), 'utf8');
    expect(src).toMatch(/-MatchRemoteRef "\$ReleaseRemote\/\$ReleaseBranch"/);
  });

  it('release.yml builds before the package-files and licence gate, which reads dist/', () => {
    const wf = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
    const build = wf.indexOf('run: npm run build');
    const gate = wf.indexOf('run: npm run validate:npm-files');
    expect(build).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(build);
  });

  it('release.yml crawls its unit output with the same stack budget as the private CI, which rehearses that gate', () => {
    const release = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
    const ci = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci-self-hosted.yml'), 'utf8');
    const budgets = (text: string) => [...text.matchAll(/--max-stack-warn (\d+)/g)].map((m) => m[1]);
    expect(new Set(budgets(release))).toEqual(new Set(['15']));
    expect(new Set(budgets(ci))).toEqual(new Set(['15']));
    expect(release).toMatch(/npm run test:unit/);
    // On the public mirror the release is gated on the full suite, the command ci.yml runs on a push to main.
    expect(release).toMatch(/github\.repository_owner \}\}" = "jagilber-org" \]; then\s+echo "Public mirror: full suite with coverage"\s+npm run coverage:ci 2>&1 \| tee test-results\/test-output\.log/);
    expect(ci).toMatch(/npm run test:unit 2>&1 \| tee test-results\/release-unit-output\.log/);
  });

  it('Publish-ToMirror.ps1 refuses when the committed file count differs from the reviewed manifest', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'scripts', 'build', 'Publish-ToMirror.ps1'), 'utf8');
    expect(src).toMatch(/\$manifest\.fileCount \+ 1/);
    expect(src).toMatch(/does not match the reviewed clean room/);
  });
});
