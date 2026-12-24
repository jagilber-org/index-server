/**
 * #867 F002: the sqlite-vec extension path check must accept the layouts npm
 * actually produces and still refuse a binary outside the resolved dependency.
 *
 * The old check required the binary under `<index-server>/node_modules`. npm
 * hoists `sqlite-vec` and `sqlite-vec-<os>-<arch>` to the consumer's
 * `node_modules`, so every installed copy refused the extension and the
 * factory fell back to JSON (measured with the packed tarball:
 * "sqlite-vec extension path escapes node_modules").
 *
 * The rule now: the real path of the binary must equal the real path of
 * `<nm>/sqlite-vec-<os>-<arch>/vec0.<ext>` for a `node_modules` directory on
 * the ancestor chain of the real sqlite-vec package, which is exactly where
 * Node's resolution from sqlite-vec looks (NODE_PATH and global folders are
 * not on it).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isTrustedSqliteVecPath } from '../../../services/storage/sqliteEmbeddingStore.js';

const PKG = 'sqlite-vec-windows-x64';
const FILE = 'vec0.dll';
let root: string;

function mk(...parts: string[]): string {
  const p = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'x');
  return p;
}

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-f002-')); });
afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('#867 F002 isTrustedSqliteVecPath', () => {
  it('accepts the hoisted npm layout (consumer/node_modules/<platform pkg>)', () => {
    const vecDir = path.dirname(mk('consumer', 'node_modules', 'sqlite-vec', 'index.cjs'));
    const ext = mk('consumer', 'node_modules', PKG, FILE);
    expect(isTrustedSqliteVecPath(ext, vecDir, PKG)).toBe(true);
  });

  it('accepts the nested layout (sqlite-vec/node_modules/<platform pkg>)', () => {
    const vecDir = path.dirname(mk('consumer', 'node_modules', 'sqlite-vec', 'index.cjs'));
    const ext = mk('consumer', 'node_modules', 'sqlite-vec', 'node_modules', PKG, FILE);
    expect(isTrustedSqliteVecPath(ext, vecDir, PKG)).toBe(true);
  });

  it('accepts a layout hoisted further up (workspace root node_modules)', () => {
    const vecDir = path.dirname(mk('ws', 'packages', 'app', 'node_modules', 'sqlite-vec', 'index.cjs'));
    const ext = mk('ws', 'node_modules', PKG, FILE);
    expect(isTrustedSqliteVecPath(ext, vecDir, PKG)).toBe(true);
  });

  it('refuses a binary outside any node_modules on the chain', () => {
    const vecDir = path.dirname(mk('consumer', 'node_modules', 'sqlite-vec', 'index.cjs'));
    expect(isTrustedSqliteVecPath(mk('evil', FILE), vecDir, PKG)).toBe(false);
    expect(isTrustedSqliteVecPath(mk('evil', 'node_modules', PKG, FILE), vecDir, PKG), 'a node_modules off the chain (NODE_PATH-style)').toBe(false);
  });

  it('refuses a wrong package name or file name, and a missing file', () => {
    const vecDir = path.dirname(mk('consumer', 'node_modules', 'sqlite-vec', 'index.cjs'));
    expect(isTrustedSqliteVecPath(mk('consumer', 'node_modules', 'not-sqlite-vec', FILE), vecDir, PKG)).toBe(false);
    expect(isTrustedSqliteVecPath(mk('consumer', 'node_modules', PKG, 'other.dll'), vecDir, PKG)).toBe(false);
    expect(isTrustedSqliteVecPath(path.join(root, 'consumer', 'node_modules', PKG, FILE), vecDir, PKG)).toBe(false);
  });

  it('accepts the real dependency of this checkout', async () => {
    const { getLoadablePath } = await import('sqlite-vec');
    const vecDir = path.dirname(require.resolve('sqlite-vec'));
    const pkg = path.basename(path.dirname(getLoadablePath()));
    expect(isTrustedSqliteVecPath(getLoadablePath(), vecDir, pkg)).toBe(true);
  });
});
