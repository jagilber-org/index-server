/**
 * Review round 2 of the installer (#872; reports/review-installer.md "Round 2"),
 * one describe per finding. Temp dirs only; every client file, state root and
 * data folder lives under the test's own temp folder.
 *
 * R2-B1 here uses small SQLite files with the server's `instructions` table, so
 * the server's own decision code (resolveStorageBackend) answers exactly as it
 * would for a real catalog. The real-server version is
 * src/tests/integration/setupWizardCatalogKept.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { resolveConfigTargets, writeServerEntry } from '../../../services/mcpConfig';
import { commitClientEdit } from '../../../services/mcpConfig/safeWrite';
import { parseTomlText } from '../../../services/mcpConfig/toml';
import { maskArgs, maskSecretValues } from '../../../services/mcpConfig/legacyMigration';
import {
  defaultSetupRoot, describeParseError, diffEntry, existingDataRoot, formatSetupPlan, mergeOptionsFor, mergeWithExisting,
  planDrift, planSetup, resolveSetupTargets, type SetupPlanItem,
} from '../../../services/mcpConfig/setupPlan';
import { locateCatalog } from '../../../services/mcpConfig/catalogLocation';
import { checkDataRoot, checkSetupRoot, indexServerProof, ROOT_MARKER } from '../../../services/mcpConfig/dataRoot';
import { applyUninstallPlan, formatUninstallPlan, planUninstall, type UninstallSelection } from '../../../services/mcpConfig/uninstallPlan';
import { acquireWizardLock } from '../../../services/mcpConfig/wizardLock';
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
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-r3-'));
  home = path.join(base, 'home');
  state = path.join(base, 'state');
  ws = path.join(base, 'ws');
  for (const d of [home, state, ws]) fs.mkdirSync(d, { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function write(file: string, text = 'x'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const fwd = (p: string) => p.split(path.sep).join('/');

/** A catalog database as the server writes it, holding these user entry ids. */
function makeDb(file: string, ids: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE instructions (id TEXT PRIMARY KEY, body TEXT)');
  for (const id of ids) db.prepare('INSERT INTO instructions (id, body) VALUES (?, ?)').run(id, 'b');
  db.close();
}
/** The seed files every index-server start writes into the catalog folder. */
function seedCatalog(dir: string): void {
  write(path.join(dir, '000-bootstrapper.json'), JSON.stringify({ id: '000-bootstrapper', body: 'seed' }));
}
function userEntry(dir: string, id: string): void {
  write(path.join(dir, `${id}.json`), JSON.stringify({ id, body: 'mine' }));
}
function copilotFile(entry: Record<string, unknown>): string {
  const file = path.join(home, '.copilot', 'mcp-config.json');
  write(file, JSON.stringify({ mcpServers: { 'index-server': entry } }, null, 2));
  return file;
}
function plan(root: string, settings: string[] = [], storageBackend: 'json' | 'sqlite' = 'sqlite'): SetupPlanItem {
  const targets = resolveSetupTargets({ targets: ['copilot'], scope: 'user', home, copilotHome: path.join(home, '.copilot') });
  return planSetup(targets, { root, profile: 'default', storageBackend }, mergeOptionsFor(settings), { stateRoot: state, cwd: ws })[0];
}
const LAUNCH = { type: 'stdio', command: 'node', args: ['x.js'], tools: ['*'] };

describe('R2-B1: a re-run never changes which catalog an existing install uses', () => {
  const layouts: Array<{ name: string; build: (root: string) => Record<string, string>; expectBackend: 'json' | 'sqlite'; db?: (root: string) => string }> = [
    {
      name: '1.42 SQLite with --root (entries in the shared <state>/data/index.db, no INDEX_SERVER_SQLITE_PATH)',
      build: root => { seedCatalog(path.join(root, 'instructions')); makeDb(legacyDbPath(state), ['user-alpha', 'user-beta']); return { INDEX_SERVER_DIR: fwd(path.join(root, 'instructions')), INDEX_SERVER_STORAGE_BACKEND: 'sqlite' }; },
      expectBackend: 'sqlite', db: () => legacyDbPath(state),
    },
    {
      name: '1.42 SQLite through the experimental profile (no backend variable)',
      build: root => { seedCatalog(path.join(root, 'instructions')); makeDb(legacyDbPath(state), ['user-alpha', 'user-beta']); return { INDEX_SERVER_DIR: fwd(path.join(root, 'instructions')), INDEX_SERVER_PROFILE: 'experimental' }; },
      expectBackend: 'sqlite', db: () => legacyDbPath(state),
    },
    {
      name: '1.50 database per catalog (no backend variable, no path)',
      build: root => { seedCatalog(path.join(root, 'instructions')); makeDb(defaultCatalogDbPath(state, path.join(root, 'instructions')), ['user-alpha', 'user-beta']); return { INDEX_SERVER_DIR: fwd(path.join(root, 'instructions')) }; },
      expectBackend: 'sqlite', db: root => defaultCatalogDbPath(state, path.join(root, 'instructions')),
    },
    {
      name: '1.42 JSON with --root',
      build: root => { const dir = path.join(root, 'instructions'); seedCatalog(dir); userEntry(dir, 'user-alpha'); userEntry(dir, 'user-beta'); return { INDEX_SERVER_DIR: fwd(dir) }; },
      expectBackend: 'json',
    },
    {
      name: 'explicit INDEX_SERVER_SQLITE_PATH elsewhere',
      build: root => { seedCatalog(path.join(root, 'instructions')); const db = path.join(base, 'elsewhere', 'mine.db'); makeDb(db, ['user-alpha', 'user-beta']); return { INDEX_SERVER_DIR: fwd(path.join(root, 'instructions')), INDEX_SERVER_STORAGE_BACKEND: 'sqlite', INDEX_SERVER_SQLITE_PATH: fwd(db) }; },
      expectBackend: 'sqlite', db: () => path.join(base, 'elsewhere', 'mine.db'),
    },
  ];
  for (const layout of layouts) {
    for (const settings of [[], ['root'], ['root', 'storage']]) {
      it(`${layout.name}; re-run with ${settings.length ? settings.map(s => '--' + s).join(' ') + ' (same values)' : 'no flags'}`, () => {
        const root = path.join(base, 'data');
        const env = layout.build(root);
        copilotFile({ ...LAUNCH, env });
        const before = locateCatalog(env, { stateRoot: state, cwd: ws });
        expect(before.entries, 'the layout holds the two user entries').toBe(2);
        expect(before.backend).toBe(layout.expectBackend);
        const item = plan(root, settings, layout.expectBackend);
        const after = locateCatalog(item.entry.env, { stateRoot: state, cwd: ws });
        expect(after.catalogDir).toBe(before.catalogDir);
        expect(after.backend).toBe(before.backend);
        if (layout.db) expect(path.resolve(after.sqlitePath).toLowerCase()).toBe(path.resolve(layout.db(root)).toLowerCase());
        expect(after.entries).toBe(2);
        expect(item.catalog?.kept).toBe(true);
        expect(formatSetupPlan([item]).join('\n')).toMatch(/catalog: .*2 entries\), unchanged/);
      });
    }
  }

  it('a different --root on purpose moves to that root\'s catalog folder; the plan shows old -> new, and (round 5) the entries stay visible', () => {
    const root = path.join(base, 'data');
    const env = layouts[0].build(root);
    copilotFile({ ...LAUNCH, env });
    const item = plan(path.join(base, 'other'), ['root']);
    expect(item.catalog?.kept).toBe(false);
    // The entry keeps its own storage keys, so the server's decision still serves the shared pre-1.50
    // database to the new folder: nothing is hidden, so no gate (installerRound4/5 cover the gated cases).
    expect(formatSetupPlan([item]).join('\n')).toMatch(/catalog: .*data[\\/]instructions .*2 entries\) -> .*other[\\/]instructions .*2 entries\)/);
    expect(item.catalogRisk).toBeUndefined();
    expect((item.entry.env as Record<string, string>).INDEX_SERVER_SQLITE_PATH).toBeUndefined();
  });

  it('--storage sqlite on a JSON install is a switch the user asked for: not undone', () => {
    const root = path.join(base, 'data');
    const env = layouts[3].build(root);
    copilotFile({ ...LAUNCH, env });
    const item = plan(root, ['storage'], 'sqlite');
    expect((item.entry.env as Record<string, string>).INDEX_SERVER_STORAGE_BACKEND).toBe('sqlite');
    expect(item.catalog?.after.backend).toBe('sqlite');
  });

  it('an entry whose catalog no longer exists is not preserved (L4) and existingDataRoot says why', () => {
    copilotFile({ ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(path.join(base, 'deleted', 'instructions')) } });
    const found = existingDataRoot({ home, copilotHome: path.join(home, '.copilot'), root: ws });
    expect(found?.root).toBeUndefined();
    expect(found?.reason).toMatch(/no longer exists/);
  });
});

describe('R2-S4: the plan lists every key added, changed or removed, from the entry apply writes', () => {
  it('a 1.42 entry re-run: each added env key is listed, and diffEntry(existing, entry) is the change list', () => {
    const root = path.join(base, 'data');
    seedCatalog(path.join(root, 'instructions'));
    userEntry(path.join(root, 'instructions'), 'user-alpha');
    const existing = { ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(path.join(root, 'instructions')), INDEX_SERVER_ADMIN_API_KEY: 'SECRET_R3' } };
    copilotFile(existing);
    const item = plan(root);
    const added = Object.keys(item.entry.env ?? {}).filter(k => !Object.hasOwn(existing.env, k));
    expect(added.length).toBeGreaterThan(3);
    const text = formatSetupPlan([item]).join('\n');
    for (const k of added) expect(text).toContain(`adds env.${k}: `);
    expect(item.changes).toEqual(diffEntry(existing, item.entry as unknown as Record<string, unknown>));
    expect(text).not.toContain('SECRET_R3');
    // What apply writes is exactly item.entry.
    writeServerEntry(item.target, item.name, item.entry);
    const written = JSON.parse(fs.readFileSync(item.target.path, 'utf8')).mcpServers['index-server'];
    expect(written).toEqual(item.entry);
  });

  it('a new file lists every key as an add', () => {
    const item = plan(path.join(base, 'data'));
    const text = formatSetupPlan([item]).join('\n');
    expect(text).toContain('adds command: ');
    for (const k of Object.keys(item.entry.env ?? {})) expect(text).toContain(`adds env.${k}: `);
  });

  it('the removal branch: a setting set on purpose that no longer generates a key removes it, and the plan says so', () => {
    const existing = { command: 'node', args: ['x'], env: { INDEX_SERVER_SEMANTIC_ENABLED: '1', INDEX_SERVER_SEMANTIC_LOCAL_ONLY: '0', MY_OWN: 'keep' } };
    const generated = { command: 'node', args: ['x'], env: { INDEX_SERVER_SEMANTIC_ENABLED: '0' } };
    const merged = mergeWithExisting(existing, generated, { format: 'copilot-cli', ...mergeOptionsFor(['semantic']) });
    expect(merged.entry.env).toEqual({ INDEX_SERVER_SEMANTIC_ENABLED: '0', MY_OWN: 'keep' });
    expect(merged.changes).toEqual(expect.arrayContaining([
      { field: 'env.INDEX_SERVER_SEMANTIC_LOCAL_ONLY', kind: 'remove', from: '0' },
      { field: 'env.INDEX_SERVER_SEMANTIC_ENABLED', kind: 'change', from: '1', to: '0' },
    ]));
  });
});

describe('R2-S1: setup refuses an unsafe data folder, typed, inferred or offered', () => {
  it('refuses the home folder, a folder containing it, a drive root, a repository and a folder with other files', () => {
    expect(checkSetupRoot(home, { home }).reason).toMatch(/home folder/);
    expect(checkSetupRoot(base, { home }).reason).toMatch(/home folder/);
    expect(checkSetupRoot(path.parse(base).root, { home }).reason).toMatch(/drive or filesystem root/);
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    expect(checkSetupRoot(repo, { home }).reason).toMatch(/repository/);
    const busy = path.join(base, 'busy');
    write(path.join(busy, 'report.docx'));
    expect(checkSetupRoot(busy, { home }).reason).toMatch(/other files/);
    write(path.join(busy, 'instructions', 'notes.md'));
    expect(checkSetupRoot(busy, { home }).ok).toBe(false);
  });

  it('allows a new folder, an empty one, an index-server folder, and the running source checkout itself', () => {
    expect(checkSetupRoot(path.join(base, 'new'), { home }).ok).toBe(true);
    fs.mkdirSync(path.join(base, 'empty'));
    expect(checkSetupRoot(path.join(base, 'empty'), { home }).ok).toBe(true);
    write(path.join(base, 'ours', '.env'), '# Index Server Configuration\n');
    write(path.join(base, 'ours', 'other.txt'));
    expect(checkSetupRoot(path.join(base, 'ours'), { home }).ok).toBe(true);
    const repo = path.join(base, 'checkout');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    expect(checkSetupRoot(repo, { home, packageRoot: repo }).ok).toBe(true);
  });

  it('a catalog at ~/instructions does not make the home folder the data root; the catalog stays', () => {
    const catalog = path.join(home, 'instructions');
    seedCatalog(catalog);
    copilotFile({ ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(catalog) } });
    const found = existingDataRoot({ home, copilotHome: path.join(home, '.copilot'), root: ws });
    expect(found?.root).toBeUndefined();
    expect(found?.reason).toMatch(/home folder/);
    // The wizard then uses the user folder for the runtime; the entry's catalog is kept.
    const item = plan(path.join(base, 'userroot'));
    expect(path.resolve(String((item.entry.env as Record<string, string>).INDEX_SERVER_DIR))).toBe(path.resolve(catalog));
  });

  it('interactive: the base directory question rejects the home folder', async () => {
    let validate: ((v: string) => boolean | string) | undefined;
    const prompts: SetupPrompts = {
      select: async o => (/^Storage/.test(o.message) ? 'sqlite' : /^Dashboard transport/.test(o.message) ? 'http' : /^Dashboard host/.test(o.message) ? '127.0.0.1' : /^Configuration scope/.test(o.message) ? 'user' : 'cancel') as never,
      checkbox: async () => ['copilot'] as never,
      confirm: async () => false,
      input: async o => { if (/^Base directory/.test(o.message)) validate = o.validate; return o.default ?? ''; },
    };
    await runInteractive(prompts, { log: () => undefined }, { cwd: ws, defaultRoot: path.join(base, 'data'), home, appData: path.join(home, 'AppData', 'Roaming') });
    expect(validate?.(home)).toMatch(/home folder/);
    expect(validate?.(path.join(base, 'data'))).toBe(true);
  });
});

describe('R2-S3: only proof that index-server alone creates marks a data folder', () => {
  const ALL: UninstallSelection = { clients: [], data: ['env', 'certs', 'logs', 'metrics', 'model-cache', 'embeddings', 'state', 'feedback', 'messaging', 'audit', 'instructions', 'sqlite', 'backups', 'base'], packages: [], deleteProtected: true };
  const USER_FILES = ['instructions/notes.md', 'logs/myapp.log', 'certs/my.pem', 'data/customer.csv', 'backups/2025.zip', 'metrics/grafana.json', 'feedback/survey.txt'];

  it('a folder with only instructions/ (no index-server file) is refused by both wizards, and nothing in it is removed', () => {
    const proj = path.join(home, 'Documents', 'proj');
    for (const f of USER_FILES) write(path.join(proj, f), 'mine');
    expect(indexServerProof(proj)).toBeNull();
    expect(checkDataRoot(proj, { home, cwd: ws }).ok).toBe(false);
    expect(checkSetupRoot(proj, { home }).ok).toBe(false);
    const p = planUninstall({ root: proj, workspace: ws, home, cwd: ws }, ALL);
    expect(p.refused).toMatch(/does not look like an index-server data folder/);
    expect(p.refused).toMatch(/delete these by hand: .*instructions/);
    applyUninstallPlan(p, { home, cwd: ws });
    for (const f of USER_FILES) expect(fs.existsSync(path.join(proj, f)), f).toBe(true);
  });

  it('a 1.42 folder (no marker file) is recognised by its wizard .env, its seeds, its runtime or its database', () => {
    const at = (n: string) => path.join(base, n);
    write(path.join(at('a'), '.env'), '# Index Server Configuration\n# Profile: default\n');
    seedCatalog(path.join(at('b'), 'instructions'));
    write(path.join(at('c'), 'package.json'), JSON.stringify({ name: 'index-server-runtime' }));
    makeDb(path.join(at('d'), 'data', 'index.db'), []);
    write(path.join(at('e'), ROOT_MARKER), '{}');
    for (const n of ['a', 'b', 'c', 'd', 'e']) expect(indexServerProof(at(n)), n).not.toBeNull();
    // A foreign database named index.db is not proof.
    const f = path.join(at('f'), 'data', 'index.db');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    new DatabaseSync(f).close();
    expect(indexServerProof(at('f'))).toBeNull();
  });

  it('in a recognised folder, the user\'s own files in logs, certs, data, backups, metrics and feedback survive --all and base --delete-data', () => {
    const root = path.join(base, 'idx');
    write(path.join(root, '.env'), '# Index Server Configuration\n');
    seedCatalog(path.join(root, 'instructions'));
    write(path.join(root, 'logs', 'mcp-server.log'));
    write(path.join(root, 'certs', 'server.crt'));
    write(path.join(root, 'backups', 'instructions-2026-11-20-020030-123.zip'));
    for (const f of USER_FILES) write(path.join(root, f), 'mine');
    const p = planUninstall({ root, workspace: ws, home, cwd: ws }, ALL);
    const kept = (p.kept ?? []).map(k => path.basename(k.path)).sort();
    expect(kept).toEqual(['backups', 'certs', 'data', 'feedback', 'instructions', 'logs', 'metrics']);
    const text = formatUninstallPlan(p).join('\n');
    expect(text).toMatch(/Kept .*logs: it also holds files index-server did not create \(myapp\.log\)/);
    applyUninstallPlan(p, { home, cwd: ws });
    for (const f of USER_FILES) expect(fs.existsSync(path.join(root, f)), f).toBe(true);
    expect(fs.existsSync(path.join(root, '.env'))).toBe(false);
  });

  it('a folder whose files are all index-server\'s is still deleted', () => {
    const root = path.join(base, 'idx2');
    write(path.join(root, ROOT_MARKER), '{}');
    write(path.join(root, 'logs', 'mcp-server.log'));
    write(path.join(root, 'logs', 'mcp-server.log.1'));
    write(path.join(root, 'certs', 'server.key'));
    applyUninstallPlan(planUninstall({ root, workspace: ws, home, cwd: ws }, ALL), { home, cwd: ws });
    expect(fs.existsSync(root)).toBe(false);
  });
});

describe('R2-S2: an invalid existing file is reported without its content', () => {
  const BAD_TOML = '[mcp_servers.other.env]\nAPI_KEY = "LEAKTOML123\n';
  it('planSetup reports a broken config.toml as unreadable, with a position and no text', () => {
    const t = resolveConfigTargets({ target: 'codex', home, codexHome: path.join(home, '.codex') })[0];
    write(t.path, BAD_TOML);
    const targets = resolveSetupTargets({ targets: ['codex'], scope: 'user', home, codexHome: path.join(home, '.codex') });
    const [item] = planSetup(targets, { root: path.join(base, 'data'), profile: 'default' }, undefined, { stateRoot: state, cwd: ws });
    expect(item.action).toBe('unreadable');
    expect(item.error).toMatch(/line 2/);
    expect(JSON.stringify(item)).not.toContain('LEAKTOML123');
    expect(formatSetupPlan([item]).join('\n')).not.toContain('LEAKTOML123');
  });

  it('commitClientEdit with an invalid OLD file throws with no file content (TOML and JSON)', () => {
    const t = resolveConfigTargets({ target: 'codex', home, codexHome: path.join(home, '.codex') })[0];
    write(t.path, BAD_TOML);
    let message = '';
    try { commitClientEdit({ target: t, name: 'index-server', expected: { command: 'n', args: [] }, build: () => '[mcp_servers.index-server]\ncommand = "n"\nargs = []\n' }); } catch (e) { message = `${(e as Error).message}\n${(e as Error).stack}`; }
    expect(message).toMatch(/line 2/);
    expect(message).not.toContain('LEAKTOML123');
    const j = resolveConfigTargets({ target: 'claude-code', home })[0];
    write(j.path, '{"mcpServers": {"x": {"env": {"API_KEY": LEAKJSON456}}}}');
    message = '';
    try { commitClientEdit({ target: j, name: 'index-server', expected: { command: 'n', args: [] }, build: () => '{}' }); } catch (e) { message = `${(e as Error).message}\n${(e as Error).stack}`; }
    expect(message.length).toBeGreaterThan(0);
    expect(message).not.toContain('LEAKJSON456');
  });

  it('parseTomlText and describeParseError never repeat the text', () => {
    let err: unknown;
    try { parseTomlText(BAD_TOML); } catch (e) { err = e; }
    expect(String((err as Error).message)).toBe('Invalid TOML at line 2, column 23');
    expect(describeParseError(new Error('Unexpected token in "API_KEY": "LEAK999"'))).not.toContain('LEAK999'); // pragma: allowlist secret
  });
});

describe('R2-S5: never place a catalog inside node_modules', () => {
  it('a global npm install without --root defaults to the user folder; an existing root there is kept with a warning', () => {
    const globalPkg = path.join(home, 'AppData', 'Roaming', 'npm', 'node_modules', '@jagilber-org', 'index-server');
    expect(defaultSetupRoot({ packageRoot: globalPkg, userRoot: 'U:/user' })).toBe('U:/user');
    expect(defaultSetupRoot({ existingRoot: globalPkg, packageRoot: globalPkg, userRoot: 'U:/user' })).toBe(globalPkg);
    seedCatalog(path.join(globalPkg, 'instructions'));
    const check = checkSetupRoot(globalPkg, { home, packageRoot: globalPkg });
    expect(check.ok).toBe(true);
    expect(check.warning).toMatch(/npm uninstall -g/);
  });

  it('uninstall --all keeps the global package while the catalog is inside it, unless --delete-data', () => {
    const globalPkg = path.join(base, 'npm', 'node_modules', '@jagilber-org', 'index-server');
    seedCatalog(path.join(globalPkg, 'instructions'));
    copilotFile({ ...LAUNCH, env: { INDEX_SERVER_DIR: fwd(path.join(globalPkg, 'instructions')) } });
    const sel: UninstallSelection = { clients: ['copilot'], data: [], packages: ['npm-global'], deleteProtected: false };
    const p = planUninstall({ root: path.join(base, 'userroot'), workspace: ws, home, copilotHome: path.join(home, '.copilot'), cwd: ws }, sel);
    expect(p.packages).toEqual([]);
    expect(formatUninstallPlan(p).join('\n')).toMatch(/Kept the global package: your catalog .* is inside it/);
    expect(planUninstall({ root: path.join(base, 'userroot'), workspace: ws, home, copilotHome: path.join(home, '.copilot'), cwd: ws }, { ...sel, deleteProtected: true }).packages).toEqual(['npm-global']);
  });
});

describe('LATER items', () => {
  it('L1: --password:X, -k X, -p X and Bearer X are masked; ordinary args stay', () => {
    const out = maskArgs(['--password:PW1', '-k', 'KEY2', '-p', 'PW3', '--header', 'Authorization: Bearer TOK4', 'Bearer', 'TOK5', '-y', '@jagilber-org/index-server']);
    const text = JSON.stringify(out);
    for (const s of ['PW1', 'KEY2', 'PW3', 'TOK4', 'TOK5']) expect(text).not.toContain(s);
    expect(out).toContain('-y');
    expect(out).toContain('@jagilber-org/index-server');
    expect(JSON.stringify(maskSecretValues({ env: { MY_HEADER: 'Bearer TOK6' } }))).not.toContain('TOK6');
  });

  it('L2: a second wizard cannot take the lock while the first holds it, and can once it is released', () => {
    const dir = path.join(base, 'locks');
    const first = acquireWizardLock('setup', { dir, home });
    expect('release' in first).toBe(true);
    const second = acquireWizardLock('uninstall', { dir, home });
    expect('heldBy' in second && second.heldBy).toMatch(/setup/);
    (first as { release(): void }).release();
    const third = acquireWizardLock('uninstall', { dir, home });
    expect('release' in third).toBe(true);
    (third as { release(): void }).release();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('L2: a lock left by a process that is gone is taken over', () => {
    const dir = path.join(base, 'locks2');
    const first = acquireWizardLock('setup', { dir, home }) as { release(): void };
    const [name] = fs.readdirSync(dir);
    first.release();
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ pid: 2 ** 22 + 12345, what: 'ghost', startedAt: new Date().toISOString() }));
    const next = acquireWizardLock('setup', { dir, home });
    expect('release' in next).toBe(true);
  });

  it('L3: planDrift names a file whose entry changed between review and apply', () => {
    const item = plan(path.join(base, 'data'));
    expect(planDrift([item], [item])).toEqual([]);
    const changed = { ...item, entry: { ...item.entry, args: ['other.js'] } };
    expect(planDrift([item], [changed])).toEqual([item.target.path]);
  });
});
