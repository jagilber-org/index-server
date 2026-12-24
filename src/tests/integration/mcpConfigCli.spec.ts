import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readConfig } from '../helpers/mcpConfig';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SERVER_ENTRY = path.join(ROOT, 'dist', 'server', 'index-server.js');

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [SERVER_ENTRY, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20_000,
  });
}

function parseJsonOutput(result: ReturnType<typeof runCli>): Record<string, unknown> {
  expect(result.error, `${result.stdout}\n${result.stderr}`).toBeUndefined();
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe('mcpConfig CLI subcommands', () => {
  it('edits a bare-format .mcp.json in its own form, and plain text shows the bare note and warnings', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-bare-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-bare-home-'));
    const env = {
      INDEX_SERVER_MCP_CONFIG_ROOT: root,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      COPILOT_HOME: path.join(home, '.copilot'),
    };
    const file = path.join(root, '.mcp.json');
    const bare = fs.readFileSync(path.join(ROOT, 'src', 'tests', 'fixtures', 'mcpConfig', 'bare', 'bare.mcp.json'), 'utf8');
    fs.writeFileSync(file, bare);
    const target = ['--target', 'copilot-cli-workspace'];
    try {
      // Plain text, not only --json (#754).
      for (const command of ['--mcp-list', '--mcp-validate']) {
        const result = runCli([command, ...target], env);
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(result.stderr).toContain('Note: bare format (server entries at the top level, no "mcpServers" wrapper); edits keep it bare');
        expect(result.stderr).toContain('Warning: "x-note": invalid entry, skipped by the Copilot CLI');
      }

      const dryRun = runCli(['--mcp-upsert', ...target, '--name', 'index-server', '--dry-run', '--json'], env);
      expect(dryRun.status, `${dryRun.stdout}\n${dryRun.stderr}`).toBe(0);
      expect(fs.readFileSync(file, 'utf8'), '--dry-run writes nothing').toBe(bare);

      const upsert = runCli(['--mcp-upsert', ...target, '--name', 'index-server', '--json'], env);
      expect(upsert.status, `${upsert.stdout}\n${upsert.stderr}`).toBe(0);
      const upserted = readConfig(file, 'copilot-cli');
      expect(Object.keys(upserted), 'still bare: no mcpServers wrapper').toEqual(['playwright', 'remote-docs', 'x-note', 'index-server']);
      expect(fs.readFileSync(file, 'utf8').startsWith(bare.slice(0, bare.lastIndexOf('\n}'))), 'original bytes kept up to the insertion').toBe(true);

      const remove = runCli(['--mcp-remove', ...target, '--name', 'index-server', '--json'], env);
      expect(remove.status, `${remove.stdout}\n${remove.stderr}`).toBe(0);
      expect(fs.readFileSync(file, 'utf8'), 'remove restores the original bytes').toBe(bare);

      // A refusal still exits 2 and leaves the file alone.
      const refused = runCli(['--mcp-remove', ...target, '--name', 'x-note', '--json'], env);
      expect(refused.status, `${refused.stdout}\n${refused.stderr}`).toBe(2);
      expect(String(parseJsonOutput(refused).error)).toContain('top-level key "x-note" is not a server entry');
      expect(fs.readFileSync(file, 'utf8')).toBe(bare);

      // Removing the last server keeps the file, and plain text says what the CLI makes of it.
      expect(runCli(['--mcp-remove', ...target, '--name', 'playwright'], env).status).toBe(0);
      const last = runCli(['--mcp-remove', ...target, '--name', 'remote-docs'], env);
      expect(last.status, `${last.stdout}\n${last.stderr}`).toBe(0);
      expect(last.stderr).toContain('Warning: no servers left; the Copilot CLI reports this file as malformed (mcpServers: Required)');
      expect(Object.keys(readConfig(file, 'copilot-cli'))).toEqual(['x-note']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(['copilot-cli', 'copilot-cli-workspace', 'claude', 'claude-code', 'codex'] as const)(
    'supports --mcp-upsert/list/get/validate/remove/restore with --json for %s',
    target => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `mcp-cli-${target}-`));
      const home = fs.mkdtempSync(path.join(os.tmpdir(), `mcp-cli-home-${target}-`));
      const env = {
        INDEX_SERVER_MCP_CONFIG_ROOT: root,
        INDEX_SERVER_MCP_BACKUP_RETAIN: '3',
        HOME: home,
        USERPROFILE: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        COPILOT_HOME: path.join(home, '.copilot'),
        CLAUDE_CONFIG_DIR: home,
        CODEX_HOME: path.join(home, '.codex'),
      };
      try {
        const upsert = runCli(['--mcp-upsert', '--target', target, '--name', 'index-server', '--from-profile', 'default', '--env', 'INDEX_SERVER_MUTATION=1', '--json'], env);
        expect(upsert.status, `${upsert.stdout}\n${upsert.stderr}`).toBe(0);
        expect(parseJsonOutput(upsert).action).toBe('upsert');

        const list = runCli(['--mcp-list', '--target', target, '--json'], env);
        expect(list.status, `${list.stdout}\n${list.stderr}`).toBe(0);
        expect(parseJsonOutput(list).servers).toEqual(['index-server']);

        const get = runCli(['--mcp-get', '--target', target, '--name', 'index-server', '--json'], env);
        expect(get.status, `${get.stdout}\n${get.stderr}`).toBe(0);
        expect(JSON.stringify(parseJsonOutput(get))).toContain('INDEX_SERVER_MUTATION');

        const validate = runCli(['--mcp-validate', '--target', target, '--json'], env);
        expect(validate.status, `${validate.stdout}\n${validate.stderr}`).toBe(0);
        expect(parseJsonOutput(validate).ok).toBe(true);

        const remove = runCli(['--mcp-remove', '--target', target, '--name', 'index-server', '--json'], env);
        expect(remove.status, `${remove.stdout}\n${remove.stderr}`).toBe(0);
        expect(parseJsonOutput(remove).action).toBe('remove');

        const restore = runCli(['--mcp-restore', '--target', target, '--json'], env);
        expect(restore.status, `${restore.stdout}\n${restore.stderr}`).toBe(0);
        expect(parseJsonOutput(restore).action).toBe('restore');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('--mcp-precedence reports every layer and the winner, read-only, in JSON and plain text (#755)', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-755-'));
    const root = path.join(base, 'repo');
    const sub = path.join(root, 'sub');
    const home = path.join(base, 'home');
    const copilotHome = path.join(home, '.copilot');
    const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), COPILOT_HOME: copilotHome };
    const server = (tag: string) => ({ command: 'node', args: [`${tag}.js`] });
    const write = (file: string, value: unknown) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    try {
      fs.mkdirSync(path.join(root, '.git'), { recursive: true });
      write(path.join(copilotHome, 'mcp-config.json'), { mcpServers: { a: server('user'), u: server('user') } });
      write(path.join(root, '.github', 'mcp.json'), { mcpServers: { a: server('root') } });
      write(path.join(sub, '.mcp.json'), { mcpServers: { a: server('sub') } });
      write(path.join(sub, '.github', 'mcp.json'), { mcpServers: { g: server('subgh') } });
      write(path.join(root, '.github', 'copilot', 'settings.local.json'), { disabledMcpServers: ['u'] });

      const json = runCli(['--mcp-precedence', '--cwd', sub, '--json'], env);
      expect(json.status, `${json.stdout}\n${json.stderr}`).toBe(0);
      const report = parseJsonOutput(json) as { gitRoot: string; servers: Array<{ name: string; winner: string | null; disabled: boolean }> };
      expect(report.gitRoot).toBe(root);
      expect(report.servers).toEqual([
        expect.objectContaining({ name: 'a', winner: path.join(sub, '.mcp.json'), disabled: false }),
        expect.objectContaining({ name: 'g', winner: null }),
        expect.objectContaining({ name: 'u', winner: path.join(copilotHome, 'mcp-config.json'), disabled: true }),
      ]);

      const text = runCli(['--mcp-precedence', `--cwd=${sub}`], env);
      expect(text.status, `${text.stdout}\n${text.stderr}`).toBe(0);
      expect(text.stderr).toContain(`a: ${path.join(sub, '.mcp.json')}; also defined in ${path.join(root, '.github', 'mcp.json')}, ${path.join(copilotHome, 'mcp-config.json')}`);
      expect(text.stderr).toContain(`g: not loaded; defined in ${path.join(sub, '.github', 'mcp.json')} (not loaded)`);
      expect(text.stderr).toContain(`u: ${path.join(copilotHome, 'mcp-config.json')} [disabled]`);
      expect(text.stderr).toContain(`Not loaded: ${path.join(sub, '.github', 'mcp.json')}: shadowed: Copilot CLI ignores .github/mcp.json whenever .mcp.json exists in the same folder, even if .mcp.json is empty or invalid`);

      // From the subdirectory, --mcp-list reads settings.local.json at the git root too (#862 advisory 1).
      write(path.join(sub, '.github', 'copilot', 'settings.local.json'), { disabledMcpServers: ['a'] });
      const list = runCli(['--mcp-list', '--target', 'copilot-cli-workspace', '--json'], { ...env, INDEX_SERVER_MCP_CONFIG_ROOT: sub });
      expect(list.status, `${list.stdout}\n${list.stderr}`).toBe(0);
      expect((parseJsonOutput(list) as { disabled: string[] }).disabled).toEqual(['u']);
      const again = parseJsonOutput(runCli(['--mcp-precedence', '--cwd', sub, '--json'], env)) as { disabled: string[] };
      expect(again.disabled).toEqual(['u']);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('--mcp-precedence --cwd must be an existing directory: exit 2 (#862 advisory 5)', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-862-cwd-'));
    const home = path.join(base, 'home');
    const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), COPILOT_HOME: path.join(home, '.copilot') };
    try {
      const file = path.join(base, 'file.txt');
      fs.writeFileSync(file, 'x');
      for (const cwd of [path.join(base, 'typo'), file]) {
        const json = runCli(['--mcp-precedence', '--cwd', cwd, '--json'], env);
        expect(json.status, `${json.stdout}\n${json.stderr}`).toBe(2);
        expect(parseJsonOutput(json)).toEqual({ ok: false, error: `--cwd must be an existing directory: ${cwd}` });
        const text = runCli(['--mcp-precedence', `--cwd=${cwd}`], env);
        expect(text.status, `${text.stdout}\n${text.stderr}`).toBe(2);
        expect(text.stderr).toContain(`MCP config command failed: --cwd must be an existing directory: ${cwd}`);
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('a malformed settings or MCP file never puts its bytes on stdout or stderr (#862 advisory 3, follow-up 2)', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-862-leak-'));
    const root = path.join(base, 'repo');
    const home = path.join(base, 'home');
    const copilotHome = path.join(home, '.copilot');
    const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), COPILOT_HOME: copilotHome, INDEX_SERVER_MCP_CONFIG_ROOT: root };
    const planted = '{"note":LEAK755SENTINEL}\n';
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    try {
      fs.mkdirSync(path.join(root, '.git'), { recursive: true });
      write(path.join(root, '.github', 'copilot', 'settings.json'), planted);
      write(path.join(root, '.github', 'copilot', 'settings.local.json'), planted);
      write(path.join(root, '.mcp.json'), planted);
      write(path.join(copilotHome, 'mcp-config.json'), planted);
      const runs = [
        runCli(['--mcp-precedence', '--cwd', root, '--json'], env),
        runCli(['--mcp-precedence', '--cwd', root], env),
        runCli(['--mcp-list', '--target', 'copilot-cli', '--json'], env),
        runCli(['--mcp-list', '--target', 'copilot-cli'], env),
        runCli(['--mcp-list', '--target', 'copilot-cli-workspace', '--json'], env),
      ];
      // The precedence report warns about both settings files and the two malformed MCP files.
      expect(runs[0].status, `${runs[0].stdout}\n${runs[0].stderr}`).toBe(0);
      const report = parseJsonOutput(runs[0]) as { warnings: string[]; layers: Array<{ reason?: string }> };
      expect(report.warnings).toHaveLength(2);
      expect(report.layers.map(layer => layer.reason)).toEqual([expect.stringMatching(/at offset \d+$/), expect.stringMatching(/at offset \d+$/)]);
      expect(runs[2].status).toBe(2);
      expect(runs[4].status).toBe(2);
      for (const run of runs) expect(`${run.stdout}\n${run.stderr}`).not.toContain('LEAK');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  // #872: VS Code removes the Local harness in February 2027. Its files are
  // still listed, validated and removed, but never written.
  it('refuses --mcp-upsert to a VS Code Local file in either scope: exit 2, nothing written', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-global-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-global-home-'));
    const appData = path.join(home, 'AppData', 'Roaming');
    const env = { INDEX_SERVER_MCP_CONFIG_ROOT: root, HOME: home, USERPROFILE: home, APPDATA: appData };
    try {
      for (const scope of ['global', 'repo']) {
        const upsert = runCli(['--mcp-upsert', '--target', 'vscode', '--scope', scope, '--json'], env);
        expect(upsert.status, `${upsert.stdout}\n${upsert.stderr}`).toBe(2);
        expect(String(parseJsonOutput(upsert).error)).toContain('February 2027');
      }
      expect(fs.existsSync(path.join(appData, 'Code'))).toBe(false);
      expect(fs.existsSync(path.join(home, '.config', 'Code'))).toBe(false);
      expect(fs.existsSync(path.join(root, '.vscode'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not mutate disk when --dry-run is used', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-dry-run-'));
    try {
      const result = runCli(['--mcp-upsert', '--target', 'copilot-cli-workspace', '--dry-run', '--json'], {
        INDEX_SERVER_MCP_CONFIG_ROOT: root,
      });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(parseJsonOutput(result).dryRun).toBe(true);
      expect(fs.existsSync(path.join(root, '.mcp.json'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns non-zero JSON errors for invalid CLI input and malformed config', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-invalid-'));
    try {
      const badEnv = runCli(['--mcp-upsert', '--target', 'copilot-cli-workspace', '--env', 'NOT_A_PAIR', '--json'], {
        INDEX_SERVER_MCP_CONFIG_ROOT: root,
      });
      expect(badEnv.status).not.toBe(0);
      expect(parseJsonOutput(badEnv).ok).toBe(false);

      const mcpPath = path.join(root, '.vscode', 'mcp.json');
      fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
      fs.writeFileSync(mcpPath, '{ "servers": {', 'utf8');
      const validate = runCli(['--mcp-validate', '--target', 'vscode', '--json'], {
        INDEX_SERVER_MCP_CONFIG_ROOT: root,
      });
      expect(validate.status).not.toBe(0);
      expect(parseJsonOutput(validate).ok).toBe(false);
      expect(fs.readFileSync(mcpPath, 'utf8')).toBe('{ "servers": {');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
