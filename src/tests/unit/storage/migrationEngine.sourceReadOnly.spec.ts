/**
 * The JSON → SQLite migrator must never write to its source dir.
 *
 * It decides the active set with IndexLoader, which on a writing load rewrites
 * old-schemaVersion files, auto-splits oversized entries (part files plus a
 * `.archived` rename) and emits `_manifest.json` / `_skipped.json`. The
 * migrator runs it with `noWrites`, so the source dir is byte-identical after a
 * migration — while the oversized body still migrates untruncated.
 *
 * Also: `_skipped.json` is not reported as skipped, and the
 * INDEX_SERVER_MAX_FILES cap does not apply: SQLite has no file cap, so
 * over-cap entries are imported (#775 re-gate item 4).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { IndexLoader } from '../../../services/indexLoader.js';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { migrateJsonToSqlite } from '../../../services/storage/migrationEngine.js';
import { SCHEMA_VERSION } from '../../../versioning/schemaVersion.js';
import { getRuntimeConfig, reloadRuntimeConfig } from '../../../config/runtimeConfig.js';

const ENV_KEYS = ['INDEX_SERVER_AUTO_SPLIT_OVERSIZED', 'INDEX_SERVER_MAX_FILES', 'INDEX_SERVER_MUTATION'] as const;

function entry(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = '2026-10-01T00:00:00.000Z';
  return {
    id, title: `Entry ${id}`, body: `body-${id}`, priority: 50, audience: 'all', requirement: 'recommended',
    categories: ['test'], contentType: 'instruction', schemaVersion: SCHEMA_VERSION, createdAt: now, updatedAt: now,
    ...overrides,
  };
}

/** Every file under dir (recursive), relative path → bytes as base64. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else out[path.relative(dir, full).replace(/\\/g, '/')] = fs.readFileSync(full).toString('base64');
    }
  };
  walk(dir);
  return out;
}

describe('migrationEngine — the source dir is read-only', () => {
  let saved: Record<string, string | undefined> = {};
  let root: string;
  let jsonDir: string;
  let dbPath: string;
  const write = (f: string, v: unknown): void => fs.writeFileSync(path.join(jsonDir, f), JSON.stringify(v, null, 2));

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
    // A writing load is the default, so the control below proves the fixture would be written.
    process.env.INDEX_SERVER_MUTATION = '1';
    delete process.env.INDEX_SERVER_MAX_FILES;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-ro-'));
    jsonDir = path.join(root, 'catalog');
    fs.mkdirSync(jsonDir);
    dbPath = path.join(root, 'db', 'ro.db');
  });

  afterEach(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  it('an old-schemaVersion entry and an oversized entry with auto-split on: source bytes and file list unchanged', () => {
    process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED = '1';
    reloadRuntimeConfig();
    const maxBody = getRuntimeConfig().index.bodyWarnLength;
    expect(getRuntimeConfig().index.autoSplitOversized).toBe(true);

    const bigBody = Array.from({ length: Math.ceil((maxBody * 2.5) / 60) }, (_, i) => `Paragraph ${i}: ${'x'.repeat(40)}.\n\n`).join('');
    expect(bigBody.length).toBeGreaterThan(maxBody);
    write('old-version.json', entry('old-version', { schemaVersion: '3' }));
    write('oversized.json', entry('oversized', { body: bigBody }));
    write('current.json', entry('current'));
    fs.mkdirSync(path.join(jsonDir, '.archive'));
    fs.writeFileSync(path.join(jsonDir, '.archive', 'gone.json'),
      JSON.stringify(entry('gone', { archivedAt: '2026-10-02T00:00:00.000Z', archiveReason: 'manual' }), null, 2));

    // Control: a writing IndexLoader on a copy of the fixture does change it.
    const control = path.join(root, 'control');
    fs.cpSync(jsonDir, control, { recursive: true });
    const controlBefore = snapshot(control);
    new IndexLoader(control).load();
    const controlAfter = snapshot(control);
    expect(controlAfter, 'control: the fixture no longer triggers a load-time write').not.toEqual(controlBefore);
    expect(controlAfter['old-version.json'], 'control: old-schemaVersion file was not rewritten').not.toBe(controlBefore['old-version.json']);
    expect(Object.keys(controlAfter), 'control: oversized entry was not auto-split').toContain('oversized.json.archived');

    const before = snapshot(jsonDir);
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    const after = snapshot(jsonDir);

    expect(Object.keys(after).sort(), 'the migrator added or removed a file in its source dir').toEqual(Object.keys(before).sort());
    expect(after, 'the migrator changed a byte in its source dir').toEqual(before);

    expect(res.errors).toEqual([]);
    expect(res.migrated).toBe(3);
    expect(res.archivedMigrated).toBe(1);
    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.list().map(e => e.id).sort()).toEqual(['current', 'old-version', 'oversized']);
      // Oversized bodies migrate untruncated and unsplit: the raw source is stored.
      expect(sq.get('oversized')?.body).toBe(bigBody);
      expect(sq.getArchived('gone')).not.toBeNull();
    } finally {
      sq.close();
    }
  });

  it('a stale _skipped.json in the dir is not reported as skipped (like the bootstrap state files)', () => {
    write('a.json', entry('a'));
    write('_skipped.json', { generatedAt: '2026-10-01T00:00:00.000Z', count: 0, items: [] });
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.skipped.map(s => s.file)).not.toContain('_skipped.json');
    expect(res.errors).toEqual([]);
    expect(res.migrated).toBe(1);
  });

  it('files over the INDEX_SERVER_MAX_FILES cap are imported, not skipped (SQLite has no file cap)', () => {
    process.env.INDEX_SERVER_MAX_FILES = '2';
    reloadRuntimeConfig();
    for (const id of ['a', 'b', 'c']) write(`${id}.json`, entry(id));
    // Control: the cap is live for the JSON runtime loader.
    const loaderIds = new IndexLoader(jsonDir, undefined, { noWrites: true }).load().entries.map(e => e.id);
    expect(loaderIds).toHaveLength(2);

    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.skipped, 'the SQLite migration applied INDEX_SERVER_MAX_FILES').toEqual([]);
    expect(res.errors).toEqual([]);
    expect(res.migrated).toBe(3);
    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.list().map(e => e.id).sort()).toEqual(['a', 'b', 'c']);
    } finally { sq.close(); }
  });
});
