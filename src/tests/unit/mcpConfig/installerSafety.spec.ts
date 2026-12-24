/**
 * Round-2 review of the installer (reports/review-installer.md): every client
 * file edit goes through one guarded write, a setup re-run keeps what the user
 * set, and the TOML and JSONC editors keep the neighbours' text. Temp dirs only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildEnvCatalog, removeServer, resolveConfigTargets, resolveDataPaths, restoreLatestBackup, upsertServer, writeServerEntry, type McpTargetInfo } from '../../../services/mcpConfig';
import { activeEnvFromCatalog } from '../../../services/mcpConfig/flagCatalog';
import { removeConfigText } from '../../../services/mcpConfig/formats';
import { removeCodexText, upsertCodexText } from '../../../services/mcpConfig/codexToml';
import { parseTomlText as parseToml } from '../../../services/mcpConfig/toml';
import { commitClientEdit } from '../../../services/mcpConfig/safeWrite';
import { createBackup } from '../../../services/mcpConfig/backup';
import { maskEntry, planLegacyMigration } from '../../../services/mcpConfig/legacyMigration';
import { validateConfigObject } from '../../../services/mcpConfig/validate';
import { defaultSetupRoot, existingDataRoot, mergeWithExisting, planSetup, resolveSetupTargets } from '../../../services/mcpConfig/setupPlan';

let base: string;
let home: string;
let root: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-r2-'));
  home = path.join(base, 'home');
  root = path.join(base, 'data');
  fs.mkdirSync(home, { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const IDX = { type: 'stdio', command: 'node', args: ['a'] };

describe('S4: removing from a JSONC file keeps the neighbours\' comments', () => {
  const comments = (t: string) => t.match(/\/\/[^\n]*/g) ?? [];
  it('first property: the next server\'s comment stays', () => {
    const text = '{\n  "servers": {\n    "index-server": { "type": "stdio", "command": "node", "args": ["a"] },\n    // comment about other\n    "other": { "type": "stdio", "command": "x", "args": ["y"] }\n  }\n}';
    const out = removeConfigText('vscode', text, 'index-server');
    expect(comments(out)).toEqual(['// comment about other']);
    expect(JSON.parse(out.replace(/\/\/[^\n]*/g, ''))).toEqual({ servers: { other: { type: 'stdio', command: 'x', args: ['y'] } } });
  });
  it('middle property: its own leading comment goes, the next server\'s stays above that server', () => {
    const text = '{\n  "servers": {\n    "a": { "type": "stdio", "command": "x", "args": ["y"] },\n    // index-server notes\n    "index-server": { "type": "stdio", "command": "node", "args": ["a"] },\n    // comment about b\n    "b": { "type": "stdio", "command": "x", "args": ["y"] }\n  }\n}';
    const out = removeConfigText('vscode', text, 'index-server');
    expect(comments(out)).toEqual(['// comment about b']);
    expect(out).toMatch(/\/\/ comment about b\n\s*"b"/);
  });
  it('last property with a trailing comma: the previous server\'s comment stays', () => {
    const text = '{\n  "servers": {\n    "a": { "type": "stdio", "command": "x", "args": ["y"] }, // keep a\n    "index-server": { "type": "stdio", "command": "node", "args": ["a"] },\n  },\n  "inputs": []\n}';
    const out = removeConfigText('vscode', text, 'index-server');
    expect(comments(out)).toEqual(['// keep a']);
    expect(out).not.toContain('index-server');
  });
});

describe('S2/S3: the Codex editor never corrupts config.toml', () => {
  const EXISTING = '[mcp_servers.index-server]\ncommand = "old"\nargs = ["old.js"]\n';
  const entry = { command: 'node', args: ['x.js'], env: { A: '1' } };
  for (const [name, prefix] of [
    ['triple single quote inside a basic string', 'note = "use \'\'\' here"\n'],
    ['triple double quote inside a literal string', 'note = \'"""\'\n'],
    ['triple quote after a hash inside a string and a comment', 'x = "#" # """\n'],
  ] as const) {
    it(`${name}: upsert replaces the one table and remove removes it, both valid TOML`, () => {
      const text = `${prefix}${EXISTING}`;
      const up = upsertCodexText(text, 'index-server', entry);
      const parsed = parseToml(up) as { mcp_servers: Record<string, { command: string }> };
      expect(parsed.mcp_servers['index-server'].command).toBe('node');
      expect(up.match(/^\[mcp_servers\.index-server\]$/gm)).toHaveLength(1);
      const rm = removeCodexText(text, 'index-server');
      expect((parseToml(rm) as { mcp_servers?: unknown }).mcp_servers).toBeUndefined();
    });
  }
  it('S3: the comment block directly above the next table stays with that table, on upsert and on remove', () => {
    const text = `${EXISTING}\n# Settings for my profile\n[profiles.fast]\nmodel = "m"\n`;
    expect(upsertCodexText(text, 'index-server', entry)).toContain('# Settings for my profile\n[profiles.fast]');
    expect(removeCodexText(text, 'index-server')).toContain('# Settings for my profile\n[profiles.fast]');
  });
});

describe('one guarded write for every client file', () => {
  function codexTarget(): McpTargetInfo {
    return resolveConfigTargets({ target: 'codex', home })[0];
  }
  function copilotTarget(): McpTargetInfo {
    return resolveConfigTargets({ target: 'copilot-cli', home })[0];
  }

  it('refuses an edit that changes another server, and leaves the file as it was', () => {
    const t = copilotTarget();
    const text = JSON.stringify({ mcpServers: { other: { command: 'o', args: ['o'] } } }, null, 2);
    write(t.path, text);
    expect(() => commitClientEdit({
      target: t, name: 'index-server', expected: IDX,
      build: () => JSON.stringify({ mcpServers: { other: { command: 'CHANGED', args: ['o'] }, 'index-server': IDX } }, null, 2),
    })).toThrow(/other than "index-server"/);
    expect(fs.readFileSync(t.path, 'utf8')).toBe(text);
  });

  it('refuses a result that does not hold exactly the intended entry', () => {
    const t = copilotTarget();
    write(t.path, '{"mcpServers":{}}');
    expect(() => commitClientEdit({ target: t, name: 'index-server', expected: IDX, build: () => JSON.stringify({ mcpServers: { 'index-server': { ...IDX, args: ['b'] } } }) }))
      .toThrow(/does not hold the intended/);
  });

  it('refuses a result that does not parse (JSON and TOML)', () => {
    const t = copilotTarget();
    write(t.path, '{"mcpServers":{}}');
    expect(() => commitClientEdit({ target: t, name: 'index-server', expected: IDX, build: () => '{"mcpServers":{' })).toThrow(/does not parse/);
    const c = codexTarget();
    write(c.path, 'model = "x"\n');
    expect(() => commitClientEdit({ target: c, name: 'index-server', expected: { command: 'n', args: [] }, build: () => '[[[' })).toThrow(/does not parse/);
    expect(fs.readFileSync(c.path, 'utf8')).toBe('model = "x"\n');
  });

  it('refuses to write when the file changed after it was read', () => {
    const t = copilotTarget();
    write(t.path, '{"mcpServers":{}}');
    expect(() => commitClientEdit({
      target: t, name: 'index-server', expected: IDX,
      build: () => { fs.writeFileSync(t.path, '{"mcpServers":{"x":{"command":"c","args":[]}}}'); return JSON.stringify({ mcpServers: { 'index-server': IDX } }); },
    })).toThrow(/changed while/);
    expect(fs.readFileSync(t.path, 'utf8')).toBe('{"mcpServers":{"x":{"command":"c","args":[]}}}');
  });

  it('a valid edit is backed up and written', () => {
    const t = copilotTarget();
    write(t.path, '{"mcpServers":{}}');
    const r = commitClientEdit({ target: t, name: 'index-server', expected: IDX, build: () => JSON.stringify({ mcpServers: { 'index-server': IDX } }) });
    expect(JSON.parse(fs.readFileSync(t.path, 'utf8')).mcpServers['index-server']).toEqual(IDX);
    expect(fs.readFileSync(r.backupPath!, 'utf8')).toBe('{"mcpServers":{}}');
  });
});

describe('B2: a setup re-run keeps what the user set', () => {
  it('Copilot: keeps a tools allowlist and custom env (admin key); a changed value it was not asked to change is kept', () => {
    const existing = { type: 'stdio', command: 'node', args: ['D:/old/index-server.js'], tools: ['index_search'], env: { INDEX_SERVER_ADMIN_API_KEY: 'ADMIN_SECRET', INDEX_SERVER_LOG_LEVEL: 'debug' } }; // pragma: allowlist secret
    const generated = { type: 'stdio', command: 'node', args: ['D:/old/index-server.js'], tools: ['*'], env: { INDEX_SERVER_LOG_LEVEL: 'info', INDEX_SERVER_DASHBOARD_PORT: '8787' } };
    const merged = mergeWithExisting(existing, generated, { format: 'copilot-cli', explicitEnvKeys: [] });
    expect(merged.entry.tools).toEqual(['index_search']);
    expect(merged.entry.env).toEqual({ INDEX_SERVER_ADMIN_API_KEY: 'ADMIN_SECRET', INDEX_SERVER_LOG_LEVEL: 'debug', INDEX_SERVER_DASHBOARD_PORT: '8787' }); // pragma: allowlist secret
    expect(merged.needsReplace).toBe(false);
  });

  it('a setting changed on purpose this run is changed and named, with secrets masked', () => {
    const existing = { command: 'node', args: ['x'], env: { INDEX_SERVER_DASHBOARD_PORT: '8787', INDEX_SERVER_ADMIN_API_KEY: 'OLD_SECRET' } }; // pragma: allowlist secret
    const generated = { command: 'node', args: ['x'], env: { INDEX_SERVER_DASHBOARD_PORT: '9000', INDEX_SERVER_ADMIN_API_KEY: 'NEW_SECRET' } }; // pragma: allowlist secret
    const merged = mergeWithExisting(existing, generated, { format: 'claude', explicitEnvKeys: ['INDEX_SERVER_DASHBOARD_PORT', 'INDEX_SERVER_ADMIN_API_KEY'] });
    expect(merged.entry.env).toEqual({ INDEX_SERVER_DASHBOARD_PORT: '9000', INDEX_SERVER_ADMIN_API_KEY: 'NEW_SECRET' }); // pragma: allowlist secret
    const text = JSON.stringify(merged.changes);
    expect(text).toContain('8787');
    expect(text).toContain('9000');
    expect(text).not.toContain('SECRET');
    expect(merged.needsReplace).toBe(false);
  });

  it('a launch change nobody asked for needs --replace and is named', () => {
    const merged = mergeWithExisting({ command: 'npx', args: ['-y', '@jagilber-org/index-server@1.42.4'] }, { command: 'C:/node.exe', args: ['C:/d/dist/server/index-server.js'] }, { format: 'claude', explicitEnvKeys: [] });
    expect(merged.needsReplace).toBe(true);
    expect(merged.changes.map(c => c.field)).toEqual(expect.arrayContaining(['command', 'args']));
  });

  it('Codex: enabled = false, enabled_tools and timeouts survive a re-run, and the file stays valid', () => {
    const t = resolveConfigTargets({ target: 'codex', home })[0];
    write(t.path, '[mcp_servers.index-server]\ncommand = "node"\nargs = ["x.js"]\nenabled = false\nenabled_tools = ["index_search"]\nstartup_timeout_sec = 30\n\n[mcp_servers.index-server.env]\nAPI_KEY = "CODEX_SECRET"\n'); // pragma: allowlist secret
    fs.mkdirSync(path.join(root, 'dist', 'server'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'server', 'index-server.js'), '');
    const [item] = planSetup(resolveSetupTargets({ targets: ['codex'], scope: 'user', home }), { root, profile: 'default', storageBackend: 'sqlite' });
    expect(item.entry).toMatchObject({ enabled: false, enabled_tools: ['index_search'], startup_timeout_sec: 30 });
    expect((item.entry.env as Record<string, string>).API_KEY).toBe('CODEX_SECRET');
    expect(JSON.stringify(item.changes ?? [])).not.toContain('CODEX_SECRET');
  });
});

describe('S1: the SQLite database lives under the chosen root', () => {
  it('INDEX_SERVER_SQLITE_PATH is written, pointing at <root>/data/index.db', () => {
    const env = activeEnvFromCatalog(buildEnvCatalog({ profile: 'default', root, port: 8787, host: '127.0.0.1', tls: false, mutation: true, logLevel: 'info', storageBackend: 'sqlite' }, resolveDataPaths(root)));
    expect(env.INDEX_SERVER_SQLITE_PATH).toBe(`${root.split(path.sep).join('/')}/data/index.db`);
  });
});

describe('S5: a malformed destination never crashes the migration plan', () => {
  it('reports the item unreadable and names the destination file', () => {
    const appData = path.join(home, 'AppData', 'Roaming');
    const profile = process.platform === 'win32' ? path.join(appData, 'Code', 'User', 'mcp.json')
      : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
      : path.join(home, '.config', 'Code', 'User', 'mcp.json');
    write(profile, '{ "servers": { "index-server": { "type": "stdio", "command": "node", "args": ["C:/x.js"] } } }');
    write(path.join(home, '.copilot', 'mcp-config.json'), '{ "mcpServers": { "a": {}, } }');
    const plan = planLegacyMigration({ root: path.join(base, 'ws'), home, appData });
    expect(plan.map(p => p.status)).toEqual(['unreadable']);
    expect(plan[0].error).toContain(path.join(home, '.copilot', 'mcp-config.json'));
  });
});

describe('S6: secrets in arguments and URLs are masked', () => {
  it('masks --*key*=, --*token*=, --*secret*=, --*password*= values, the next argument after such a flag, and URL queries', () => {
    const masked = maskEntry({ command: 'x', args: ['--api-key=ARG_SECRET', '--token', 'TOK_SECRET', '--port=1', 'plain'], url: 'https://h/mcp?key=URL_SECRET' });
    const text = JSON.stringify(masked);
    for (const s of ['ARG_SECRET', 'TOK_SECRET', 'URL_SECRET']) expect(text).not.toContain(s);
    expect(text).toContain('--port=1');
    expect(text).toContain('plain');
  });
});

describe('S9: backup copies beside the file are rotated', () => {
  it('15 edits leave at most 3 <file>.backup.<ts> copies beside the file', () => {
    const file = path.join(home, '.claude.json');
    for (let i = 0; i < 15; i++) {
      write(file, `{"n":${i}}`);
      createBackup(file, 'upsert', 'index-server');
    }
    expect(fs.readdirSync(home).filter(n => n.startsWith('.claude.json.backup.')).length).toBeLessThanOrEqual(3);
  });
});

const HAS_POSIX_MODES = process.platform !== 'win32';
describe('S8: file modes', () => {
  it.skipIf(!HAS_POSIX_MODES)('a 0600 client file stays 0600 after an edit, and its backups are 0600', () => { // SKIP_OK: POSIX file modes do not exist on Windows
    const t = resolveConfigTargets({ target: 'claude-code', home })[0];
    write(t.path, '{"mcpServers":{}}');
    fs.chmodSync(t.path, 0o600);
    const r = commitClientEdit({ target: t, name: 'index-server', expected: IDX, build: () => JSON.stringify({ mcpServers: { 'index-server': IDX } }) });
    expect(fs.statSync(t.path).mode & 0o777).toBe(0o600);
    expect(fs.statSync(r.backupPath!).mode & 0o777).toBe(0o600);
  });
});

function canSymlink(dir: string): boolean {
  try {
    fs.writeFileSync(path.join(dir, 'probe-target'), '');
    fs.symlinkSync(path.join(dir, 'probe-target'), path.join(dir, 'probe-link'), 'file');
    return true;
  } catch {
    return false;
  }
}
const HAS_FILE_SYMLINKS = canSymlink(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-r2-link-')));
describe('S10: a symlinked client file', () => {
  it.skipIf(!HAS_FILE_SYMLINKS)('is edited through the link: the link stays a link and its target gets the entry', () => { // SKIP_OK: creating a file symlink needs the Windows symlink privilege
    const real = path.join(base, 'dotfiles', 'mcp-config.json');
    write(real, '{"mcpServers":{}}');
    const t = resolveConfigTargets({ target: 'copilot-cli', home })[0];
    fs.mkdirSync(path.dirname(t.path), { recursive: true });
    fs.symlinkSync(real, t.path, 'file');
    commitClientEdit({ target: t, name: 'index-server', expected: IDX, build: () => JSON.stringify({ mcpServers: { 'index-server': IDX } }) });
    expect(fs.lstatSync(t.path).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8')).mcpServers['index-server']).toEqual(IDX);
  });
});

describe('S12/S13: the default data root', () => {
  it('an existing entry\'s catalog decides the root (the parent of INDEX_SERVER_DIR)', () => {
    const catalog = path.join(base, 'mydata', 'instructions');
    fs.mkdirSync(catalog, { recursive: true });
    write(path.join(home, '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: { 'index-server': { command: 'n', args: ['x'], env: { INDEX_SERVER_DIR: catalog.split(path.sep).join('/') } } } }));
    expect(existingDataRoot({ home, root: path.join(base, 'ws') })).toEqual({ root: path.join(base, 'mydata'), catalogDir: catalog, source: path.join(home, '.copilot', 'mcp-config.json') });
  });
  it('non-interactive: an explicit --root wins, then the existing root, then the user folder when the package runs from the npx cache', () => {
    const npxPkg = path.join(base, 'npm-cache', '_npx', 'abc', 'node_modules', '@jagilber-org', 'index-server');
    expect(defaultSetupRoot({ explicitRoot: 'E:/x', existingRoot: 'D:/y', packageRoot: npxPkg, userRoot: 'C:/u' })).toBe('E:/x');
    expect(defaultSetupRoot({ existingRoot: 'D:/y', packageRoot: npxPkg, userRoot: 'C:/u' })).toBe('D:/y');
    expect(defaultSetupRoot({ packageRoot: npxPkg, userRoot: 'C:/u' })).toBe('C:/u');
    expect(defaultSetupRoot({ packageRoot: 'C:/checkout', userRoot: 'C:/u' })).toBe('C:/checkout');
  });
});

describe('other people\'s entries are not ours to judge', () => {
  const OTHERS = { noArgs: { command: 'x' }, emptyArgs: { command: 'y', args: [] }, weird: { url: 5 } };

  it('setup (upsert), uninstall (remove) and restore work beside entries our schema would reject, and leave them exactly as they are', () => {
    fs.mkdirSync(path.join(root, 'dist', 'server'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'server', 'index-server.js'), '');
    for (const target of ['copilot-cli', 'copilot-cli-workspace', 'claude-code', 'claude'] as const) {
      const [t] = resolveConfigTargets({ target, home, root: path.join(base, 'ws'), appData: path.join(home, 'AppData', 'Roaming') });
      write(t.path, JSON.stringify({ mcpServers: { ...OTHERS, 'index-server': { command: 'node', args: ['old.js'] } } }, null, 2));
      const opts = { targetInfo: t, root, home, profile: 'default' as const };
      upsertServer(opts);
      removeServer({ ...opts, name: 'index-server' });
      const after = JSON.parse(fs.readFileSync(t.path, 'utf8')) as { mcpServers: Record<string, unknown> };
      expect(after.mcpServers, target).toEqual(OTHERS);
      restoreLatestBackup(opts);
    }
  });

  it('our own entry is still checked: an index-server entry with no args is refused on write', () => {
    const [t] = resolveConfigTargets({ target: 'copilot-cli', home });
    write(t.path, '{"mcpServers":{}}');
    expect(() => writeServerEntry(t, 'index-server', { command: 'node', args: [] })).toThrow(/index-server/);
    expect(fs.readFileSync(t.path, 'utf8')).toBe('{"mcpServers":{}}');
  });

  it('the file\'s structure is still checked: a non-object root key is refused', () => {
    const [t] = resolveConfigTargets({ target: 'copilot-cli', home });
    write(t.path, '{"mcpServers":[]}');
    expect(() => removeServer({ targetInfo: t, name: 'index-server' })).toThrow(/mcpServers/);
  });
});

describe('deprecated INDEX_SERVER_SQLITE_WAL', () => {
  it('is no longer offered or written for a new install, and an existing value is kept and still valid', () => {
    const catalog = buildEnvCatalog({ profile: 'default', root, port: 8787, host: '127.0.0.1', tls: false, mutation: true, logLevel: 'info', storageBackend: 'sqlite' }, resolveDataPaths(root));
    expect(catalog.some(e => 'key' in e && e.key === 'INDEX_SERVER_SQLITE_WAL')).toBe(false);
    const existing = { command: 'node', args: ['x'], env: { INDEX_SERVER_SQLITE_WAL: '0' } };
    const merged = mergeWithExisting(existing, { command: 'node', args: ['x'], env: { INDEX_SERVER_STORAGE_BACKEND: 'sqlite' } }, { format: 'claude', explicitEnvKeys: ['INDEX_SERVER_STORAGE_BACKEND'] });
    expect(merged.entry.env).toMatchObject({ INDEX_SERVER_SQLITE_WAL: '0' });
    expect(validateConfigObject('claude', { mcpServers: { 'index-server': merged.entry } }).ok).toBe(true);
  });
});
