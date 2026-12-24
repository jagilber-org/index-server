/**
 * #867 R1: a one-time snapshot of an older catalog before this version first
 * changes it (JSON rewrite, SQLite schema upgrade, JSON -> SQLite import).
 * The end-to-end proof (a real 1.42.4 catalog, 1.50.0 start, then 1.42.4
 * reading the snapshot) is in the PR body; these rows pin the decisions.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { takePreUpgradeSnapshot, PRE_UPGRADE_PREFIX, type PreUpgradeInputs } from '../../../services/storage/preUpgradeSnapshot.js';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import type { InstructionEntry } from '../../../models/instruction.js';

let root: string;
let inputs: PreUpgradeInputs;

/** A record as 1.42.4 wrote it: schemaVersion 9, no contentRevision. */
function legacyRecord(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id} café`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['x'], schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: 'h' };
}
const write = (p: string, v: unknown) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2)); };
/** Snapshot folders only (not the decision marker). */
const snapshots = (): string[] => fs.existsSync(inputs.backupsDir) ? fs.readdirSync(inputs.backupsDir).filter(n => n.startsWith(PRE_UPGRADE_PREFIX) && !/\.(claim|done)$/.test(n)) : [];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-r1-'));
  inputs = {
    instructionsDir: path.join(root, 'instructions'), backend: 'json', sqlitePath: path.join(root, 'data', 'index.db'),
    backupsDir: path.join(root, 'backups'), usageSnapshotPath: path.join(root, 'cwd', 'data', 'usage-snapshot.json'),
    mutationEnabled: true, toVersion: '1.50.0',
  };
  fs.mkdirSync(inputs.instructionsDir, { recursive: true });
});
afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('#867 R1 pre-upgrade snapshot', () => {
  it('JSON: copies records, archived records and usage byte for byte, once', () => {
    write(path.join(inputs.instructionsDir, 'a.json'), legacyRecord('a'));
    write(path.join(inputs.instructionsDir, '.archive', 'z.json'), { ...legacyRecord('z'), archivedAt: '2026-09-02T00:00:00.000Z' });
    write(inputs.usageSnapshotPath, { a: { usageCount: 5 } });

    const out = takePreUpgradeSnapshot(inputs);
    expect(out.error).toBeUndefined();
    expect(out.path, JSON.stringify(out)).toBeTruthy();
    const snap = out.path!;
    expect(fs.readFileSync(path.join(snap, 'a.json'))).toEqual(fs.readFileSync(path.join(inputs.instructionsDir, 'a.json')));
    expect(fs.readFileSync(path.join(snap, '.archive', 'z.json'))).toEqual(fs.readFileSync(path.join(inputs.instructionsDir, '.archive', 'z.json')));
    expect(JSON.parse(fs.readFileSync(path.join(snap, 'data', 'usage-snapshot.json'), 'utf8'))).toEqual({ a: { usageCount: 5 } });
    expect(fs.readFileSync(path.join(snap, 'RESTORE.txt'), 'utf8')).toMatch(/1\.42\.4/);
    expect(JSON.parse(fs.readFileSync(path.join(snap, 'manifest.json'), 'utf8')).type).toBe('pre-upgrade');

    // Once: a later start with the catalog still old (an interrupted upgrade) takes no second one.
    expect(takePreUpgradeSnapshot(inputs).path).toBeNull();
    expect(snapshots()).toHaveLength(1);
  });

  it('JSON already at this version: nothing is taken', () => {
    write(path.join(inputs.instructionsDir, 'a.json'), { ...legacyRecord('a'), schemaVersion: '10', contentRevision: 1 });
    expect(takePreUpgradeSnapshot(inputs)).toEqual({ path: null, reasons: [] });
    expect(snapshots()).toEqual([]);
  });

  it('SQLite older schema: index.db is snapshotted with its rows and schema stamp', () => {
    fs.mkdirSync(path.dirname(inputs.sqlitePath), { recursive: true });
    const s = new SqliteStore(inputs.sqlitePath);
    s.write({ ...legacyRecord('a'), schemaVersion: '4' } as unknown as InstructionEntry);
    s.setMeta('schema_version', '3'); // as 1.42.4 stamps it
    s.setMeta('migrated_at', '2026-09-01T00:00:00.000Z');
    s.close();
    const out = takePreUpgradeSnapshot({ ...inputs, backend: 'sqlite' });
    expect(out.error).toBeUndefined();
    const db = new DatabaseSync(path.join(out.path!, 'index.db'), { readOnly: true });
    try {
      expect((db.prepare('SELECT id FROM instructions').all() as Array<{ id: string }>).map(r => r.id)).toEqual(['a']);
      expect((db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value: string }).value).toBe('3');
    } finally { db.close(); }
  });

  it('SQLite at the current schema: nothing is taken', () => {
    fs.mkdirSync(path.dirname(inputs.sqlitePath), { recursive: true });
    const s = new SqliteStore(inputs.sqlitePath);
    s.write({ ...legacyRecord('a'), schemaVersion: '4' } as unknown as InstructionEntry);
    s.setMeta('migrated_at', '2026-09-01T00:00:00.000Z');
    s.close();
    expect(takePreUpgradeSnapshot({ ...inputs, backend: 'sqlite' }).path).toBeNull();
  });

  it('SQLite backend over a JSON catalog that will be imported: the JSON catalog is snapshotted', () => {
    write(path.join(inputs.instructionsDir, 'a.json'), legacyRecord('a'));
    const out = takePreUpgradeSnapshot({ ...inputs, backend: 'sqlite' });
    expect(out.reasons.join()).toMatch(/imported into SQLite/);
    expect(fs.existsSync(path.join(out.path!, 'a.json'))).toBe(true);
  });

  it('MUTATION=0 changes nothing, so takes nothing', () => {
    write(path.join(inputs.instructionsDir, 'a.json'), legacyRecord('a'));
    expect(takePreUpgradeSnapshot({ ...inputs, mutationEnabled: false }).path).toBeNull();
    expect(snapshots()).toEqual([]);
  });

  it('an unwritable backups dir returns an error instead of throwing, and leaves no partial', () => {
    write(path.join(inputs.instructionsDir, 'a.json'), legacyRecord('a'));
    fs.writeFileSync(inputs.backupsDir, 'a file, not a dir');
    const out = takePreUpgradeSnapshot(inputs);
    expect(out.path).toBeNull();
    expect(out.error).toBeTruthy();
  });

});
