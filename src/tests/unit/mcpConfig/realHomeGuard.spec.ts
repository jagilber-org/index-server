/**
 * #704: the MCP config adapters must never write the REAL user's client
 * configs from a test. #739's guard redirects STATE_ROOT, not HOME, so this
 * spec watches the real Copilot CLI home, VS Code / Insiders user dirs, Claude
 * Desktop dir and the repo's workspace MCP files (see realConfigGuard.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  getServer,
  listCopilotPrecedence,
  listServers,
  removeServer,
  resolveConfigTargets,
  restoreLatestBackup,
  upsertServer,
  validateFile,
  type McpClientTarget,
  type McpOperationOptions,
  type McpScope,
} from '../../../services/mcpConfig';
import { diffConfigSurfaces, realConfigSurfaces, snapshotConfigSurfaces, type WatchedDir } from '../../helpers/realConfigGuard';

const TARGETS: Array<{ target: McpClientTarget; scope?: McpScope }> = [
  { target: 'vscode' },
  { target: 'vscode', scope: 'global' },
  { target: 'copilot-cli' },
  { target: 'copilot-cli-workspace' },
  { target: 'copilot-cli-github' },
  { target: 'claude' },
  { target: 'claude-code' },
  { target: 'codex' },
  { target: 'codex-project' },
];

/** The VS Code Local files are read and removed, never written (#872). */
const isLegacy = (target: McpClientTarget) => target === 'vscode';

describe('#704 real-HOME guard', () => {
  it('detects a create, a modify and a delete, and ignores non-config churn (guard can fail)', () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-704-guard-'));
    try {
      const copilot = path.join(fakeHome, '.copilot');
      fs.mkdirSync(copilot);
      fs.writeFileSync(path.join(copilot, 'settings.json'), '{}');
      fs.writeFileSync(path.join(copilot, 'session.log'), 'a');
      const watched: WatchedDir[] = realConfigSurfaces(fakeHome).filter(w => w.dir === fakeHome)
        .concat([{ dir: copilot, match: realConfigSurfaces()[0].match }]);
      const before = snapshotConfigSurfaces(watched);

      fs.appendFileSync(path.join(copilot, 'session.log'), 'b'); // live-session churn: ignored
      expect(diffConfigSurfaces(before, snapshotConfigSurfaces(watched))).toEqual([]);

      fs.writeFileSync(path.join(copilot, 'mcp-config.json'), '{"mcpServers":{}}');
      fs.writeFileSync(path.join(copilot, 'settings.json'), '{"disabledMcpServers":[]}');
      fs.mkdirSync(path.join(fakeHome, '.mcp-backups'));
      fs.writeFileSync(path.join(fakeHome, '.mcp-backups', 'x.json'), '{}');
      expect(diffConfigSurfaces(before, snapshotConfigSurfaces(watched))).toEqual([
        `created: ${path.join(copilot, 'mcp-config.json')}`,
        `created: ${path.join(fakeHome, '.mcp-backups')}`,
        `created: ${path.join(fakeHome, '.mcp-backups', 'x.json')}`,
        `modified: ${path.join(copilot, 'settings.json')}`,
      ].sort());

      const mid = snapshotConfigSurfaces(watched);
      fs.rmSync(path.join(copilot, 'mcp-config.json'));
      expect(diffConfigSurfaces(mid, snapshotConfigSurfaces(watched))).toEqual([`deleted: ${path.join(copilot, 'mcp-config.json')}`]);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  // The one exception, `mcp.json.generated`, applies to the repo checkout's
  // .vscode only. In the VS Code user dirs a .generated file is still a leak.
  it('ignores mcp.json.generated in the checkout .vscode only; the VS Code user dirs still flag it', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-guard-generated-'));
    try {
      const home = path.join(sandbox, 'home');
      const appData = path.join(home, 'AppData', 'Roaming');
      const repo = path.join(sandbox, 'repo');
      const userDir = (product: string) => process.platform === 'win32'
        ? path.join(appData, product, 'User')
        : process.platform === 'darwin'
          ? path.join(home, 'Library', 'Application Support', product, 'User')
          : path.join(home, '.config', product, 'User');
      const checkoutVscode = path.join(repo, '.vscode');
      for (const dir of [userDir('Code'), userDir('Code - Insiders'), checkoutVscode]) fs.mkdirSync(dir, { recursive: true });
      const watched = realConfigSurfaces(repo, { home, appData });
      // Sanity: every watched dir is inside the sandbox, never the real account.
      for (const w of watched) expect(w.dir.startsWith(sandbox), w.dir).toBe(true);
      const before = snapshotConfigSurfaces(watched);

      fs.writeFileSync(path.join(checkoutVscode, 'mcp.json.generated'), '{}'); // setupWizard preview: ignored
      expect(diffConfigSurfaces(before, snapshotConfigSurfaces(watched))).toEqual([]);

      fs.writeFileSync(path.join(userDir('Code'), 'mcp.json.generated'), '{}');
      fs.writeFileSync(path.join(userDir('Code - Insiders'), 'mcp.json.generated'), '{}');
      fs.writeFileSync(path.join(checkoutVscode, 'mcp.json'), '{}'); // the real checkout config is still watched
      expect(diffConfigSurfaces(before, snapshotConfigSurfaces(watched))).toEqual([
        `created: ${path.join(userDir('Code'), 'mcp.json.generated')}`,
        `created: ${path.join(userDir('Code - Insiders'), 'mcp.json.generated')}`,
        `created: ${path.join(checkoutVscode, 'mcp.json')}`,
      ].sort());
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  // #758: content alone missed setupWizard.spec.ts rewriting the real
  // claude_desktop_config.json.generated with identical bytes.
  it('flags an identical-bytes rewrite of a sibling file, but not of an app-owned config', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-guard-mtime-'));
    try {
      const home = path.join(sandbox, 'home');
      const appData = path.join(home, 'AppData', 'Roaming');
      const claudeDir = process.platform === 'win32'
        ? path.join(appData, 'Claude')
        : process.platform === 'darwin'
          ? path.join(home, 'Library', 'Application Support', 'Claude')
          : path.join(home, '.config', 'Claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      const generated = path.join(claudeDir, 'claude_desktop_config.json.generated');
      const appOwned = path.join(claudeDir, 'claude_desktop_config.json');
      fs.writeFileSync(generated, '{"mcpServers":{}}');
      fs.writeFileSync(appOwned, '{"mcpServers":{}}');
      const watched = realConfigSurfaces(path.join(sandbox, 'repo'), { home, appData });
      const before = snapshotConfigSurfaces(watched);

      // Same bytes, later mtime: what a repeated leaking test run looks like,
      // and what Claude Desktop's own no-op save looks like.
      const later = new Date(Date.now() + 60_000);
      for (const file of [generated, appOwned]) {
        fs.writeFileSync(file, fs.readFileSync(file));
        fs.utimesSync(file, later, later);
      }
      expect(diffConfigSurfaces(before, snapshotConfigSurfaces(watched))).toEqual([`modified: ${generated}`]);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  // #872: a live Claude Code session rewrites ~/.claude.json all the time, so
  // only its MCP definitions count; Codex's config.toml counts by content.
  it('flags MCP changes in .claude.json and config.toml, and ignores Claude Code\'s own churn', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-guard-872-'));
    try {
      const home = path.join(sandbox, 'home');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      const claudeJson = path.join(home, '.claude.json');
      const codexToml = path.join(home, '.codex', 'config.toml');
      fs.writeFileSync(claudeJson, '{"numStartups":1,"mcpServers":{},"projects":{"p":{"mcpServers":{}}}}');
      fs.writeFileSync(codexToml, 'model = "x"\n');
      const watched = realConfigSurfaces(path.join(sandbox, 'repo'), { home, appData: path.join(home, 'AppData', 'Roaming') });
      for (const w of watched) expect(w.dir.startsWith(sandbox), w.dir).toBe(true);
      const before = snapshotConfigSurfaces(watched);

      fs.writeFileSync(claudeJson, '{"numStartups":2,"mcpServers":{},"projects":{"p":{"mcpServers":{}}}}');
      fs.writeFileSync(path.join(home, '.claude.json.backup'), '{}');
      expect(diffConfigSurfaces(before, snapshotConfigSurfaces(watched))).toEqual([]);

      fs.writeFileSync(claudeJson, '{"numStartups":2,"mcpServers":{},"projects":{"p":{"mcpServers":{"x":{}}}}}');
      fs.appendFileSync(codexToml, '[mcp_servers.x]\ncommand = "y"\n');
      expect(diffConfigSurfaces(before, snapshotConfigSurfaces(watched))).toEqual([`modified: ${claudeJson}`, `modified: ${codexToml}`].sort());
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  describe('every adapter operation on every target, with temp dirs', () => {
    const watched = realConfigSurfaces();
    let before: Map<string, string>;
    let base: string;

    beforeAll(() => {
      before = snapshotConfigSurfaces(watched);
      base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-704-crud-'));
    });

    afterAll(() => {
      fs.rmSync(base, { recursive: true, force: true });
    });

    it.each(TARGETS)('$target ($scope): list/get/upsert (refused for legacy)/validate/remove/restore', ({ target, scope }) => {
      const root = path.join(base, 'repo');
      const home = path.join(base, 'home');
      fs.mkdirSync(path.join(root, 'dist', 'server'), { recursive: true });
      fs.writeFileSync(path.join(root, 'dist', 'server', 'index-server.js'), '');
      const options: McpOperationOptions = { target, scope, root, home, appData: path.join(home, 'AppData', 'Roaming'), profile: 'default' };
      listServers(options);
      getServer(options);
      if (isLegacy(target)) {
        // Seed the legacy file in the temp dirs; upsert must refuse it.
        const [legacy] = resolveConfigTargets({ target, scope, root, home, appData: options.appData });
        fs.mkdirSync(path.dirname(legacy.path), { recursive: true });
        fs.writeFileSync(legacy.path, '{ "servers": { "index-server": { "type": "stdio", "command": "node", "args": ["a.js"] } }, "inputs": [] }\n');
        expect(() => upsertServer(options)).toThrow(/VS Code Local/);
      } else {
        upsertServer(options);
      }
      expect(validateFile(options).ok).toBe(true);
      removeServer({ ...options, name: 'index-server' });
      restoreLatestBackup(options);
    });

    it('--mcp-precedence reads from temp dirs only (#755)', () => {
      const root = path.join(base, 'repo');
      fs.mkdirSync(path.join(root, '.git'), { recursive: true });
      fs.mkdirSync(path.join(root, '.github', 'copilot'), { recursive: true });
      fs.writeFileSync(path.join(root, '.github', 'copilot', 'settings.local.json'), '{"disabledMcpServers":["a"]}');
      const result = listCopilotPrecedence({ cwd: root, home: path.join(base, 'home') });
      expect(result.gitRoot).toBe(root);
      expect(result.disabled).toEqual(['a']);
    });

    it('left the real ~/.copilot, VS Code, Claude, Claude Code, Codex and workspace MCP configs untouched', () => {
      expect(diffConfigSurfaces(before, snapshotConfigSurfaces(watched))).toEqual([]);
    });
  });
});
