/**
 * #867: a canonical seed refresh must not overwrite a seed the user edited.
 *
 * autoSeedBootstrap refreshes an on-disk seed whose sourceHash differs from the
 * canonical body, so seeds track the current release. Before #867 it could not
 * tell an unmodified older copy from a user's edit, and overwrote both. The
 * seeder writes seed files without a changeLog, every edit through the server
 * adds one, and a hand edit leaves a body that no longer hashes to its own
 * sourceHash. Those two signals mark a local edit; an unmodified older copy has
 * neither, and is still refreshed.
 *
 * Measured with the 1.42.4 and 1.50.0 builds before this change: an unmodified
 * 1.42.4 seed has no changeLog and a body that hashes to its sourceHash, and the
 * 1.50 schema migration rewrites it without adding a changeLog.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { autoSeedBootstrap } from '../../../services/seedBootstrap';
import { computeBodyIntegrityHash } from '../../../services/bodyHash';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import { invalidate } from '../../../services/indexContext';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-local-edits-'));
afterAll(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });

const SEED = '002-content-model.json';
const OLD_BODY = '# Content model from an earlier release\n\nThis body is not the current canonical one.';

function freshCatalog(): string {
  const dir = fs.mkdtempSync(path.join(ROOT, 'cat-'));
  process.env.INDEX_SERVER_DIR = dir;
  reloadRuntimeConfig(); invalidate();
  const first = autoSeedBootstrap();
  expect(first.created, JSON.stringify(first)).toContain(SEED);
  return dir;
}
function read(file: string): Record<string, unknown> { return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>; }
function write(file: string, rec: Record<string, unknown>): void { fs.writeFileSync(file, JSON.stringify(rec, null, 2)); }

describe('#867 seed refresh keeps local edits', () => {
  beforeEach(() => {
    delete process.env.INDEX_SERVER_AUTO_SEED;
    process.env.INDEX_SERVER_MUTATION = '1';
  });

  it('refreshes an unmodified copy of an earlier canonical seed (control)', () => {
    const dir = freshCatalog();
    const file = path.join(dir, SEED);
    const canonical = read(file);
    write(file, { ...canonical, body: OLD_BODY, sourceHash: computeBodyIntegrityHash(OLD_BODY) });
    const summary = autoSeedBootstrap();
    expect(summary.upgraded, JSON.stringify(summary)).toContain(SEED);
    expect(summary.localEdits ?? []).not.toContain(SEED);
    expect(read(file).body).toBe(canonical.body);
  });

  it('keeps a seed edited through the server (it has a changeLog)', () => {
    const dir = freshCatalog();
    const file = path.join(dir, SEED);
    const canonical = read(file);
    const edited = OLD_BODY + '\n\nA team note added with index_dispatch patch.';
    write(file, {
      ...canonical, body: edited, sourceHash: computeBodyIntegrityHash(edited), version: '1.0.1',
      changeLog: [
        { version: '1.0.0', changedAt: '2026-01-01T00:00:00.000Z', summary: 'initial import' },
        { version: '1.0.1', changedAt: '2026-01-02T00:00:00.000Z', summary: 'team note' },
      ],
    });
    const summary = autoSeedBootstrap();
    expect(summary.localEdits, JSON.stringify(summary)).toContain(SEED);
    expect(summary.upgraded).not.toContain(SEED);
    const after = read(file);
    expect(after.body).toBe(edited);
    expect(after.version).toBe('1.0.1');
  });

  it('keeps a seed edited by hand (its body no longer matches its sourceHash)', () => {
    const dir = freshCatalog();
    const file = path.join(dir, SEED);
    const canonical = read(file);
    const handEdited = OLD_BODY + '\n\nEdited in a text editor.';
    write(file, { ...canonical, body: handEdited, sourceHash: computeBodyIntegrityHash(OLD_BODY) });
    const summary = autoSeedBootstrap();
    expect(summary.localEdits, JSON.stringify(summary)).toContain(SEED);
    expect(summary.upgraded).not.toContain(SEED);
    expect(read(file).body).toBe(handEdited);
  });

  it('a refreshed seed carries no changeLog, so a later canonical change still applies', () => {
    const dir = freshCatalog();
    const file = path.join(dir, SEED);
    const canonical = read(file);
    for (const round of [1, 2]) {
      const old = `${OLD_BODY}\n\nround ${round}`;
      write(file, { ...read(file), body: old, sourceHash: computeBodyIntegrityHash(old) });
      const summary = autoSeedBootstrap();
      expect(summary.upgraded, `round ${round}: ${JSON.stringify(summary)}`).toContain(SEED);
      const after = read(file);
      expect(after.body).toBe(canonical.body);
      expect(after.changeLog, `round ${round}: the seeder wrote a changeLog`).toBeUndefined();
    }
  });

  it('leaves an unmodified current seed alone and reports no local edits', () => {
    const dir = freshCatalog();
    const before = fs.readFileSync(path.join(dir, SEED), 'utf8');
    const summary = autoSeedBootstrap();
    expect(summary.upgraded).toEqual([]);
    expect(summary.localEdits ?? []).toEqual([]);
    expect(fs.readFileSync(path.join(dir, SEED), 'utf8')).toBe(before);
  });
});
