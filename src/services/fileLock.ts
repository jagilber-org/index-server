/**
 * Cross-process exclusive file lock (#708, #723), shared by the messaging
 * store, the JSON instruction catalog's compare-and-swap writes (#682) and
 * the SQLite quarantine lock (#729).
 * Moved here unchanged from messagingPersistence.ts so the catalog does not
 * grow a second lock with the stat-then-unlink stale-break race that #723
 * fixed. Behaviour, timings and test hooks are the #723 ones.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { threadId } from 'worker_threads';

/**
 * A lock whose holder cannot be identified (no readable `<pid> <host>` line,
 * or another host) is broken once it is older than this (#723). A lock whose
 * holder is a dead process on this host is broken at once, whatever its age.
 */
const LOCK_STALE_MS = 2_000;
/**
 * A lock held by a live process on this host is only broken past this age: a
 * pid that a dead holder left behind can be reused by an unrelated process.
 */
const LOCK_STALE_LIVE_MS = 30_000;
/**
 * Give up waiting for the lock after this long; the caller's write fails
 * loudly. Longer than LOCK_STALE_MS, so a waiter always outlives a dead holder
 * it cannot identify (#723: it was 5 s against a 10 s stale threshold).
 */
const LOCK_TIMEOUT_MS = 3_000;
/**
 * Staleness rules. 'messaging' is #723's: a dead local holder is broken at
 * once, an unidentified one after LOCK_STALE_MS, a live one after
 * LOCK_STALE_LIVE_MS. 'catalog' is #793 T1 (the JSON instruction catalog's
 * per-id CAS lock, as amended by Morpheus): a dead local holder is broken at
 * once; a lock held from another host, or one that cannot be read, once older
 * than CATALOG_STALE_MS; anything once older than CATALOG_CEILING_MS. A slow
 * live local writer is never robbed before the ceiling, which only covers
 * Windows pid reuse.
 */
export type LockStalePolicy = 'messaging' | 'catalog';
/** Options for withFileLock. */
export interface FileLockOptions {
  /** Which staleness rule applies. Default 'messaging'. */
  policy?: LockStalePolicy;
  /**
   * Called when a 'catalog' lock is broken only because it passed
   * CATALOG_CEILING_MS. The caller logs: this module imports no logger, so the
   * messaging tree stays free of the config chain (#706).
   */
  onCeilingBreak?: () => void;
}
/** What {@link tryWithFileLock} returns: `fn`'s value, or "held" without having run it. */
export type TryLockResult<T> = { acquired: true; value: T } | { acquired: false };
const CATALOG_STALE_MS = 30_000;
const CATALOG_CEILING_MS = 10 * 60_000;
/** open('wx') failures that mean "someone else holds or is releasing the lock". */
const LOCK_BUSY_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

/** Lock files this process currently holds, with nesting depth. */
const heldLocks = new Map<string, number>();

/** Block the thread briefly while another process holds the lock. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** One lock file as found on disk: an identity that changes whenever the file is replaced. */
interface LockInstance { id: string; pid: number | undefined; thread: number | undefined; host: string | undefined; mtimeMs: number }

/** The lock file currently at `lockPath`, or undefined if there is none (or it is being deleted). */
function readLockInstance(lockPath: string): LockInstance | undefined {
  try {
    const st = fs.statSync(lockPath);
    const text = fs.readFileSync(lockPath, 'utf8');
    // `<pid>:<threadId> <host> <iso> <nonce>`. Older formats, still read: `<pid> <host>
    // <iso>` (first #723 cut) and `<pid> <iso>` (before #723).
    const [holderText, second] = text.trim().split(/\s+/);
    const m = /^(\d+)(?::(\d+))?$/.exec(holderText ?? '');
    const pid = m ? Number(m[1]) : undefined;
    const thread = m?.[2] !== undefined ? Number(m[2]) : undefined;
    const host = second && !/^\d{4}-\d\d-\d\dT/.test(second) ? second : undefined;
    const id = crypto.createHash('sha256').update(`${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${text}`).digest('hex').slice(0, 16);
    return { id, pid, thread, host, mtimeMs: st.mtimeMs };
  } catch {
    return undefined;
  }
}

/** False only when `pid` is known not to exist on this host. */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Is the holder of a lock on this host gone? Only called when this module
 * instance does not hold the lock itself (heldLocks is checked first).
 *
 * Our own pid needs the thread id (#728 review). heldLocks is per module
 * instance and worker threads share the pid, so a lock carrying our pid but
 * another thread's id belongs to a live thread: treating it as dead let two
 * threads hold the lock at once (measured: max 2 inside). The same pid AND the
 * same thread is a leftover: a thread runs one thing at a time, so if this
 * instance is not holding the lock, nothing in this thread is. A lock with
 * our pid and no thread id (an older format) cannot be told apart, so it
 * counts as live.
 */
function holderGone(lock: LockInstance): boolean {
  const pid = lock.pid as number;
  if (pid === process.pid) return lock.thread !== undefined && lock.thread === threadId;
  return !processAlive(pid);
}

/** Should a waiter break this lock? Gone local holder: yes. Unknown holder: past LOCK_STALE_MS. Live: past LOCK_STALE_LIVE_MS. */
function isStale(lock: LockInstance, now: number, policy: LockStalePolicy = 'messaging'): boolean {
  const age = now - lock.mtimeMs;
  const local = lock.pid !== undefined && (lock.host === undefined || lock.host === os.hostname());
  if (policy === 'catalog') {
    if (age > CATALOG_CEILING_MS) return true;
    if (lock.pid === undefined || !local) return age > CATALOG_STALE_MS; // unreadable, or another host: age alone
    return holderGone(lock); // a dead local holder cannot be writing: broken at once, as in #723
  }
  if (!local) return age > LOCK_STALE_MS;
  return holderGone(lock) || age > LOCK_STALE_LIVE_MS;
}

/**
 * Remove a stale lock so that exactly one waiter does it (#723).
 *
 * The old check was `stat` then `unlink`: two waiters could both judge the
 * same lock stale, and the second then deleted the FRESH lock the first had
 * just taken, letting a third process in beside it. Now the right to remove
 * one particular lock file is itself an `O_EXCL` file named after that file's
 * identity. Only the waiter that creates it may delete the lock, and only
 * after re-reading it and finding the very same file. A lock file is never
 * replaced in place, so once it is gone that identity can never come back:
 * a waiter that claims the same identity later finds a different file (or
 * none) and deletes nothing. (A lock is created whole: its holder line
 * `<pid>:<threadId> <host> <iso> <nonce>` is written to a temp file that is then
 * hard-linked into place (design_668 §5.2), so its identity never changes.
 * On a filesystem without hard links the holder writes just after the O_EXCL
 * create, so the identity changes once, from empty to written; a waiter that
 * read the empty file sees a different identity and deletes nothing, so that
 * step fails safe.)
 *
 * Residual cases, all outside the single-host design (#708) or needing a
 * second fault:
 *  - A holder that is alive but cannot be identified (another host, or no
 *    readable pid) is breakable after LOCK_STALE_MS. If it releases between a
 *    claimant's re-read and its unlink, the claimant deletes the next lock.
 *    On one host, every holder written by this code is identified.
 *  - A claimant suspended for longer than LOCK_STALE_LIVE_MS can have its
 *    claim cleared, and a second claimant can then work alongside it.
 *  - A crash after the lock is unlinked but before the claim is removed leaves
 *    an orphan claim file. Its identity is never seen again, so it only
 *    clutters the directory.
 *  - "Same pid + same thread = leftover" assumes one copy of this module per
 *    thread. With two copies in one thread (vi.resetModules, or src and dist
 *    both loaded) and copy A's critical section synchronously calling copy B's
 *    writer, B breaks A's live lock. One thread runs one thing at a time, so
 *    this acts as re-entrancy across copies, not two concurrent holders.
 *  - A crash while holding a claim blocks breaking that one lock until the
 *    claim is LOCK_STALE_LIVE_MS old. Writes in that window time out after
 *    LOCK_TIMEOUT_MS and fail loudly; they recover once the claim is cleared.
 */
/**
 * Test hooks (#728 review): no-ops unless a spec installs them. Each fires at
 * one step of a stale-lock break, so a spec can run a second waiter
 * synchronously at exactly that point and force an interleaving.
 * @internal Not part of the public API.
 */
export interface LockTestHooks {
  /** withFileLock read a lock it judged stale, before trying to break it. */
  afterStaleRead?: (lockPath: string) => void;
  /** breakStaleLock created its O_EXCL claim, before re-reading the lock. */
  afterClaim?: (lockPath: string) => void;
  /** breakStaleLock re-read the same lock, just before unlinking it. */
  beforeUnlink?: (lockPath: string) => void;
}
let lockTestHooks: LockTestHooks = {};
/** @internal Install (or, with no argument, clear) the test hooks. */
export function _setLockTestHooks(hooks: LockTestHooks = {}): void {
  lockTestHooks = hooks;
}

function breakStaleLock(lockPath: string, stale: LockInstance): boolean {
  const claimPath = `${lockPath}.claim-${stale.id}`;
  let claim: number;
  try {
    claim = fs.openSync(claimPath, 'wx');
  } catch {
    // Another waiter is breaking this lock. A claim left by a waiter that
    // died mid-break would block every later break of this file; clear it
    // once it is clearly abandoned.
    try { if (Date.now() - fs.statSync(claimPath).mtimeMs > LOCK_STALE_LIVE_MS) fs.unlinkSync(claimPath); } catch { /* gone */ }
    return false;
  }
  try {
    lockTestHooks.afterClaim?.(lockPath);
    if (readLockInstance(lockPath)?.id !== stale.id) return false;
    lockTestHooks.beforeUnlink?.(lockPath);
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false; // released or being released: the caller retries
  } finally {
    try { fs.closeSync(claim); } catch { /* ignore */ }
    try { fs.unlinkSync(claimPath); } catch { /* ignore */ }
  }
}

/**
 * Test seam (#728 review): the two steps of a stale-lock break, so a spec can
 * replay an exact interleaving of two waiters in one process.
 * @internal Not part of the public API.
 */
export const _lockSeamForTests = { readLockInstance, breakStaleLock };

/**
 * Run `fn` while holding the exclusive lock file `lockPath` (#708).
 *
 * The lock is an `O_CREAT|O_EXCL` file that records `<pid>:<threadId> <host>`.
 * It is re-entrant within a process, so a critical section that calls
 * another one on the same lock cannot deadlock itself. A lock left by a
 * process that died is broken as soon as a waiter sees the holder is gone
 * (#723); see isStale and breakStaleLock for how, and why only one waiter
 * can do it.
 *
 * Synchronous on purpose: callers' critical sections are a few small file
 * reads and one rename, and their APIs are synchronous. Waiting therefore blocks
 * the event loop. A live holder keeps the lock for milliseconds, and a dead
 * one is detected on the first retry, so the wait is short; the bound is
 * LOCK_STALE_MS for a holder that cannot be identified, and LOCK_TIMEOUT_MS
 * before the write gives up.
 *
 * @param lockPath - The lock file; its directory must exist.
 * @param fn - The critical section.
 * @param label - Names the protected store in the timeout error.
 * @param opts - Staleness policy and ceiling callback (FileLockOptions).
 * @returns Whatever `fn` returns.
 * @throws When the lock cannot be taken within LOCK_TIMEOUT_MS. The message
 *         names no path (#723: the dashboard tool bridge returns it verbatim).
 */
export function withFileLock<T>(lockPath: string, fn: () => T, label: string, opts: FileLockOptions = {}): T {
  const key = path.resolve(lockPath);
  const depth = heldLocks.get(key) ?? 0;
  if (depth > 0) {
    heldLocks.set(key, depth + 1);
    try { return fn(); } finally { heldLocks.set(key, depth); }
  }
  const token = acquire(lockPath, label, opts, false) as string;
  return runHolding(lockPath, key, token, fn);
}

/**
 * Try-acquire (design_668 §5.2, S4): run `fn` holding `lockPath` only if the
 * lock can be taken without waiting. A stale lock is still broken first, by the
 * same rules as {@link withFileLock}, so a crashed writer never blocks the
 * caller. A live holder, including this process (re-entrancy is refused, not
 * granted: the caller is journal recovery, which must never act on an
 * operation still in flight), returns `{ acquired: false }` at once.
 * @param lockPath - The lock file; its directory must exist.
 * @param fn - The critical section.
 * @param label - Names the protected store in errors.
 * @param opts - Staleness policy and ceiling callback (FileLockOptions).
 * @returns `fn`'s value, or "held".
 */
export function tryWithFileLock<T>(lockPath: string, fn: () => T, label: string, opts: FileLockOptions = {}): TryLockResult<T> {
  const key = path.resolve(lockPath);
  if ((heldLocks.get(key) ?? 0) > 0) return { acquired: false };
  const token = acquire(lockPath, label, opts, true);
  if (!token) return { acquired: false };
  return { acquired: true, value: runHolding(lockPath, key, token, fn) };
}

/**
 * Is `lockPath` held by a live holder right now (#729)? For callers that only
 * keep out of a holder's way and never take the lock themselves. A stale lock,
 * judged by the same rules as {@link withFileLock}, is broken (one claimant, as
 * in #723) and reported as not held, so a crashed holder's lock cannot answer
 * "held" for ever. Advisory: the answer can change as soon as it is returned.
 * @param lockPath - The lock file.
 * @param opts - Staleness policy and ceiling callback (FileLockOptions).
 * @returns true while a holder that is not stale has the lock.
 */
export function isFileLockHeld(lockPath: string, opts: FileLockOptions = {}): boolean {
  if ((heldLocks.get(path.resolve(lockPath)) ?? 0) > 0) return true;
  const policy = opts.policy ?? 'messaging';
  const lock = readLockInstance(lockPath);
  if (!lock) return false;
  if (!isStale(lock, Date.now(), policy)) return true;
  if (breakStaleLock(lockPath, lock) && policy === 'catalog' && Date.now() - lock.mtimeMs > CATALOG_CEILING_MS) opts.onCeilingBreak?.();
  // Another waiter may have broken it first and taken it: only a fresh lock counts.
  const now = readLockInstance(lockPath);
  return now !== undefined && !isStale(now, Date.now(), policy);
}

/**
 * Take the lock: create it, breaking a stale one, waiting out a live one up to
 * LOCK_TIMEOUT_MS (or, with `tryOnly`, returning undefined at the first sign of
 * a live holder).
 * @returns The lock's owner token (its holder line), or undefined (tryOnly, held).
 */
function acquire(lockPath: string, label: string, opts: FileLockOptions, tryOnly: boolean): string | undefined {
  const policy = opts.policy ?? 'messaging';

  const started = Date.now();
  // The trailing nonce makes the line this acquisition's owner token: release
  // compares it, not the inode, which Linux reuses as soon as a file is unlinked.
  const holderLine = `${process.pid}:${threadId} ${os.hostname()} ${new Date().toISOString()} ${crypto.randomBytes(8).toString('hex')}`;
  // Atomic create (design_668 §5.2): the holder line is written to a private
  // temp file and hard-linked into place, so a lock file never exists empty
  // and a crash cannot leave one. link() fails EEXIST while a lock exists, as
  // open('wx') does. A filesystem without hard links falls back to open('wx').
  const tmp = `${lockPath}.tmp-${process.pid}-${threadId}-${crypto.randomBytes(4).toString('hex')}`;
  let linkable = true;
  try { fs.writeFileSync(tmp, holderLine); } catch { linkable = false; }
  try {
    for (;;) {
      let code = '';
      try {
        if (linkable) {
          try {
            fs.linkSync(tmp, lockPath);
          } catch (linkErr) {
            const c = (linkErr as NodeJS.ErrnoException).code ?? '';
            if (!LOCK_BUSY_CODES.has(c)) { linkable = false; continue; } // no hard links here: use open('wx')
            throw linkErr;
          }
        } else {
          const fd = fs.openSync(lockPath, 'wx');
          try { fs.writeSync(fd, holderLine); } catch { /* holder info is advisory */ } finally { fs.closeSync(fd); }
        }
        break;
      } catch (err) {
        code = (err as NodeJS.ErrnoException).code ?? '';
        // EEXIST: held. On Windows a lock file another process is unlinking is
        // "delete pending" and link()/open() fail EPERM/EACCES (EBUSY on some
        // FSes) until the delete completes; that is the same contention.
        if (!LOCK_BUSY_CODES.has(code)) throw err;
      }
      let holder: LockInstance | undefined;
      if (code === 'EEXIST') {
        holder = readLockInstance(lockPath);
        // Retry at once only if this waiter removed the stale lock; otherwise
        // wait like any other contention, so the deadline still applies.
        if (holder && isStale(holder, Date.now(), policy)) {
          lockTestHooks.afterStaleRead?.(lockPath);
          if (breakStaleLock(lockPath, holder)) {
            if (policy === 'catalog' && Date.now() - holder.mtimeMs > CATALOG_CEILING_MS) opts.onCeilingBreak?.();
            continue;
          }
        }
      }
      if (tryOnly) return undefined;
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        const by = holder?.pid !== undefined ? `process ${holder.pid}` : 'another process';
        throw new Error(`${label} is locked by ${by} (${code}); gave up after ${LOCK_TIMEOUT_MS} ms`);
      }
      sleepSync(1 + Math.floor(Math.random() * 6));
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* never created, or already gone */ }
  }
  return holderLine;
}

/** Run `fn` as the holder of the lock this process just created, then release it. */
function runHolding<T>(lockPath: string, key: string, token: string, fn: () => T): T {
  heldLocks.set(key, 1);
  try {
    return fn();
  } finally {
    heldLocks.delete(key);
    // Delete the lock only if it still holds this acquisition's owner token. If a
    // waiter broke it as stale (a holder past the live threshold), the file there
    // now belongs to someone else. Not the inode: Linux reuses an unlinked file's
    // inode at once, so a replacement lock can carry the same one (#795).
    let stillMine = false;
    try { stillMine = fs.readFileSync(lockPath, 'utf8') === token; } catch { /* already gone */ }
    if (stillMine) { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } }
  }
}
