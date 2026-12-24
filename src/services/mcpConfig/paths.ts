import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Client targets. Copilot CLI reads three locations, all with top-level
 * `mcpServers`. It does NOT read `.vscode/mcp.json` (top-level `servers`).
 *   - `copilot-cli`           user definitions, `$COPILOT_HOME/mcp-config.json`
 *                             (default `~/.copilot/mcp-config.json`)
 *   - `copilot-cli-workspace` `<root>/.mcp.json` (local / per-checkout)
 *   - `copilot-cli-github`    `<root>/.github/mcp.json` (shared, committed)
 * https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers
 * https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
 *
 * Other clients (#869):
 *   - `claude`        Claude Desktop, `claude_desktop_config.json` (platform app-data dir)
 *   - `claude-code`   Claude Code user scope, `$CLAUDE_CONFIG_DIR/.claude.json`
 *                     (default `~/.claude.json`), top-level `mcpServers`. Its project
 *                     scope is `<root>/.mcp.json`, the same file as `copilot-cli-workspace`.
 *   - `codex`         OpenAI Codex, `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`)
 *   - `codex-project` `<root>/.codex/config.toml` (Codex loads it for trusted projects only)
 *
 * `vscode` is the deprecated VS Code Local harness (`servers` root key), which
 * VS Code removes in February 2027. It stays resolvable so existing entries can
 * be listed, migrated and removed; `upsertServer` refuses to write it (#872).
 *
 * `scope` only selects between VS Code workspace and user files. The Copilot CLI
 * workspace files are separate targets so that `copilot-cli` keeps meaning the
 * user file regardless of scope (the setup and uninstall wizards rely on it).
 */
export type McpClientTarget =
  | 'vscode'
  | 'copilot-cli'
  | 'copilot-cli-workspace'
  | 'copilot-cli-github'
  | 'claude'
  | 'claude-code'
  | 'codex'
  | 'codex-project';
/** Every target `resolveConfigTargets` knows. */
export const MCP_CLIENT_TARGETS: readonly McpClientTarget[] = [
  'copilot-cli', 'copilot-cli-workspace', 'copilot-cli-github', 'claude', 'claude-code', 'codex', 'codex-project', 'vscode',
];
export type McpConfigFormat = 'vscode' | 'vscode-global' | 'copilot-cli' | 'claude' | 'codex';
export type McpScope = 'repo' | 'global';

export interface ResolveTargetOptions {
  targets?: McpClientTarget[];
  target?: McpClientTarget;
  scope?: McpScope;
  root?: string;
  home?: string;
  appData?: string;
  copilotHome?: string;
  claudeConfigDir?: string;
  codexHome?: string;
}

export interface McpTargetInfo {
  target: McpClientTarget;
  format: McpConfigFormat;
  path: string;
}

/**
 * A file that lives in a project folder rather than the user's profile:
 * `.mcp.json`, `.github/mcp.json`, `.codex/config.toml` and the legacy
 * `.vscode/mcp.json`. Teams commonly commit these, so index-server keeps
 * backups of them out of the checkout and does not write a literal secret into
 * one by default (#872).
 */
export function isWorkspaceTarget(info: Pick<McpTargetInfo, 'target' | 'format'>): boolean {
  return info.target === 'copilot-cli-workspace' || info.target === 'copilot-cli-github' || info.target === 'codex-project' || info.format === 'vscode';
}

function envValue(key: string): string | undefined {
  const value = process.env[key];
  return value && value.length > 0 ? value : undefined;
}

export function defaultConfigRoot(): string {
  return path.resolve(envValue('INDEX_SERVER_MCP_CONFIG_ROOT') ?? process.cwd());
}

/**
 * Copilot CLI's configuration directory. `COPILOT_HOME` relocates it; an
 * explicit `home` option wins over the environment so callers that pin a home
 * directory (tests, wizards) get `<home>/.copilot` deterministically.
 */
export function resolveCopilotHome(options: { home?: string; copilotHome?: string } = {}): string {
  const pathApi = process.platform === 'win32' ? path.win32 : path.posix;
  if (options.copilotHome) return pathApi.resolve(options.copilotHome);
  if (options.home) return pathApi.join(options.home, '.copilot');
  const fromEnv = envValue('COPILOT_HOME');
  return fromEnv ? pathApi.resolve(fromEnv) : pathApi.join(os.homedir(), '.copilot');
}

/**
 * Claude Code's config directory, which holds `.claude.json`. `CLAUDE_CONFIG_DIR`
 * relocates it (measured with Claude Code 2.1.280: `claude mcp add -s user`
 * wrote `$CLAUDE_CONFIG_DIR/.claude.json`); otherwise it is the home directory.
 */
export function resolveClaudeConfigDir(options: { home?: string; claudeConfigDir?: string } = {}): string {
  const pathApi = process.platform === 'win32' ? path.win32 : path.posix;
  if (options.claudeConfigDir) return pathApi.resolve(options.claudeConfigDir);
  if (options.home) return pathApi.resolve(options.home);
  const fromEnv = envValue('CLAUDE_CONFIG_DIR');
  return fromEnv ? pathApi.resolve(fromEnv) : os.homedir();
}

/** Codex's home directory. `CODEX_HOME` relocates it; the default is `~/.codex`. */
export function resolveCodexHome(options: { home?: string; codexHome?: string } = {}): string {
  const pathApi = process.platform === 'win32' ? path.win32 : path.posix;
  if (options.codexHome) return pathApi.resolve(options.codexHome);
  if (options.home) return pathApi.join(options.home, '.codex');
  const fromEnv = envValue('CODEX_HOME');
  return fromEnv ? pathApi.resolve(fromEnv) : pathApi.join(os.homedir(), '.codex');
}

/** The native Copilot file for a scope: the default when no target is named (#872). */
function defaultTargetForScope(scope: McpScope): McpClientTarget {
  return scope === 'global' ? 'copilot-cli' : 'copilot-cli-workspace';
}

export function resolveConfigTargets(options: ResolveTargetOptions = {}): McpTargetInfo[] {
  const pathApi = process.platform === 'win32' ? path.win32 : path.posix;
  const root = pathApi.resolve(options.root ?? defaultConfigRoot());
  const scope = options.scope ?? 'repo';
  const home = options.home ?? os.homedir();
  const appData = options.appData ?? envValue('APPDATA') ?? pathApi.join(home, 'AppData', 'Roaming');
  const targets = options.targets ?? [options.target ?? defaultTargetForScope(scope)];
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const results: McpTargetInfo[] = [];

  for (const target of targets) {
    if (!MCP_CLIENT_TARGETS.includes(target)) {
      throw new Error(`Unknown MCP client target "${String(target)}". Valid targets: ${MCP_CLIENT_TARGETS.join(', ')}`);
    }
    if (target === 'vscode') {
      if (scope === 'global') {
        // VS Code stable and VS Code Insiders maintain separate user data
        // directories. Emit an entry for each installed flavor so the wizard
        // updates every MCP-capable VS Code on the machine. If neither dir
        // exists (e.g. CI / fresh VM), fall back to stable so the user still
        // gets a config they can copy.
        const flavors: Array<{ name: string }> = [{ name: 'Code' }, { name: 'Code - Insiders' }];
        const flavorDir = (name: string) => isWin
          ? pathApi.join(appData, name, 'User')
          : isMac
            ? pathApi.join(home, 'Library', 'Application Support', name, 'User')
            : pathApi.join(home, '.config', name, 'User');
        const installed = flavors.filter(f => fs.existsSync(pathApi.dirname(flavorDir(f.name))));
        const toEmit = installed.length > 0 ? installed : [flavors[0]];
        for (const f of toEmit) {
          results.push({ target, format: 'vscode-global', path: pathApi.join(flavorDir(f.name), 'mcp.json') });
        }
      } else {
        results.push({ target, format: 'vscode', path: pathApi.join(root, '.vscode', 'mcp.json') });
      }
    } else if (target === 'copilot-cli') {
      const copilotHome = resolveCopilotHome({ home: options.home, copilotHome: options.copilotHome });
      results.push({ target, format: 'copilot-cli', path: pathApi.join(copilotHome, 'mcp-config.json') });
    } else if (target === 'copilot-cli-workspace') {
      results.push({ target, format: 'copilot-cli', path: pathApi.join(root, '.mcp.json') });
    } else if (target === 'copilot-cli-github') {
      results.push({ target, format: 'copilot-cli', path: pathApi.join(root, '.github', 'mcp.json') });
    } else if (target === 'claude') {
      const dir = isWin
        ? pathApi.join(appData, 'Claude')
        : isMac
          ? pathApi.join(home, 'Library', 'Application Support', 'Claude')
          : pathApi.join(home, '.config', 'Claude');
      results.push({ target, format: 'claude', path: pathApi.join(dir, 'claude_desktop_config.json') });
    } else if (target === 'claude-code') {
      const dir = resolveClaudeConfigDir({ home: options.home, claudeConfigDir: options.claudeConfigDir });
      results.push({ target, format: 'claude', path: pathApi.join(dir, '.claude.json') });
    } else if (target === 'codex') {
      const dir = resolveCodexHome({ home: options.home, codexHome: options.codexHome });
      results.push({ target, format: 'codex', path: pathApi.join(dir, 'config.toml') });
    } else if (target === 'codex-project') {
      results.push({ target, format: 'codex', path: pathApi.join(root, '.codex', 'config.toml') });
    }
  }

  return results;
}
