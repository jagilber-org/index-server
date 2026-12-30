/**
 * publish-direct-to-remote.cjs must deliver its whole report and clean up
 * after itself, even when the process reading its stdout is slow.
 *
 * The --verify-only and --dry-run branches print one line per staged file
 * (~1,400 lines) and used to end with process.exit(0). On Linux a piped
 * stdout is asynchronous: once the reader stops draining the pipe, further
 * console.log writes are queued inside the child, and process.exit discards
 * that queue. The child exits 0 with a truncated listing, which is what made
 * publishPipeline.spec.ts fail under load ("package.json would be
 * published"). process.exit also skips the script's `finally`, so every run
 * leaked its mcp-publish-* staging directory.
 *
 * Found while fixing a flaky test seen on #829.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { sanitizedPublishEnv } from '../helpers/publishEnv';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CJS_PATH = path.join(REPO_ROOT, 'scripts', 'build', 'publish-direct-to-remote.cjs');
const HAS_PUBLISH_EXCLUDE = fs.existsSync(path.join(REPO_ROOT, '.publish-exclude'));

// The stall blocks this worker's thread; keep it well under Vitest's 60 s
// worker RPC deadline.
const STALL_LIMIT_MS = 40_000;
// How long the reader stays stalled after the child's cleanup ran. A child
// that exits on a timer (flush-by-sleep) instead of draining exits inside it.
const HOLD_AFTER_CLEANUP_MS = 3_000;

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-drain-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** A fresh dir the child uses as os.tmpdir(), so its staging dir is observable. */
function childTmpDir(name: string): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir);
  return dir;
}

function childEnv(tmp: string): NodeJS.ProcessEnv {
  return { ...sanitizedPublishEnv(), TMPDIR: tmp, TMP: tmp, TEMP: tmp };
}

function stagingDirs(tmp: string): string[] {
  return fs.readdirSync(tmp).filter(n => n.startsWith('mcp-publish-'));
}

/** Linux process state letter from /proc/<pid>/stat ('Z' = exited, not yet reaped). */
function procState(pid: number): string {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.charAt(stat.lastIndexOf(')') + 2);
  } catch {
    return 'gone';
  }
}

const nap = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Run the script with its stdout reader stalled until the child has produced
 * everything it is going to produce, then read the pipe dry.
 *
 * While this thread is blocked nothing reads the child's stdout, as when a
 * loaded parent is not scheduled. The stall ends on whichever comes first:
 *  - the child has exited ('Z'): whatever it did not get into the pipe is lost;
 *  - HOLD_AFTER_CLEANUP_MS after the child created and then removed its
 *    staging dir: its `finally` ran, so all output is written or queued, and a
 *    child still alive by then is waiting for the pipe to drain.
 */
async function runWithStalledReader(args: string[], tmp: string) {
  const child = spawn(process.execPath, [CJS_PATH, ...args], {
    cwd: REPO_ROOT,
    env: childEnv(tmp),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pid = child.pid!;
  const start = Date.now();
  let sawStaging = false;
  let cleanedAt = 0;
  let stallEnd: 'child-exited' | 'staging-removed' | 'limit' = 'limit';
  while (Date.now() - start < STALL_LIMIT_MS) {
    if (procState(pid) === 'Z') { stallEnd = 'child-exited'; break; }
    if (cleanedAt) {
      if (Date.now() - cleanedAt >= HOLD_AFTER_CLEANUP_MS) { stallEnd = 'staging-removed'; break; }
    } else if (stagingDirs(tmp).length > 0) {
      sawStaging = true;
    } else if (sawStaging) {
      cleanedAt = Date.now();
    }
    nap(25);
  }
  const stalledMs = Date.now() - start;

  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on('data', c => out.push(c));
  child.stderr.on('data', c => err.push(c));
  const code = await new Promise<number | null>(resolve => child.on('close', c => resolve(c)));
  return {
    code,
    stdout: Buffer.concat(out).toString('utf8'),
    stderr: Buffer.concat(err).toString('utf8'),
    stallEnd,
    stalledMs,
  };
}

/** The listing must be complete: one indented line per counted file, and the closing lines. */
function expectCompleteListing(stdout: string, countLine: RegExp, finalLine: string) {
  const declared = Number(stdout.match(countLine)?.[1]);
  // Count only the listing: indented lines between the count line and "Total:".
  const listing = stdout.slice(stdout.search(countLine)).split('\nTotal:')[0];
  const listed = listing.split('\n').filter(l => /^ {2}\S/.test(l)).length;
  const summary = JSON.stringify({ bytes: Buffer.byteLength(stdout), declared, listed, tail: stdout.slice(-120) });
  expect(declared, summary).toBeGreaterThan(100);
  expect(listed, summary).toBe(declared);
  expect(stdout, summary).toContain(`\nTotal: ${declared} files\n`);
  expect(stdout, summary).toContain(finalLine);
}

describe.skipIf(!HAS_PUBLISH_EXCLUDE)('publish-direct-to-remote.cjs output survives a slow reader', () => { // SKIP_OK: environment-gated: requires .publish-exclude file

  // Linux only: Windows pipes are synchronous for stdout, so the child blocks
  // instead of queueing and the stall can never end on 'staging-removed'.
  it.skipIf(process.platform !== 'linux')('--verify-only delivers every listed file when stdout is not read until the child is done', async () => { // SKIP_OK: platform-gated: asynchronous piped stdout is the POSIX behavior under test
    const tmp = childTmpDir('stalled-verify');
    const r = await runWithStalledReader(['--verify-only'], tmp);

    expect(r.stallEnd, `stall ended by ${r.stallEnd} after ${r.stalledMs} ms; stderr: ${r.stderr}`).not.toBe('limit');
    expect(r.code, r.stderr).toBe(0);
    expectCompleteListing(r.stdout, /Files that would be published: (\d+)/, '✅ Verification passed — safe to publish.');
    expect(stagingDirs(tmp)).toEqual([]);
  }, 90_000);

  it('--verify-only removes its staging directory', async () => {
    const tmp = childTmpDir('cleanup-verify');
    const fixture = childTmpDir('cleanup-source');
    const fixtureScript = path.join(fixture, 'scripts', 'build', path.basename(CJS_PATH));
    fs.mkdirSync(path.dirname(fixtureScript), { recursive: true });
    fs.copyFileSync(CJS_PATH, fixtureScript);
    for (const filename of ['.publish-exclude', 'package.json']) {
      fs.copyFileSync(path.join(REPO_ROOT, filename), path.join(fixture, filename));
    }
    const { stdout } = await execFileAsync(process.execPath, [fixtureScript, '--verify-only', '--quiet'], {
      cwd: fixture,
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
      timeout: 30_000,
      env: childEnv(tmp),
    });

    expect(stdout).toContain('Files that would be published: 2');
    expect(stdout).toContain('✅ Verification passed — safe to publish.');
    expect(stagingDirs(tmp)).toEqual([]);
  }, 90_000);
});
