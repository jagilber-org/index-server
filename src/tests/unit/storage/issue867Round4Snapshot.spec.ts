/**
 * #867 storage round 4: the pre-upgrade snapshot.
 *
 *  R3-2 After a rollback to 1.42.4 with RESTORE.txt, the next upgrade took no
 *       snapshot (a "done" mark was final), so a second rollback lost the
 *       work done in between. Now: a snapshot is taken whenever an older
 *       catalog is about to be upgraded and no snapshot of that exact state
 *       exists; earlier snapshots are kept, each with its own RESTORE.txt.
 *  R3-3 When the snapshot could not be written, the catalog was upgraded
 *       anyway and the warning reached only the log. Now: no upgrade without
 *       a snapshot, a retryable refusal that names the folder, the reason and
 *       the two ways forward, unless INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { invalidate, _resetIndexContextProcessLatches } from '../../../services/indexContext';
import {
  PRE_UPGRADE_PREFIX, preUpgradeInputs, readPreparedMarker, takePreUpgradeSnapshot, upgradeBegunPath, type PreUpgradeInputs,
} from '../../../services/storage/preUpgradeSnapshot';
import { isCatalogPrepared, runPreparationSteps } from '../../../services/storage/catalogPreparationSteps';
import {
  armCatalogPreparation, startCatalogPreparation, waitForCatalogReady, catalogReadiness, describeReadiness, _resetCatalogPreparationForTests,
} from '../../../services/storage/catalogPreparation';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import type { InstructionEntry } from '../../../models/instruction';

const ENV_KEYS = ['INDEX_SERVER_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_SQLITE_PATH', 'INDEX_SERVER_SQLITE_MIGRATE_ON_START', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT'] as const;
let saved: Record<string, string | undefined> = {};
let root: string, dir: string, dbPath: string, backups: string;

function legacy(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}
function writeLegacy(ids: string[], into = dir): void { for (const id of ids) fs.writeFileSync(path.join(into, `${id}.json`), JSON.stringify(legacy(id), null, 2)); }
function configure(backend: 'json' | 'sqlite', extra: Record<string, string> = {}): PreUpgradeInputs {
  Object.assign(process.env, {
    INDEX_SERVER_DIR: dir, INDEX_SERVER_STORAGE_BACKEND: backend, INDEX_SERVER_SQLITE_PATH: dbPath,
    INDEX_SERVER_SQLITE_MIGRATE_ON_START: '1', INDEX_SERVER_MUTATION: '1', INDEX_SERVER_BACKUPS_DIR: backups, ...extra,
  });
  reloadRuntimeConfig();
  _resetIndexContextProcessLatches();
  invalidate();
  return preUpgradeInputs();
}
const snapshotDirs = (): string[] => fs.existsSync(backups)
  ? fs.readdirSync(backups).filter(n => n.startsWith(PRE_UPGRADE_PREFIX) && !n.endsWith('.partial') && fs.statSync(path.join(backups, n)).isDirectory()).sort()
  : [];
const schemaOf = (file: string): string => String(JSON.parse(fs.readFileSync(file, 'utf8')).schemaVersion);

/** RESTORE.txt followed literally for a JSON catalog: move the folder aside, copy the snapshot's records back. */
function rollBackJson(snapshot: string): void {
  fs.renameSync(dir, `${dir}.aside-${Date.now()}`);
  fs.mkdirSync(dir);
  for (const f of fs.readdirSync(snapshot)) {
    if (f.endsWith('.json') && f !== 'manifest.json') fs.copyFileSync(path.join(snapshot, f), path.join(dir, f));
  }
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r4-'));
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

describe('R3-2: a snapshot for every older state that is about to be upgraded', () => {
  it('JSON: upgrade, roll back with RESTORE.txt, work in 1.42.4, upgrade again: a second snapshot holds that work', () => {
    const i = configure('json');
    writeLegacy(['a', 'b']);
    runPreparationSteps(i, () => undefined, () => undefined);
    const [first] = snapshotDirs();
    expect(first).toBeTruthy();
    expect(schemaOf(path.join(dir, 'a.json')), 'the first start upgraded the records').toBe('10');

    rollBackJson(path.join(backups, first));
    writeLegacy(['week-of-work']); // what the user did in 1.42.4
    expect(isCatalogPrepared(i), 'a rolled-back catalog still counts as prepared').toBe(false);
    runPreparationSteps(i, () => undefined, () => undefined);

    const snaps = snapshotDirs();
    expect(snaps, 'no snapshot before the second upgrade').toHaveLength(2);
    const second = snaps.find(s => s !== first)!;
    expect(schemaOf(path.join(backups, second, 'week-of-work.json')), 'the second snapshot lacks the work done in 1.42.4').toBe('9');
    expect(fs.existsSync(path.join(backups, first, 'week-of-work.json')), 'the first snapshot was changed').toBe(false);
    expect(schemaOf(path.join(dir, 'week-of-work.json'))).toBe('10');
    // Each RESTORE.txt names its own folder, and says when it was taken and that the newest holds the latest state.
    for (const s of [first, second]) {
      const text = fs.readFileSync(path.join(backups, s, 'RESTORE.txt'), 'utf8');
      expect(text).toContain(path.join(backups, s));
      expect(text).not.toContain(path.join(backups, s === first ? second : first));
      expect(text).toMatch(/as it was at \d{4}-\d\d-\d\dT/);
      expect(text).toMatch(/newest/);
    }
    expect(readPreparedMarker(i)?.snapshot).toContain(second);
  });

  it('the same older state again (rolled back, nothing changed) takes no further snapshot', () => {
    const i = configure('json');
    writeLegacy(['a', 'b']);
    runPreparationSteps(i, () => undefined, () => undefined);
    const [first] = snapshotDirs();
    rollBackJson(path.join(backups, first));
    runPreparationSteps(i, () => undefined, () => undefined);
    expect(snapshotDirs(), 'a duplicate snapshot of a state already kept').toEqual([first]);
    expect(readPreparedMarker(i)?.snapshot, 'the prepared mark names the snapshot that holds this state').toContain(first);
  });

  it('an upgrade that stopped half way is not snapshotted again (its snapshot already holds the state before it)', () => {
    const i = configure('json');
    writeLegacy(['a', 'b']);
    const out = takePreUpgradeSnapshot(i);
    expect(out.path).toBeTruthy();
    fs.mkdirSync(path.dirname(upgradeBegunPath(i)), { recursive: true });
    fs.writeFileSync(upgradeBegunPath(i), JSON.stringify({ snapshot: out.path }));
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ ...legacy('a'), schemaVersion: '10', contentRevision: 1 })); // half upgraded
    const again = takePreUpgradeSnapshot(i);
    expect(again.path, 'a half-upgraded catalog was snapshotted as if it were the old one').toBeNull();
    expect(again.existing).toBe(out.path);
    expect(snapshotDirs()).toHaveLength(1);
  });

  it('the upgrade-begun mark is cleared once the preparation finishes', () => {
    const i = configure('json');
    writeLegacy(['a']);
    runPreparationSteps(i, () => undefined, () => undefined);
    expect(fs.existsSync(upgradeBegunPath(i))).toBe(false);
  });

  it('SQLite: an older database rolled back by copying the snapshot\'s index.db is snapshotted again only if it changed', () => {
    const i = configure('sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const s = new SqliteStore(dbPath);
    s.write({ ...legacy('a'), schemaVersion: '4' } as unknown as InstructionEntry);
    s.setMeta('schema_version', '3');
    s.setMeta('migrated_at', '2026-09-01T00:00:00.000Z');
    s.close();
    runPreparationSteps(i, () => undefined, () => undefined);
    const [first] = snapshotDirs();
    expect(first).toBeTruthy();
    const rollBackDb = (): void => {
      for (const ext of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${ext}`, { force: true });
      fs.copyFileSync(path.join(backups, first, 'index.db'), dbPath);
    };
    rollBackDb();
    runPreparationSteps(i, () => undefined, () => undefined);
    expect(snapshotDirs(), 'the restored copy itself was snapshotted again').toEqual([first]);

    rollBackDb();
    const db = new DatabaseSync(dbPath); // work in 1.42.4
    db.prepare("UPDATE instructions SET body = 'edited in 1.42.4' WHERE id = 'a'").run();
    db.close();
    runPreparationSteps(i, () => undefined, () => undefined);
    expect(snapshotDirs(), 'the changed older database was upgraded without a snapshot').toHaveLength(2);
  });
});

describe('R3-3: no upgrade without a snapshot, unless the setting says so', () => {
  function failCopies(): () => void {
    const real = fs.copyFileSync;
    fs.copyFileSync = (() => { throw Object.assign(new Error('ENOSPC: no space left on device (injected)'), { code: 'ENOSPC' }); }) as typeof fs.copyFileSync;
    return () => { fs.copyFileSync = real; };
  }

  it('the snapshot cannot be written: nothing is upgraded, and the error names the folder, the reason and both ways forward', () => {
    const i = configure('json');
    writeLegacy(['a']);
    const restore = failCopies();
    let err: unknown;
    try { runPreparationSteps(i, () => undefined, () => undefined); } catch (e) { err = e; } finally { restore(); }
    expect(err, 'the catalog was upgraded without a snapshot').toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain(backups);
    expect(msg).toMatch(/ENOSPC/);
    expect(msg).toMatch(/INDEX_SERVER_BACKUPS_DIR/);
    expect(msg).toMatch(/INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1/);
    expect(msg).toMatch(/Nothing was changed/);
    expect(schemaOf(path.join(dir, 'a.json')), 'a record was rewritten').toBe('9');
    expect(isCatalogPrepared(i)).toBe(false);
  });

  it('a backups path that is a file: the same refusal', () => {
    const i = configure('json');
    writeLegacy(['a']);
    fs.writeFileSync(path.join(root, 'afile'), 'not a folder');
    const blocked: PreUpgradeInputs = { ...i, backupsDir: path.join(root, 'afile', 'backups') };
    expect(() => runPreparationSteps(blocked, () => undefined, () => undefined)).toThrow(/no snapshot of it could be written/);
    expect(schemaOf(path.join(dir, 'a.json'))).toBe('9');
  });

  it('INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1: the upgrade goes on, and the prepared mark records why there is no snapshot', () => {
    const i = configure('json', { INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT: '1' });
    expect(i.upgradeWithoutSnapshot).toBe(true);
    writeLegacy(['a']);
    const restore = failCopies();
    try { runPreparationSteps(i, () => undefined, () => undefined); } finally { restore(); }
    expect(schemaOf(path.join(dir, 'a.json'))).toBe('10');
    expect(readPreparedMarker(i)).toMatchObject({ snapshot: null, snapshotError: expect.stringMatching(/ENOSPC/) });
  });

  it('a catalog that needs no upgrade is never refused for an unwritable backups folder', () => {
    const i = configure('json');
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ ...legacy('a'), schemaVersion: '10', contentRevision: 1 }));
    fs.writeFileSync(path.join(root, 'afile'), 'not a folder');
    runPreparationSteps({ ...i, backupsDir: path.join(root, 'afile', 'backups') }, () => undefined, () => undefined);
    expect(isCatalogPrepared(i)).toBe(true);
  });

  it('in the server: the refusal is retryable, its readiness says snapshot_unwritable with the folder, and every access gets it', async () => {
    configure('json');
    writeLegacy(['a']);
    armCatalogPreparation({ seed: () => undefined });
    const restore = failCopies();
    try {
      startCatalogPreparation();
      await waitForCatalogReady(5_000);
    } finally { restore(); }
    const r = catalogReadiness();
    expect(r.state).toBe('failed');
    expect(r.failure).toMatchObject({ code: 'snapshot_unwritable', folder: backups });
    expect(r.retryAfterMs).toBeGreaterThan(0);
    const text = describeReadiness(r);
    expect(text).toMatch(/no snapshot of it could be written/);
    expect(text).toMatch(/INDEX_SERVER_UPGRADE_WITHOUT_SNAPSHOT=1/);
    expect(text).not.toMatch(/\n\s+at /);
    // Round 5: where the setting goes, that it needs a restart, and that the retries do not pick it up.
    expect(text).toMatch(/"env" of this server's entry in the MCP client configuration/);
    expect(text).toMatch(/restart/i);
    expect(text).toMatch(/retries .*re-check the backups folder only|does not pick up a changed setting/);
    expect(schemaOf(path.join(dir, 'a.json'))).toBe('9');
  });
});
