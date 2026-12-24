/**
 * Phase E1 (spec 006-archive-lifecycle) — shared backup helper test.
 *
 * #867: the backup now calls `ensureLoaded()` before copying, so it can never
 * copy a catalog that is not prepared yet (924a97a2). These rows used to mock
 * `indexContext` and `runtimeConfig`; the mock had no `ensureLoaded`, and a
 * longer mock would only test the mock. They now run against the real catalog
 * modules, pointed at a temp JSON catalog through the environment.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import AdmZip from 'adm-zip';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { invalidate } from '../../../services/indexContext';
import { backupInstructionsDir } from '../../../services/instructionsBackup';

const ENV = ['INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_AUTO_SEED'];
const saved: Record<string, string | undefined> = {};
for (const k of ENV) saved[k] = process.env[k];

let tmpRoot: string;
let backupsDir: string;
let instructionsDir: string;

/** A record the loader accepts, so the catalog really holds it. */
function writeEntry(id: string) {
  fs.writeFileSync(path.join(instructionsDir, `${id}.json`), JSON.stringify({
    id, title: `t ${id}`, body: `body ${id}`, version: '1.0.0', priority: 50, audience: 'all',
    requirement: 'optional', categories: ['test'], sourceHash: 'a'.repeat(64), schemaVersion: '4.0.0',
  }));
}

/** Instruction records in the zip. The loader's own side files (_manifest.json, _skipped.json) are not records. */
function zipNames(zipPath: string): string[] {
  return new AdmZip(zipPath).getEntries().map(e => e.entryName.replace(/\\/g, '/')).filter(n => !path.basename(n).startsWith('_')).sort();
}

describe('backupInstructionsDir', () => {
  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-helper-'));
    backupsDir = path.join(tmpRoot, 'backups');
    instructionsDir = path.join(tmpRoot, 'instructions');
    fs.mkdirSync(instructionsDir, { recursive: true });
    writeEntry('alpha');
    writeEntry('beta');
    process.env.INDEX_SERVER_DIR = instructionsDir;
    process.env.INDEX_SERVER_BACKUPS_DIR = backupsDir;
    process.env.INDEX_SERVER_STORAGE_BACKEND = 'json';
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    reloadRuntimeConfig();
    invalidate();
  });

  afterEach(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* swallow */ }
  });

  afterAll(() => {
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    invalidate();
  });

  it('creates a zip under the configured backupsDir with the expected name shape and the catalog records', () => {
    const zipPath = backupInstructionsDir();
    expect(fs.existsSync(zipPath)).toBe(true);
    expect(path.dirname(zipPath)).toBe(backupsDir);
    expect(path.basename(zipPath)).toMatch(/^instructions-\d{4}-\d{2}-\d{2}-\d{4}(?:-\d+)?\.zip$/);
    expect(zipNames(zipPath)).toEqual(['alpha.json', 'beta.json']);
  });

  it('holds every id it is asked to protect', () => {
    const zipPath = backupInstructionsDir(['alpha', 'beta']);
    expect(zipNames(zipPath)).toEqual(expect.arrayContaining(['alpha.json', 'beta.json']));
  });

  it('appends a numeric suffix on filename collision', () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '').replace('T', '-').slice(0, 15);
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.writeFileSync(path.join(backupsDir, `instructions-${stamp}.zip`), Buffer.alloc(0));
    const zipPath = backupInstructionsDir();
    expect(path.basename(zipPath)).toMatch(/^instructions-\d{4}-\d{2}-\d{2}-\d{4}-\d+\.zip$/);
    expect(fs.existsSync(zipPath)).toBe(true);
  });

  it('handles a missing instructions directory without throwing (real ensureLoaded)', () => {
    fs.rmSync(instructionsDir, { recursive: true, force: true });
    invalidate();
    const zipPath = backupInstructionsDir();
    expect(fs.existsSync(zipPath)).toBe(true);
    expect(zipNames(zipPath)).toEqual([]);
  });
});
