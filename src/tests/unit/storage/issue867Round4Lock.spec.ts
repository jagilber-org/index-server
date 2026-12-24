/**
 * #867 storage round 4: the preparation lock checks that it still owns its path.
 *
 * On Linux and macOS an open file can be deleted; POSIX locks belong to the
 * inode, so a second process could create a new lock file at the same path
 * and also get the lock (review round 3: SUSPECTED, Windows-only machine).
 * The lock records the identity (device, inode) of the file it locked, and
 * the holder checks it before each step that changes the catalog.
 *
 * What runs where:
 *  - the identity rows and the "replaced lock file stops the preparation" row
 *    run everywhere (a wrong identity stands in for a replaced file);
 *  - "a deleted lock file is seen as lost, and a second lock on the new file
 *    is possible" runs only on Linux and macOS: ONLY CI ON LINUX PROVES IT;
 *  - "Windows refuses to delete a held lock file" runs only on Windows.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { invalidate, _resetIndexContextProcessLatches } from '../../../services/indexContext';
import { PreparationLock } from '../../../services/storage/preparationLock';
import { preUpgradeInputs, preparationLockPath, readPreparedMarker } from '../../../services/storage/preUpgradeSnapshot';
import { runPreparationSteps } from '../../../services/storage/catalogPreparationSteps';

const isWindows = process.platform === 'win32';
const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BACKUPS_DIR'] as const;
let saved: Record<string, string | undefined> = {};
let root: string, dir: string;

function legacy(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r4lock-'));
  dir = path.join(root, 'instructions');
  fs.mkdirSync(dir);
  Object.assign(process.env, { INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_MUTATION: '1', INDEX_SERVER_BACKUPS_DIR: path.join(root, 'backups') });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a file briefly */ }
});

describe('the lock knows which file it locked', () => {
  it('its identity is the file at the path, and it is still held until released', () => {
    const file = path.join(root, 'x.lock');
    const l = PreparationLock.tryAcquire(file)!;
    const st = fs.statSync(file, { bigint: true });
    expect(l.identity).toEqual({ dev: String(st.dev), ino: String(st.ino) });
    expect(l.stillHeld()).toBe(true);
    expect(PreparationLock.pathStillIs(file, l.identity)).toBe(true);
    l.release();
    expect(l.stillHeld()).toBe(false);
  });

  it('a lock file replaced under the holder stops the preparation before it changes the catalog', () => {
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(legacy('a')));
    const i = preUpgradeInputs();
    const l = PreparationLock.tryAcquire(preparationLockPath(i))!;
    try {
      const stale = { dev: l.identity.dev, ino: `${l.identity.ino}9` }; // the identity of a file that is no longer at the path
      let err: unknown;
      try { runPreparationSteps({ ...i, lockIdentity: stale }, () => undefined, () => undefined); } catch (e) { err = e; }
      expect((err as { code?: string })?.code, 'the preparation went on without its lock').toBe('lock_lost');
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')).schemaVersion, 'a record was rewritten').toBe('9');
      expect(readPreparedMarker(i)).toBeNull();
      runPreparationSteps({ ...i, lockIdentity: l.identity }, () => undefined, () => undefined);
      expect(readPreparedMarker(i)).not.toBeNull();
    } finally { l.release(); }
  });
});

describe('Linux and macOS: a deleted lock file (ONLY CI ON LINUX PROVES THIS)', () => {
  it.skipIf(isWindows)('is seen as lost by the holder, though a second lock on the new file succeeds', () => { // SKIP_OK: POSIX-only file semantics; Windows refuses the delete (row below)
    const file = path.join(root, 'y.lock');
    const first = PreparationLock.tryAcquire(file)!;
    fs.rmSync(file);
    expect(first.stillHeld(), 'the holder did not notice its lock file was deleted').toBe(false);
    const second = PreparationLock.tryAcquire(file);
    expect(second, 'the hazard this guards against: a second lock on a new file at the same path').not.toBeNull();
    expect(first.stillHeld()).toBe(false);
    second?.release();
    first.release();
  });
});

describe('Windows: a held lock file cannot be deleted', () => {
  it.skipIf(!isWindows)('rm fails while the lock is held', () => { // SKIP_OK: Windows-only file semantics; the POSIX row is above
    const file = path.join(root, 'z.lock');
    const l = PreparationLock.tryAcquire(file)!;
    try {
      expect(() => fs.rmSync(file)).toThrow();
      expect(l.stillHeld()).toBe(true);
    } finally { l.release(); }
  });
});
