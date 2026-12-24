/**
 * The per-catalog preparation lock (#867 storage round 3).
 *
 * One process at a time prepares a catalog (pre-upgrade snapshot, seeding,
 * the JSON record upgrade or the one-time SQLite import). The lock is a
 * `BEGIN IMMEDIATE` transaction held open on a small SQLite file, so the
 * operating system releases it when the holding process ends, however it
 * ends: a kill, a crash or a power cut leave no claim behind, and a process
 * id reused by another program can never look like a live owner. That
 * replaces the earlier claim files and `pending:` owners with their pid and
 * host checks, wait limits and expiry rules (review B1, S1, N1, N2, L4).
 *
 * Measured on Windows (node:sqlite, Node 24): a second process gets
 * SQLITE_BUSY at once while the first holds the transaction, and the lock
 * is free the moment the first process is killed. On Linux and macOS SQLite
 * uses POSIX advisory locks, which the kernel also drops at process exit.
 * Nothing is ever written inside the transaction, so the file stays empty
 * and no journal is created. Like SQLite itself, it relies on the file
 * system's locking: a network share that does not implement it is not
 * supported for concurrent use (docs/configuration.md).
 *
 * Round 4 (review round 3, SUSPECTED, not testable on Windows): on Linux and
 * macOS an open file can be deleted. POSIX locks belong to the inode, so a
 * second process could then create a new file at the same path and also get
 * "the" lock. Nothing in index-server deletes a lock file; the defence is
 * identity, checked by design:
 *  - after taking the lock, the file at the path must be the file that was
 *    there before the lock was taken (device and inode); otherwise it was
 *    replaced in between, and the lock counts as held elsewhere;
 *  - the holder checks again ({@link PreparationLock.stillHeld}, and
 *    {@link PreparationLock.pathStillIs} in the worker) before every step that
 *    changes the catalog and before it marks the catalog prepared, and stops
 *    with a retryable failure if the path no longer leads to its file.
 * What only CI on Linux proves: that a deleted path is seen as lost (the
 * Linux row in issue867Round4Lock.spec.ts). Windows refuses to delete an open
 * lock file (measured), so there the check never trips.
 */
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

/** Which file a path leads to: device and inode (bigint: NTFS file ids exceed 2^53). */
export interface LockIdentity { dev: string; ino: string }

function identityOf(file: string): LockIdentity | null {
  try { const st = fs.statSync(file, { bigint: true }); return { dev: String(st.dev), ino: String(st.ino) }; } catch { return null; }
}
const same = (a: LockIdentity | null, b: LockIdentity | null): boolean => !!a && !!b && a.dev === b.dev && a.ino === b.ino;

export class PreparationLock {
  private constructor(private db: DatabaseSync | null, readonly file: string, readonly identity: LockIdentity) {}

  /**
   * Take the lock without waiting.
   * @returns The held lock, or null when another process (or another
   *   connection in this one) holds it.
   * @throws When the lock file cannot be created or opened (for example the
   *   folder is a file or not writable): that is not "held by another process".
   */
  static tryAcquire(file: string): PreparationLock | null {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = identityOf(file);
    const db = new DatabaseSync(file, { timeout: 0 } as Record<string, unknown>);
    try {
      db.exec('BEGIN IMMEDIATE');
      const after = identityOf(file);
      if (!after || (before && !same(before, after))) {
        // The path was replaced while the lock was taken: this connection may hold a file nobody else sees.
        try { db.exec('ROLLBACK'); } catch { /* nothing to undo */ }
        db.close();
        return null;
      }
      return new PreparationLock(db, file, after);
    } catch (err) {
      try { db.close(); } catch { /* closing a connection that holds nothing */ }
      if (isBusy(err)) return null;
      throw err;
    }
  }

  /** Whether another process holds the lock right now (takes and drops it when free). */
  static isHeldElsewhere(file: string): boolean {
    if (!fs.existsSync(file)) return false;
    const l = PreparationLock.tryAcquire(file);
    if (!l) return true;
    l.release();
    return false;
  }

  /** Drop the lock. Safe to call more than once. */
  release(): void {
    const db = this.db;
    this.db = null;
    if (!db) return;
    try { db.exec('ROLLBACK'); } catch { /* the transaction is gone with the connection anyway */ }
    db.close();
  }

  get held(): boolean { return this.db !== null; }

  /** Whether this lock is still held AND its path still leads to the locked file (not deleted or replaced). */
  stillHeld(): boolean { return this.db !== null && PreparationLock.pathStillIs(this.file, this.identity); }

  /** Whether `file` still leads to the file with `identity` (for the worker, which holds no connection). */
  static pathStillIs(file: string, identity: LockIdentity): boolean { return same(identityOf(file), identity); }
}

function isBusy(err: unknown): boolean {
  const e = err as { errcode?: number; message?: string };
  return e?.errcode === 5 || e?.errcode === 6 || /database is locked|SQLITE_BUSY/i.test(String(e?.message ?? ''));
}
