/**
 * #723 follow-up (Trinity's #728 review): forced interleavings of the
 * stale-lock break, deterministic on every run.
 *
 * _setLockTestHooks installs callbacks at three points of a break
 * (afterStaleRead, afterClaim, beforeUnlink). Each row runs the second
 * waiter synchronously inside one of them, so the order is forced, not
 * sampled. The 8-process rows in issue723MessagingLock.spec.ts measure the
 * same properties under real concurrency.
 *
 *  1. A reads stale X; B breaks X and takes Y; A resumes and deletes nothing.
 *  2. Same-id claim race: B holds the claim for X; A's claim gets EEXIST and
 *     A deletes nothing.
 *  3. A lock replaced between the re-read and the unlink: a STATED residual,
 *     pinned here so a change to it is noticed.
 *  4. An aged claim (> 30 s) left by a waiter that died mid-break is cleared.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { withMessagesLock, _lockSeamForTests as seam, _setLockTestHooks } from '../../../services/messaging/messagingPersistence';

const LOCK = '.messages.lock';
const dirs: string[] = [];
afterEach(() => {
  _setLockTestHooks();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function freshDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mlock-hooks-'));
  dirs.push(d);
  return d;
}

/** A lock left by a dead process 60 s ago: stale on sight. */
function plantStale(dir: string): string {
  const p = path.join(dir, LOCK);
  const dead = spawnSync(process.execPath, ['-e', '']).pid as number;
  fs.writeFileSync(p, `${dead} ${os.hostname()} ${new Date(Date.now() - 60_000).toISOString()}`);
  const t = (Date.now() - 60_000) / 1000;
  fs.utimesSync(p, t, t);
  return p;
}

/** Take the lock path as a live holder from another process would: O_EXCL, then `<pid>:<tid> <host> <iso>`. */
function createLiveForeignLock(p: string): number {
  const fd = fs.openSync(p, 'wx');
  fs.writeSync(fd, `${process.ppid}:0 ${os.hostname()} ${new Date().toISOString()}`); // the vitest parent: alive, not us
  fs.closeSync(fd);
  return fs.statSync(p).ino;
}

const claims = (dir: string) => fs.readdirSync(dir).filter(f => f.includes('.claim-'));

describe('#723 forced interleavings of the stale-lock break', { timeout: 15_000 }, () => {
  it('1. A reads stale X, B breaks X and takes Y, A resumes: A deletes nothing and Y keeps its inode', () => {
    const dir = freshDir();
    const p = plantStale(dir);
    let yIno = -1;
    let paused = false;
    _setLockTestHooks({
      afterStaleRead: lp => {
        if (paused) return;
        paused = true;
        // B, while A sits between its stale read of X and its break of X.
        expect(seam.breakStaleLock(lp, seam.readLockInstance(lp)!), 'precondition: B broke X').toBe(true);
        yIno = createLiveForeignLock(lp);
      },
    });

    let err: Error | undefined;
    try { withMessagesLock(dir, () => {}); } catch (e) { err = e as Error; }

    expect(paused, 'precondition: the hook fired').toBe(true);
    expect(fs.existsSync(p) && fs.statSync(p).ino, 'A deleted or replaced B\'s live lock Y').toBe(yIno);
    expect(err?.message, 'A got in although B holds Y').toMatch(new RegExp(`locked by process ${process.ppid}`));
    expect(claims(dir)).toEqual([]);
  });

  it('2. same-id claim race: B holds the claim for X, A\'s claim gets EEXIST, A returns false and X is untouched while B is paused', () => {
    const dir = freshDir();
    const p = plantStale(dir);
    const x = seam.readLockInstance(p)!;
    const xIno = fs.statSync(p).ino;
    let aResult: boolean | undefined;
    let xInoAfterA = -1;
    let paused = false;
    _setLockTestHooks({
      afterClaim: lp => {
        if (paused) return;
        paused = true;
        // A, while B holds the claim for X and has not re-read or unlinked yet.
        aResult = seam.breakStaleLock(lp, x);
        xInoAfterA = fs.existsSync(lp) ? fs.statSync(lp).ino : -2;
      },
    });

    const bResult = seam.breakStaleLock(p, x);

    expect(paused, 'precondition: the hook fired').toBe(true);
    expect(aResult, 'A broke X although B held the claim for it').toBe(false);
    expect(xInoAfterA, 'A deleted X while B held the claim').toBe(xIno);
    expect(bResult, 'B, the claim holder, did not break X').toBe(true);
    expect(fs.existsSync(p)).toBe(false);
    expect(claims(dir)).toEqual([]);
  });

  it('3. RESIDUAL (stated, pinned): a lock replaced between the re-read and the unlink is deleted', () => {
    // Reachable only when the stale lock's holder is alive and releases in this
    // window, and a new holder takes the lock before the unlink: a live holder
    // past 30 s, or one on another host (residual 1 in breakStaleLock's doc).
    // Pinned so a change to it is noticed: if it is ever closed, this row flips
    // and the residual list must change with it.
    const dir = freshDir();
    const p = plantStale(dir);
    const x = seam.readLockInstance(p)!;
    let zIno = -1;
    _setLockTestHooks({
      beforeUnlink: lp => {
        fs.unlinkSync(lp); // X's holder releases...
        zIno = createLiveForeignLock(lp); // ...and Z takes the lock
      },
    });

    const broke = seam.breakStaleLock(p, x);

    expect(zIno, 'precondition: Z was created in the window').toBeGreaterThan(0);
    expect({ broke, zStillThere: fs.existsSync(p) }, 'the stated residual changed: update the residual list').toEqual({ broke: true, zStillThere: false });
  });

  it('4. a claim older than 30 s (its waiter died mid-break) is cleared, and the next break succeeds', () => {
    const dir = freshDir();
    const p = plantStale(dir);
    const x = seam.readLockInstance(p)!;
    const claimPath = `${p}.claim-${x.id}`;
    fs.writeFileSync(claimPath, '');
    const t = (Date.now() - 31_000) / 1000;
    fs.utimesSync(claimPath, t, t);

    expect(seam.breakStaleLock(p, x), 'a break went ahead while another claim existed').toBe(false);
    expect(fs.existsSync(claimPath), 'the aged claim was not cleared').toBe(false);
    expect(seam.breakStaleLock(p, x), 'the break after clearing the aged claim did not succeed').toBe(true);
    expect(fs.existsSync(p)).toBe(false);
  });

  it('4 control: a fresh claim is NOT cleared, and blocks the break', () => {
    const dir = freshDir();
    const p = plantStale(dir);
    const x = seam.readLockInstance(p)!;
    const claimPath = `${p}.claim-${x.id}`;
    fs.writeFileSync(claimPath, '');

    expect(seam.breakStaleLock(p, x)).toBe(false);
    expect(fs.existsSync(claimPath), 'a live claim was cleared').toBe(true);
    expect(fs.existsSync(p), 'X was deleted although another waiter holds its claim').toBe(true);
  });
});
