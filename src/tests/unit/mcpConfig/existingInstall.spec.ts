/**
 * #872: SQLite is the default for a new install; an existing install keeps its
 * backend. Temp dirs only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { detectExistingStorage, type ExistingStorageOptions } from '../../../services/mcpConfig/existingInstall';

let base: string;
let opts: ExistingStorageOptions;
/**
 * An empty state root for the entry under test. detectExistingStorage lets a
 * catalog that EXISTS override the entry's own env, and without this key it
 * looks in the process state root. Under the unit config (pool: threads) every
 * worker shares one process and so one state root: a spec that creates a
 * catalog there turned these rows from json to sqlite. That is the config
 * release.yml runs (`npm run test:unit`), so the release gate was racy.
 */
let stateRoot: string;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const entry = (env: Record<string, string>) => JSON.stringify({ mcpServers: { 'index-server': { command: 'node', args: ['x.js'], env } } });

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-872-existing-'));
  const home = path.join(base, 'home');
  stateRoot = path.join(base, 'state').replace(/\\/g, '/');
  opts = { root: path.join(base, 'ws'), home, appData: path.join(home, 'AppData', 'Roaming'), dataRoot: path.join(base, 'data') };
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('#872 detectExistingStorage', () => {
  it('a new install (no entry, no data) is null', () => {
    expect(detectExistingStorage(opts)).toBeNull();
  });

  it('an entry with no backend and no experimental profile is a json install (the pre-1.50 default)', () => {
    const file = path.join(opts.home!, '.copilot', 'mcp-config.json');
    write(file, entry({ INDEX_SERVER_PROFILE: 'default', INDEX_SERVER_STATE_ROOT: stateRoot }));
    expect(detectExistingStorage(opts)).toEqual({ backend: 'json', source: file });
  });

  it('INDEX_SERVER_STORAGE_BACKEND wins; the old experimental profile meant sqlite', () => {
    const file = path.join(opts.home!, '.claude.json');
    write(file, entry({ INDEX_SERVER_STORAGE_BACKEND: 'sqlite' }));
    expect(detectExistingStorage(opts)?.backend).toBe('sqlite');
    write(file, entry({ INDEX_SERVER_PROFILE: 'experimental' }));
    expect(detectExistingStorage(opts)?.backend).toBe('sqlite');
    write(file, entry({ INDEX_SERVER_PROFILE: 'experimental', INDEX_SERVER_STORAGE_BACKEND: 'json' }));
    expect(detectExistingStorage(opts)?.backend).toBe('json');
  });

  it('reads a legacy VS Code workspace entry (servers, JSONC) and a Codex table', () => {
    const legacy = path.join(opts.root!, '.vscode', 'mcp.json');
    write(legacy, '{ // c\n "servers": { "index-server": { "type": "stdio", "command": "node", "args": ["a"], "env": { "INDEX_SERVER_STORAGE_BACKEND": "sqlite" } } } }');
    expect(detectExistingStorage(opts)).toEqual({ backend: 'sqlite', source: legacy });
    fs.rmSync(legacy);
    const codex = path.join(opts.home!, '.codex', 'config.toml');
    write(codex, `[mcp_servers.index-server]\ncommand = "node"\nargs = ["a"]\n\n[mcp_servers.index-server.env]\nINDEX_SERVER_STATE_ROOT = "${stateRoot}"\n`);
    expect(detectExistingStorage(opts)).toEqual({ backend: 'json', source: codex });
  });

  it('with no client entry, the data root decides: index.db is sqlite, instruction files are json; a malformed client file is skipped', () => {
    write(path.join(opts.home!, '.copilot', 'mcp-config.json'), '{ not json');
    write(path.join(opts.dataRoot!, 'instructions', 'a.json'), '{}');
    expect(detectExistingStorage(opts)?.backend).toBe('json');
    write(path.join(opts.dataRoot!, 'data', 'index.db'), '');
    expect(detectExistingStorage(opts)?.backend).toBe('sqlite');
  });
});
