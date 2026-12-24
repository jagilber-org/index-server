import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { McpProfile, McpTarget, assertConfigValid, bootFromConfig, getServerEntry, readConfig } from '../helpers/mcpConfig';
import { diffConfigSurfaces, realConfigSurfaces, snapshotConfigSurfaces } from '../helpers/realConfigGuard';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SERVER_ENTRY = path.join(ROOT, 'dist', 'server', 'index-server.js');
const PROFILES: McpProfile[] = ['default', 'enhanced', 'experimental'];
// #872: the VS Code Local files (`vscode`, `vscode-global`) are no longer
// written; mcpConfigCli.spec.ts proves the refusal.
const TARGETS: McpTarget[] = ['copilot-cli', 'claude'];
// #704 Copilot CLI workspace files: same `copilot-cli` format, repo-relative paths.
// #872 Claude Code's user file (~/.claude.json): Claude's `mcpServers` format.
const WORKSPACE_TARGETS = ['copilot-cli-workspace', 'copilot-cli-github', 'claude-code'] as const;
type WorkspaceTarget = typeof WORKSPACE_TARGETS[number];

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [SERVER_ENTRY, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function targetConfigPath(target: McpTarget | WorkspaceTarget, root: string, home: string): string {
  if (target === 'copilot-cli-workspace') return path.join(root, '.mcp.json');
  if (target === 'copilot-cli-github') return path.join(root, '.github', 'mcp.json');
  if (target === 'claude-code') return path.join(home, '.claude.json');
  if (target === 'vscode') return path.join(root, '.vscode', 'mcp.json');
  if (target === 'vscode-global') {
    return process.platform === 'win32'
      ? path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json')
      : path.join(home, '.config', 'Code', 'User', 'mcp.json');
  }
  if (target === 'copilot-cli') return path.join(home, '.copilot', 'mcp-config.json');
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

describe('mcpConfig generated config CRUD and behavioral boot matrix', () => {
  // #704: the CLI children get a temp HOME/USERPROFILE/APPDATA/COPILOT_HOME.
  // This proves it: the real client configs are byte-identical afterwards.
  const watched = realConfigSurfaces();
  let realBefore: Map<string, string>;
  beforeAll(() => {
    realBefore = snapshotConfigSurfaces(watched);
  });

  const MATRIX: Array<readonly [McpProfile, McpTarget | WorkspaceTarget]> = [
    ...PROFILES.flatMap(profile => TARGETS.map(target => [profile, target] as const)),
    ...WORKSPACE_TARGETS.map(target => ['default', target] as const),
  ];
  it.each(MATRIX)(
    'upsert/remove/restore and boots from generated file for %s x %s',
    async (profile, target) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `mcp-roundtrip-${profile}-${target}-`));
      const home = fs.mkdtempSync(path.join(os.tmpdir(), `mcp-roundtrip-home-${profile}-${target}-`));
      const env = {
        INDEX_SERVER_MCP_CONFIG_ROOT: root,
        HOME: home,
        USERPROFILE: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        // Honoured by the copilot-cli target since #704; never inherit the real one.
        COPILOT_HOME: path.join(home, '.copilot'),
        CLAUDE_CONFIG_DIR: home,
        CODEX_HOME: path.join(home, '.codex'),
      };
      const format: McpTarget = target === 'copilot-cli-workspace' || target === 'copilot-cli-github' ? 'copilot-cli' : target === 'claude-code' ? 'claude' : target;
      try {
        const cliTarget = target;
        const scopeArgs: string[] = [];
        const upsert = runCli(['--mcp-upsert', '--target', cliTarget, ...scopeArgs, '--from-profile', profile, '--json'], env);
        expect(upsert.status, `${upsert.stdout}\n${upsert.stderr}`).toBe(0);

        const configPath = targetConfigPath(target, root, home);
        assertConfigValid(configPath, format);
        const config = readConfig(configPath, format);
        expect(getServerEntry(config, format).env?.INDEX_SERVER_PROFILE).toBe(profile);
        await bootFromConfig({ configPath, serverName: 'index-server', format, timeoutMs: 25_000 });

        const beforeRemove = fs.readFileSync(configPath, 'utf8');
        const remove = runCli(['--mcp-remove', '--target', cliTarget, ...scopeArgs, '--name', 'index-server', '--json'], env);
        expect(remove.status, `${remove.stdout}\n${remove.stderr}`).toBe(0);
        const removedConfig = readConfig(configPath, format);
        expect(Object.keys(removedConfig.mcpServers as Record<string, unknown>)).toEqual([]);

        const restore = runCli(['--mcp-restore', '--target', cliTarget, ...scopeArgs, '--json'], env);
        expect(restore.status, `${restore.stdout}\n${restore.stderr}`).toBe(0);
        expect(fs.readFileSync(configPath, 'utf8')).toBe(beforeRemove);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it('left the real ~/.copilot, VS Code, Claude and workspace MCP configs untouched', () => {
    expect(diffConfigSurfaces(realBefore, snapshotConfigSurfaces(watched))).toEqual([]);
  });
});
