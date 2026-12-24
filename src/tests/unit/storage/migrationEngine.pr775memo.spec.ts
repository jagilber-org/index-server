/**
 * #775: the JSON → SQLite migration stores each file under the id IndexLoader
 * accepted it as, on the loader's cache paths too. With INDEX_SERVER_MEMOIZE
 * a prior in-process load (e.g. the runtime's, before an admin restore) makes
 * the migration's loader answer from its memo cache, and those trace rows
 * must carry the accepted id like the parse path does.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { IndexLoader } from '../../../services/indexLoader.js';
import { planJsonMigration } from '../../../services/storage/migrationEngine.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { SCHEMA_VERSION } from '../../../versioning/schemaVersion.js';

function entry(id: string): Record<string, unknown> {
  const now = '2026-10-01T00:00:00.000Z';
  return {
    id, title: `Entry ${id}`, body: `body-${id}`, priority: 50, audience: 'all', requirement: 'recommended',
    categories: ['test'], contentType: 'instruction', schemaVersion: SCHEMA_VERSION, createdAt: now, updatedAt: now,
  };
}

const MEMO_ENV = ['INDEX_SERVER_MEMOIZE', 'INDEX_SERVER_MEMOIZE_HASH'] as const;

describe('#775: migration ids on the IndexLoader memo-cache paths', () => {
  let jsonDir: string;
  const saved: Partial<Record<(typeof MEMO_ENV)[number], string>> = {};

  beforeEach(() => {
    jsonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr775-memo-'));
    for (const k of MEMO_ENV) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of MEMO_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    try { fs.rmSync(jsonDir, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  it('mtime cache hit: Mixed.Case.json migrates as the loader-sanitized mixed-case', () => {
    process.env.INDEX_SERVER_MEMOIZE = '1';
    reloadRuntimeConfig();
    fs.writeFileSync(path.join(jsonDir, 'Mixed.Case.json'), JSON.stringify(entry('Mixed.Case'), null, 2));
    const runtimeIds = new IndexLoader(jsonDir, undefined, { noWrites: true }).load().entries.map(e => e.id);
    expect(runtimeIds, 'precondition: the loader sanitizes the id').toEqual(['mixed-case']);
    const traced = new IndexLoader(jsonDir, undefined, { noWrites: true, fileTrace: true }).load();
    expect(traced.debug?.trace?.map(d => d.reason), 'precondition: the mtime cache answered').toEqual(['cache-hit']);

    const plan = planJsonMigration(jsonDir);
    expect(plan.errors).toEqual([]);
    expect(plan.entries.map(e => e.id)).toEqual(runtimeIds);
    expect(plan.sourceFiles.get('mixed-case')).toBe('Mixed.Case.json');
  });

  it('content-hash cache hit: the accepted id is carried, not reported as an error', () => {
    process.env.INDEX_SERVER_MEMOIZE = '1';
    process.env.INDEX_SERVER_MEMOIZE_HASH = '1';
    reloadRuntimeConfig();
    const file = path.join(jsonDir, 'Mixed.Case.json');
    fs.writeFileSync(file, JSON.stringify(entry('Mixed.Case'), null, 2));
    const first = new IndexLoader(jsonDir, undefined, { noWrites: true, fileTrace: true }).load();
    expect(first.entries.map(e => e.id)).toEqual(['mixed-case']);
    // Same bytes, new mtime: the mtime/size cache misses and the content hash matches (#794).
    const st = fs.statSync(file);
    fs.utimesSync(file, st.atime, new Date(st.mtimeMs + 10_000));
    const second = new IndexLoader(jsonDir, undefined, { noWrites: true, fileTrace: true }).load();
    expect(second.debug?.trace?.map(d => d.reason), 'precondition: the hash-cache path answered').toEqual(['hash-cache-hit']);

    const plan = planJsonMigration(jsonDir);
    expect(plan.errors).toEqual([]);
    expect(plan.entries.map(e => e.id)).toEqual(['mixed-case']);
  });
});
