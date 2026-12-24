/**
 * #872: the uninstall wizard finds index-server in every file the installer
 * writes (Copilot user/workspace, Claude Code user/project, Claude Desktop,
 * Codex user/project) and in the legacy VS Code Local files, and removes only
 * that entry. The catalog, the database, revision history and backups are
 * protected: removed only when asked for separately. Temp dirs only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  applyUninstallPlan,
  findClientFiles,
  listDataItems,
  parseUninstallArgs,
  planUninstall,
  runUninstallInteractive,
  type UninstallLocations,
} from '../../../services/mcpConfig/uninstallPlan';
import type { SetupPrompts } from '../../../services/mcpConfig/setupInteractive';

let base: string;
let loc: UninstallLocations & { root: string };

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const entry = { command: 'node', args: ['x.js'] };
const json = (key: string, servers: Record<string, unknown>) => `${JSON.stringify({ [key]: servers }, null, 2)}\n`;

function profileFile(flavor: string): string {
  if (process.platform === 'win32') return path.join(loc.appData!, flavor, 'User', 'mcp.json');
  if (process.platform === 'darwin') return path.join(loc.home!, 'Library', 'Application Support', flavor, 'User', 'mcp.json');
  return path.join(loc.home!, '.config', flavor, 'User', 'mcp.json');
}

function claudeDesktopFile(): string {
  if (process.platform === 'win32') return path.join(loc.appData!, 'Claude', 'claude_desktop_config.json');
  if (process.platform === 'darwin') return path.join(loc.home!, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  return path.join(loc.home!, '.config', 'Claude', 'claude_desktop_config.json');
}

/** index-server plus a foreign server in every file the installer can write, and in the legacy files. */
function seedEverywhere(): Record<string, string> {
  const files: Record<string, string> = {
    copilotUser: path.join(loc.home!, '.copilot', 'mcp-config.json'),
    workspace: path.join(loc.workspace!, '.mcp.json'),
    claudeCode: path.join(loc.home!, '.claude.json'),
    claudeDesktop: claudeDesktopFile(),
    codexUser: path.join(loc.home!, '.codex', 'config.toml'),
    codexProject: path.join(loc.workspace!, '.codex', 'config.toml'),
    legacyWorkspace: path.join(loc.workspace!, '.vscode', 'mcp.json'),
    legacyStable: profileFile('Code'),
    legacyInsiders: profileFile('Code - Insiders'),
  };
  for (const key of ['copilotUser', 'workspace', 'claudeCode', 'claudeDesktop']) {
    write(files[key], json('mcpServers', { other: entry, 'index-server': entry }));
  }
  for (const key of ['codexUser', 'codexProject']) {
    write(files[key], '# keep\n[mcp_servers.other]\ncommand = "o"\nargs = ["o"]\n\n[mcp_servers.index-server]\ncommand = "node"\nargs = ["x.js"]\n');
  }
  for (const key of ['legacyWorkspace', 'legacyStable', 'legacyInsiders']) {
    write(files[key], '{\n  // keep this comment\n  "servers": {\n    "other": { "type": "stdio", "command": "o", "args": ["o"] }, // and this\n    "index-server": { "type": "stdio", "command": "node", "args": ["x.js"] }\n  }\n}\n');
  }
  return files;
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-872-uninstall-'));
  const home = path.join(base, 'home');
  loc = { root: path.join(base, 'data'), workspace: path.join(base, 'ws'), home, appData: path.join(home, 'AppData', 'Roaming') };
  fs.mkdirSync(loc.workspace!, { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('#872 uninstall: finding index-server', () => {
  it('finds it in all nine places, labels the shared .mcp.json once, and marks the legacy files', () => {
    const files = seedEverywhere();
    const found = findClientFiles(loc);
    const byPath = new Map(found.map(f => [path.resolve(f.target.path), f]));
    for (const file of Object.values(files)) expect(byPath.get(path.resolve(file))?.status, file).toBe('present');
    expect(found).toHaveLength(9);
    expect(byPath.get(path.resolve(files.workspace))?.clients).toEqual(['copilot', 'claude-code']);
    expect(found.filter(f => f.clients.includes('vscode-legacy')).map(f => path.resolve(f.target.path)).sort())
      .toEqual([files.legacyWorkspace, files.legacyStable, files.legacyInsiders].map(f => path.resolve(f)).sort());
  });

  it('a file without index-server is absent, and a malformed one is unreadable (never an error)', () => {
    write(path.join(loc.home!, '.copilot', 'mcp-config.json'), json('mcpServers', { other: entry }));
    write(path.join(loc.workspace!, '.mcp.json'), '{ not json');
    const found = findClientFiles(loc);
    expect(found.find(f => f.target.target === 'copilot-cli')?.status).toBe('absent');
    expect(found.find(f => f.target.target === 'copilot-cli-workspace')?.status).toBe('unreadable');
  });
});

describe('#872 uninstall: removing entries', () => {
  it('removes only index-server from every selected file, keeps other servers and comments, and backs each file up', () => {
    const files = seedEverywhere();
    const before = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.readFileSync(f, 'utf8')]));
    const plan = planUninstall(loc, { clients: ['copilot', 'claude-code', 'claude-desktop', 'codex', 'vscode-legacy'], data: [], packages: [], deleteProtected: false });
    const results = applyUninstallPlan(plan, loc);
    expect(results.filter(r => r.ok)).toHaveLength(9);
    for (const [key, file] of Object.entries(files)) {
      const after = fs.readFileSync(file, 'utf8');
      expect(after, key).not.toContain('index-server');
      expect(after, key).toContain('other');
      const result = results.find(r => path.resolve(r.path) === path.resolve(file))!;
      expect(fs.readFileSync(result.backupPath!, 'utf8'), key).toBe(before[key]);
    }
    for (const key of ['legacyWorkspace', 'legacyStable', 'legacyInsiders']) {
      expect(fs.readFileSync(files[key], 'utf8')).toContain('// keep this comment');
      expect(fs.readFileSync(files[key], 'utf8')).toContain('// and this');
    }
    expect(fs.readFileSync(files.codexUser, 'utf8')).toContain('# keep');
  });

  it('selecting one client leaves every other client file byte-identical', () => {
    const files = seedEverywhere();
    const before = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.readFileSync(f, 'utf8')]));
    applyUninstallPlan(planUninstall(loc, { clients: ['vscode-legacy'], data: [], packages: [], deleteProtected: false }), loc);
    for (const key of ['copilotUser', 'workspace', 'claudeCode', 'claudeDesktop', 'codexUser', 'codexProject']) {
      expect(fs.readFileSync(files[key], 'utf8'), key).toBe(before[key]);
    }
  });
});

describe('#872 uninstall: protected data', () => {
  function seedData(): void {
    write(path.join(loc.root, 'instructions', 'a.json'), '{}');
    write(path.join(loc.root, 'instructions', '.revisions', 'a', '1.json'), '{}');
    write(path.join(loc.root, 'data', 'index.db'), 'db');
    write(path.join(loc.root, 'backups', 'b.zip'), 'zip');
    // S7 (round 2): only the .env the wizard wrote (its header line) is deleted.
    write(path.join(loc.root, '.env'), '# Index Server Configuration\nX=1');
    write(path.join(loc.root, 'certs', 'server.crt'), 'c');
  }

  it('lists the catalog, the database, backups and the base folder as protected', () => {
    const items = listDataItems(loc.root);
    expect(items.filter(i => i.protected).map(i => i.id).sort()).toEqual(['backups', 'base', 'instructions', 'sqlite']);
  });

  it('without deleteProtected, protected items are skipped and stay on disk; the others are removed', () => {
    seedData();
    const plan = planUninstall(loc, { clients: [], data: ['instructions', 'sqlite', 'backups', 'base', 'env', 'certs'], packages: [], deleteProtected: false });
    expect(plan.skippedProtected.sort()).toEqual(['backups', 'base', 'instructions', 'sqlite']);
    applyUninstallPlan(plan, loc);
    expect(fs.existsSync(path.join(loc.root, 'instructions', '.revisions', 'a', '1.json'))).toBe(true);
    expect(fs.existsSync(path.join(loc.root, 'data', 'index.db'))).toBe(true);
    expect(fs.existsSync(path.join(loc.root, 'backups', 'b.zip'))).toBe(true);
    expect(fs.existsSync(path.join(loc.root, '.env'))).toBe(false);
    expect(fs.existsSync(path.join(loc.root, 'certs'))).toBe(false);
  });

  it('with deleteProtected, the selected protected items are removed', () => {
    seedData();
    applyUninstallPlan(planUninstall(loc, { clients: [], data: ['sqlite'], packages: [], deleteProtected: true }), loc);
    expect(fs.existsSync(path.join(loc.root, 'data', 'index.db'))).toBe(false);
    expect(fs.existsSync(path.join(loc.root, 'instructions', 'a.json'))).toBe(true);
  });
});

describe('#872 uninstall: non-interactive arguments', () => {
  it('--all selects every client, the unprotected data and the packages, but no protected data', () => {
    const args = parseUninstallArgs(['--non-interactive', '--all']);
    expect(args.selection.clients.sort()).toEqual(['claude-code', 'claude-desktop', 'codex', 'copilot', 'vscode-legacy']);
    expect(args.selection.data).not.toContain('instructions');
    expect(args.selection.data).not.toContain('sqlite');
    expect(args.selection.data).not.toContain('backups');
    expect(args.selection.data).not.toContain('base');
    expect(args.selection.packages.sort()).toEqual(['npm-global', 'stale-local']);
    expect(args.selection.deleteProtected).toBe(false);
    expect(args.write).toBe(false);
  });

  it('old selection names still work; a protected name needs --delete-data; vscode-legacy cleans the Local files', () => {
    expect(parseUninstallArgs(['--non-interactive', '--remove', 'mcp-vscode-global,mcp-copilot-cli,mcp-claude']).selection.clients.sort())
      .toEqual(['claude-desktop', 'copilot', 'vscode-legacy']);
    expect(() => parseUninstallArgs(['--non-interactive', '--remove', 'sqlite'])).toThrow(/--delete-data/);
    const ok = parseUninstallArgs(['--non-interactive', '--remove', 'sqlite,backups', '--delete-data', '--write']);
    expect(ok.selection).toMatchObject({ data: ['sqlite', 'backups'], deleteProtected: true });
    expect(ok.write).toBe(true);
    expect(() => parseUninstallArgs(['--non-interactive', '--remove', 'nope'])).toThrow(/Unknown/);
  });
});

function scripted(answers: Array<[RegExp, unknown]>) {
  const asked: Array<{ message: string; default?: unknown; choices?: Array<{ value: unknown; checked?: boolean }> }> = [];
  const queue = [...answers];
  const take = (o: { message: string; default?: unknown; choices?: Array<{ value: unknown; checked?: boolean }> }) => {
    asked.push(o);
    const i = queue.findIndex(([re]) => re.test(o.message));
    if (i < 0) throw new Error(`unexpected prompt: ${o.message}`);
    const [, v] = queue.splice(i, 1)[0];
    if (v instanceof Error) throw v;
    return v === undefined ? o.default : v;
  };
  const prompts: SetupPrompts = {
    select: async o => take(o) as never,
    checkbox: async o => (take(o) ?? (o.choices as Array<{ value: unknown; checked?: boolean }>).filter(c => c.checked).map(c => c.value)) as never,
    confirm: async o => take(o) as boolean,
    input: async o => take(o) as string,
  };
  return { prompts, asked };
}

describe('#872 uninstall: interactive', () => {
  const io = { log: () => undefined };

  it('preselects found entries, leaves data unchecked, asks separately before protected data, and Plan is the default', async () => {
    seedEverywhere();
    const s = scripted([
      [/^Base directory/, loc.root],
      [/^Remove the index-server entry/, undefined],
      [/^Also delete your catalog/, false],
      [/^Select other data/, []],
      [/^Select package/, []],
      [/^Review the removal/, 'plan'],
    ]);
    const outcome = await runUninstallInteractive(s.prompts, io, { ...loc, defaultRoot: loc.root });
    expect(outcome.action).toBe('plan');
    const clients = s.asked.find(a => /^Remove the index-server entry/.test(a.message))!;
    expect(clients.choices!.every(c => c.checked)).toBe(true);
    expect(s.asked.find(a => /^Also delete your catalog/.test(a.message))?.default).toBe(false);
    expect(s.asked.find(a => /^Review the removal/.test(a.message))?.default).toBe('plan');
  });

  it('protected data needs its own confirmation (default No), and Apply needs a final one (default No)', async () => {
    const s = scripted([
      [/^Base directory/, loc.root],
      [/^Also delete your catalog/, true],
      [/^Select catalog data/, ['sqlite']],
      [/^Permanently delete/, true],
      [/^Select other data/, []],
      [/^Select package/, []],
      [/^Review the removal/, 'apply'],
      [/^Remove /, false],
    ]);
    const outcome = await runUninstallInteractive(s.prompts, io, { ...loc, defaultRoot: loc.root });
    expect(outcome.action).toBe('cancel');
    expect(s.asked.find(a => /^Permanently delete/.test(a.message))?.default).toBe(false);
    expect(s.asked.find(a => /^Remove /.test(a.message))?.default).toBe(false);
  });

  it('end of input at any prompt propagates (the caller reports that nothing was removed)', async () => {
    seedEverywhere();
    const exit = Object.assign(new Error('closed'), { name: 'ExitPromptError' });
    const s = scripted([[/^Base directory/, loc.root], [/^Remove the index-server entry/, exit]]);
    await expect(runUninstallInteractive(s.prompts, io, { ...loc, defaultRoot: loc.root })).rejects.toMatchObject({ name: 'ExitPromptError' });
    expect(fs.readFileSync(path.join(loc.home!, '.copilot', 'mcp-config.json'), 'utf8')).toContain('index-server');
  });
});
