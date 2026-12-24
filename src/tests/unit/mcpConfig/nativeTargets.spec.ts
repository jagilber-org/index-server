/**
 * #872 / #869: native client targets for the 1.50.0 installer.
 *
 *   GitHub Copilot  $COPILOT_HOME/mcp-config.json (user), <root>/.mcp.json (workspace)
 *                   top-level `mcpServers`; VS Code's Copilot harness reads the same files.
 *   Claude Code     $CLAUDE_CONFIG_DIR/.claude.json (default ~/.claude.json), top-level `mcpServers`
 *   Claude Desktop  claude_desktop_config.json, top-level `mcpServers`
 *   OpenAI Codex    $CODEX_HOME/config.toml (default ~/.codex/config.toml), <root>/.codex/config.toml,
 *                   `[mcp_servers.<name>]` tables
 *   VS Code Local   .vscode/mcp.json and the profile mcp.json (`servers`): deprecated, removed
 *                   February 2027. Read and remove only; never written by the installer.
 *
 * Every path is a temp dir passed explicitly. realHomeGuard.spec.ts proves the
 * real files stay untouched.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildEntryForTarget,
  buildEnvCatalog,
  getServer,
  listServers,
  removeServer,
  resolveConfigTargets,
  resolveDataPaths,
  upsertServer,
  validateFile,
  type McpOperationOptions,
} from '../../../services/mcpConfig';
import { activeEnvFromCatalog, type McpProfile } from '../../../services/mcpConfig/flagCatalog';

let base: string;
let root: string;
let home: string;
let appData: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-872-'));
  root = path.join(base, 'repo');
  home = path.join(base, 'home');
  appData = path.join(home, 'AppData', 'Roaming');
  fs.mkdirSync(path.join(root, 'dist', 'server'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'server', 'index-server.js'), '');
  fs.mkdirSync(appData, { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function opts(extra: McpOperationOptions): McpOperationOptions {
  return { root, home, appData, profile: 'default', ...extra };
}

describe('#872 target resolution', () => {
  it('Claude Code: <home>/.claude.json, or <claudeConfigDir>/.claude.json when set', () => {
    expect(resolveConfigTargets({ target: 'claude-code', root, home })).toEqual([
      { target: 'claude-code', format: 'claude', path: path.join(home, '.claude.json') },
    ]);
    const dir = path.join(base, 'claude-cfg');
    expect(resolveConfigTargets({ target: 'claude-code', root, home, claudeConfigDir: dir })[0].path).toBe(path.join(dir, '.claude.json'));
  });

  it('Codex: <codexHome>/config.toml for the user, <root>/.codex/config.toml for the project', () => {
    expect(resolveConfigTargets({ target: 'codex', root, home })).toEqual([
      { target: 'codex', format: 'codex', path: path.join(home, '.codex', 'config.toml') },
    ]);
    const codexHome = path.join(base, 'codex-home');
    expect(resolveConfigTargets({ target: 'codex', root, home, codexHome })[0].path).toBe(path.join(codexHome, 'config.toml'));
    expect(resolveConfigTargets({ target: 'codex-project', root, home })).toEqual([
      { target: 'codex-project', format: 'codex', path: path.join(root, '.codex', 'config.toml') },
    ]);
  });

  it('with no target, resolves the native Copilot file for the scope, never .vscode/mcp.json', () => {
    expect(resolveConfigTargets({ root, home, scope: 'repo' })[0]).toMatchObject({ target: 'copilot-cli-workspace', path: path.join(root, '.mcp.json') });
    expect(resolveConfigTargets({ root, home, scope: 'global' })[0]).toMatchObject({ target: 'copilot-cli', path: path.join(home, '.copilot', 'mcp-config.json') });
    expect(resolveConfigTargets({ root, home })[0].target).toBe('copilot-cli-workspace');
  });
});

describe('#872 unknown targets', () => {
  it('an unknown target name throws and lists the valid ones, instead of resolving to nothing', () => {
    expect(() => resolveConfigTargets({ target: 'vs-code' as never, root, home })).toThrow(/Unknown MCP client target "vs-code".*copilot-cli.*codex/);
  });
});

describe('#872 native Copilot entry', () => {
  it('writes "type": "stdio" and "tools": ["*"] to the user and workspace files', () => {
    for (const target of ['copilot-cli', 'copilot-cli-workspace'] as const) {
      const result = upsertServer(opts({ target }));
      const written = JSON.parse(fs.readFileSync(result.path, 'utf8')) as { mcpServers: Record<string, Record<string, unknown>> };
      expect(written.mcpServers['index-server'].type).toBe('stdio');
      expect(written.mcpServers['index-server'].tools).toEqual(['*']);
      expect(validateFile(opts({ target })).ok).toBe(true);
    }
  });
});

describe('#872 the VS Code Local files are never written', () => {
  it('upsert refuses both legacy formats and names the replacement; nothing is created', () => {
    for (const scope of ['repo', 'global'] as const) {
      expect(() => upsertServer(opts({ target: 'vscode', scope }))).toThrow(/VS Code Local.*February 2027.*copilot/s);
    }
    expect(fs.existsSync(path.join(root, '.vscode'))).toBe(false);
    expect(fs.existsSync(path.join(appData, 'Code'))).toBe(false);
  });

  it('remove still works on a legacy file, keeps its comments and other servers, and backs it up', () => {
    const file = path.join(root, '.vscode', 'mcp.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = '{\n  // my servers\n  "servers": {\n    "other": { "type": "stdio", "command": "x", "args": ["y"] },\n    "index-server": { "type": "stdio", "command": "node", "args": ["a.js"] }\n  },\n  "inputs": []\n}\n';
    fs.writeFileSync(file, text);
    const result = removeServer(opts({ target: 'vscode', scope: 'repo' }));
    const after = fs.readFileSync(file, 'utf8');
    expect(after).toContain('// my servers');
    expect(after).toContain('"other"');
    expect(after).not.toContain('index-server');
    expect(result.backupPath && fs.readFileSync(result.backupPath, 'utf8')).toBe(text);
  });
});

describe('#872 Claude Code user file', () => {
  it('adds mcpServers to an existing ~/.claude.json and leaves every other key alone', () => {
    const file = path.join(home, '.claude.json');
    fs.mkdirSync(home, { recursive: true });
    const text = '{\n  "numStartups": 3,\n  "projects": {\n    "C:/x": { "mcpServers": {} }\n  }\n}\n';
    fs.writeFileSync(file, text);
    upsertServer(opts({ target: 'claude-code' }));
    const written = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(written.numStartups).toBe(3);
    expect(written.projects).toEqual({ 'C:/x': { mcpServers: {} } });
    expect(Object.keys((written.mcpServers as Record<string, unknown>))).toEqual(['index-server']);
    expect(getServer(opts({ target: 'claude-code' })).server?.command).toBe(process.execPath.replace(/\\/g, '/'));
    removeServer(opts({ target: 'claude-code' }));
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).numStartups).toBe(3);
  });

  it('Claude Desktop config with preferences only (no mcpServers yet) is accepted', () => {
    const [desktop] = resolveConfigTargets({ target: 'claude', root, home, appData });
    fs.mkdirSync(path.dirname(desktop.path), { recursive: true });
    fs.writeFileSync(desktop.path, '{\n  "preferences": { "menuBarEnabled": false }\n}\n');
    upsertServer(opts({ target: 'claude' }));
    const written = JSON.parse(fs.readFileSync(desktop.path, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(written.preferences).toEqual({ menuBarEnabled: false });
    expect(Object.keys(written.mcpServers)).toEqual(['index-server']);
  });
});

describe('#869 Codex config.toml', () => {
  const codexFile = () => path.join(home, '.codex', 'config.toml');
  const FOREIGN = [
    '# my codex config',
    'model = "gpt-5"',
    '',
    '[mcp_servers.other]',
    'command = "npx"',
    'args = ["-y", "other"] # keep me',
    '',
    '[mcp_servers.other.env]',
    'TOKEN_NAME = "x"',
    '',
    '[profiles.fast]',
    'model = "gpt-5-mini"',
    '',
  ].join('\n');

  it('creates the file with one [mcp_servers.index-server] table and an env sub-table', () => {
    upsertServer(opts({ target: 'codex' }));
    const text = fs.readFileSync(codexFile(), 'utf8');
    expect(text).toMatch(/^\[mcp_servers\.index-server\]$/m);
    expect(text).toMatch(/^\[mcp_servers\.index-server\.env\]$/m);
    expect(text).toContain(`command = ${JSON.stringify(process.execPath.replace(/\\/g, '/'))}`);
    expect(text).toMatch(/^INDEX_SERVER_DIR = "/m);
    const got = getServer(opts({ target: 'codex' }));
    expect(got.server?.args).toEqual([`${root.replace(/\\/g, '/')}/dist/server/index-server.js`]);
    expect(got.server?.env?.INDEX_SERVER_MUTATION).toBe('1');
    expect(validateFile(opts({ target: 'codex' })).ok).toBe(true);
  });

  it('keeps comments, other servers and other tables; upsert twice is idempotent; remove restores the bytes', () => {
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    fs.writeFileSync(codexFile(), FOREIGN);
    const first = upsertServer(opts({ target: 'codex' }));
    const once = fs.readFileSync(codexFile(), 'utf8');
    expect(once.startsWith(FOREIGN)).toBe(true);
    expect(first.backupPath && fs.readFileSync(first.backupPath, 'utf8')).toBe(FOREIGN);
    upsertServer(opts({ target: 'codex' }));
    expect(fs.readFileSync(codexFile(), 'utf8')).toBe(once);
    expect(listServers(opts({ target: 'codex' })).servers).toEqual(['other', 'index-server']);
    removeServer(opts({ target: 'codex' }));
    expect(fs.readFileSync(codexFile(), 'utf8')).toBe(FOREIGN);
  });

  it('replaces an existing index-server table in place, including a scattered env sub-table', () => {
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    fs.writeFileSync(codexFile(), [
      '[mcp_servers.index-server]', 'command = "old"', 'args = ["old.js"]', '',
      '[mcp_servers.other]', 'command = "npx"', 'args = ["o"]', '',
      '[mcp_servers.index-server.env]', 'OLD = "1"', '',
    ].join('\n'));
    upsertServer(opts({ target: 'codex' }));
    const text = fs.readFileSync(codexFile(), 'utf8');
    expect(text).not.toContain('"old"');
    expect(text).not.toContain('OLD = ');
    expect(text.match(/^\[mcp_servers\.index-server\]$/gm)).toHaveLength(1);
    expect(text.indexOf('[mcp_servers.index-server]')).toBeLessThan(text.indexOf('[mcp_servers.other]'));
    expect(text).toContain('[mcp_servers.other]\ncommand = "npx"');
  });

  it('refuses to edit a server written as an inline table or dotted keys, and changes nothing', () => {
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    for (const text of [
      '[mcp_servers]\nindex-server = { command = "x", args = ["y"] }\n',
      'mcp_servers.index-server.command = "x"\n',
    ]) {
      fs.writeFileSync(codexFile(), text);
      expect(() => upsertServer(opts({ target: 'codex' }))).toThrow(/edit .* by hand/);
      expect(fs.readFileSync(codexFile(), 'utf8')).toBe(text);
    }
  });

  it('does not mistake a header-looking line inside a multi-line string for a table', () => {
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    const text = 'notes = """\n[mcp_servers.index-server]\n"""\n';
    fs.writeFileSync(codexFile(), text);
    upsertServer(opts({ target: 'codex' }));
    const after = fs.readFileSync(codexFile(), 'utf8');
    expect(after.startsWith(text)).toBe(true);
    expect(after.match(/^\[mcp_servers\.index-server\]$/gm)).toHaveLength(2);
  });
});

describe('#872 storage choice is explicit in the generated env', () => {
  const env = (storageBackend?: 'json' | 'sqlite', profile: McpProfile = 'default') => activeEnvFromCatalog(buildEnvCatalog(
    { profile, root, port: 8787, host: '127.0.0.1', tls: false, mutation: true, logLevel: 'info', storageBackend },
    resolveDataPaths(root),
  ));

  it('an explicit json choice is written, so a runtime default change cannot flip the backend', () => {
    expect(env('json').INDEX_SERVER_STORAGE_BACKEND).toBe('json');
    expect(env('sqlite').INDEX_SERVER_STORAGE_BACKEND).toBe('sqlite');
  });

  it('choosing sqlite does not bring TLS, debug logging or semantic search with it', () => {
    const sqlite = env('sqlite');
    expect(sqlite.INDEX_SERVER_PROFILE).toBe('default');
    expect(sqlite.INDEX_SERVER_DASHBOARD_TLS).toBeUndefined();
    expect(sqlite.INDEX_SERVER_LOG_LEVEL).toBe('info');
    expect(sqlite.INDEX_SERVER_SEMANTIC_ENABLED).toBeUndefined();
  });
});

describe('#872 semantic search choice works on any profile', () => {
  it('semanticEnabled=true writes SEMANTIC_LOCAL_ONLY=0, so the model can download and search is not keyword-only', () => {
    const env = activeEnvFromCatalog(buildEnvCatalog(
      { profile: 'default', root, port: 8787, host: '127.0.0.1', tls: false, mutation: true, logLevel: 'info', semanticEnabled: true, storageBackend: 'sqlite' },
      resolveDataPaths(root),
    ));
    expect(env.INDEX_SERVER_SEMANTIC_ENABLED).toBe('1');
    expect(env.INDEX_SERVER_SEMANTIC_LOCAL_ONLY).toBe('0');
  });
});

describe('#872 the plan shows the launch path the apply will write', () => {
  it('assumeDeployed: a data root without dist/ still plans <root>/dist/server/index-server.js, as written after the deploy', () => {
    const dataRoot = path.join(base, 'fresh-data');
    const [target] = resolveConfigTargets({ target: 'copilot-cli', root, home });
    const planned = buildEntryForTarget(target, { root: dataRoot, assumeDeployed: true, profile: 'default' }).entry;
    expect(planned.args).toEqual([`${dataRoot.split(path.sep).join('/')}/dist/server/index-server.js`]);
    const notDeployed = buildEntryForTarget(target, { root: dataRoot, profile: 'default' }).entry;
    expect(notDeployed.args[0]).not.toContain('fresh-data');
  });
});
