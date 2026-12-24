/**
 * #867 storage round 3: catalog preparation under an OS-released lock, and the
 * gate that keeps every read and write behind it.
 *
 * The rules under test (catalogPreparation.ts):
 *  1. no write before the preparation is complete; a retryable refusal instead;
 *  2. reads wait a moment, then get "still preparing, N of M", never a part;
 *  3. no change to an older catalog before its snapshot (or its recorded failure);
 *  4. a failed step is not marked done and runs again;
 *  6. a holder that dies frees the lock at once; nothing it leaves blocks the next start.
 * Rule 5 (the event loop stays free) and the multi-process cases run against
 * real servers in issue867PreparationHarness.processes.spec.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { ensureLoaded, invalidate, _resetIndexContextProcessLatches } from '../../../services/indexContext';
import { getStoreForWrite } from '../../../services/storage/storeHandles';
import {
  armCatalogPreparation, startCatalogPreparation, waitForCatalogReady, catalogReadiness, isCatalogReady, describeReadiness,
  CatalogPreparingError, _resetCatalogPreparationForTests,
} from '../../../services/storage/catalogPreparation';
import { isCatalogPrepared, runPreparationSteps } from '../../../services/storage/catalogPreparationSteps';
import { PreparationLock } from '../../../services/storage/preparationLock';
import { preUpgradeInputs, preparationLockPath, preparationProgressPath, readPreUpgradeMarker, readPreparedMarker, preparedMarkerPath, PRE_UPGRADE_PREFIX, type PreUpgradeInputs } from '../../../services/storage/preUpgradeSnapshot';
import { registerHandler, getHandler } from '../../../server/registry';
import { jsonDriftAgainst } from '../../../services/storage/jsonImportOnce';
import { CANONICAL_SEED_IDS } from '../../../config/catalogEvidence';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BACKUPS_DIR'] as const;
let saved: Record<string, string | undefined> = {};
let root: string, dir: string, dbPath: string, backups: string;

function legacy(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}
function writeLegacy(ids: string[]): void { for (const id of ids) fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(legacy(id), null, 2)); }
function configure(backend: 'json' | 'sqlite'): PreUpgradeInputs {
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: backend, INDEX_SERVER_SQLITE_PATH: dbPath,
    INDEX_SERVER_SQLITE_MIGRATE_ON_START: '1', INDEX_SERVER_MUTATION: '1', INDEX_SERVER_BACKUPS_DIR: backups,
  });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();
  return preUpgradeInputs();
}
const snapshotDirs = (): string[] => fs.existsSync(backups) ? fs.readdirSync(backups).filter(n => n.startsWith(PRE_UPGRADE_PREFIX) && fs.statSync(path.join(backups, n)).isDirectory() && !n.endsWith('.partial')) : [];

/** A child process that takes the lock, says so, and holds it until killed. */
function holdLockInChild(file: string): Promise<{ stop: () => Promise<void> }> {
  const script = `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(file)}, { timeout: 0 }); db.exec('BEGIN IMMEDIATE'); process.stdout.write('held\\n'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  return new Promise((resolve, reject) => {
    child.stdout!.on('data', d => { if (String(d).includes('held')) resolve({ stop: () => new Promise<void>(r => { child.once('exit', () => r()); child.kill('SIGKILL'); }) }); });
    child.once('exit', code => reject(new Error(`lock holder exited early (${code})`)));
  });
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r3-'));
  dir = path.join(root, 'instructions');
  fs.mkdirSync(dir);
  dbPath = path.join(root, 'data', 'index.db');
  backups = path.join(root, 'backups');
  _resetCatalogPreparationForTests();
});
afterEach(() => {
  _resetCatalogPreparationForTests();
  _resetIndexContextProcessLatches();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  invalidate();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a file briefly */ }
});

describe('rule 6: the preparation lock is released by the operating system', () => {
  it('another process holding it makes tryAcquire return null; killing that process frees it at once', async () => {
    const file = path.join(backups, 'prepare-test.lock');
    fs.mkdirSync(backups, { recursive: true });
    const holder = await holdLockInChild(file);
    try {
      expect(PreparationLock.tryAcquire(file), 'a lock held by a live process was taken').toBeNull();
      expect(PreparationLock.isHeldElsewhere(file)).toBe(true);
    } finally { await holder.stop(); }
    const t0 = Date.now();
    const l = PreparationLock.tryAcquire(file);
    expect(l, 'the lock of a killed process was not released').not.toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_000);
    l!.release();
    expect(fs.statSync(file).size, 'the lock file holds no data').toBe(0);
  }, 20_000);

  it('a lock path that cannot be created is an error, never "held by another process" (review L1)', () => {
    fs.writeFileSync(path.join(root, 'afile'), 'x');
    expect(() => PreparationLock.tryAcquire(path.join(root, 'afile', 'prepare-x.lock'))).toThrow();
  });
});

describe('rule 1 and 2: the gate (review L6: ensureLoaded must not run before the preparation)', () => {
  it('armed and not yet prepared: reads and writes are refused with a retryable error', () => {
    configure('json');
    writeLegacy(['a']);
    armCatalogPreparation({ seed: () => undefined });
    // Not started; holding the lock elsewhere keeps it from finishing inline.
    const held = PreparationLock.tryAcquire(preparationLockPath(preUpgradeInputs()))!;
    try {
      expect(() => ensureLoaded(), 'a read ran before the preparation').toThrow(CatalogPreparingError);
      expect(() => getStoreForWrite(dir), 'a write was accepted before the preparation').toThrow(CatalogPreparingError);
      const before = fs.readFileSync(path.join(dir, 'a.json'), 'utf8');
      expect(before, 'the loader rewrote a record before the preparation (a write)').toContain('"schemaVersion": "9"');
      expect(catalogReadiness().state).toBe('waiting');
    } finally { held.release(); }
  });

  it('while another process prepares, the answer names it and its progress: "N of M"', () => {
    const i = configure('sqlite');
    fs.mkdirSync(backups, { recursive: true });
    fs.mkdirSync(path.dirname(preparationProgressPath(i)), { recursive: true });
    fs.writeFileSync(preparationProgressPath(i), JSON.stringify({ step: 'importing', done: 1793, total: 20005, pid: 4242 }));
    const held = PreparationLock.tryAcquire(preparationLockPath(i))!;
    armCatalogPreparation({ seed: () => undefined });
    try {
      startCatalogPreparation();
      let err: unknown;
      try { ensureLoaded(); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(CatalogPreparingError);
      expect((err as Error).message).toMatch(/still being prepared/);
      expect((err as Error).message).toMatch(/another index-server process \(pid 4242\)/);
      expect((err as Error).message).toMatch(/importing: 1793 of 20005/);
      expect((err as Error).message).toMatch(/Retry in about/);
    } finally { held.release(); }
  });

  it('when the other process finishes (its lock is released), this one becomes ready by itself', async () => {
    const i = configure('json');
    writeLegacy(['a', 'b']);
    const held = PreparationLock.tryAcquire(preparationLockPath(i))!;
    armCatalogPreparation({ seed: () => undefined });
    startCatalogPreparation();
    expect(await waitForCatalogReady(700)).toBe(false);
    held.release();
    expect(await waitForCatalogReady(5_000), 'the waiting process never took over').toBe(true);
    expect(snapshotDirs(), 'the catalog was upgraded without a snapshot').toHaveLength(1);
    expect(ensureLoaded().byId.has('a')).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')).contentRevision, 'the record upgrade is part of the preparation').toBeDefined();
  });

  it('a tool call waits a moment, then gets a JSON-RPC refusal with code, progress and retryAfterMs', async () => {
    const i = configure('json');
    const held = PreparationLock.tryAcquire(preparationLockPath(i))!;
    armCatalogPreparation({ seed: () => undefined });
    registerHandler('r3_probe_tool', () => 'ran');
    registerHandler('health_check', () => 'healthy');
    try {
      const t0 = Date.now();
      await expect(getHandler('r3_probe_tool')!({})).rejects.toMatchObject({ code: -32010, data: { reason: 'catalog_preparing', retryable: true } });
      const ms = Date.now() - t0;
      expect(ms, 'no short wait before refusing').toBeGreaterThanOrEqual(1_000);
      expect(ms, 'the wait is longer than a client tolerates').toBeLessThan(2_500);
      expect(await getHandler('health_check')!({}), 'health_check must answer during preparation').toMatchObject({});
    } finally { held.release(); }
  });
});

describe('rule 3 and 4: the steps', () => {
  it('JSON: snapshot first, then the record upgrade, then the marker; the next start reads the marker only', () => {
    const i = configure('json');
    writeLegacy(['a', 'b']);
    const steps: string[] = [];
    runPreparationSteps(i, () => steps.push('seed'), p => { if (steps[steps.length - 1] !== p.step) steps.push(p.step); });
    expect(steps).toEqual(['snapshot', 'seeding', 'seed', 'upgrading records']);
    const snap = snapshotDirs();
    expect(snap).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(backups, snap[0], 'a.json'), 'utf8')).schemaVersion, 'the snapshot holds the record as it was').toBe('9');
    expect(readPreparedMarker(i)?.snapshot, 'the prepared mark names the snapshot').toContain(snap[0]);
    expect(isCatalogPrepared(i)).toBe(true);
  });

  it('SQLite: an import that fails is not marked prepared, and the next run finishes it', async () => {
    const i = configure('sqlite');
    writeLegacy(['a', 'b', 'c']);
    const { SqliteStore } = await import('../../../services/storage/sqliteStore.js');
    const real = SqliteStore.prototype.setMeta;
    SqliteStore.prototype.setMeta = function (this: InstanceType<typeof SqliteStore>, key: string, value: string) {
      if (key === 'json_import_failed_files') throw new Error('disk full (injected)');
      return real.call(this, key, value);
    };
    try {
      expect(() => runPreparationSteps(i, () => undefined, () => undefined)).toThrow(/disk full/);
    } finally { SqliteStore.prototype.setMeta = real; }
    expect(isCatalogPrepared(i), 'a failed import was marked prepared').toBe(false);
    expect(readPreparedMarker(i)).toBeNull();
    runPreparationSteps(i, () => undefined, () => undefined);
    expect(isCatalogPrepared(i)).toBe(true);
    expect(ensureLoaded().list.map(e => e.id).filter(x => /^[abc]$/.test(x)).sort()).toEqual(['a', 'b', 'c']);
  });

  it('a backups folder that cannot be written: no snapshot, so no upgrade (round 4, R3-3); with the setting, the upgrade goes on', () => {
    const i = configure('json');
    writeLegacy(['a']);
    const blocked: PreUpgradeInputs = { ...i, backupsDir: path.join(root, 'afile', 'backups') };
    fs.writeFileSync(path.join(root, 'afile'), 'not a folder');
    expect(() => runPreparationSteps(blocked, () => undefined, () => undefined)).toThrow(/backups folder/);
    expect(isCatalogPrepared(blocked), 'an older catalog was prepared without a snapshot').toBe(false);
    runPreparationSteps({ ...blocked, upgradeWithoutSnapshot: true }, () => undefined, () => undefined);
    expect(isCatalogPrepared(blocked)).toBe(true);
    expect(readPreparedMarker(blocked)).toMatchObject({ snapshot: null, snapshotError: expect.stringMatching(/backups folder/) });
  });

  it('the lock, progress and prepared mark of a JSON catalog are dot files no loader or import reads', () => {
    const i = configure('json');
    for (const f of [preparationLockPath(i), preparationProgressPath(i), preparedMarkerPath(i)]) {
      expect(path.dirname(f)).toBe(path.resolve(dir));
      expect(path.basename(f)).toMatch(/^\.index-server-/);
      expect(f.endsWith('.json'), f).toBe(false);
    }
  });

  it('a snapshot alone that cannot be made (the folder can be written): no upgrade and no partial left; with the setting, the upgrade goes on', () => {
    const i = configure('json');
    writeLegacy(['a']);
    const realCopy = fs.copyFileSync;
    fs.copyFileSync = (() => { throw Object.assign(new Error('ENOSPC: no space left on device (injected)'), { code: 'ENOSPC' }); }) as typeof fs.copyFileSync;
    try {
      expect(() => runPreparationSteps(i, () => undefined, () => undefined)).toThrow(/ENOSPC/);
      expect(fs.readdirSync(backups).filter(n => n.endsWith('.partial')), 'a partial copy was left').toEqual([]);
      expect(readPreparedMarker(i)).toBeNull();
      runPreparationSteps({ ...i, upgradeWithoutSnapshot: true }, () => undefined, () => undefined);
    } finally { fs.copyFileSync = realCopy; }
    expect(snapshotDirs()).toEqual([]);
    expect(readPreUpgradeMarker(i)).toMatchObject({ snapshot: null, error: expect.stringMatching(/ENOSPC/) });
    expect(readPreparedMarker(i)).toMatchObject({ snapshot: null, snapshotError: expect.stringMatching(/ENOSPC/) });
  });

  it('the catalog-folder marker (.index-server-catalog) is never copied into a snapshot a 1.42.4 restore would read', () => {
    const i = configure('json');
    writeLegacy(['a']);
    fs.writeFileSync(path.join(dir, '.index-server-catalog'), JSON.stringify({ db: 'somewhere' }));
    runPreparationSteps(i, () => undefined, () => undefined);
    const snap = snapshotDirs();
    expect(snap).toHaveLength(1);
    expect(fs.readdirSync(path.join(backups, snap[0])).filter(n => n.startsWith('.index-server'))).toEqual([]);
  });

  it('N13: the drift report leaves the canonical seed ids out', async () => {
    const i = configure('sqlite');
    writeLegacy(['a']);
    runPreparationSteps(i, () => undefined, () => undefined);
    for (const id of CANONICAL_SEED_IDS) fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ ...legacy(id), body: 'a newer canonical body' }, null, 2));
    const { SqliteStore } = await import('../../../services/storage/sqliteStore.js');
    const store = new SqliteStore(dbPath);
    try {
      const drift = jsonDriftAgainst(store, dir);
      expect([...drift.missing, ...drift.differing].filter(x => CANONICAL_SEED_IDS.includes(x))).toEqual([]);
    } finally { store.close(); }
  });

  it('describeReadiness of a failure says writes are refused and when it is retried', () => {
    expect(describeReadiness({ state: 'failed', error: 'disk full', since: '', attempts: 1 })).toMatch(/failed \(disk full\).*writes are refused.*retried/);
  });

  it('outside the server nothing is armed: access is never gated', () => {
    configure('json');
    expect(isCatalogReady()).toBe(true);
  });
});
