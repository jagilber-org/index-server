/**
 * Round 5 of the installer (#872), after the storage decision rewrite
 * (#867, fix/150-sqlite-round3):
 *  - `.index-server-catalog` in a catalog folder is index-server's own file:
 *    proof for both wizards, removed with the catalog, and never enough on
 *    its own to delete a user's files around it;
 *  - a chosen database the server reports as `unusable` means "the count
 *    cannot be read", never "count the folder instead".
 * Temp dirs only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { checkSetupRoot, indexServerProof } from '../../../services/mcpConfig/dataRoot';
import { applyUninstallPlan, planUninstall, type UninstallSelection } from '../../../services/mcpConfig/uninstallPlan';
import { locateCatalog } from '../../../services/mcpConfig/catalogLocation';
import { formatSetupPlan, mergeOptionsFor, planSetup, resolveSetupTargets } from '../../../services/mcpConfig/setupPlan';
import { CATALOG_MARKER } from '../../../config/storageBackendChoice';

const req = createRequire(__filename);
type Db = { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void };
const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => Db };

let base: string;
let home: string;
let state: string;
let ws: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-r5-'));
  home = path.join(base, 'home');
  state = path.join(base, 'state');
  ws = path.join(base, 'ws');
  for (const d of [home, state, ws]) fs.mkdirSync(d, { recursive: true });
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

function write(file: string, text = 'x'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const fwd = (p: string) => p.split(path.sep).join('/');
const marker = (dir: string) => write(path.join(dir, CATALOG_MARKER), JSON.stringify({ db: '0123456789abcdef' }));
const ALL: UninstallSelection = { clients: [], data: ['env', 'certs', 'logs', 'metrics', 'model-cache', 'embeddings', 'state', 'feedback', 'messaging', 'audit', 'instructions', 'sqlite', 'backups', 'base'], packages: [], deleteProtected: true };

describe('.index-server-catalog is index-server\'s own file', () => {
  it('counts as proof for both wizards', () => {
    const root = path.join(base, 'idx');
    marker(path.join(root, 'instructions'));
    expect(indexServerProof(root)).toMatch(/index-server-catalog/);
    expect(checkSetupRoot(root, { home }).ok).toBe(true);
  });

  it('is removed with the catalog: base --delete-data empties a folder that holds only index-server files', () => {
    const root = path.join(base, 'idx');
    const dir = path.join(root, 'instructions');
    marker(dir);
    write(path.join(dir, '000-bootstrapper.json'), JSON.stringify({ id: '000-bootstrapper', body: 'seed' }));
    write(path.join(dir, 'user-alpha.json'), JSON.stringify({ id: 'user-alpha', body: 'mine' }));
    applyUninstallPlan(planUninstall({ root, workspace: ws, home, cwd: ws }, ALL), { home, cwd: ws });
    expect(fs.existsSync(path.join(dir, CATALOG_MARKER))).toBe(false);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('a marker copied into a user\'s folder does not get the user\'s own files deleted', () => {
    const proj = path.join(base, 'proj');
    marker(path.join(proj, 'instructions'));
    const mine = ['instructions/notes.md', 'logs/myapp.log', 'certs/my.pem', 'data/customer.csv', 'backups/2025.zip', 'metrics/grafana.json', 'feedback/survey.txt', 'report.docx'];
    for (const f of mine) write(path.join(proj, f), 'mine');
    const p = planUninstall({ root: proj, workspace: ws, home, cwd: ws }, ALL);
    applyUninstallPlan(p, { home, cwd: ws });
    for (const f of mine) expect(fs.existsSync(path.join(proj, f)), f).toBe(true);
    // The catalog folder holds a user's file, so it is kept whole, marker included.
    expect(fs.existsSync(path.join(proj, 'instructions', CATALOG_MARKER))).toBe(true);
  });
});

describe('an unusable database means the count cannot be read', () => {
  function newerSchemaDb(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT); INSERT INTO metadata VALUES ('schema_version', '99'); CREATE TABLE instructions (id TEXT PRIMARY KEY, body TEXT); INSERT INTO instructions VALUES ('user-alpha', 'b');");
    db.close();
  }

  it('locateCatalog reports it as unreadable and does not count the folder instead', () => {
    const dir = path.join(base, 'U', 'instructions');
    write(path.join(dir, 'user-folder.json'), JSON.stringify({ id: 'user-folder', body: 'b' }));
    const db = path.join(base, 'U', 'data', 'index.db');
    newerSchemaDb(db);
    const c = locateCatalog({ INDEX_SERVER_DIR: fwd(dir), INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: fwd(db) }, { stateRoot: state, cwd: ws });
    expect(c.backend).toBe('sqlite');
    expect(c.unreadable).toMatch(/cannot be used \(it was written by a newer index-server/);
    expect(c.ids).toBeUndefined();
    // Not the folder's 1 entry: the server will not serve the folder from this database.
    expect(c.entries).toBe(0);
  });

  it('a run that moves such a catalog is gated as "could lose entries"', () => {
    const dir = path.join(base, 'U', 'instructions');
    write(path.join(dir, '000-bootstrapper.json'), JSON.stringify({ id: '000-bootstrapper', body: 'seed' }));
    const db = path.join(base, 'U', 'data', 'index.db');
    newerSchemaDb(db);
    write(path.join(home, '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: { 'index-server': { type: 'stdio', command: 'node', args: ['x.js'], tools: ['*'], env: { INDEX_SERVER_DIR: fwd(dir), INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: fwd(db) } } } }));
    const targets = resolveSetupTargets({ targets: ['copilot'], scope: 'user', home, copilotHome: path.join(home, '.copilot') });
    const [item] = planSetup(targets, { root: path.join(base, 'V'), profile: 'default', storageBackend: 'sqlite' }, mergeOptionsFor(['root']), { stateRoot: state, cwd: ws });
    expect(item.catalogRisk?.lost).toBe('unknown');
    expect(item.needsReplace).toBe(true);
    expect(formatSetupPlan([item]).join('\n')).toMatch(/newer index-server/);
  });

  // A corrupt database (not SQLite at all) is no longer skipped by the
  // decision: it is chosen and marked unusable. The wizard learns that from
  // the choice, not by opening the file again (#867 release check).
  function corruptDb(file: string): void {
    write(file, 'this is not a SQLite database, it is damaged '.repeat(200));
  }

  it('a corrupt chosen database: locateCatalog takes "cannot be used" from the server\'s choice', () => {
    const dir = path.join(base, 'C', 'instructions');
    write(path.join(dir, 'user-folder.json'), JSON.stringify({ id: 'user-folder', body: 'b' }));
    const db = path.join(base, 'C', 'data', 'index.db');
    corruptDb(db);
    const c = locateCatalog({ INDEX_SERVER_DIR: fwd(dir), INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: fwd(db) }, { stateRoot: state, cwd: ws });
    expect(c.backend).toBe('sqlite');
    expect(fold(c.sqlitePath)).toBe(fold(db));
    expect(c.unreadable).toMatch(/cannot be used \(/);
    expect(c.ids).toBeUndefined();
    expect(c.entries).toBe(0);
  });

  it('a run that moves a catalog with a corrupt chosen database is gated as "could lose entries"', () => {
    const dir = path.join(base, 'C', 'instructions');
    write(path.join(dir, '000-bootstrapper.json'), JSON.stringify({ id: '000-bootstrapper', body: 'seed' }));
    const db = path.join(base, 'C', 'data', 'index.db');
    corruptDb(db);
    write(path.join(home, '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: { 'index-server': { type: 'stdio', command: 'node', args: ['x.js'], tools: ['*'], env: { INDEX_SERVER_DIR: fwd(dir), INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: fwd(db) } } } }));
    const targets = resolveSetupTargets({ targets: ['copilot'], scope: 'user', home, copilotHome: path.join(home, '.copilot') });
    const [item] = planSetup(targets, { root: path.join(base, 'D'), profile: 'default', storageBackend: 'sqlite' }, mergeOptionsFor(['root']), { stateRoot: state, cwd: ws });
    expect(item.catalogRisk?.lost).toBe('unknown');
    expect(item.needsReplace).toBe(true);
    expect(formatSetupPlan([item]).join('\n')).toMatch(/cannot be used/);
  });
});

const fold = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
