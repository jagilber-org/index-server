/**
 * #872: moving an index-server entry out of the VS Code Local harness files
 * (`.vscode/mcp.json`, the profile `mcp.json`, root key `servers`) into the
 * native Copilot files (`.mcp.json`, `$COPILOT_HOME/mcp-config.json`, root key
 * `mcpServers`). Temp dirs only; realHomeGuard.spec.ts guards the real files.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  applyLegacyMigration,
  convertLegacyEntry,
  findLegacySources,
  maskEntry,
  planLegacyMigration,
  removeLegacyEntry,
  type LegacyOptions,
} from '../../../services/mcpConfig/legacyMigration';

let base: string;
let root: string;
let home: string;
let appData: string;
let opts: LegacyOptions;

const fwd = (p: string) => p.split(path.sep).join('/');

function profileFile(flavor: 'Code' | 'Code - Insiders'): string {
  if (process.platform === 'win32') return path.join(appData, flavor, 'User', 'mcp.json');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', flavor, 'User', 'mcp.json');
  return path.join(home, '.config', flavor, 'User', 'mcp.json');
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const WORKSPACE_LEGACY = [
  '{',
  '  // team servers, keep this comment',
  '  "servers": {',
  '    "other": { "type": "stdio", "command": "npx", "args": ["-y", "other"] }, // and this one',
  '    "index-server": {',
  '      "type": "stdio",',
  '      "command": "node",',
  '      "args": ["dist/server/index-server.js"],',
  '      "cwd": "${workspaceFolder}",',
  '      "env": { "INDEX_SERVER_DIR": "${workspaceFolder}/instructions", "INDEX_SERVER_ADMIN_API_KEY": "s3cret-value" }', // pragma: allowlist secret
  '    }',
  '  },',
  '  "inputs": []',
  '}',
  '',
].join('\n');

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-872-legacy-'));
  root = path.join(base, 'repo');
  home = path.join(base, 'home');
  appData = path.join(home, 'AppData', 'Roaming');
  fs.mkdirSync(path.join(root, 'dist', 'server'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'server', 'index-server.js'), '');
  opts = { root, home, appData };
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('#872 finding legacy files', () => {
  it('finds the workspace file and every installed VS Code flavor\'s profile file, and nothing else', () => {
    expect(findLegacySources(opts)).toEqual([]);
    write(path.join(root, '.vscode', 'mcp.json'), WORKSPACE_LEGACY);
    write(profileFile('Code'), '{ "servers": {} }');
    write(profileFile('Code - Insiders'), '{ "servers": {} }');
    expect(findLegacySources(opts).map(s => [s.scope, s.path])).toEqual([
      ['workspace', path.join(root, '.vscode', 'mcp.json')],
      ['user', profileFile('Code')],
      ['user', profileFile('Code - Insiders')],
    ]);
  });
});

describe('#872 converting one entry', () => {
  const ctxWs = () => ({ scope: 'workspace' as const, workspaceFolder: root, userHome: home });
  const ctxUser = () => ({ scope: 'user' as const, userHome: home });

  it('workspace: resolves ${workspaceFolder}, makes the relative entry path absolute, drops cwd, adds tools ["*"]', () => {
    const result = convertLegacyEntry({
      type: 'stdio', command: 'node', args: ['dist/server/index-server.js'], cwd: '${workspaceFolder}',
      env: { INDEX_SERVER_DIR: '${workspaceFolder}/instructions' },
    }, ctxWs());
    expect(result.blockers).toEqual([]);
    expect(result.entry).toEqual({
      type: 'stdio',
      command: 'node',
      args: [`${fwd(root)}/dist/server/index-server.js`],
      env: { INDEX_SERVER_DIR: `${root}/instructions` },
      tools: ['*'],
    });
    expect(result.notes.map(n => n.field)).toEqual(expect.arrayContaining(['cwd', 'tools', '(disabled state)']));
  });

  it('${env:NAME} becomes the portable ${NAME} in both scopes (#872: the VS Code reference documents it for .mcp.json); a non-variable name blocks', () => {
    expect(convertLegacyEntry({ command: 'x', args: ['--k', '${env:API_TOKEN}'] }, ctxUser()).entry?.args).toEqual(['--k', '${API_TOKEN}']);
    expect(convertLegacyEntry({ command: 'x', args: ['${env:API_TOKEN}'] }, ctxWs()).entry?.args).toEqual(['${API_TOKEN}']);
    const bad = convertLegacyEntry({ command: 'x', args: ['${env:API-TOKEN}'] }, ctxWs());
    expect(bad.entry).toBeUndefined();
    expect(bad.blockers[0]).toMatchObject({ field: 'args[0]' });
  });

  it('blocks on ${input:...}, envFile and sandbox settings, and never returns a partial entry', () => {
    for (const raw of [
      { command: 'x', args: ['y'], env: { TOKEN: '${input:token}' } },
      { command: 'x', args: ['y'], envFile: '${workspaceFolder}/.env' },
      { command: 'x', args: ['y'], sandboxEnabled: true },
      { command: 'x', args: ['y'], sandbox: { network: false } },
    ]) {
      const result = convertLegacyEntry(raw, ctxUser());
      expect(result.entry, JSON.stringify(raw)).toBeUndefined();
      expect(result.blockers.length, JSON.stringify(raw)).toBeGreaterThan(0);
    }
  });

  it('keeps an existing tools list exactly (never widened), and reports dropped dev metadata and unknown fields', () => {
    const result = convertLegacyEntry({ command: 'x', args: ['y'], tools: ['index_search'], dev: { watch: '**' }, gallery: true }, ctxUser());
    expect(result.entry?.tools).toEqual(['index_search']);
    expect(result.notes.map(n => n.field)).toEqual(expect.arrayContaining(['dev', 'gallery']));
    expect(result.notes.map(n => n.field)).not.toContain('tools');
  });

  it('a relative argument that does not exist under cwd blocks a workspace move (it would not launch)', () => {
    const result = convertLegacyEntry({ command: 'node', args: ['missing/server.js'], cwd: '${workspaceFolder}' }, ctxWs());
    expect(result.entry).toBeUndefined();
    expect(result.blockers.map(b => b.field)).toEqual(['cwd']);
  });
});

describe('#872 plan and apply', () => {
  it('plans the workspace entry into <root>/.mcp.json; apply writes it, keeps the legacy file, and is idempotent', () => {
    const legacy = path.join(root, '.vscode', 'mcp.json');
    write(legacy, WORKSPACE_LEGACY);
    const plan = planLegacyMigration(opts);
    expect(plan.map(p => [p.status, p.destination.path])).toEqual([['ready', path.join(root, '.mcp.json')]]);
    // #872: the admin key is a literal secret bound for a commonly committed file: refused unless allowed.
    expect(plan[0].secretFields).toEqual(['env.INDEX_SERVER_ADMIN_API_KEY']);
    expect(applyLegacyMigration(plan)[0]).toMatchObject({ written: false, secretRefused: true });
    expect(fs.existsSync(path.join(root, '.mcp.json'))).toBe(false);

    const [applied] = applyLegacyMigration(plan, { allowWorkspaceSecrets: true });
    expect(applied.written).toBe(true);
    const written = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(Object.keys(written.mcpServers)).toEqual(['index-server']);
    expect(written.mcpServers['index-server'].env).toEqual({ INDEX_SERVER_DIR: `${root}/instructions`, INDEX_SERVER_ADMIN_API_KEY: 's3cret-value' }); // pragma: allowlist secret
    expect(fs.readFileSync(legacy, 'utf8')).toBe(WORKSPACE_LEGACY);

    expect(planLegacyMigration(opts).map(p => p.status)).toEqual(['already-migrated']);
    const before = fs.readFileSync(path.join(root, '.mcp.json'), 'utf8');
    expect(applyLegacyMigration(planLegacyMigration(opts))[0].written).toBe(false);
    expect(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')).toBe(before);
  });

  it('a different index-server already in the native file is a conflict: not written unless replace is set', () => {
    write(path.join(root, '.vscode', 'mcp.json'), WORKSPACE_LEGACY);
    const native = path.join(root, '.mcp.json');
    const nativeText = '{\n  "mcpServers": {\n    "keep": { "command": "k", "args": ["k"] },\n    "index-server": { "command": "other", "args": ["o.js"] }\n  }\n}\n';
    write(native, nativeText);
    const plan = planLegacyMigration(opts);
    expect(plan[0].status).toBe('conflict');
    expect(applyLegacyMigration(plan)[0].written).toBe(false);
    expect(fs.readFileSync(native, 'utf8')).toBe(nativeText);
    const [replaced] = applyLegacyMigration(plan, { replace: true, allowWorkspaceSecrets: true });
    expect(replaced.written).toBe(true);
    expect(fs.readFileSync(replaced.result!.backupPath!, 'utf8')).toBe(nativeText);
    const after = JSON.parse(fs.readFileSync(native, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(after.mcpServers.keep).toEqual({ command: 'k', args: ['k'] });
  });

  it('profile files of VS Code and Insiders both go to the Copilot user file: the first is written, an identical second is already-migrated', () => {
    const entry = '{ "servers": { "index-server": { "type": "stdio", "command": "C:/node.exe", "args": ["C:/x/index-server.js"] } } }';
    write(profileFile('Code'), entry);
    write(profileFile('Code - Insiders'), entry);
    const plan = planLegacyMigration(opts);
    expect(plan.map(p => p.status)).toEqual(['ready', 'already-migrated']);
    expect(plan[0].destination.path).toBe(path.join(home, '.copilot', 'mcp-config.json'));
    const results = applyLegacyMigration(plan);
    expect(results.map(r => r.written)).toEqual([true, false]);
  });

  it('a malformed legacy file is reported unreadable and nothing is written', () => {
    write(path.join(root, '.vscode', 'mcp.json'), '{ "servers": { ');
    const plan = planLegacyMigration(opts);
    expect(plan.map(p => p.status)).toEqual(['unreadable']);
    applyLegacyMigration(plan);
    expect(fs.existsSync(path.join(root, '.mcp.json'))).toBe(false);
  });
});

describe('#872 removing the legacy entry', () => {
  it('removes only index-server, keeps both comments and the other server, and backs up first', () => {
    const legacy = path.join(root, '.vscode', 'mcp.json');
    write(legacy, WORKSPACE_LEGACY);
    const [source] = findLegacySources(opts);
    const result = removeLegacyEntry(source);
    const after = fs.readFileSync(legacy, 'utf8');
    expect(after).toContain('// team servers, keep this comment');
    expect(after).toContain('// and this one');
    expect(after).toContain('"other"');
    expect(after).not.toContain('index-server');
    expect(fs.readFileSync(result.backupPath!, 'utf8')).toBe(WORKSPACE_LEGACY);
  });
});

describe('#872 secrets are never displayed', () => {
  it('maskEntry hides env and header values but keeps the keys', () => {
    expect(maskEntry({ command: 'x', env: { TOKEN: 's3cret' }, headers: { Authorization: 'Bearer s3cret' } })).toEqual({
      command: 'x', env: { TOKEN: '<set>' }, headers: { Authorization: '<set>' },
    });
  });
});
