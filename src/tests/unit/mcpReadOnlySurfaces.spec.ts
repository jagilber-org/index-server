import { describe, expect, it } from 'vitest';
import {
  getReadOnlyPrompt,
  getReadOnlySurfaceCapabilities,
  listReadOnlyPrompts,
  listReadOnlyResources,
  readReadOnlyResource,
} from '../../server/mcpReadOnlySurfaces';

describe('mcpReadOnlySurfaces', () => {
  it('advertises static prompt/resource capabilities', () => {
    expect(getReadOnlySurfaceCapabilities()).toEqual({
      prompts: { listChanged: false },
      resources: { listChanged: false },
    });
  });

  it('lists prompt descriptors without exposing renderer functions', () => {
    const prompts = listReadOnlyPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual([
      'setup_index_server',
      'configure_index_server',
      'verify_index_server',
    ]);
    expect(prompts.every((prompt) => !('render' in prompt))).toBe(true);
  });

  it('lists resource descriptors without exposing inline markdown content', () => {
    const resources = listReadOnlyResources();
    expect(resources.map((resource) => resource.uri)).toEqual([
      'index://guides/quickstart',
      'index://guides/client-config',
      'index://guides/verification',
    ]);
    expect(resources.every((resource) => !('text' in resource))).toBe(true);
  });

  it('returns null for unknown prompts and resources', () => {
    expect(getReadOnlyPrompt('missing_prompt')).toBeNull();
    expect(readReadOnlyResource('index://guides/missing')).toBeNull();
  });

  // #867/#872: VS Code's Local harness (.vscode/mcp.json, `servers`) is
  // removed in February 2027 and the installer no longer writes it. VS Code's
  // Copilot harness reads the native Copilot files, so a VS Code client gets
  // the same advice as Copilot CLI.
  it('renders setup guidance for each supported client', () => {
    const vscode = getReadOnlyPrompt('setup_index_server', { client: 'VS Code' });
    const copilot = getReadOnlyPrompt('setup_index_server', { client: 'copilot-cli' });
    const claudeCode = getReadOnlyPrompt('setup_index_server', { client: 'claude-code' });
    const claudeDesktop = getReadOnlyPrompt('setup_index_server', { client: 'my-claude-app' });
    const codex = getReadOnlyPrompt('setup_index_server', { client: 'codex' });
    const generic = getReadOnlyPrompt('setup_index_server', { client: '' });

    for (const p of [vscode, copilot]) {
      expect(p?.description).toContain('GitHub Copilot');
      const text = p?.messages[1]?.content.text ?? '';
      expect(text).toContain('`.mcp.json`');
      expect(text).toContain('~/.copilot/mcp-config.json');
      expect(text).toContain('$COPILOT_HOME');
      expect(text).toContain('`mcpServers`');
      expect(text).not.toContain('.vscode/mcp.json');
    }
    expect(claudeCode?.description).toContain('Claude Code');
    expect(claudeCode?.messages[1]?.content.text).toContain('~/.claude.json');
    expect(claudeDesktop?.description).toContain('Claude Desktop');
    expect(claudeDesktop?.messages[1]?.content.text).toContain('claude_desktop_config.json');
    expect(codex?.description).toContain('Codex');
    expect(codex?.messages[1]?.content.text).toContain('~/.codex/config.toml');
    expect(codex?.messages[1]?.content.text).toContain('[mcp_servers.<name>]');

    expect(generic?.description).toContain('your MCP client');
    expect(generic?.messages[1]?.content.text).not.toContain('`servers`');
  });

  it('renders configuration guidance for published and local-checkout flows', () => {
    const prompt = getReadOnlyPrompt('configure_index_server', { client: 'my-vscode-ext' });
    const text = prompt?.messages[1]?.content.text ?? '';

    expect(prompt?.description).toContain('GitHub Copilot');
    expect(text).toContain('`.mcp.json`');
    expect(text).toContain('npx -y @jagilber-org/index-server@latest');
    expect(text).toContain('dist/server/index-server.js');
  });

  it('tells a VS Code Local user how to migrate and never advises the Local format', () => {
    const guide = readReadOnlyResource('index://guides/client-config')?.contents[0]?.text ?? '';
    expect(guide).toContain('--migrate-legacy');
    expect(guide).toMatch(/February 2027/);
    expect(guide).not.toContain('--target vscode');
    for (const t of ['copilot', 'claude-code', 'claude-desktop', 'codex']) expect(guide).toContain(`--target ${t}`);
    const verification = readReadOnlyResource('index://guides/verification')?.contents[0]?.text ?? '';
    expect(verification).toContain('--migrate-legacy');
  });

  it('renders verification guidance with default and custom symptoms', () => {
    const defaultPrompt = getReadOnlyPrompt('verify_index_server');
    const customPrompt = getReadOnlyPrompt('verify_index_server', { symptom: 'tools/list fails after config changes' });

    expect(defaultPrompt?.messages[0]?.content.text).toContain('the MCP client is not behaving as expected');
    expect(customPrompt?.messages[0]?.content.text).toContain('tools/list fails after config changes');
    expect(customPrompt?.messages[1]?.content.text).toContain('health_check');
    expect(customPrompt?.messages[1]?.content.text).toContain('index://guides/verification');
  });

  it('caps oversized verification symptoms to keep prompt output bounded', () => {
    const longSymptom = 'x'.repeat(700);
    const prompt = getReadOnlyPrompt('verify_index_server', { symptom: longSymptom });
    const text = prompt?.messages[0]?.content.text ?? '';

    expect(text.length).toBeLessThan(longSymptom.length);
    expect(text).toContain('Help me troubleshoot Index Server because');
  });

  it('reads all static resources with markdown payloads', () => {
    const quickstart = readReadOnlyResource('index://guides/quickstart');
    const clientConfig = readReadOnlyResource('index://guides/client-config');
    const verification = readReadOnlyResource('index://guides/verification');

    expect(quickstart?.contents[0]).toMatchObject({
      uri: 'index://guides/quickstart',
      mimeType: 'text/markdown',
    });
    expect(quickstart?.contents[0]?.text).toContain('--setup');

    expect(clientConfig?.contents[0]?.text).toContain('~/.copilot/mcp-config.json');
    expect(clientConfig?.contents[0]?.text).toContain('`mcpServers`');

    expect(verification?.contents[0]?.text).toContain('tools/list');
    expect(verification?.contents[0]?.text).toContain('health_check');
  });
});
