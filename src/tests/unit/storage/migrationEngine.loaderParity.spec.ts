/**
 * Regression: JSON → SQLite migration must produce the same active set the
 * JSON runtime serves (IndexLoader), not the raw JsonFileStore view.
 *
 * Previously the migrator used JsonFileStore.load(), which expands bundle
 * (array) files and ignores the governance denylist, so switching a
 * deployment to SQLite exposed entries the JSON runtime never served.
 * Excluded files must be reported in `skipped`, not `errors`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { IndexLoader } from '../../../services/indexLoader.js';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { migrateJsonToSqlite } from '../../../services/storage/migrationEngine.js';
import { SCHEMA_VERSION } from '../../../versioning/schemaVersion.js';
import { computeGovernanceHashFromEntries } from '../../../services/storage/hashUtils.js';

function entry(id: string, body = `body-${id}`): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    id,
    title: `Entry ${id}`,
    body,
    priority: 50,
    audience: 'all',
    requirement: 'recommended',
    categories: ['test'],
    contentType: 'instruction',
    schemaVersion: SCHEMA_VERSION,
    createdAt: now,
    updatedAt: now,
  };
}

describe('migrationEngine — IndexLoader parity', () => {
  let jsonDir: string;
  let dbDir: string;
  let dbPath: string;

  beforeEach(() => {
    jsonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-parity-j-'));
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-parity-db-'));
    dbPath = path.join(dbDir, 'parity.db');
    const write = (f: string, v: unknown) =>
      fs.writeFileSync(path.join(jsonDir, f), JSON.stringify(v, null, 2));
    write('normal-entry.json', entry('normal-entry'));
    write('000-bootstrapper.json', entry('000-bootstrapper'));
    write('merged-split-import.json', [entry('bundle-a'), entry('bundle-b')]);
    write('gates.json', { gates: [{ name: 'g1', enabled: true }] });
  });

  afterEach(() => {
    for (const d of [jsonDir, dbDir]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows lock */ }
    }
  });

  it('migrates exactly the IndexLoader-accepted ids and reports skipped files', () => {
    const loaderIds = new IndexLoader(jsonDir).load().entries.map(e => e.id).sort();
    expect(loaderIds).toEqual(['normal-entry']);

    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    expect(res.errors).toEqual([]);
    expect(res.migrated).toBe(1);

    const sq = new SqliteStore(dbPath);
    try {
      expect(sq.list().map(e => e.id).sort()).toEqual(loaderIds);
      expect(sq.get('000-bootstrapper')).toBeNull();
      expect(sq.get('bundle-a')).toBeNull();
      expect(sq.get('bundle-b')).toBeNull();
      expect(sq.get('normal-entry')?.body).toBe('body-normal-entry');
    } finally {
      sq.close();
    }

    const byFile = new Map(res.skipped.map(s => [s.file, s]));
    expect(byFile.get('000-bootstrapper.json')?.reason).toBe('ignored:governance-denylist');
    expect(byFile.get('gates.json')?.reason).toBe('ignored:non-instruction-config');
    const bundle = byFile.get('merged-split-import.json');
    expect(bundle?.reason).toBe('ignored:non-instruction-config');
    expect(bundle?.ids).toEqual(['bundle-a', 'bundle-b']);
    expect(byFile.has('normal-entry.json')).toBe(false);
  });

  it('ignores bootstrap gating state files like IndexLoader does', () => {
    fs.writeFileSync(path.join(jsonDir, 'bootstrap.confirmed.json'), JSON.stringify({ confirmedAt: 'x' }));
    fs.writeFileSync(path.join(jsonDir, 'bootstrap.pending.json'), JSON.stringify({ token: 'y' }));
    const res = migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    const files = res.skipped.map(s => s.file);
    expect(files).not.toContain('bootstrap.confirmed.json');
    expect(files).not.toContain('bootstrap.pending.json');
  });

  it('#791 F1: a legacy file with no semanticSummary keeps the same governance hash on both backends', () => {
    // A legacy file: no semanticSummary, and a contentRevision the migration must keep. Its governance fields are
    // present, so the summary is the only field the loader derives (F1 carries that field only; a file missing
    // e.g. priorityTier or changeLog is served with loader defaults the migration does not store).
    const legacy = {
      ...entry('legacy-entry', 'Legacy body text long enough for the loader to derive a summary from.'), contentRevision: 4,
      version: '1.2.0', owner: 'team-a', status: 'approved', priorityTier: 'P3', classification: 'internal',
      lastReviewedAt: '2026-01-01T00:00:00.000Z', nextReviewDue: '2026-04-01T00:00:00.000Z', reviewIntervalDays: 90,
      changeLog: [{ version: '1.2.0', changedAt: '2026-01-01T00:00:00.000Z', summary: 'legacy' }],
    };
    fs.writeFileSync(path.join(jsonDir, 'legacy-entry.json'), JSON.stringify(legacy, null, 2));
    const served = new IndexLoader(jsonDir).load().entries;
    const servedLegacy = served.find(e => e.id === 'legacy-entry');
    expect(servedLegacy?.semanticSummary, 'precondition: the JSON loader serves a derived summary').toBeTruthy();

    expect(migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null }).errors).toEqual([]);
    const sq = new SqliteStore(dbPath);
    try {
      const row = sq.get('legacy-entry');
      // The legacy entry alone: this suite's other fixture files lack governance fields (see above).
      expect(computeGovernanceHashFromEntries([row!]), 'governance hash differs between the JSON and SQLite backends')
        .toBe(computeGovernanceHashFromEntries([servedLegacy!]));
      expect(row?.semanticSummary, 'the sqlite row lacks the summary the JSON backend serves').toBe(servedLegacy?.semanticSummary);
      expect(row?.contentRevision, 'the migration changed content_revision').toBe(4);
    } finally {
      sq.close();
    }
    // The source file is not rewritten: the summary lives only in the migrated row.
    expect(JSON.parse(fs.readFileSync(path.join(jsonDir, 'legacy-entry.json'), 'utf8')).semanticSummary).toBeUndefined();
  });

  it('does not modify the source instruction files', () => {
    const files = ['normal-entry.json', '000-bootstrapper.json', 'merged-split-import.json', 'gates.json'];
    const before = files.map(f => fs.readFileSync(path.join(jsonDir, f), 'utf8'));
    migrateJsonToSqlite(jsonDir, dbPath, { usageSnapshotPath: null });
    const after = files.map(f => fs.readFileSync(path.join(jsonDir, f), 'utf8'));
    expect(after).toEqual(before);
  });
});
