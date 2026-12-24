/**
 * Review round 3, R3-1 (#872): a run that changes an existing entry's catalog
 * so that the client could show fewer entries is gated, per client: the plan
 * says so, non-interactive apply needs --replace, and the interactive wizard
 * asks a confirmation (default No) naming both folders and both counts. A
 * count that cannot be read counts as "could lose entries". For a moved data
 * folder the message names the database that still holds the entries and how
 * to keep using it. Temp dirs only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { formatSetupPlan, mergeOptionsFor, planSetup, resolveSetupTargets, type SetupPlanItem } from '../../../services/mcpConfig/setupPlan';
import { runInteractive, type SetupPrompts } from '../../../services/mcpConfig/setupInteractive';
import { defaultCatalogDbPath, legacyDbPath } from '../../../config/storageBackendChoice';

const req = createRequire(__filename);
type Db = { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void };
const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => Db };

let base: string;
let home: string;
let state: string;
let ws: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-r4-'));
  home = path.join(base, 'home');
  state = path.join(base, 'state');
  ws = path.join(base, 'ws');
  for (const d of [home, state, ws]) fs.mkdirSync(d, { recursive: true });
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

const fwd = (p: string) => p.split(path.sep).join('/');
function write(file: string, text = 'x'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function makeDb(file: string, ids: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE instructions (id TEXT PRIMARY KEY, body TEXT)');
  for (const id of ids) db.prepare('INSERT INTO instructions (id, body) VALUES (?, ?)').run(id, 'b');
  db.close();
}
function seedCatalog(dir: string): void { write(path.join(dir, '000-bootstrapper.json'), JSON.stringify({ id: '000-bootstrapper', body: 'seed' })); }
function userEntry(dir: string, id: string): void { write(path.join(dir, `${id}.json`), JSON.stringify({ id, body: 'mine' })); }
const LAUNCH = { type: 'stdio', command: 'node', args: ['x.js'], tools: ['*'] };
function clientFile(file: string, entry: Record<string, unknown>): void {
  write(file, JSON.stringify({ mcpServers: { 'index-server': entry } }, null, 2));
}
const copilotPath = () => path.join(home, '.copilot', 'mcp-config.json');
const claudePath = () => path.join(home, '.claude.json');
function plan(targets: string[], root: string, settings: string[] = ['root']): SetupPlanItem[] {
  const t = resolveSetupTargets({ targets, scope: 'user', home, copilotHome: path.join(home, '.copilot'), claudeConfigDir: home });
  return planSetup(t, { root, profile: 'default', storageBackend: 'sqlite', home, claudeConfigDir: home, copilotHome: path.join(home, '.copilot') }, mergeOptionsFor(settings), { stateRoot: state, cwd: ws });
}

describe('R3-1: a catalog change that could hide entries is gated, per client', () => {
  it('moved data folder (database per catalog): the plan names both folders, both counts and the old database; --replace is needed', () => {
    const oldDir = path.join(base, 'C', 'instructions');
    const oldDb = defaultCatalogDbPath(state, oldDir);
    makeDb(oldDb, ['user-charlie']);
    clientFile(copilotPath(), { ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(oldDir) } });
    // The user moved C to C2: the folder is gone, the database under the state folder is not.
    const newRoot = path.join(base, 'C2');
    seedCatalog(path.join(newRoot, 'instructions'));
    const [item] = plan(['copilot'], newRoot);
    expect(item.needsReplace).toBe(true);
    expect(item.catalogRisk).toBeDefined();
    const text = formatSetupPlan([item]).join('\n');
    expect(text).toContain(oldDir);
    expect(text).toContain(path.join(newRoot, 'instructions'));
    expect(text).toMatch(/1 entry/);
    expect(text).toMatch(/0 entries/);
    expect(text).toContain(oldDb);
    expect(text).toMatch(/INDEX_SERVER_SQLITE_PATH/);
  });

  it('two clients on different catalogs: --root A gates only the client on B', () => {
    const a = path.join(base, 'A');
    const b = path.join(base, 'B');
    for (const [dir, id] of [[a, 'user-alpha'], [b, 'user-bravo']] as const) { seedCatalog(path.join(dir, 'instructions')); userEntry(path.join(dir, 'instructions'), id); }
    clientFile(copilotPath(), { ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(path.join(a, 'instructions')), INDEX_SERVER_STORAGE_BACKEND: 'json' } });
    clientFile(claudePath(), { ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(path.join(b, 'instructions')), INDEX_SERVER_STORAGE_BACKEND: 'json' } });
    const items = plan(['copilot', 'claude-code'], a);
    const copilot = items.find(i => i.target.path === copilotPath())!;
    const claude = items.find(i => i.target.path === claudePath())!;
    expect(copilot.catalogRisk).toBeUndefined();
    expect(copilot.needsReplace).toBeFalsy();
    // Same count (1 -> 1), but user-bravo is not in A: the client would lose it.
    expect(claude.catalogRisk).toBeDefined();
    expect(claude.needsReplace).toBe(true);
    expect(formatSetupPlan([claude]).join('\n')).toMatch(/user-bravo/);
  });

  it('a catalog whose count cannot be read (damaged database) is treated as "could lose entries", and the plan says so', () => {
    const oldDir = path.join(base, 'D', 'instructions');
    seedCatalog(oldDir);
    const db = path.join(base, 'D', 'data', 'index.db');
    write(db, 'this is not a sqlite database, it is damaged');
    clientFile(copilotPath(), { ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(oldDir), INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: fwd(db) } });
    const [item] = plan(['copilot'], path.join(base, 'E'));
    expect(item.needsReplace).toBe(true);
    expect(formatSetupPlan([item]).join('\n')).toMatch(/could not be read/);
  });

  it('a locked database: a 1.42 SQLite catalog whose shared database is locked is "could lose entries" on a move, and kept on a plain re-run', () => {
    const dir = path.join(base, 'L', 'instructions');
    seedCatalog(dir);
    makeDb(legacyDbPath(state), ['user-alpha', 'user-beta']);
    clientFile(copilotPath(), { ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(dir), INDEX_SERVER_STORAGE_BACKEND: 'sqlite' } });
    const lock = new DatabaseSync(legacyDbPath(state));
    lock.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
    try {
      const [moved] = plan(['copilot'], path.join(base, 'M'));
      expect(moved.needsReplace).toBe(true);
      expect(moved.catalogRisk?.lost).toBe('unknown');
      expect(formatSetupPlan([moved]).join('\n')).toMatch(/could not be read/);
      const [same] = plan(['copilot'], path.join(base, 'L'), []);
      expect(same.catalogRisk).toBeUndefined();
      expect((same.entry.env as Record<string, string>).INDEX_SERVER_SQLITE_PATH).toBeUndefined();
    } finally {
      lock.exec('COMMIT');
      lock.close();
    }
  });

  it('a catalog copied to the new root with the same entries is not gated', () => {
    const a = path.join(base, 'A', 'instructions');
    const a2 = path.join(base, 'A2', 'instructions');
    for (const d of [a, a2]) { seedCatalog(d); userEntry(d, 'user-alpha'); }
    clientFile(copilotPath(), { ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(a), INDEX_SERVER_STORAGE_BACKEND: 'json' } });
    const [item] = plan(['copilot'], path.join(base, 'A2'));
    expect(item.catalogRisk).toBeUndefined();
  });

  it('interactive: a typed root that hides entries asks a confirmation naming both folders and counts, default No; No writes nothing', async () => {
    const a = path.join(base, 'A');
    seedCatalog(path.join(a, 'instructions'));
    userEntry(path.join(a, 'instructions'), 'user-alpha');
    clientFile(copilotPath(), { ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(path.join(a, 'instructions')), INDEX_SERVER_STORAGE_BACKEND: 'json' } });
    const asked: Array<{ message: string; default?: boolean }> = [];
    const prompts: SetupPrompts = {
      select: async o => (/^Storage/.test(o.message) ? 'json' : /^Dashboard transport/.test(o.message) ? 'http' : /^Dashboard host/.test(o.message) ? '127.0.0.1' : /^Configuration scope/.test(o.message) ? 'user' : 'apply') as never,
      checkbox: async () => ['copilot'] as never,
      confirm: async o => { asked.push(o); return /semantic/i.test(o.message) ? false : /^Write/.test(o.message); },
      input: async o => (/^Base directory/.test(o.message) ? path.join(base, 'Z') : o.default ?? ''),
    };
    const outcome = await runInteractive(prompts, { log: () => undefined }, { cwd: ws, defaultRoot: path.join(base, 'data'), home, copilotHome: path.join(home, '.copilot'), appData: path.join(home, 'AppData', 'Roaming'), stateRoot: state });
    const gate = asked.find(q => q.message.includes(path.join(a, 'instructions')));
    expect(gate, JSON.stringify(asked.map(q => q.message))).toBeDefined();
    expect(gate!.message).toContain(path.join(base, 'Z', 'instructions'));
    expect(gate!.message).toMatch(/1 entry/);
    expect(gate!.message).toMatch(/0 entries/);
    expect(gate!.default).toBe(false);
    expect(outcome.action).toBe('cancel');
  });
});
