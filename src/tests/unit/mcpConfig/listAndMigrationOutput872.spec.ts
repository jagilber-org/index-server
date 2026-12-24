/**
 * #872 output defects found before the 1.50.0 public release.
 *
 * R2  plain-text `--mcp-list` left out the disabled state that `--json` reports.
 * R3  a failed `--migrate-legacy --write` still said "Restart your MCP client",
 *     and a JSONC parse error read `Invalid JSONC: 3 at offset 378`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { formatListedServers } from '../../../services/mcpConfig';
import { parseJsonc } from '../../../services/mcpConfig/jsoncEdit';

const SECRET = ['Super', 'Secret', '123'].join('');
const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const WIZARD = path.join(REPO, 'scripts', 'build', 'setup-wizard.mjs');

let base: string;
let ws: string;
let home: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-872-output-'));
  ws = path.join(base, 'ws');
  home = path.join(base, 'home');
  for (const dir of [ws, home]) fs.mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

describe('#872 R2: plain-text --mcp-list marks disabled servers', () => {
  it('marks each disabled server and lists disabled names this file does not define', () => {
    expect(formatListedServers({ servers: ['other', 'index-server'], disabled: ['other'] })).toEqual(['Servers: other [disabled], index-server']);
    expect(formatListedServers({ servers: ['a'], disabled: ['ghost'] })).toEqual(['Servers: a', 'Disabled in settings, not defined in this file: ghost']);
    expect(formatListedServers({ servers: ['a'] })).toEqual(['Servers: a']);
  });
});

describe('#872 R3: a JSONC error is described in words, with line and column', () => {
  it('names the error and its position, never a numeric code or the file text', () => {
    const text = `{\n  "servers": {\n    "x": { "command": "${SECRET}" }\n  ,,\n}\n`;
    let message = '';
    try { parseJsonc(text); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/^Invalid JSONC: [a-z ]+ at line 4, column \d+/);
    expect(message).not.toMatch(/: \d+ at offset/);
    expect(message).not.toContain(SECRET);
  });
});

describe('#872 the built wizard, end to end (needs dist/)', () => {
  const env = () => ({
    ...process.env,
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), COPILOT_HOME: path.join(home, '.copilot'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'), INDEX_SERVER_STATE_ROOT: path.join(base, 'state'),
    INDEX_SERVER_MCP_CONFIG_ROOT: ws,
  });
  const wizard = (...args: string[]) => spawnSync(process.execPath, [WIZARD, '--non-interactive', ...args], { env: env(), encoding: 'utf8', timeout: 60_000 });

  it('R3: an unreadable legacy file exits 1, says nothing was written, and does not ask for a restart', () => {
    write(path.join(ws, '.vscode', 'mcp.json'), '{\n  "servers": {\n    "index-server": { "command": "node" }\n  ,,\n}\n');
    const r = wizard('--migrate-legacy', '--workspace', ws, '--write');
    const out = `${r.stdout}${r.stderr}`;
    expect(r.status, out).toBe(1);
    expect(out).toMatch(/Invalid JSONC: [a-z ]+ at line 4, column \d+/);
    expect(out).toContain('Nothing was written.');
    expect(out).not.toContain('Restart your MCP client');
    expect(out).not.toContain('left in place');
  });
});
