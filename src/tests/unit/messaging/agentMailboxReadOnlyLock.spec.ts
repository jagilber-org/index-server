/**
 * #719 merge precondition (#696 × #708): under INDEX_SERVER_MUTATION=0 the two
 * read-shaped writers — `read({ markRead: true })` and `sweepExpired()` — must
 * leave the messaging dir byte-identical AND never take the directory lock.
 *
 * #696 made both no-ops in a read-only runtime; #708 put every mutation behind
 * `.messages.lock`. The guards must run BEFORE the lock: a guard placed after
 * it still writes nothing, so the before/after hash stays clean, but the lock
 * file is created and removed under a read-only runtime. The lock lives for
 * one call, so no snapshot can see it; these rows watch the fs calls on it.
 *
 * The read-only probe is installed by services/mutationGate.ts, exactly as in
 * the server (the registry and the dashboard middleware both import it).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import '../../../services/mutationGate';
import { AgentMailbox } from '../../../services/messaging/agentMailbox';
import { _resetDedupState } from '../../../services/messaging/messagingPersistence';

/** sha256 of every file in the dir, dotfiles included. */
function dirState(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isFile()) out[name] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  }
  return out;
}

/**
 * Every open/link/unlink/rename that touches a `.messages.lock` while `fn` runs.
 * Since #682 the lock is created by hard-linking a fully written temp file into
 * place (fileLock.ts), so a link onto the lock path is a lock create too. It is
 * recorded as 'open', so the rows below read the same either way.
 */
function lockOps(fn: () => void): string[] {
  const ops: string[] = [];
  const isLock = (p: unknown) => String(p).endsWith('.messages.lock');
  const realOpen = fs.openSync;
  const realUnlink = fs.unlinkSync;
  const realRename = fs.renameSync;
  const realLink = fs.linkSync;
  const spies = [
    vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (isLock(p)) ops.push('open');
      return (realOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync),
    vi.spyOn(fs, 'linkSync').mockImplementation(((existing: fs.PathLike, target: fs.PathLike) => {
      if (isLock(target)) ops.push('open');
      return realLink(existing, target);
    }) as typeof fs.linkSync),
    vi.spyOn(fs, 'unlinkSync').mockImplementation(((p: fs.PathLike) => {
      if (isLock(p)) ops.push('unlink');
      return realUnlink(p);
    }) as typeof fs.unlinkSync),
    vi.spyOn(fs, 'renameSync').mockImplementation(((a: fs.PathLike, b: fs.PathLike) => {
      if (isLock(a) || isLock(b)) ops.push('rename');
      return realRename(a, b);
    }) as typeof fs.renameSync),
  ];
  try { fn(); } finally { for (const s of spies) s.mockRestore(); }
  return ops;
}

function setMutation(enabled: boolean): void {
  process.env.INDEX_SERVER_MUTATION = enabled ? '1' : '0';
  reloadRuntimeConfig();
}

describe('#719: MUTATION=0 read-shaped mailbox writers take no lock and change no bytes', () => {
  const previous = process.env.INDEX_SERVER_MUTATION;
  let dir: string;
  let mailbox: AgentMailbox;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-ro-lock-'));
    _resetDedupState();
    setMutation(true);
    mailbox = new AgentMailbox({ dir, maxMessages: 1000, sweepIntervalMs: 0 });
    await mailbox.send({ channel: 'ro', sender: 'seed', recipients: ['*'], body: 'expires', ttlSeconds: 1 });
    await mailbox.send({ channel: 'ro', sender: 'seed', recipients: ['*'], body: 'stays', persistent: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mailbox.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.INDEX_SERVER_MUTATION; else process.env.INDEX_SERVER_MUTATION = previous;
    reloadRuntimeConfig();
  });

  it('read({ markRead: true }) under MUTATION=0: messaging dir byte-identical, no lock file ever', () => {
    setMutation(false);
    const before = dirState(dir);
    let read: unknown[] = [];
    const ops = lockOps(() => { read = mailbox.read({ channel: 'ro', reader: 'probe', markRead: true }); });
    expect(read, 'precondition: the read returned the messages').toHaveLength(2);
    expect(dirState(dir), 'markRead changed the messaging dir under MUTATION=0').toEqual(before);
    expect(ops, 'markRead took the messaging lock under MUTATION=0').toEqual([]);
    expect(fs.existsSync(path.join(dir, '.messages.lock'))).toBe(false);
  });

  it('sweepExpired() under MUTATION=0 with an expired message: byte-identical, no lock file ever', () => {
    setMutation(false);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000); // the 1s-TTL message has expired
    const before = dirState(dir);
    let swept = -1;
    const ops = lockOps(() => { swept = mailbox.sweepExpired(); });
    expect(swept, 'the read-only sweep removed messages').toBe(0);
    expect(dirState(dir), 'the sweep changed the messaging dir under MUTATION=0').toEqual(before);
    expect(ops, 'the sweep took the messaging lock under MUTATION=0').toEqual([]);
    expect(fs.existsSync(path.join(dir, '.messages.lock'))).toBe(false);
  });

  it('control: with MUTATION=1 the same markRead writes and takes the lock (the probe is not vacuous)', () => {
    const before = dirState(dir);
    const ops = lockOps(() => { mailbox.read({ channel: 'ro', reader: 'probe', markRead: true }); });
    expect(dirState(dir)).not.toEqual(before);
    expect(ops).toEqual(['open', 'unlink']);
  });

  it('control: with MUTATION=1 the same sweep removes the expired message and takes the lock', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
    const before = dirState(dir);
    let swept = -1;
    const ops = lockOps(() => { swept = mailbox.sweepExpired(); });
    expect(swept).toBe(1);
    expect(dirState(dir)).not.toEqual(before);
    expect(ops).toEqual(['open', 'unlink']);
  });
});
