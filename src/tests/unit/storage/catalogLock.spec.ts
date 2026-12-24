/**
 * #682 / #793 T1: the JSON catalog's per-id CAS lock.
 *
 *  - Location: <catalog>/.revisions/_locks/<id>.lock. Nothing is left at the
 *    catalog's top level, which is git-tracked and counted by the dashboard.
 *  - Lifecycle operations (archive, restore, updateArchived, purge, remove)
 *    take the same lock as writes (#793 Trinity B1), so an archive cannot race
 *    a CAS patch.
 *  - Stale rule (T1, as amended by Morpheus on dsp-27): a dead local holder is
 *    broken at once; a holder on another host, or an unreadable lock, after
 *    30 s; anything after the 10 min ceiling. A slow live local writer keeps
 *    its lock until the ceiling.
 *
 * Holders are real processes: a dead pid comes from a process that has
 * exited, a live one from a child that sleeps.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { _lockSeamForTests as seam } from '../../../services/fileLock';
import type { InstructionEntry } from '../../../models/instruction';

const dirs: string[] = [];
const kids: ChildProcess[] = [];
afterEach(() => {
  for (const k of kids.splice(0)) { try { k.kill(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});

function catalog(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'catlock-')); dirs.push(d); return d; }
const lockPath = (dir: string, id: string): string => path.join(dir, '.revisions', '_locks', `${id}.lock`);

function entry(id: string, body = `body of ${id}`): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now } as InstructionEntry;
}

function deadPid(): number { return spawnSync(process.execPath, ['-e', '']).pid as number; }
function livePid(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  kids.push(child);
  return child.pid as number;
}

/** Plant a lock held by `pid` on this host, last touched `ageMs` ago. */
function plantLock(dir: string, id: string, pid: number, ageMs: number, host = os.hostname()): void {
  const p = lockPath(dir, id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${pid}:0 ${host} ${new Date(Date.now() - ageMs).toISOString()}`);
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(p, t, t);
}

describe('#682 JSON catalog lock (#793 T1)', () => {
  it('writes lock under .revisions/_locks and leave nothing at the catalog top level', () => {
    const dir = catalog();
    new JsonFileStore(dir).write(entry('a'));
    expect(fs.existsSync(path.join(dir, '.revisions', '_locks')), 'the lock directory was not used').toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(['.revisions', 'a.json']);
    expect(fs.readdirSync(path.join(dir, '.revisions', '_locks')), 'the lock was not released').toEqual([]);
  });

  it('a live holder blocks a write (it fails loudly and writes nothing)', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', livePid(), 0);
    expect(() => store.write(entry('a', 'blocked'))).toThrow(/is locked/);
    expect(new JsonFileStore(dir).get('a')?.body).toBe('body of a');
  });

  it.each([
    ['archive', (s: JsonFileStore) => s.archive('a', { archiveReason: 'manual', archiveSource: 'archive' })],
    ['remove', (s: JsonFileStore) => s.remove('a')],
  ])('%s takes the same per-id lock as writes', (_name, op) => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', livePid(), 0);
    expect(() => op(store)).toThrow(/is locked/);
    expect(fs.existsSync(path.join(dir, 'a.json')), 'the lifecycle operation ran without the lock').toBe(true);
  });

  it('a dead LOCAL holder is broken at once, however young the lock (T1 as amended)', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', deadPid(), 1_000);
    expect(store.write(entry('a', 'after break')).contentRevision).toBe(2);
  });

  it('a holder on another host younger than 30 s is NOT broken', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', deadPid(), 1_000, 'some-other-host');
    expect(() => store.write(entry('a', 'too soon'))).toThrow(/is locked/);
  });

  it('an unreadable lock is judged by age alone: kept under 30 s, broken past it', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    const p = lockPath(dir, 'a');
    fs.writeFileSync(p, 'garbage');
    expect(() => store.write(entry('a', 'too soon'))).toThrow(/is locked/);
    const old = new Date(Date.now() - 31_000);
    fs.utimesSync(p, old, old);
    expect(store.write(entry('a', 'after break')).contentRevision).toBe(2);
  });

  it('an EMPTY lock file refuses writes until it is 30 s old, and the next write succeeds (§14 S1)', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    const p = lockPath(dir, 'a');
    fs.writeFileSync(p, '');
    expect(() => store.write(entry('a', 'too soon'))).toThrow(/gave up after 3000 ms/);
    const old = new Date(Date.now() - 31_000);
    fs.utimesSync(p, old, old);
    expect(store.write(entry('a', 'after break')).contentRevision).toBe(2);
  });

  it('an abandoned claim plus a dead local holder is broken within 30 s, not 10 min (§14 S1, Trinity R3)', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', deadPid(), 1_000);
    const p = lockPath(dir, 'a');
    const claim = `${p}.claim-${seam.readLockInstance(p)!.id}`;    // the name a crashed waiter left
    fs.writeFileSync(claim, '');
    const old = new Date(Date.now() - 31_000);
    fs.utimesSync(claim, old, old);
    expect(store.write(entry('a', 'after break')).contentRevision).toBe(2);
    expect(fs.existsSync(claim), 'the abandoned claim was not cleared').toBe(false);
  });

  it('control: a FRESH claim on that lock blocks the break (so the 30 s row is not vacuous)', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', deadPid(), 1_000);
    const p = lockPath(dir, 'a');
    fs.writeFileSync(`${p}.claim-${seam.readLockInstance(p)!.id}`, '');
    expect(() => store.write(entry('a', 'blocked'))).toThrow(/is locked/);
  });

  it('a dead holder older than 30 s is broken and the write goes through', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', deadPid(), 31_000);
    expect(store.write(entry('a', 'after break')).contentRevision).toBe(2);
  });

  it('a holder on another host older than 30 s is broken', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', livePid(), 31_000, 'some-other-host');
    expect(store.write(entry('a', 'after break')).contentRevision).toBe(2);
  });

  it('a LIVE local holder older than 30 s keeps its lock (a slow writer is not robbed)', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', livePid(), 31_000);
    expect(() => store.write(entry('a', 'robbery'))).toThrow(/is locked/);
  });

  it('a live holder past the 10 min ceiling is broken (Windows pid reuse)', () => {
    const dir = catalog();
    const store = new JsonFileStore(dir); store.write(entry('a'));
    plantLock(dir, 'a', livePid(), 11 * 60_000);
    expect(store.write(entry('a', 'after ceiling')).contentRevision).toBe(2);
  });
});
