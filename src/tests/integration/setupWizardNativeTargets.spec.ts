/**
 * #872 / #869 end to end: run the setup wizard into an isolated home for each
 * native client, read back the file it wrote, start index-server with exactly
 * that file's command, arguments and env, and complete MCP initialize and
 * tools/list. Also the storage defaults and the --migrate-legacy path.
 *
 * Every home, data root and workspace is a temp dir; the dashboard port is in
 * 4000-4999. The final row proves the real client files were not touched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getServer, resolveConfigTargets, type McpClientTarget } from '../../services/mcpConfig';
import { diffConfigSurfaces, realConfigSurfaces, snapshotConfigSurfaces } from '../helpers/realConfigGuard';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const WIZARD = path.join(ROOT, 'scripts', 'build', 'setup-wizard.mjs');
const PORT = '4872';

interface Sandbox { base: string; home: string; data: string; ws: string; env: NodeJS.ProcessEnv }

function sandbox(tag: string): Sandbox {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `wizard-872-${tag}-`));
  const home = path.join(base, 'home');
  const ws = path.join(base, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  return {
    base, home, ws, data: path.join(base, 'data'),
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_STATE_HOME: path.join(home, '.local', 'state'),
      COPILOT_HOME: path.join(home, '.copilot'),
      CLAUDE_CONFIG_DIR: home,
      CODEX_HOME: path.join(home, '.codex'),
      INDEX_SERVER_MCP_CONFIG_ROOT: ws,
    },
  };
}

function wizard(box: Sandbox, args: string[]) {
  const result = spawnSync(process.execPath, [WIZARD, '--non-interactive', '--root', box.data, '--port', PORT, '--no-deploy', '--no-preview', ...args], {
    cwd: box.ws, env: box.env, encoding: 'utf8', timeout: 90_000,
  });
  return { status: result.status, out: `${result.stdout}\n${result.stderr}` };
}

/** initialize + tools/list against a server started with exactly the entry's command, args and env. */
async function bootEntry(entry: { command: string; args: string[]; env?: Record<string, string>; cwd?: string }, box: Sandbox): Promise<string[]> {
  // The entry's env, plus only the variables that keep this run off the real
  // profile's state (the SDK passes a child nothing else).
  const isolation = { LOCALAPPDATA: box.env.LOCALAPPDATA!, XDG_STATE_HOME: box.env.XDG_STATE_HOME!, INDEX_SERVER_ACTIVITY_LOG: '0' };
  const transport = new StdioClientTransport({ command: entry.command, args: entry.args, cwd: entry.cwd ?? os.tmpdir(), env: { ...isolation, ...(entry.env ?? {}) }, stderr: 'pipe' });
  const stderr: string[] = [];
  transport.stderr?.on('data', chunk => stderr.push(String(chunk)));
  const client = new Client({ name: 'wizard-872-e2e', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    expect(client.getServerVersion()?.name).toBe('index-server');
    const tools = await client.listTools();
    return tools.tools.map(t => t.name);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nstderr:\n${stderr.join('').slice(-2000)}`, { cause: error });
  } finally {
    await client.close();
  }
}

const realSurfaces = realConfigSurfaces();
let realBefore: Map<string, string>;
const boxes: Sandbox[] = [];
beforeAll(() => { realBefore = snapshotConfigSurfaces(realSurfaces); });
afterAll(() => { for (const box of boxes) fs.rmSync(box.base, { recursive: true, force: true }); });

const CASES: Array<{ id: string; target: string; scope: 'user' | 'workspace'; mcp: McpClientTarget; file: (b: Sandbox) => string }> = [
  { id: 'copilot user', target: 'copilot', scope: 'user', mcp: 'copilot-cli', file: b => path.join(b.home, '.copilot', 'mcp-config.json') },
  { id: 'copilot workspace', target: 'copilot', scope: 'workspace', mcp: 'copilot-cli-workspace', file: b => path.join(b.ws, '.mcp.json') },
  { id: 'claude-code user', target: 'claude-code', scope: 'user', mcp: 'claude-code', file: b => path.join(b.home, '.claude.json') },
  { id: 'claude-desktop', target: 'claude-desktop', scope: 'user', mcp: 'claude', file: b => resolveConfigTargets({ target: 'claude', home: b.home, appData: b.env.APPDATA })[0].path },
  { id: 'codex user', target: 'codex', scope: 'user', mcp: 'codex', file: b => path.join(b.home, '.codex', 'config.toml') },
  { id: 'codex workspace', target: 'codex', scope: 'workspace', mcp: 'codex-project', file: b => path.join(b.ws, '.codex', 'config.toml') },
];

describe('#872 wizard → native file → running server', () => {
  it.each(CASES)('$id: the written entry starts index-server and lists its tools', async c => {
    const box = sandbox(c.id.replace(/\W+/g, '-'));
    boxes.push(box);
    const run = wizard(box, ['--target', c.target, '--scope', c.scope, '--write']);
    expect(run.status, run.out).toBe(0);
    const file = c.file(box);
    expect(fs.existsSync(file), `${file}\n${run.out}`).toBe(true);
    const got = getServer({ targetInfo: { target: c.mcp, format: c.mcp.startsWith('codex') ? 'codex' : c.mcp === 'claude' || c.mcp === 'claude-code' ? 'claude' : 'copilot-cli', path: file } });
    expect(got.server, run.out).toBeTruthy();
    expect(got.server!.env?.INDEX_SERVER_STORAGE_BACKEND).toBe('sqlite');
    const tools = await bootEntry(got.server!, box);
    expect(tools).toEqual(expect.arrayContaining(['index_search', 'health_check']));
  }, 90_000);
});

describe('#872 the plan matches what apply writes', () => {
  it('a plan for a data root that apply would deploy into shows <root>/dist, not the package running the wizard', () => {
    const b = sandbox('plan-deploy');
    boxes.push(b);
    const r = spawnSync(process.execPath, [WIZARD, '--non-interactive', '--root', b.data, '--port', PORT, '--no-preview'], { cwd: b.ws, env: b.env, encoding: 'utf8', timeout: 60_000 });
    const out = `${r.stdout}\n${r.stderr}`;
    expect(r.status, out).toBe(0);
    expect(out).toContain(`launch: ${process.execPath.split(path.sep).join('/')} ${b.data.split(path.sep).join('/')}/dist/server/index-server.js`);
    expect(fs.existsSync(b.data)).toBe(false);
  });
});

describe('#872 storage defaults', () => {
  const env = (box: Sandbox) => {
    const file = path.join(box.home, '.copilot', 'mcp-config.json');
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers: Record<string, { env: Record<string, string> }> }).mcpServers['index-server'].env;
  };

  it('a new install gets sqlite, without TLS, debug logging or semantic search attached', () => {
    const box = sandbox('new');
    boxes.push(box);
    const run = wizard(box, ['--write']);
    expect(run.status, run.out).toBe(0);
    expect(run.out).toContain('storage: sqlite (default for a new install)');
    const e = env(box);
    expect(e.INDEX_SERVER_STORAGE_BACKEND).toBe('sqlite');
    expect(e.INDEX_SERVER_PROFILE).toBe('default');
    expect(e.INDEX_SERVER_LOG_LEVEL).toBe('info');
    expect(e.INDEX_SERVER_DASHBOARD_TLS).toBeUndefined();
    expect(e.INDEX_SERVER_SEMANTIC_ENABLED).toBeUndefined();
  });

  it('an existing json install keeps json; an explicit --storage wins', () => {
    const box = sandbox('existing');
    boxes.push(box);
    const file = path.join(box.home, '.copilot', 'mcp-config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'index-server': { command: 'node', args: ['old.js'], env: { INDEX_SERVER_PROFILE: 'default' } } } }));
    const run = wizard(box, ['--write']);
    expect(run.status, run.out).toBe(0);
    expect(run.out).toContain(`storage: json (existing install (${file}))`);
    expect(env(box).INDEX_SERVER_STORAGE_BACKEND).toBe('json');
    expect(wizard(box, ['--write', '--storage', 'sqlite']).status).toBe(0);
    expect(env(box).INDEX_SERVER_STORAGE_BACKEND).toBe('sqlite');
  });

  it('--semantic writes SEMANTIC_LOCAL_ONLY=0 so the model can download, and says so', () => {
    const box = sandbox('semantic');
    boxes.push(box);
    const run = wizard(box, ['--write', '--semantic']);
    expect(run.status, run.out).toBe(0);
    expect(env(box).INDEX_SERVER_SEMANTIC_ENABLED).toBe('1');
    expect(env(box).INDEX_SERVER_SEMANTIC_LOCAL_ONLY).toBe('0');
    expect(run.out).toContain('download from Hugging Face');
  });
});

describe('#872 --migrate-legacy', () => {
  const LEGACY = [
    '{',
    '  // team servers',
    '  "servers": {',
    '    "other": { "type": "stdio", "command": "npx", "args": ["-y", "other"] }, // keep',
    '    "index-server": {',
    '      "type": "stdio",',
    '      "command": "node",',
    '      "args": ["dist/server/index-server.js"],',
    '      "cwd": "${workspaceFolder}",',
    '      "env": { "INDEX_SERVER_ADMIN_API_KEY": "s3cret-value-872" }', // pragma: allowlist secret
    '    }',
    '  },',
    '  "inputs": []',
    '}',
    '',
  ].join('\n');

  function legacyBox(tag: string): Sandbox {
    const box = sandbox(tag);
    boxes.push(box);
    fs.mkdirSync(path.join(box.ws, 'dist', 'server'), { recursive: true });
    fs.writeFileSync(path.join(box.ws, 'dist', 'server', 'index-server.js'), '');
    fs.mkdirSync(path.join(box.ws, '.vscode'));
    fs.writeFileSync(path.join(box.ws, '.vscode', 'mcp.json'), LEGACY);
    return box;
  }

  it('plans without writing, never prints the secret, then writes .mcp.json and leaves the legacy file alone', () => {
    const box = legacyBox('migrate');
    const plan = wizard(box, ['--migrate-legacy']);
    expect(plan.status, plan.out).toBe(0);
    expect(plan.out).toContain('status: ready');
    expect(plan.out).toContain('Plan only. Nothing was written.');
    expect(plan.out).not.toContain('s3cret-value-872');
    expect(fs.existsSync(path.join(box.ws, '.mcp.json'))).toBe(false);

    // #872: the admin key is a literal secret and .mcp.json is commonly committed: not written without the flag.
    const refused = wizard(box, ['--migrate-legacy', '--write']);
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).toContain('env.INDEX_SERVER_ADMIN_API_KEY');
    expect(refused.out).not.toContain('s3cret-value-872');
    expect(refused.out).not.toContain('Restart your MCP client');
    expect(fs.existsSync(path.join(box.ws, '.mcp.json'))).toBe(false);

    const apply = wizard(box, ['--migrate-legacy', '--write', '--allow-workspace-secrets']);
    expect(apply.status, apply.out).toBe(0);
    expect(apply.out).not.toContain('s3cret-value-872');
    const native = JSON.parse(fs.readFileSync(path.join(box.ws, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, { args: string[]; cwd?: string }> };
    expect(Object.keys(native.mcpServers)).toEqual(['index-server']);
    expect(native.mcpServers['index-server'].args[0]).toBe(`${box.ws.split(path.sep).join('/')}/dist/server/index-server.js`);
    expect(native.mcpServers['index-server'].cwd).toBeUndefined();
    expect(fs.readFileSync(path.join(box.ws, '.vscode', 'mcp.json'), 'utf8')).toBe(LEGACY);

    // Idempotent: a second apply changes nothing and is not an error.
    const before = fs.readFileSync(path.join(box.ws, '.mcp.json'), 'utf8');
    const again = wizard(box, ['--migrate-legacy', '--write']); // already migrated: nothing to write, no flag needed
    expect(again.status, again.out).toBe(0);
    expect(again.out).toContain('status: already-migrated');
    expect(fs.readFileSync(path.join(box.ws, '.mcp.json'), 'utf8')).toBe(before);

    // Removal only with the flag: comments and the other server stay, a backup is kept.
    const remove = wizard(box, ['--migrate-legacy', '--remove-legacy', '--write']);
    expect(remove.status, remove.out).toBe(0);
    const after = fs.readFileSync(path.join(box.ws, '.vscode', 'mcp.json'), 'utf8');
    expect(after).toContain('// team servers');
    expect(after).toContain('// keep');
    expect(after).toContain('"other"');
    expect(after).not.toContain('index-server');
    // #872: every backup of a workspace file is outside the checkout.
    const leftovers = (fs.readdirSync(box.ws, { recursive: true }) as string[]).filter(rel => /backup|\.mcp-backups/.test(rel));
    expect(leftovers).toEqual([]);
  });

  it('a different native entry is a conflict: exit 1 and nothing changes without --replace', () => {
    const box = legacyBox('conflict');
    const native = `${JSON.stringify({ mcpServers: { 'index-server': { command: 'mine', args: ['x'] } } }, null, 2)}\n`;
    fs.writeFileSync(path.join(box.ws, '.mcp.json'), native);
    const run = wizard(box, ['--migrate-legacy', '--write']);
    expect(run.status, run.out).toBe(1);
    expect(run.out).toContain('status: conflict');
    expect(fs.readFileSync(path.join(box.ws, '.mcp.json'), 'utf8')).toBe(native);
    expect(wizard(box, ['--migrate-legacy', '--write', '--replace', '--allow-workspace-secrets']).status).toBe(0);
    expect(fs.readFileSync(path.join(box.ws, '.mcp.json'), 'utf8')).not.toBe(native);
  });

  it('a normal setup reports the legacy entry and keeps it; --remove-legacy removes it after writing', () => {
    const box = legacyBox('setup');
    const keep = wizard(box, ['--target', 'copilot', '--scope', 'workspace', '--write']);
    expect(keep.status, keep.out).toBe(0);
    expect(keep.out).toContain('VS Code Local entries found');
    expect(fs.readFileSync(path.join(box.ws, '.vscode', 'mcp.json'), 'utf8')).toBe(LEGACY);
    const remove = wizard(box, ['--target', 'copilot', '--scope', 'workspace', '--write', '--remove-legacy']);
    expect(remove.status, remove.out).toBe(0);
    expect(fs.readFileSync(path.join(box.ws, '.vscode', 'mcp.json'), 'utf8')).not.toContain('index-server');
  });
});

describe('#872 real-profile guard', () => {
  it('left the real ~/.copilot, VS Code, Claude, Claude Code, Codex and workspace MCP configs untouched', () => {
    expect(diffConfigSurfaces(realBefore, snapshotConfigSurfaces(realSurfaces))).toEqual([]);
  });
});
