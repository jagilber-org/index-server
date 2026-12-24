/**
 * Size-based log rotation shared by the server log and the audit log (#689).
 *
 * Measured before this module: a live state dir held a 394 MB mcp-server.log
 * and a 128 MB audit log, with no rotation; GET /api/logs reads the whole
 * server log into memory.
 *
 * Scheme: when `file` reaches `maxBytes`, `file.(maxFiles)` is deleted, each
 * `file.N` moves to `file.(N+1)`, and `file` moves to `file.1`. Writers then
 * reopen `file`.
 *
 * Several server processes share one state dir and append to the same logs,
 * so the rename chain runs under an exclusive lock file (`file.rotate.lock`,
 * created with O_EXCL). A process that finds a fresh lock skips this round;
 * a lock older than {@link STALE_LOCK_MS} (a crashed rotator) is reclaimed.
 * After taking the lock the size is re-read, so two processes that both saw
 * an oversized file rotate it once, not twice.
 *
 * This module does no logging of its own: it is called from inside the logger.
 */
import fs from 'fs';

/** Rotation policy. `maxBytes <= 0` disables rotation. */
export interface LogRotationPolicy {
  /** Rotate once the active file reaches this many bytes. */
  maxBytes: number;
  /** Number of rotated files kept (`file.1` .. `file.N`); clamped to >= 1. */
  maxFiles: number;
}

/** A lock older than this belongs to a rotator that died mid-rotation. */
export const STALE_LOCK_MS = 60_000;

/**
 * Path of the Nth rotated file.
 * @param file - Active log path
 * @param n - Generation, 1 = newest
 * @returns `${file}.${n}`
 */
export function rotatedLogPath(file: string, n: number): string {
  return `${file}.${n}`;
}

/**
 * Inode of `file` as a bigint, or undefined when it does not exist.
 * NTFS file ids exceed 2^53, so the `number` form rounds: two different files
 * can report the same inode (22 collisions measured among 2,000 files in one
 * directory). Compare inodes only in this form.
 */
export function inodeOfPath(file: string): bigint | undefined {
  try { return fs.statSync(file, { bigint: true }).ino; } catch { return undefined; }
}

function sizeOf(file: string): number {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function tryLock(lock: string): boolean {
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return false;
  }
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs < STALE_LOCK_MS) return false;
    fs.rmSync(lock, { force: true });
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    // Lost the race to another reclaimer, or the lock vanished: skip this round.
    return false;
  }
}

/**
 * What a buffered writer knows that `stat` may not yet show: the size it has
 * written (some still in its stream buffer) and the inode it has open.
 */
export interface ObservedLogFile {
  /** Bytes in the file as the writer accounts them, including unflushed writes. */
  size: number;
  /** Inode of the writer's open file (from {@link inodeOfPath} or a `bigint` fstat); rotation is skipped if `file` is a different file. */
  ino?: bigint;
}

/**
 * Rotate `file` when it has reached the policy size.
 *
 * @param file - Active log path
 * @param policy - Size threshold and retention count
 * @param observed - Optional writer-side size and inode (see {@link ObservedLogFile})
 * @returns true when this call rotated the file
 * @throws never; filesystem errors skip the rotation (the caller keeps writing)
 */
export function rotateLogIfOversized(file: string, policy: LogRotationPolicy, observed?: ObservedLogFile): boolean {
  if (!(policy.maxBytes > 0)) return false;
  const reached = () => Math.max(sizeOf(file), observed?.size ?? 0) >= policy.maxBytes;
  if (!reached()) return false;
  const lock = `${file}.rotate.lock`;
  if (!tryLock(lock)) return false;
  try {
    // Re-check under the lock: another process may have rotated meanwhile.
    if (observed?.ino !== undefined && inodeOfPath(file) !== observed.ino) return false;
    if (!reached()) return false;
    const keep = Math.max(1, Math.floor(policy.maxFiles));
    fs.rmSync(rotatedLogPath(file, keep), { force: true });
    for (let n = keep - 1; n >= 1; n--) {
      const from = rotatedLogPath(file, n);
      if (fs.existsSync(from)) fs.renameSync(from, rotatedLogPath(file, n + 1));
    }
    fs.renameSync(file, rotatedLogPath(file, 1));
    return true;
  } catch (err) {
    // Not routed through the logger: this runs inside it. The writer keeps
    // appending to the unrotated file and retries at its next check.
    process.stderr.write(`[logRotation] rotating ${file} failed: ${(err as NodeJS.ErrnoException).code ?? String(err)}\n`);
    return false;
  } finally {
    try { fs.rmSync(lock, { force: true }); } catch { /* best effort; a stale lock is reclaimed later */ }
  }
}

/**
 * Throttle for size checks: a writer calls {@link RotationThrottle.due} with
 * the bytes it just wrote and only stats the file once per interval.
 * Overshoot is bounded by one interval per writing process.
 */
export class RotationThrottle {
  private pending = 0;

  /**
   * @param bytes - Bytes just written by this process
   * @param maxBytes - Current policy limit (the interval is a sixteenth of it, at most 64 KiB)
   * @returns true when the caller should check the file size now
   */
  due(bytes: number, maxBytes: number): boolean {
    if (!(maxBytes > 0)) return false;
    this.pending += bytes;
    const interval = Math.max(1, Math.min(64 * 1024, Math.floor(maxBytes / 16)));
    if (this.pending < interval) return false;
    this.pending = 0;
    return true;
  }
}
