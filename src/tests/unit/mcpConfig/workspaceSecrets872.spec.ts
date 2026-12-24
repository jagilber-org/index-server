/**
 * #872 installer defects found before the 1.50.0 public release.
 *
 * R1  a literal secret was copied into a workspace `.mcp.json` (commonly
 *     committed) with no warning, and every write left unignored backups of it
 *     inside the checkout (`.mcp.json.backup.<ts>`, `.mcp-backups/`).
 * Also: TOML backups kept a `.json` extension; the setup plan said nothing
 * when the other scope already registered index-server. R2 and R3 are in
 * listAndMigrationOutput872.spec.ts.
 *
 * Temp dirs only. The secret is built from parts so scanners do not match it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  listCopilotPrecedence,
  removeServer,
  restoreLatestBackup,
  upsertServer,
  writeServerEntry,
  type McpTargetInfo,
} from '../../../services/mcpConfig';
import { backupFileName, createBackup, outOfTreeBackupDir, readManifest } from '../../../services/mcpConfig/backup';
import { applyLegacyMigration, planLegacyMigration, removeLegacyEntry, findLegacySources } from '../../../services/mcpConfig/legacyMigration';
import { literalSecretFields, WorkspaceSecretError, workspaceSecretFields } from '../../../services/mcpConfig/secretValues';
import { formatMigrationPlan, formatSetupPlan, otherScopeNotes, planSetup, resolveSetupTargets } from '../../../services/mcpConfig/setupPlan';

const SECRET = ['Super', 'Secret', '123'].join('');
const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const WIZARD = path.join(REPO, 'scripts', 'build', 'setup-wizard.mjs');

let base: string;
let ws: string;
let home: string;
let state: string;
let copilotHome: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-872-secrets-'));
  ws = path.join(base, 'ws');
  home = path.join(base, 'home');
  state = path.join(base, 'state');
  copilotHome = path.join(home, '.copilot');
  for (const dir of [ws, home, state, copilotHome]) fs.mkdirSync(dir, { recursive: true });
  vi.stubEnv('INDEX_SERVER_STATE_ROOT', state);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true });
});

const workspaceTarget = (): McpTargetInfo => ({ target: 'copilot-cli-workspace', format: 'copilot-cli', path: path.join(ws, '.mcp.json') });
const userTarget = (): McpTargetInfo => ({ target: 'copilot-cli', format: 'copilot-cli', path: path.join(copilotHome, 'mcp-config.json') });
const secretEntry = () => ({ type: 'stdio', command: 'node', args: ['s.js'], env: { INDEX_SERVER_ADMIN_API_KEY: SECRET, INDEX_SERVER_LOG_LEVEL: 'info' }, tools: ['*'] });

/** Every file under `dir`, relative, sorted. */
function tree(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter(rel => fs.statSync(path.join(dir, rel)).isFile())
    .map(rel => rel.split(path.sep).join('/'))
    .sort();
}

/** Every file under `dir` whose content holds the secret. */
function filesWithSecret(dir: string): string[] {
  return tree(dir).filter(rel => fs.readFileSync(path.join(dir, rel), 'utf8').includes(SECRET));
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

describe('#872 R1: what counts as a literal secret (the masking rules)', () => {
  it('flags secret-named env and header values and secret arguments, by name only; references and plain settings pass', () => {
    expect(literalSecretFields({
      command: 'node',
      args: ['x.js', '--api-key', SECRET, '--port', '8787', '--token=${TOKEN}'],
      env: { INDEX_SERVER_ADMIN_API_KEY: SECRET, GH_TOKEN: '${GH_TOKEN}', EMPTY_SECRET: '', INDEX_SERVER_LOG_LEVEL: 'info' },
      headers: { Authorization: 'Bearer ' + SECRET, 'X-Api-Key': '${KEY}', Accept: 'json' },
    })).toEqual(['env.INDEX_SERVER_ADMIN_API_KEY', 'headers.Authorization', 'args[2]']);
    expect(literalSecretFields({ headers: { Authorization: 'Bearer ${TOKEN}' } })).toEqual([]);
  });

  it('index-server settings named like secrets but holding a path, a number or a switch are not secrets (a TLS setup must still write)', () => {
    expect(literalSecretFields({ env: {
      INDEX_SERVER_DASHBOARD_TLS_KEY: 'C:/data/certs/server.key',
      INDEX_SERVER_SEMANTIC_CHUNK_TOKENS: '254',
      INDEX_SERVER_BOOTSTRAP_TOKEN_TTL_SEC: '900',
      INDEX_SERVER_REQUIRE_AUTH_ALL: 'true',
      INDEX_SERVER_AUTH_KEY: SECRET,
    } })).toEqual(['env.INDEX_SERVER_AUTH_KEY']);
  });

  it('applies to workspace files only: .mcp.json, .github/mcp.json, .codex/config.toml', () => {
    const entry = secretEntry();
    expect(workspaceSecretFields(workspaceTarget(), entry)).toEqual(['env.INDEX_SERVER_ADMIN_API_KEY']);
    expect(workspaceSecretFields({ target: 'copilot-cli-github', format: 'copilot-cli' }, entry)).toHaveLength(1);
    expect(workspaceSecretFields({ target: 'codex-project', format: 'codex' }, entry)).toHaveLength(1);
    expect(workspaceSecretFields(userTarget(), entry)).toEqual([]);
    expect(workspaceSecretFields({ target: 'claude-code', format: 'claude' }, entry)).toEqual([]);
  });
});

describe('#872 R1: a workspace write refuses a literal secret by default', () => {
  it('writeServerEntry throws, names the key and the options, never the value, and writes nothing', () => {
    let error: unknown;
    try { writeServerEntry(workspaceTarget(), 'index-server', secretEntry()); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(WorkspaceSecretError);
    const message = (error as Error).message;
    expect(message).toContain('env.INDEX_SERVER_ADMIN_API_KEY');
    expect(message).toContain('commonly commit');
    expect(message).toContain('--allow-workspace-secrets');
    expect(message).toContain('${NAME}');
    expect(message).not.toContain(SECRET);
    expect(fs.existsSync(workspaceTarget().path)).toBe(false);
    expect(tree(ws)).toEqual([]);
  });

  it('--allow-workspace-secrets writes it; the user file needs no flag', () => {
    writeServerEntry(workspaceTarget(), 'index-server', secretEntry(), false, { allowWorkspaceSecrets: true });
    expect(fs.readFileSync(workspaceTarget().path, 'utf8')).toContain(SECRET);
    writeServerEntry(userTarget(), 'index-server', secretEntry());
    expect(fs.readFileSync(userTarget().path, 'utf8')).toContain(SECRET);
  });

  it('an entry already identical in the file is not a write, so it passes without the flag', () => {
    writeServerEntry(workspaceTarget(), 'index-server', secretEntry(), false, { allowWorkspaceSecrets: true });
    expect(() => writeServerEntry(workspaceTarget(), 'index-server', secretEntry())).not.toThrow();
  });

  it('--mcp-upsert: an --env secret into copilot-cli-workspace throws and points at --target copilot-cli; the codex project file gets the env_vars hint', () => {
    const run = (target: 'copilot-cli-workspace' | 'codex-project') => {
      try { upsertServer({ target, root: ws, home, copilotHome, env: { INDEX_SERVER_ADMIN_API_KEY: SECRET } }); } catch (e) { return (e as Error).message; }
      return 'written';
    };
    const copilot = run('copilot-cli-workspace');
    expect(copilot).toContain('--target copilot-cli');
    const codex = run('codex-project');
    expect(codex).toContain('env_vars');
    expect(codex).toContain('--target codex');
    expect(codex).not.toContain('${NAME}');
    expect(filesWithSecret(ws)).toEqual([]);
    expect(upsertServer({ target: 'copilot-cli-workspace', root: ws, home, copilotHome, env: { INDEX_SERVER_ADMIN_API_KEY: '${INDEX_SERVER_ADMIN_API_KEY}' } }).ok).toBe(true);
  });

  it('the setup plan names the key and says the file is commonly committed; values never appear', () => {
    write(workspaceTarget().path, JSON.stringify({ mcpServers: { 'index-server': secretEntry() } }));
    const targets = resolveSetupTargets({ targets: ['copilot'], scope: 'workspace', workspace: ws, home, copilotHome });
    const plan = planSetup(targets, { root: path.join(base, 'data'), port: 8790 }, { explicitEnvKeys: ['INDEX_SERVER_DASHBOARD_PORT'] });
    expect(plan[0].secretFields).toEqual(['env.INDEX_SERVER_ADMIN_API_KEY']);
    const text = formatSetupPlan(plan).join('\n');
    expect(text).toContain('env.INDEX_SERVER_ADMIN_API_KEY');
    expect(text).toContain('commonly commit');
    expect(text).not.toContain(SECRET);
  });
});

describe('#872 R1: backups of workspace files stay out of the checkout', () => {
  it('upsert, remove and restore of .mcp.json leave no backup in the workspace; restore still works', () => {
    write(workspaceTarget().path, '{"mcpServers":{"other":{"command":"o","args":[]}}}\n');
    const first = writeServerEntry(workspaceTarget(), 'index-server', secretEntry(), false, { allowWorkspaceSecrets: true });
    const removed = removeServer({ targetInfo: workspaceTarget(), name: 'index-server' });
    expect(tree(ws)).toEqual(['.mcp.json']);
    const dir = outOfTreeBackupDir(workspaceTarget().path);
    expect(path.resolve(dir).startsWith(path.resolve(state))).toBe(true);
    expect(path.dirname(first.backupPath!)).toBe(dir);
    expect(fs.readFileSync(removed.backupPath!, 'utf8')).toContain(SECRET); // the uninstall/remove backup is the one with the secret
    expect(filesWithSecret(ws)).toEqual([]);

    const restored = restoreLatestBackup({ targetInfo: workspaceTarget() });
    expect(restored.backupPath).toBe(removed.backupPath);
    expect(fs.readFileSync(workspaceTarget().path, 'utf8')).toContain('index-server');
    expect(tree(ws)).toEqual(['.mcp.json']);
  });

  it('an in-tree backup made before #872 is still restorable', () => {
    const file = workspaceTarget().path;
    write(file, '{"mcpServers":{"old":{"command":"o","args":[]}}}\n');
    const old = createBackup(file, 'upsert', 'index-server'); // the pre-#872 in-place form
    expect(old!.backupPath.startsWith(path.join(ws, '.mcp-backups'))).toBe(true);
    write(file, '{"mcpServers":{"new":{"command":"n","args":[]}}}\n');
    const restored = restoreLatestBackup({ targetInfo: workspaceTarget() });
    expect(restored.backupPath).toBe(old!.backupPath);
    expect(fs.readFileSync(file, 'utf8')).toContain('"old"');
    // the restore's own preimage went out of tree
    expect(readManifest(file).entries.filter(e => e.operation === 'restore-preimage').every(e => e.backupPath.startsWith(state))).toBe(true);
  });

  it('removing the legacy .vscode/mcp.json entry (--remove-legacy) backs up outside the checkout too', () => {
    write(path.join(ws, '.vscode', 'mcp.json'), JSON.stringify({ servers: { 'index-server': { type: 'stdio', command: 'node', args: ['a.js'], env: { INDEX_SERVER_ADMIN_API_KEY: SECRET } } } }));
    const [source] = findLegacySources({ root: ws, home, appData: path.join(home, 'AppData', 'Roaming') });
    const result = removeLegacyEntry(source);
    expect(result.backupPath!.startsWith(state)).toBe(true);
    expect(tree(ws)).toEqual(['.vscode/mcp.json']);
    expect(filesWithSecret(ws)).toEqual([]);
  });

  it('user-scope files keep their backups beside them (unchanged)', () => {
    write(userTarget().path, '{"mcpServers":{}}\n');
    const result = writeServerEntry(userTarget(), 'index-server', secretEntry());
    expect(path.dirname(result.backupPath!)).toBe(path.join(copilotHome, '.mcp-backups'));
    expect(fs.readdirSync(copilotHome).some(n => n.startsWith('mcp-config.json.backup.'))).toBe(true);
  });

  it('a TOML backup keeps the .toml extension; an old .json-named one still restores', () => {
    expect(backupFileName('/x/config.toml', 'T')).toBe('config.toml.T.toml');
    expect(backupFileName('/x/.mcp.json', 'T')).toBe('.mcp.json.T.json');
    const codex: McpTargetInfo = { target: 'codex', format: 'codex', path: path.join(home, '.codex', 'config.toml') };
    write(codex.path, '[mcp_servers.a]\ncommand = "a"\n');
    const made = createBackup(codex.path, 'upsert');
    expect(made!.backupPath.endsWith('.toml')).toBe(true);
    // an old name, as 1.50.0 pre-releases wrote it, recorded in the manifest
    const oldName = path.join(path.dirname(made!.backupPath), 'config.toml.2026-01-01T00-00-00-000Z.0000.json');
    fs.copyFileSync(made!.backupPath, oldName);
    const manifestPath = path.join(path.dirname(made!.backupPath), 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { entries: Array<Record<string, unknown>> };
    manifest.entries.push({ ...manifest.entries[0], backupPath: oldName, timestamp: '2099-01-01T00:00:00.000Z' });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    write(codex.path, '[mcp_servers.b]\ncommand = "b"\n');
    expect(restoreLatestBackup({ targetInfo: codex }).backupPath).toBe(oldName);
    expect(fs.readFileSync(codex.path, 'utf8')).toContain('mcp_servers.a');
  });
});

describe('#872 R1: legacy migration', () => {
  const legacy = () => path.join(ws, '.vscode', 'mcp.json');
  const opts = () => ({ root: ws, home, appData: path.join(home, 'AppData', 'Roaming'), copilotHome });

  it('plans the secret, refuses to write it, and with allowWorkspaceSecrets writes it with the backup out of tree', () => {
    write(legacy(), JSON.stringify({ servers: { 'index-server': { type: 'stdio', command: 'node', args: ['C:/x/a.js'], env: { INDEX_SERVER_ADMIN_API_KEY: SECRET } } } }));
    write(path.join(ws, '.mcp.json'), '{"mcpServers":{"other":{"command":"o","args":[]}}}\n');
    const plan = planLegacyMigration(opts());
    expect(plan[0].secretFields).toEqual(['env.INDEX_SERVER_ADMIN_API_KEY']);
    const text = formatMigrationPlan(plan).join('\n');
    expect(text).toContain('commonly commit');
    expect(text).not.toContain(SECRET);

    const [refused] = applyLegacyMigration(plan);
    expect(refused.written).toBe(false);
    expect(refused.secretRefused).toBe(true);
    expect(refused.skipped).toContain('env.INDEX_SERVER_ADMIN_API_KEY');
    expect(refused.skipped).not.toContain(SECRET);
    expect(filesWithSecret(ws)).toEqual(['.vscode/mcp.json']);

    const [written] = applyLegacyMigration(plan, { allowWorkspaceSecrets: true });
    expect(written.written).toBe(true);
    expect(filesWithSecret(ws)).toEqual(['.mcp.json', '.vscode/mcp.json']);
    expect(tree(ws)).toEqual(['.mcp.json', '.vscode/mcp.json']);
  });

  it('${env:NAME} in a workspace entry becomes ${NAME} in .mcp.json, which is not a literal secret', () => {
    write(legacy(), JSON.stringify({ servers: { 'index-server': { command: 'node', args: ['C:/x/a.js'], env: { INDEX_SERVER_ADMIN_API_KEY: '${env:IS_KEY}' } } } }));
    const plan = planLegacyMigration(opts());
    expect(plan[0].status).toBe('ready');
    expect(plan[0].secretFields).toBeUndefined();
    expect(plan[0].conversion.entry?.env).toEqual({ INDEX_SERVER_ADMIN_API_KEY: '${IS_KEY}' });
    expect(applyLegacyMigration(plan)[0].written).toBe(true);
  });
});

describe('#872 the plan says when the other scope already registers index-server', () => {
  it('Copilot: names the user file and says the workspace entry wins in that folder, as --mcp-precedence computes it', () => {
    fs.mkdirSync(path.join(ws, '.git'));
    writeServerEntry(userTarget(), 'index-server', { type: 'stdio', command: 'node', args: ['u.js'], tools: ['*'] });
    const notes = otherScopeNotes({ targets: ['copilot'], scope: 'workspace', workspace: ws, home, copilotHome });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`user scope (${userTarget().path})`);
    expect(notes[0]).toContain(`workspace entry (${workspaceTarget().path})`);
    // The seam: once the workspace entry is written, --mcp-precedence picks the file the note named.
    writeServerEntry(workspaceTarget(), 'index-server', { type: 'stdio', command: 'node', args: ['w.js'], tools: ['*'] });
    const winner = listCopilotPrecedence({ cwd: ws, home, copilotHome }).servers.find(s => s.name === 'index-server')?.winner;
    expect(winner).toBe(workspaceTarget().path);
  });

  it('says nothing when the other scope does not register it', () => {
    expect(otherScopeNotes({ targets: ['copilot', 'claude-code'], scope: 'user', workspace: ws, home, copilotHome, claudeConfigDir: home })).toEqual([]);
    write(path.join(ws, '.mcp.json'), '{"mcpServers":{"index-server":{"command":"n","args":[]}}}');
    const notes = otherScopeNotes({ targets: ['copilot', 'claude-code'], scope: 'user', workspace: ws, home, copilotHome, claudeConfigDir: home });
    expect(notes.map(n => n.slice(0, 60))).toHaveLength(2);
    expect(notes[1]).toContain('Claude Code uses the project entry');
  });
});

describe('#872 the built wizard, end to end (needs dist/)', () => {
  const env = () => ({
    ...process.env,
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), COPILOT_HOME: copilotHome,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'), INDEX_SERVER_STATE_ROOT: state,
    INDEX_SERVER_MCP_CONFIG_ROOT: ws,
  });
  const wizard = (...args: string[]) => spawnSync(process.execPath, [WIZARD, '--non-interactive', ...args], { env: env(), encoding: 'utf8', timeout: 60_000 });

  it('R1: --migrate-legacy --write --replace --remove-legacy with a secret exits 1, writes nothing, leaves no backup and never prints the value', () => {
    write(path.join(ws, '.vscode', 'mcp.json'), JSON.stringify({ servers: { 'index-server': { type: 'stdio', command: 'node', args: ['C:/x/a.js'], env: { INDEX_SERVER_ADMIN_API_KEY: SECRET } } } }));
    write(path.join(ws, '.mcp.json'), '{"mcpServers":{"other":{"command":"o","args":[]}}}\n');
    const r = wizard('--migrate-legacy', '--workspace', ws, '--write', '--replace', '--remove-legacy');
    const out = `${r.stdout}${r.stderr}`;
    expect(r.status, out).toBe(1);
    expect(out).toContain('env.INDEX_SERVER_ADMIN_API_KEY');
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('Restart your MCP client');
    expect(tree(ws)).toEqual(['.mcp.json', '.vscode/mcp.json']);
    expect(filesWithSecret(ws)).toEqual(['.vscode/mcp.json']);
  });

  it('R1: a normal --scope workspace setup whose entry holds a secret exits 1 before writing anything', () => {
    write(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { 'index-server': secretEntry() } }));
    const before = fs.readFileSync(path.join(ws, '.mcp.json'), 'utf8');
    const r = wizard('--scope', 'workspace', '--workspace', ws, '--root', path.join(base, 'data'), '--port', '8790', '--write', '--replace', '--no-deploy', '--no-preview');
    const out = `${r.stdout}${r.stderr}`;
    expect(r.status, out).toBe(1);
    expect(out).toContain('--allow-workspace-secrets');
    expect(out).not.toContain(SECRET);
    expect(fs.readFileSync(path.join(ws, '.mcp.json'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(base, 'data', '.env'))).toBe(false);
  });

});
