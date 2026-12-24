/**
 * Release review (#867) item 3: under the SQLite backend, auto-backups and the
 * SQLite tab's manual backups are directories holding an index.db snapshot and
 * no manifest. listBackups counted *.json files in them, so the Maintenance tab
 * listed them as "0 files • schema?". It now reads the snapshot.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { reloadRuntimeConfig } from '../../config/runtimeConfig.js';
import { AdminPanel } from '../../dashboard/server/AdminPanel.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-list-sqlite-'));
const backupRoot = path.join(tmp, 'backups');

function snapshot(dir: string, rows: number, schema: string | null): void {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'index.db'));
  db.exec('CREATE TABLE instructions (id TEXT PRIMARY KEY, body TEXT, schema_version TEXT)');
  // metadata.schema_version is the DATABASE layout version (5 today), not the
  // entries' schema the Maintenance list means; it must not be shown as such.
  db.exec('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare("INSERT INTO metadata (key, value) VALUES ('schema_version', '5')").run();
  for (let i = 0; i < rows; i++) db.prepare('INSERT INTO instructions (id, body, schema_version) VALUES (?, ?, ?)').run(`e${i}`, 'x', schema ?? (i % 2 ? '9' : '10'));
  db.close();
}

describe('listBackups reads SQLite snapshot directories', () => {
  let panel: AdminPanel;
  beforeAll(() => {
    process.env.INDEX_SERVER_BACKUPS_DIR = backupRoot;
    reloadRuntimeConfig();
    panel = new AdminPanel();
    snapshot(path.join(backupRoot, 'auto-backup-2026-12-17-200540-629'), 15, '10');
    snapshot(path.join(backupRoot, 'manual-backup-2026-12-17-200536-008'), 3, null);
    const legacy = path.join(backupRoot, 'backup_legacy_json');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'a.json'), '{}');
    fs.writeFileSync(path.join(legacy, 'b.json'), '{}');
  });
  afterAll(() => {
    delete process.env.INDEX_SERVER_BACKUPS_DIR;
    reloadRuntimeConfig();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold the db briefly */ }
  });

  const byId = (id: string) => panel.listBackups().find((b) => b.id === id)!;

  it('counts the entries in the snapshot and reports its schema version', () => {
    expect(byId('auto-backup-2026-12-17-200540-629')).toMatchObject({ instructionCount: 15, schemaVersion: '10' });
  });

  it('reports mixed entry schemas as mixed, never the database layout version', () => {
    const b = byId('manual-backup-2026-12-17-200536-008');
    expect(b.instructionCount).toBe(3);
    expect(b.schemaVersion).toBe('mixed(10,9)');
  });

  it('a directory of JSON files is still counted by its files', () => {
    expect(byId('backup_legacy_json').instructionCount).toBe(2);
  });

  it('a corrupt index.db yields a warning, not a crash or a silent 0', () => {
    const bad = path.join(backupRoot, 'manual-backup-corrupt');
    fs.mkdirSync(bad, { recursive: true });
    fs.writeFileSync(path.join(bad, 'index.db'), 'not a database');
    const b = byId('manual-backup-corrupt');
    expect(b.warnings && b.warnings.join(' ')).toMatch(/index\.db/);
  });
});

describe('an unreadable snapshot is logged once per process (OB-6)', () => {
  it('listing twice logs one WARN but reports the warning both times', async () => {
    const { eventCounts } = await import('../../services/eventBuffer.js');
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-list-dedupe-'));
    process.env.INDEX_SERVER_BACKUPS_DIR = root2;
    reloadRuntimeConfig();
    try {
      const bad = path.join(root2, 'manual-backup-dedupe');
      fs.mkdirSync(bad, { recursive: true });
      fs.writeFileSync(path.join(bad, 'index.db'), 'not a database');
      const p = new AdminPanel();
      const before = eventCounts().warn;
      const a = p.listBackups().find((b) => b.id === 'manual-backup-dedupe')!;
      const b = p.listBackups().find((x) => x.id === 'manual-backup-dedupe')!;
      expect(a.warnings).toBeTruthy();
      expect(b.warnings).toBeTruthy();
      expect(eventCounts().warn - before).toBe(1);
    } finally {
      delete process.env.INDEX_SERVER_BACKUPS_DIR;
      reloadRuntimeConfig();
      try { fs.rmSync(root2, { recursive: true, force: true }); } catch { /* windows */ }
    }
  });
});
