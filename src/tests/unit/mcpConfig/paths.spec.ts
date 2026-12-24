import { afterEach, describe, expect, it } from 'vitest';
import path from 'path';
import { resolveConfigTargets } from '../../../services/mcpConfig/paths';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

describe('mcpConfig OS-aware path resolution', () => {
  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('resolves Windows repo/global/client paths from root, home, and APPDATA', () => {
    setPlatform('win32');
    const root = 'C:\\repo\\index-server';
    const home = 'C:\\Users\\agent';
    const appData = 'C:\\Users\\agent\\AppData\\Roaming';
    const j = path.win32.join;
    expect(resolveConfigTargets({ target: 'vscode', scope: 'repo', root, home, appData })[0].path).toBe(j(root, '.vscode', 'mcp.json'));
    expect(resolveConfigTargets({ target: 'vscode', scope: 'global', root, home, appData })[0].path).toBe(j(appData, 'Code', 'User', 'mcp.json'));
    expect(resolveConfigTargets({ target: 'copilot-cli', root, home, appData })[0].path).toBe(j(home, '.copilot', 'mcp-config.json'));
    expect(resolveConfigTargets({ target: 'claude', root, home, appData })[0].path).toBe(j(appData, 'Claude', 'claude_desktop_config.json'));
  });

  it('resolves Linux VS Code global and Claude config paths distinctly from macOS', () => {
    setPlatform('linux');
    const root = '/repo/index-server';
    const home = '/home/agent';
    expect(resolveConfigTargets({ target: 'vscode', scope: 'global', root, home })[0].path).toBe('/home/agent/.config/Code/User/mcp.json');
    expect(resolveConfigTargets({ target: 'claude', root, home })[0].path).toBe('/home/agent/.config/Claude/claude_desktop_config.json');
  });

  it('resolves macOS Claude config under Library/Application Support', () => {
    setPlatform('darwin');
    const root = '/repo/index-server';
    const home = '/Users/agent';
    expect(resolveConfigTargets({ target: 'claude', root, home })[0].path).toBe('/Users/agent/Library/Application Support/Claude/claude_desktop_config.json');
  });

  // #704: Copilot CLI workspace files, never .vscode/mcp.json.
  it('resolves Copilot CLI workspace targets to .mcp.json and .github/mcp.json under the root', () => {
    setPlatform('linux');
    const root = '/repo/index-server';
    const home = '/home/agent';
    for (const scope of ['repo', 'global'] as const) {
      expect(resolveConfigTargets({ target: 'copilot-cli-workspace', scope, root, home })[0]).toEqual({ target: 'copilot-cli-workspace', format: 'copilot-cli', path: '/repo/index-server/.mcp.json' });
      expect(resolveConfigTargets({ target: 'copilot-cli-github', scope, root, home })[0]).toEqual({ target: 'copilot-cli-github', format: 'copilot-cli', path: '/repo/index-server/.github/mcp.json' });
      // The user target ignores scope: the wizards rely on copilot-cli meaning ~/.copilot.
      expect(resolveConfigTargets({ target: 'copilot-cli', scope, root, home })[0].path).toBe('/home/agent/.copilot/mcp-config.json');
    }
  });

  describe('COPILOT_HOME', () => {
    const original = process.env.COPILOT_HOME;
    afterEach(() => {
      if (original === undefined) delete process.env.COPILOT_HOME;
      else process.env.COPILOT_HOME = original;
    });

    it('relocates the copilot-cli user file; an explicit home or copilotHome option wins', () => {
      setPlatform('linux');
      process.env.COPILOT_HOME = '/data/copilot';
      expect(resolveConfigTargets({ target: 'copilot-cli', root: '/r' })[0].path).toBe('/data/copilot/mcp-config.json');
      expect(resolveConfigTargets({ target: 'copilot-cli', root: '/r', home: '/home/agent' })[0].path).toBe('/home/agent/.copilot/mcp-config.json');
      expect(resolveConfigTargets({ target: 'copilot-cli', root: '/r', home: '/home/agent', copilotHome: '/x/cp' })[0].path).toBe('/x/cp/mcp-config.json');
    });
  });
});
