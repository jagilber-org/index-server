/**
 * Invoke-ReleaseWorkflow.ps1 behaviour (#867, SR-10/SR-11/SR-12).
 *
 * - SR-10: the release must not deploy to the operator's local install. It used
 *   to run `deploy-local.ps1 -Both -Rebuild -Overwrite`, which deleted the
 *   install's data/ folder (the SQLite catalog).
 * - SR-12: with no delivery switch the wrapper only prepares. It used to default
 *   to CreatePR and push a branch to the PUBLIC mirror with the confirmation
 *   prompt suppressed.
 * - SR-11: a mirror tag push publishes to npm @latest on purpose (0c75900d). The
 *   wrapper must say so, and warn right before the step that creates the tag.
 *
 * Every run here is -DryRun, or a refusal that must happen before any other
 * step. Non-dry runs also pass an unsanctioned remote and -Skip* switches, so
 * a regression in the confirmation check fails on the missing clean-room
 * manifest (or Publish-ToMirror's sanctioned-remote check) instead of
 * reaching any network or local install.
 */
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const script = path.join(repoRoot, 'scripts', 'Invoke-ReleaseWorkflow.ps1');
const version = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version as string;
const tag = `v${version}`;

let hasPwsh = false;
try { execFileSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }); hasPwsh = true; } catch { /* pwsh not available */ }
const itPwsh = hasPwsh ? it : it.skip;

const SAFE_NON_DRY = ['-SkipPreflight', '-SkipBuild', '-SkipCleanRoom'];
const UNSANCTIONED = 'https://example.invalid/not-sanctioned/index-server.git';

function run(args: string[], remote = 'https://github.com/jagilber-org/index-server.git') {
  const cleanRoom = path.join(os.tmpdir(), `index-server-wrapper-${process.pid}-absent`);
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, '-Tag', tag,
    '-RemoteUrl', remote, '-CleanRoomPath', cleanRoom, ...args], {
    cwd: repoRoot, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input: '', timeout: 120_000,
  });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

describe('release wrapper: prepare by default, confirm before public, never deploy', () => {
  itPwsh('no delivery switch prepares only and never plans a deploy or a mirror push', () => {
    const { code, out } = run(['-DryRun']);
    expect(code).toBe(0);
    expect(out).toContain('Delivery mode: PrepareOnly');
    expect(out).toContain('Prepare only: nothing was sent to the public mirror');
    expect(out).not.toMatch(/deploy-local/i);
    expect(out).not.toContain('Publish-ToMirror.ps1 (');
  });

  itPwsh('a public delivery switch with the wrong confirmation is refused before any step', () => {
    const { code, out } = run([...SAFE_NON_DRY, '-CreatePR', '-ConfirmPublic', 'v0.0.0-not-this'], UNSANCTIONED);
    expect(code).not.toBe(0);
    // pwsh wraps its error text to the console width, so compare with whitespace collapsed.
    expect(out.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\s|]+/g, ' ')).toContain('does not match the release tag'); // eslint-disable-line no-control-regex
    expect(out).not.toContain('Phase 1');
  });

  itPwsh('a public delivery switch without confirmation is refused in a non-interactive run', () => {
    const { code, out } = run([...SAFE_NON_DRY, '-CreatePR'], UNSANCTIONED);
    expect(code).not.toBe(0);
    expect(out).toContain(`-ConfirmPublic ${tag}`);
    expect(out).not.toContain('Phase 1');
  });

  itPwsh('a tag-creating delivery warns that it publishes to npm before the publish step', () => {
    const { code, out } = run(['-DryRun', '-CreatePR', '-WaitForMerge', '-ConfirmPublic', tag]);
    expect(code).toBe(0);
    const warn = out.lastIndexOf('PUBLISHES TO NPM');
    const step = out.indexOf('Publish-ToMirror.ps1 (CreatePR)');
    expect(warn).toBeGreaterThan(-1);
    expect(step).toBeGreaterThan(warn);
    expect(out).toContain('@latest');
  });

  itPwsh('states plainly that a mirror tag publishes to npm @latest', () => {
    const { out } = run(['-DryRun']);
    expect(out).toMatch(/Pushing v[\d.]+(-[\w.]+)? to the mirror runs release\.yml, which publishes to npmjs\.org/);
    expect(out).not.toMatch(/gh-only mode by default/);
  });

  it('the wrapper source has no deploy invocation and no ignored -Channel parameter', () => {
    const src = fs.readFileSync(script, 'utf8');
    expect(src).not.toMatch(/deploy-local\.ps1'\)\s+-Both/);
    expect(src).not.toMatch(/-Overwrite\b(?!` used)/);
    expect(src).not.toMatch(/\[string\]\$Channel/);
  });

  it('Publish-ToMirror.ps1 warns that a tag publishes to npm immediately before each tag creation', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'scripts', 'build', 'Publish-ToMirror.ps1'), 'utf8').replace(/\r\n/g, '\n');
    const post = src.indexOf('& gh api -X POST "repos/$prRepo/git/refs"');
    const warnBeforePost = src.lastIndexOf('Write-NpmPublishWarning -ReleaseTag $Tag', post);
    expect(post).toBeGreaterThan(-1);
    expect(warnBeforePost).toBeGreaterThan(-1);
    expect(src.slice(warnBeforePost, post)).not.toMatch(/Invoke-Git|& gh /);
    const push = src.indexOf("$tagPushArgs = @('push', 'public')");
    const warnBeforePush = src.lastIndexOf('Write-NpmPublishWarning -ReleaseTag $Tag', push);
    expect(push - warnBeforePush).toBeLessThan(120);
  });
});
