/**
 * #867 review round 2, pre-upgrade snapshot: B1, S2, S3/F6, S4, L1.
 *
 *  B1 "needs upgrade" stayed true because seeds and bootstrap files are never
 *     rewritten. (The claim files are gone in round 3: the preparation lock,
 *     released by the OS, replaces them; issue867Round3Preparation.spec.ts.)
 *  S2 a snapshot was taken again on later starts (and of brand-new catalogs).
 *  S3/F6 names had minute resolution and no source, so two catalogs sharing a
 *     backups folder collided.
 *  S4 a killed snapshot's `.partial` was never removed.
 *  L1 a backups path that is a file was reported as a claim held by another process.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  takePreUpgradeSnapshot, preparationLockPath, preUpgradeSourceId, PRE_UPGRADE_PREFIX,
  type PreUpgradeInputs,
} from '../../../services/storage/preUpgradeSnapshot.js';

let root: string;
let inputs: PreUpgradeInputs;

function legacy(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: 'h' };
}
const upgraded = (id: string) => ({ ...legacy(id), schemaVersion: '10', contentRevision: 1 });
const write = (p: string, v: unknown) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2)); };
const snapshotDirs = (dir = inputs.backupsDir): string[] => fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.startsWith(PRE_UPGRADE_PREFIX) && !/\.(claim|done|partial)$/.test(n)) : [];
/** Seeds and bootstrap files the loader never rewrites (they kept "needs upgrade" true: B1, S2). */
function writeSeeds(dir: string): void {
  write(path.join(dir, '000-bootstrapper.json'), { ...legacy('000-bootstrapper'), schemaVersion: '6' });
  write(path.join(dir, '001-lifecycle-bootstrap.json'), { ...legacy('001-lifecycle-bootstrap'), schemaVersion: '6' });
  write(path.join(dir, 'bootstrap.confirmed.json'), { confirmedAt: '2026-09-01T00:00:00.000Z' });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r2-snap-'));
  inputs = {
    instructionsDir: path.join(root, 'instructions'), backend: 'json', sqlitePath: path.join(root, 'data', 'index.db'),
    backupsDir: path.join(root, 'backups'), usageSnapshotPath: path.join(root, 'cwd', 'data', 'usage-snapshot.json'),
    mutationEnabled: true, toVersion: '1.50.0',
  };
  fs.mkdirSync(inputs.instructionsDir, { recursive: true });
});
afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('#867 B1: what keeps "needs upgrade" true', () => {
  it('seeds and bootstrap files do not keep "needs upgrade" true: an upgraded catalog needs nothing', () => {
    writeSeeds(inputs.instructionsDir);
    write(path.join(inputs.instructionsDir, 'a.json'), upgraded('a'));
    expect(takePreUpgradeSnapshot(inputs).reasons).toEqual([]);
    expect(snapshotDirs()).toEqual([]);
  });
});

describe('#867 S2 (round 4: per older state, R3-2)', () => {
  it('a later start with the same older state takes none; once that snapshot is deleted, the state is no longer kept and is taken again', () => {
    writeSeeds(inputs.instructionsDir);
    write(path.join(inputs.instructionsDir, 'a.json'), legacy('a'));
    const first = takePreUpgradeSnapshot(inputs);
    expect(first.path).toBeTruthy();
    const again = takePreUpgradeSnapshot(inputs);
    expect(again.path, 'a second snapshot of the same state').toBeNull();
    expect(again.existing).toBe(first.path);
    fs.rmSync(first.path!, { recursive: true });
    expect(takePreUpgradeSnapshot(inputs).path, 'an older state about to be upgraded with no snapshot of it').toBeTruthy();
  });

  it('a brand-new catalog needs no snapshot on its first start, nor once its records are current', () => {
    expect(takePreUpgradeSnapshot(inputs).path).toBeNull(); // first start: empty
    writeSeeds(inputs.instructionsDir); // what the first start then writes
    write(path.join(inputs.instructionsDir, 'a.json'), upgraded('a'));
    expect(takePreUpgradeSnapshot(inputs).path).toBeNull();
    expect(snapshotDirs()).toEqual([]);
  });
});

describe('#867 S3/F6: two catalogs sharing a backups folder', () => {
  it('both get their own snapshot in the same second, and their preparation locks differ', () => {
    const now = new Date('2026-12-17T20:16:30.000Z');
    const a: PreUpgradeInputs = { ...inputs, instructionsDir: path.join(root, 'work', 'clientone', 'instructions') };
    const b: PreUpgradeInputs = { ...inputs, instructionsDir: path.join(root, 'play', 'clientone', 'instructions') };
    for (const i of [a, b]) write(path.join(i.instructionsDir, 'x.json'), legacy('x'));
    expect(preparationLockPath(a)).not.toBe(preparationLockPath(b));
    const ra = takePreUpgradeSnapshot(a, now), rb = takePreUpgradeSnapshot(b, now);
    expect(ra.error).toBeUndefined();
    expect(rb.error, 'the second catalog lost its snapshot').toBeUndefined();
    expect(ra.path).not.toBe(rb.path);
    expect(snapshotDirs()).toHaveLength(2);
  });
});

describe('#867 S4: a killed snapshot leaves nothing behind for long', () => {
  it('a stale .partial of the same source is removed by the next snapshot', () => {
    write(path.join(inputs.instructionsDir, 'a.json'), legacy('a'));
    const stale = path.join(inputs.backupsDir, `${PRE_UPGRADE_PREFIX}1.50.0-20261217-200000-${preUpgradeSourceId(inputs)}.partial`);
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, 'a.json'), 'half');
    expect(takePreUpgradeSnapshot(inputs).path).toBeTruthy();
    expect(fs.existsSync(stale)).toBe(false);
  });
});

describe('#867 L1: a backups path that is a file', () => {
  it('is reported as such, not as another process', () => {
    write(path.join(inputs.instructionsDir, 'a.json'), legacy('a'));
    fs.writeFileSync(inputs.backupsDir, 'a file');
    const out = takePreUpgradeSnapshot(inputs);
    expect(out.error).toMatch(/cannot create the backups folder/);
  });
});

describe('#867 L2: a copy torn by another process is never kept', () => {
  it('a record rewritten while the snapshot copies it drops the snapshot', () => {
    for (const id of ['a', 'b']) write(path.join(inputs.instructionsDir, `${id}.json`), legacy(id));
    const real = fs.copyFileSync;
    let first = true;
    const spy = vi.spyOn(fs, 'copyFileSync').mockImplementation(((src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
      real(src, dest, mode);
      if (first && String(src).endsWith('a.json')) { // another process upgrades b.json mid-copy
        first = false;
        const later = new Date(Date.now() + 5_000);
        write(path.join(inputs.instructionsDir, 'b.json'), upgraded('b'));
        fs.utimesSync(path.join(inputs.instructionsDir, 'b.json'), later, later);
      }
    }) as typeof fs.copyFileSync);
    const out = takePreUpgradeSnapshot(inputs);
    spy.mockRestore();
    expect(out.path, 'a torn snapshot was kept').toBeNull();
    expect(out.error).toMatch(/rewritten while the snapshot was taken/);
    expect(snapshotDirs()).toEqual([]);
    expect(takePreUpgradeSnapshot(inputs).path, 'a failed snapshot must not count as taken (it is retried)').toBeTruthy();
  });

  it('round 3: a bootstrap file rewritten during the copy (another start auto-confirming) does not drop the snapshot', () => {
    writeSeeds(inputs.instructionsDir);
    for (const id of ['a', 'b']) write(path.join(inputs.instructionsDir, `${id}.json`), legacy(id));
    const real = fs.copyFileSync;
    let first = true;
    const spy = vi.spyOn(fs, 'copyFileSync').mockImplementation(((src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
      real(src, dest, mode);
      if (first && String(src).endsWith('a.json')) {
        first = false;
        const later = new Date(Date.now() + 5_000);
        write(path.join(inputs.instructionsDir, 'bootstrap.confirmed.json'), { confirmedAt: later.toISOString() });
        fs.utimesSync(path.join(inputs.instructionsDir, 'bootstrap.confirmed.json'), later, later);
      }
    }) as typeof fs.copyFileSync);
    const out = takePreUpgradeSnapshot(inputs);
    spy.mockRestore();
    expect(out.error).toBeUndefined();
    expect(out.path, 'a bootstrap-file rewrite dropped the snapshot').toBeTruthy();
  });
});
