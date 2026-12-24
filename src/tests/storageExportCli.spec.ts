/**
 * The way back from SQLite to JSON must work from an npm install, which ships
 * only dist/: `index-server --storage-export-json <dir>` exports the configured
 * SQLite catalog (active, archived, history, usage) into <dir> and says how to
 * switch. It refuses a folder holding ids the export does not contain (S3),
 * and exits non-zero on any export error. Real built CLI, temp dirs.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createStore } from '../services/storage/factory.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'crypto';

const entry = path.join(process.cwd(), 'dist', 'server', 'index-server.js');
let tmp: string;
let dbPath: string;

const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], {
  env: { ...process.env, INDEX_SERVER_STATE_ROOT: path.join(tmp, 'state'), INDEX_SERVER_SQLITE_PATH: dbPath, INDEX_SERVER_DIR: path.join(tmp, 'unused-catalog'), INDEX_SERVER_DASHBOARD: '0', INDEX_SERVER_USAGE_SNAPSHOT_PATH: path.join(tmp, 'usage.json') },
  input: '', encoding: 'utf8', timeout: 60_000,
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'export-cli-'));
  dbPath = path.join(tmp, 'index.db');
  const store = createStore('sqlite', tmp, dbPath);
  const e = (id: string, body: string) => ({ id, title: id, body, priority: 50, audience: 'all', requirement: 'recommended', categories: [], sourceHash: '', schemaVersion: '1', createdAt: '', updatedAt: '' }) as never;
  store.write(e('keep-a', 'body a'));
  store.write(e('keep-b', 'body b'));
  store.write(e('old-one', 'archived body'));
  store.archive('old-one', { archiveReason: 'manual' } as never);
  store.close();
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('index-server --storage-export-json', () => {
  it('exports active and archived entries into an empty folder, exits 0, and prints the switch settings', () => {
    const out = path.join(tmp, 'json-catalog');
    const r = run('--storage-export-json', out);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readdirSync(out).filter(f => f.endsWith('.json') && !f.startsWith('_')).sort()).toEqual(['keep-a.json', 'keep-b.json']);
    expect(fs.existsSync(path.join(out, '.archive', 'old-one.json'))).toBe(true);
    expect(JSON.parse(r.stdout)).toMatchObject({ exported: 2, archivedExported: 1, errors: [] });
    expect(r.stderr).toContain(`INDEX_SERVER_DIR=${out}`);
    expect(r.stderr).toContain('INDEX_SERVER_STORAGE_BACKEND=json');
  }, 90_000);

  it('refuses a folder that holds ids the export does not contain, writes nothing, exits 1', () => {
    const out = path.join(tmp, 'old-json');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'deleted-later.json'), JSON.stringify({ id: 'deleted-later', title: 't', body: 'b' }));
    const r = run('--storage-export-json', out);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/deleted-later/);
    expect(fs.readdirSync(out)).toEqual(['deleted-later.json']);
  }, 90_000);

  it('#867 N5: never changes the database it exports, not even an older schema stamp', () => {
    const db = new DatabaseSync(dbPath);
    db.exec("UPDATE metadata SET value = '3' WHERE key = 'schema_version'"); // what 1.42.4 stamps
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    const before = createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
    const r = run('--storage-export-json', path.join(tmp, 'n5-out'));
    expect(r.status, r.stderr).toBe(0);
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try { expect((ro.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value: string }).value, 'the export upgraded the source').toBe('3'); } finally { ro.close(); }
    expect(createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex'), 'the export changed the source file').toBe(before);
    expect(r.stderr).toMatch(/read from a copy and not changed/);
  }, 90_000);

  it('#867 N5: refuses a catalog whose one-time import has not finished', () => {
    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('migrated_at', ?)").run(`pending:${new Date().toISOString()}`);
    db.close();
    const r = run('--storage-export-json', path.join(tmp, 'n5-pending'));
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/still being prepared/);
    expect(fs.existsSync(path.join(tmp, 'n5-pending'))).toBe(false);
  }, 90_000);

  it('without a folder argument, exits 2 with usage', () => {
    const r = run('--storage-export-json');
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/usage: index-server --storage-export-json <dir>/i);
  }, 90_000);
});
