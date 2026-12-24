/**
 * Epic #668 S4 acceptance row (Tank): a populated `.revisions/` tree changes
 * no output of the catalog-directory scanners (design §6.1, §14 S4).
 *
 * The populated catalog holds real history from captures, plus a leftover
 * journal intent, a quarantined intent, lock and high-water files, and an
 * events log. The control is a byte copy of the same catalog with `.revisions/`
 * removed. Every scanner must answer the same for both:
 * createZipBackup (backupZip.ts) and listZipInstructionFiles,
 * runAutoBackupOnce (autoBackup.ts), and the indexContext readers
 * getIndexDiagnostics and listArchivedEntries.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { createZipBackup, listZipInstructionFiles } from '../../../services/backupZip.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import type { InstructionEntry } from '../../../models/instruction.js';

const KEYS = ['INDEX_SERVER_REVISION_HISTORY_ENABLED', 'INDEX_SERVER_DIR', 'INDEX_SERVER_BACKUPS_DIR', 'INDEX_SERVER_MUTATION',
  'INDEX_SERVER_STORAGE_BACKEND', 'INDEX_SERVER_AUTO_SEED'] as const;
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
let root: string;
let populated: string;
let control: string;

function entry(id: string, body: string): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return { id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now,
    version: '1.0.0', status: 'approved', owner: 'tester' } as InstructionEntry;
}

beforeAll(() => {
  Object.assign(process.env, { INDEX_SERVER_REVISION_HISTORY_ENABLED: '1', INDEX_SERVER_MUTATION: '1', INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_AUTO_SEED: '0' });
  reloadRuntimeConfig();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 's4-scan-'));
  populated = path.join(root, 'populated');
  fs.mkdirSync(populated);
  const store = new JsonFileStore(populated);
  let n = 0;
  for (const id of ['alpha', 'beta', 'gamma']) {
    store.write(entry(id, `${id} v1`));
    for (let i = 2; i <= 4; i++) store.write(entry(id, `${id} v${i}`), { capture: { opId: `op${++n}`, mutationType: 'patch' } });
  }
  store.archive('gamma', { archiveReason: 'manual', archiveSource: 'archive' });
  const revRoot = path.join(populated, '.revisions');
  expect(fs.readdirSync(path.join(revRoot, 'alpha')).length, 'precondition: history was captured').toBeGreaterThan(0);
  // Leftovers a crash or a running process leaves: an intent, a quarantined intent, a lock, a json-named file deep in the tree.
  fs.mkdirSync(path.join(revRoot, '_journal', '_quarantine'), { recursive: true });
  fs.writeFileSync(path.join(revRoot, '_journal', 'opleft.json'), JSON.stringify({ v: 1, op: 'update', opId: 'opleft', id: 'alpha' }));
  fs.writeFileSync(path.join(revRoot, '_journal', '_quarantine', 'opq.json'), '{ torn');
  fs.mkdirSync(path.join(revRoot, '_locks'), { recursive: true });
  fs.writeFileSync(path.join(revRoot, '_locks', 'beta.lock'), `99999:0 ${os.hostname()} 2026-11-14T00:00:00.000Z`);
  control = path.join(root, 'control');
  fs.cpSync(populated, control, { recursive: true });
  fs.rmSync(path.join(control, '.revisions'), { recursive: true, force: true });
  // Recovery would act on the leftover intent; the scanners must not even see it. Keep both catalogs byte-equal outside .revisions.
});

afterAll(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
});

const norm = (v: unknown, dir: string): unknown => JSON.parse(JSON.stringify(v).split(JSON.stringify(dir).slice(1, -1)).join('<dir>').split(dir.replace(/\\/g, '/')).join('<dir>'));

describe('#668 S4 a populated .revisions/ tree is invisible to every catalog scanner (§6.1)', () => {
  it('createZipBackup / listZipInstructionFiles (backupInstructionsDir): same files, nothing from .revisions', () => {
    const view = (dir: string) => {
      const zip = path.join(root, `${path.basename(dir)}-${Date.now()}.zip`);
      const r = createZipBackup(dir, zip);
      return { count: r.fileCount, files: listZipInstructionFiles(zip).sort() };
    };
    const p = view(populated);
    expect(p.files.length, 'precondition: the zip holds the catalog').toBe(2);
    expect(p).toEqual(view(control));
    expect(p.files.some(f => /revisions|_journal|\.lock/.test(f)), 'the zip picked up revision-tree files').toBe(false);
  });

  it('runAutoBackupOnce (autoBackup.ts): the backup holds the same files', async () => {
    const { runAutoBackupOnce } = await import('../../../services/autoBackup.js');
    const view = (dir: string): string[] => {
      Object.assign(process.env, { INDEX_SERVER_DIR: dir, INDEX_SERVER_BACKUPS_DIR: path.join(root, `backups-${path.basename(dir)}`) });
      reloadRuntimeConfig();
      const out = runAutoBackupOnce();
      expect(out, `precondition: no auto-backup was taken of ${path.basename(dir)}`).toBeTruthy();
      return (fs.statSync(out!).isDirectory() ? fs.readdirSync(out!) : listZipInstructionFiles(out!)).filter(f => f !== 'manifest.json').sort();
    };
    const p = view(populated);
    expect(p.length, 'precondition: the auto-backup holds the catalog').toBeGreaterThanOrEqual(2);
    expect(p).toEqual(view(control));
  });

  it('indexContext readers (getIndexDiagnostics, listArchivedEntries): same answers', async () => {
    const ctx = await import('../../../services/indexContext.js');
    const view = (dir: string) => {
      process.env.INDEX_SERVER_DIR = dir; reloadRuntimeConfig();
      ctx._resetIndexContextStateForTests?.();
      ctx.invalidate();
      const diag = ctx.getIndexDiagnostics() as Record<string, unknown>;
      const pick = Object.fromEntries(Object.entries(diag).filter(([, v]) => typeof v === 'number' || Array.isArray(v)));
      return norm({ diag: pick, archived: ctx.listArchivedEntries().map(e => e.id).sort() }, dir);
    };
    const p = view(populated) as { diag: Record<string, unknown>; archived: string[] };
    expect(p.archived, 'precondition: the archived listing sees gamma').toEqual(['gamma']);
    expect(Object.keys(p.diag).length, 'precondition: diagnostics returned counts').toBeGreaterThan(0);
    expect(p).toEqual(view(control));
  });
});
