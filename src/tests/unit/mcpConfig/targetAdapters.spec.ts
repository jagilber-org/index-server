/**
 * #704: per-target MCP config adapters against the current client contracts.
 *
 *   VS Code         .vscode/mcp.json, user mcp.json        top-level `servers`  (JSONC)
 *   Copilot CLI     $COPILOT_HOME/mcp-config.json,          top-level `mcpServers` (JSON)
 *                   <root>/.mcp.json, <root>/.github/mcp.json
 *   Claude Desktop  claude_desktop_config.json              top-level `mcpServers` (JSON)
 *
 * https://code.visualstudio.com/docs/copilot/reference/mcp-configuration
 * https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers
 * https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
 *
 * Every path is a temp dir passed EXPLICITLY (root/home/copilotHome/appData):
 * in this threads pool a process.env.HOME override does not reach os.homedir().
 * realHomeGuard.spec.ts proves the real config surfaces stay untouched.
 *
 * Goldens: UPDATE_MCP_GOLDENS=1 rewrites them; review the diff before committing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { findNodeAtLocation, parseTree } from 'jsonc-parser';
import {
  getServer,
  listServers,
  removeServer,
  renderServerConfigForTarget,
  resolveConfigTargets,
  upsertServer,
  validateFile,
  type McpOperationOptions,
} from '../../../services/mcpConfig';
import { BARE_USER_FILE_ERROR, EMPTY_USER_FILE_ERROR, isBareFormat, removeConfigText, rootKeyForFormat, upsertConfigText, wrongRootKeyForFormat, type McpServerEntry } from '../../../services/mcpConfig/formats';
import { toForwardSlashes } from '../../../services/mcpConfig/flagCatalog';
import type { McpClientTarget, McpConfigFormat, McpScope, McpTargetInfo } from '../../../services/mcpConfig/paths';
import { validateConfigObject } from '../../../services/mcpConfig/validate';

const FIXTURES = path.resolve(__dirname, '..', '..', 'fixtures', 'mcpConfig');
const UPDATE = process.env.UPDATE_MCP_GOLDENS === '1';
const SERVER = 'index-server';

interface TargetCase {
  id: string;
  target: McpClientTarget;
  scope?: McpScope;
  format: McpConfigFormat;
  /** Expected path relative to the temp dirs. */
  expectedPath: (dirs: Dirs) => string;
}

interface Dirs {
  root: string;
  home: string;
  appData: string;
}

function userDir(dirs: Dirs, product: string): string {
  if (process.platform === 'win32') return path.join(dirs.appData, product);
  if (process.platform === 'darwin') return path.join(dirs.home, 'Library', 'Application Support', product);
  return path.join(dirs.home, '.config', product);
}

const CASES: TargetCase[] = [
  { id: 'vscode', target: 'vscode', format: 'vscode', expectedPath: d => path.join(d.root, '.vscode', 'mcp.json') },
  { id: 'vscode-global', target: 'vscode', scope: 'global', format: 'vscode-global', expectedPath: d => path.join(userDir(d, 'Code'), 'User', 'mcp.json') },
  { id: 'copilot-cli', target: 'copilot-cli', format: 'copilot-cli', expectedPath: d => path.join(d.home, '.copilot', 'mcp-config.json') },
  { id: 'copilot-cli-workspace', target: 'copilot-cli-workspace', format: 'copilot-cli', expectedPath: d => path.join(d.root, '.mcp.json') },
  { id: 'copilot-cli-github', target: 'copilot-cli-github', format: 'copilot-cli', expectedPath: d => path.join(d.root, '.github', 'mcp.json') },
  { id: 'claude', target: 'claude', format: 'claude', expectedPath: d => path.join(userDir(d, 'Claude'), 'claude_desktop_config.json') },
  { id: 'claude-code', target: 'claude-code', format: 'claude', expectedPath: d => path.join(d.home, '.claude.json') },
];

/** #872: the VS Code Local harness files are read and removed, never written. */
const isLegacyCase = (c: TargetCase) => c.format === 'vscode' || c.format === 'vscode-global';
const LEGACY_REFUSAL = 'index-server no longer writes VS Code Local harness files';

const isJsonc = (format: McpConfigFormat) => format === 'vscode' || format === 'vscode-global';
const fixtureFor = (format: McpConfigFormat) => path.join(FIXTURES, 'roundtrip', isJsonc(format) ? 'servers.foreign.jsonc' : 'mcpServers.foreign.json');

let dirs: Dirs;

beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-704-'));
  dirs = { root: path.join(base, 'repo'), home: path.join(base, 'home'), appData: path.join(base, 'home', 'AppData', 'Roaming') };
  // A local build entry makes resolveServerLaunch deterministic ('local').
  fs.mkdirSync(path.join(dirs.root, 'dist', 'server'), { recursive: true });
  fs.writeFileSync(path.join(dirs.root, 'dist', 'server', 'index-server.js'), '');
  fs.mkdirSync(dirs.appData, { recursive: true });
});

afterEach(() => {
  fs.rmSync(path.dirname(dirs.root), { recursive: true, force: true });
});

function opts(c: TargetCase, extra: McpOperationOptions = {}): McpOperationOptions {
  return { target: c.target, scope: c.scope, root: dirs.root, home: dirs.home, appData: dirs.appData, profile: 'default', ...extra };
}

function resolveCase(c: TargetCase): McpTargetInfo {
  const resolved = resolveConfigTargets({ target: c.target, scope: c.scope, root: dirs.root, home: dirs.home, appData: dirs.appData });
  expect(resolved).toHaveLength(1);
  return resolved[0];
}

function readGolden(file: string, actual: string): string {
  if (UPDATE) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, actual);
  }
  return fs.readFileSync(file, 'utf8');
}

/** Machine-specific parts out: the temp root, node's path, and the env block (owned by flagCatalog). */
function normalizeGenerated(text: string, format: McpConfigFormat): string {
  const config = JSON.parse(text) as Record<string, Record<string, Record<string, unknown>>>;
  for (const entry of Object.values(config[rootKeyForFormat(format)] ?? {})) {
    if (entry.env) entry.env = '<ENV>' as unknown as Record<string, unknown>;
  }
  // Goldens always end in one newline (repo end-of-file hook); the real
  // trailing-newline contract is asserted separately per format.
  return `${JSON.stringify(config, null, 2)}\n`
    .split(toForwardSlashes(dirs.root)).join('<ROOT>')
    .split(toForwardSlashes(process.execPath)).join('<NODE>');
}

/** The value span of servers[name]; everything outside it must be byte-identical across an edit. */
function serverSpan(text: string, format: McpConfigFormat, name: string): { offset: number; length: number } {
  const node = findNodeAtLocation(parseTree(text)!, [rootKeyForFormat(format), name]);
  if (!node) throw new Error(`server ${name} not found`);
  return { offset: node.offset, length: node.length };
}

function expectOnlyServerChanged(before: string, after: string, format: McpConfigFormat): void {
  const b = serverSpan(before, format, SERVER);
  const a = serverSpan(after, format, SERVER);
  expect(after.slice(0, a.offset)).toBe(before.slice(0, b.offset));
  expect(after.slice(a.offset + a.length)).toBe(before.slice(b.offset + b.length));
}

/**
 * Every foreign server and every other top-level key, compared span-for-span
 * against the ORIGINAL fixture. Comparing an edit's output with another edit's
 * output is not enough: the first version of this spec did that, and both sides
 * shared the same re-flow of the previous sibling, so the row could not fail.
 */
function expectForeignUnchanged(original: string, edited: string, format: McpConfigFormat): void {
  const rootKey = rootKeyForFormat(format);
  const spanText = (text: string, at: Array<string>) => {
    const node = findNodeAtLocation(parseTree(text)!, at);
    return node ? text.slice(node.offset, node.offset + node.length) : undefined;
  };
  const config = parseTree(original)!;
  for (const property of config.children ?? []) {
    const key = property.children![0].value as string;
    if (key !== rootKey) expect(spanText(edited, [key]), `top-level "${key}"`).toBe(spanText(original, [key]));
  }
  const servers = findNodeAtLocation(config, [rootKey])!;
  for (const property of servers.children ?? []) {
    const name = property.children![0].value as string;
    if (name !== SERVER) expect(spanText(edited, [rootKey, name]), `server "${name}"`).toBe(spanText(original, [rootKey, name]));
  }
}

const FIXED_ENTRY: Record<'jsonc' | 'json', McpServerEntry> = {
  jsonc: { type: 'stdio', command: 'node', args: ['dist/server/index-server.js'], cwd: '<ROOT>', env: { INDEX_SERVER_PROFILE: 'default' } },
  json: { command: '<NODE>', args: ['<ROOT>/dist/server/index-server.js'], env: { INDEX_SERVER_PROFILE: 'default' } },
};

describe('#704 generated config per target (golden)', () => {
  it.each(CASES)('$id: path, top-level key and shape match the golden file', c => {
    const info = resolveCase(c);
    expect(info.format).toBe(c.format);
    expect(info.path).toBe(c.expectedPath(dirs));

    const text = renderServerConfigForTarget(info, opts(c));
    const config = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(config)).toContain(rootKeyForFormat(c.format));
    expect(Object.keys(config)).not.toContain(wrongRootKeyForFormat(c.format));
    expect(validateConfigObject(c.format, config).errors).toEqual([]);

    // Strict-JSON files end with a newline; VS Code output does not, which keeps
    // --setup and --mcp-upsert byte-identical (#317).
    expect(text.endsWith('\n')).toBe(!isJsonc(c.format));
    const golden = readGolden(path.join(FIXTURES, 'golden', `${c.id}.json`), normalizeGenerated(text, c.format));
    expect(normalizeGenerated(text, c.format)).toBe(golden);
  });
});

describe('#704 edits preserve other servers and unknown keys', () => {
  it.each([['jsonc', 'vscode'], ['json', 'copilot-cli']] as const)(
    '%s fixture: text upsert/remove match the goldens and touch only servers["index-server"]',
    (kind, format) => {
      const fixture = fs.readFileSync(fixtureFor(format), 'utf8');
      const ext = kind === 'jsonc' ? 'jsonc' : 'json';

      const upserted = upsertConfigText(format, fixture, SERVER, FIXED_ENTRY[kind]);
      expectOnlyServerChanged(fixture, upserted, format);
      expect(upserted).toBe(readGolden(path.join(FIXTURES, 'roundtrip', `${rootKeyForFormat(format)}.after-upsert.${ext}`), upserted));

      const removed = removeConfigText(format, upserted, SERVER);
      expectForeignUnchanged(fixture, removed, format);
      expect(removed).toBe(readGolden(path.join(FIXTURES, 'roundtrip', `${rootKeyForFormat(format)}.after-remove.${ext}`), removed));
    },
  );

  it.each(CASES.filter(isLegacyCase))('$id: upsertServer is refused and the legacy file is left byte-for-byte (#872)', c => {
    const info = resolveCase(c);
    const fixture = fs.readFileSync(fixtureFor(c.format), 'utf8');
    fs.mkdirSync(path.dirname(info.path), { recursive: true });
    fs.writeFileSync(info.path, fixture);
    const listed = listServers(opts(c)).servers;
    expect(() => upsertServer(opts(c))).toThrow(LEGACY_REFUSAL);
    expect(fs.readFileSync(info.path, 'utf8')).toBe(fixture);
    expect(listServers(opts(c)).servers).toEqual(listed);
  });

  it.each(CASES.filter(c => !isLegacyCase(c)))('$id: upsertServer then removeServer leave every foreign byte in place', c => {
    const info = resolveCase(c);
    const fixture = fs.readFileSync(fixtureFor(c.format), 'utf8');
    fs.mkdirSync(path.dirname(info.path), { recursive: true });
    fs.writeFileSync(info.path, fixture);

    upsertServer(opts(c));
    const upserted = fs.readFileSync(info.path, 'utf8');
    expectOnlyServerChanged(fixture, upserted, c.format);
    expectForeignUnchanged(fixture, upserted, c.format);
    expect(upserted).not.toBe(fixture);

    // A strict-JSON target stays strict JSON after the edit.
    if (!isJsonc(c.format)) expect(() => JSON.parse(upserted)).not.toThrow();

    removeServer(opts(c, { name: SERVER }));
    const removed = fs.readFileSync(info.path, 'utf8');
    expectForeignUnchanged(fixture, removed, c.format);
    expect(listServers(opts(c)).servers).toEqual(['foreign-local', 'foreign-http']);
  });

  it('adding a new server and removing it again restores the original bytes', () => {
    for (const format of ['vscode', 'copilot-cli'] as const) {
      const fixture = fs.readFileSync(fixtureFor(format), 'utf8');
      const added = upsertConfigText(format, fixture, 'added-by-test', FIXED_ENTRY[isJsonc(format) ? 'jsonc' : 'json']);
      expect(added).not.toBe(fixture);
      expect(removeConfigText(format, added, 'added-by-test')).toBe(fixture);
    }
  });
});

describe('#704 validation rejects the wrong top-level key per target', () => {
  it.each(CASES)('$id: a file keyed by the other client is refused and left untouched', c => {
    const info = resolveCase(c);
    const wrongKey = wrongRootKeyForFormat(c.format);
    const wrongText = `${JSON.stringify({ [wrongKey]: { other: { command: 'x', args: ['y'] } } }, null, 2)}\n`;
    fs.mkdirSync(path.dirname(info.path), { recursive: true });
    fs.writeFileSync(info.path, wrongText);

    const validation = validateFile(opts(c));
    expect(validation.ok).toBe(false);
    expect(validation.validation?.errors).toContain(`top-level key "${wrongKey}" is not read by the ${c.format} client; use "${rootKeyForFormat(c.format)}"`);

    expect(() => upsertServer(opts(c))).toThrow(isLegacyCase(c) ? LEGACY_REFUSAL : `top-level key "${wrongKey}"`);
    expect(fs.readFileSync(info.path, 'utf8')).toBe(wrongText);
  });

});

// Upstream Copilot CLI also reads a BARE project file: each top-level key is a
// server name, with no `mcpServers` wrapper. #754 (Morpheus ruling, option (b),
// measured on CLI 1.0.89-4 and 1.0.105): index-server edits a bare WORKSPACE file
// in its own form, touching only the target key; a bare user file is invalid; a
// mixed file is refused. docs/mcp_configuration.md promises exactly this.
describe('#754 bare-format Copilot CLI workspace files are edited in their own form', () => {
  const BARE = path.join(FIXTURES, 'bare', 'bare.mcp.json');
  const SIBLINGS = path.join(FIXTURES, 'bare', 'bare.siblings.mcp.json');
  const COPILOT = CASES.filter(c => c.format === 'copilot-cli');
  const WORKSPACE = COPILOT.filter(c => c.target !== 'copilot-cli');
  const USER = COPILOT.find(c => c.target === 'copilot-cli')!;
  const INVALID_SIBLINGS = ['x-note', 'meta'];
  const SRV = { type: 'local', command: 'npx', args: ['x'] };

  function writeText(c: TargetCase, text: string): string {
    const info = resolveCase(c);
    fs.mkdirSync(path.dirname(info.path), { recursive: true });
    fs.writeFileSync(info.path, text);
    return info.path;
  }

  const topSpan = (text: string, key: string) => {
    const node = findNodeAtLocation(parseTree(text)!, [key]);
    return node ? text.slice(node.offset, node.offset + node.length) : undefined;
  };

  /**
   * `after` is `before` with ONE new top-level property, `name`, appended after
   * the last sibling: every byte before and after the insertion is the
   * original, and the inserted text holds nothing else.
   */
  function expectOnlyKeyAppended(before: string, after: string, name: string): void {
    const root = parseTree(before)!;
    const last = root.children![root.children!.length - 1];
    const at = last.offset + last.length;
    const tail = before.slice(at);
    expect(after.slice(0, at), 'bytes before the insertion').toBe(before.slice(0, at));
    expect(after.endsWith(tail), 'bytes after the insertion').toBe(true);
    const inserted = after.slice(at, after.length - tail.length);
    expect(inserted.startsWith(',')).toBe(true);
    expect(Object.keys(JSON.parse(`{${inserted.slice(1)}}`) as object)).toEqual([name]);
  }

  /** Still bare: no wrapper introduced, and read back as bare. */
  function expectStillBare(text: string): void {
    const config = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(config), 'no mcpServers wrapper introduced').not.toContain('mcpServers');
    expect(isBareFormat('copilot-cli', config), 'file must still be bare').toBe(true);
  }

  function expectInvalidSiblingsUnchanged(original: string, edited: string): void {
    for (const key of INVALID_SIBLINGS) expect(topSpan(edited, key), `invalid sibling "${key}"`).toBe(topSpan(original, key));
  }

  /** Machine-specific parts out of the generated entry; every other byte stays as written. */
  function normalizeBare(text: string): string {
    const env = findNodeAtLocation(parseTree(text)!, [SERVER, 'env']);
    const out = env ? `${text.slice(0, env.offset)}"<ENV>"${text.slice(env.offset + env.length)}` : text;
    return out.split(toForwardSlashes(dirs.root)).join('<ROOT>').split(toForwardSlashes(process.execPath)).join('<NODE>');
  }

  it('text level: upsert appends only the top-level key, keeps the file bare, and remove restores the bytes', () => {
    const fixture = fs.readFileSync(SIBLINGS, 'utf8');
    const upserted = upsertConfigText('copilot-cli', fixture, SERVER, FIXED_ENTRY.json);
    expectStillBare(upserted);
    expectOnlyKeyAppended(fixture, upserted, SERVER);
    expectInvalidSiblingsUnchanged(fixture, upserted);
    expect(upserted).toBe(readGolden(path.join(FIXTURES, 'bare', 'bare.siblings.after-upsert.json'), upserted));

    // In-place replacement touches only that value.
    const replaced = upsertConfigText('copilot-cli', upserted, SERVER, { command: 'node', args: ['other.js'] });
    const span = (t: string) => findNodeAtLocation(parseTree(t)!, [SERVER])!;
    expect(replaced.slice(0, span(replaced).offset)).toBe(upserted.slice(0, span(upserted).offset));
    expect(replaced.slice(span(replaced).offset + span(replaced).length)).toBe(upserted.slice(span(upserted).offset + span(upserted).length));
    expectStillBare(replaced);

    expect(removeConfigText('copilot-cli', upserted, SERVER)).toBe(fixture);

    // The first key: only its own line goes; the next line keeps its indentation.
    const firstLine = '    "playwright": {"type": "local", "command": "npx", "args": ["@playwright/mcp@latest"], "tools": ["*"]},\n';
    expect(fixture).toContain(firstLine);
    expect(removeConfigText('copilot-cli', fixture, 'playwright')).toBe(fixture.replace(firstLine, ''));

    const removed = removeConfigText('copilot-cli', fixture, 'remote-docs');
    expectStillBare(removed);
    expectInvalidSiblingsUnchanged(fixture, removed);
    expect(removed).toBe(readGolden(path.join(FIXTURES, 'bare', 'bare.siblings.after-remove.json'), removed));
  });

  it.each(WORKSPACE)('$id: upsertServer matches the golden, keeps the file bare and the invalid siblings byte-for-byte', c => {
    const fixture = fs.readFileSync(SIBLINGS, 'utf8');
    const file = writeText(c, fixture);

    expect(upsertServer(opts(c))).toMatchObject({ ok: true, action: 'upsert' });
    const upserted = fs.readFileSync(file, 'utf8');
    expectStillBare(upserted);
    expectOnlyKeyAppended(fixture, upserted, SERVER);
    expectInvalidSiblingsUnchanged(fixture, upserted);
    expect(normalizeBare(upserted)).toBe(readGolden(path.join(FIXTURES, 'bare', `${c.id}.after-upsert.json`), normalizeBare(upserted)));
    expect(listServers(opts(c))).toMatchObject({ bareFormat: true, servers: ['playwright', 'remote-docs', SERVER] });

    // Upsert again: the entry is replaced in place, nothing else moves.
    upsertServer(opts(c));
    expect(fs.readFileSync(file, 'utf8')).toBe(upserted);

    removeServer(opts(c, { name: SERVER }));
    expect(fs.readFileSync(file, 'utf8'), 'remove restores the original bytes').toBe(fixture);
  });

  it.each(WORKSPACE)('$id: removeServer of a foreign bare server matches the golden and keeps the file bare', c => {
    const fixture = fs.readFileSync(SIBLINGS, 'utf8');
    const file = writeText(c, fixture);
    expect(removeServer(opts(c, { name: 'remote-docs' }))).toMatchObject({ ok: true, action: 'remove' });
    const removed = fs.readFileSync(file, 'utf8');
    expectStillBare(removed);
    expectInvalidSiblingsUnchanged(fixture, removed);
    expect(removed).toBe(readGolden(path.join(FIXTURES, 'bare', `${c.id}.after-remove.json`), removed));
  });

  it.each(WORKSPACE)('$id: --dry-run on a bare file reports the edit and writes nothing', c => {
    const fixture = fs.readFileSync(SIBLINGS, 'utf8');
    const file = writeText(c, fixture);
    expect(upsertServer(opts(c, { dryRun: true }))).toMatchObject({ ok: true, dryRun: true });
    expect(removeServer(opts(c, { name: 'playwright', dryRun: true }))).toMatchObject({ ok: true, dryRun: true });
    expect(fs.readFileSync(file, 'utf8')).toBe(fixture);
  });

  it.each(WORKSPACE)('$id: the invalid siblings and a server named "mcpServers" are never written', c => {
    const fixture = fs.readFileSync(SIBLINGS, 'utf8');
    const file = writeText(c, fixture);
    expect(() => upsertServer(opts(c, { name: 'x-note' }))).toThrow('top-level key "x-note" is not a server entry (invalid entry, skipped by the Copilot CLI)');
    expect(() => removeServer(opts(c, { name: 'meta' }))).toThrow('top-level key "meta" is not a server entry');
    expect(() => upsertServer(opts(c, { name: 'mcpServers' }))).toThrow('cannot hold a server named "mcpServers"');
    expect(fs.readFileSync(file, 'utf8')).toBe(fixture);
  });

  it.each(WORKSPACE)('$id: list, get and validate treat bare entries as first-class and warn per non-server key', c => {
    writeText(c, fs.readFileSync(SIBLINGS, 'utf8'));
    const warnings = ['"x-note": invalid entry, skipped by the Copilot CLI', '"meta": invalid entry, skipped by the Copilot CLI'];
    const list = listServers(opts(c));
    expect(list).toMatchObject({ bareFormat: true, servers: ['playwright', 'remote-docs'], warnings });
    expect(list.note).toBe('bare format (server entries at the top level, no "mcpServers" wrapper); edits keep it bare');
    const validation = validateFile(opts(c));
    expect(validation).toMatchObject({ ok: true, bareFormat: true, warnings });
    expect(validation.validation?.errors).toEqual([]);
    expect(getServer(opts(c, { name: 'remote-docs' }))).toMatchObject({ bareFormat: true, server: { type: 'http', url: 'https://example.com/mcp' } });
    // A non-server key is not a server.
    expect(getServer(opts(c, { name: 'x-note' })).server).toBeNull();
  });

  it.each(WORKSPACE)('$id: removing the last server leaves the invalid keys, and validation still passes', c => {
    const text = '{\n  "only": {"command": "npx", "args": ["x"]},\n  "x-note": "kept"\n}\n';
    const file = writeText(c, text);
    const result = removeServer(opts(c, { name: 'only' }));
    expect(fs.readFileSync(file, 'utf8')).toBe('{\n  "x-note": "kept"\n}\n');
    expect(result.warnings).toEqual(['no servers left; the Copilot CLI reports this file as malformed (mcpServers: Required) until a server is added or the file is removed by hand']);
  });

  it.each(WORKSPACE)('$id: round trip: a bare file holding only index-server, remove, then upsert ends wrapped and valid', c => {
    const text = `${JSON.stringify({ [SERVER]: { command: 'npx', args: ['x'] } }, null, 2)}\n`;
    const file = writeText(c, text);
    const removed = removeServer(opts(c, { name: SERVER }));
    expect(fs.readFileSync(file, 'utf8')).toBe('{\n}\n');
    expect(removed.warnings).toEqual(['no servers left; the Copilot CLI loads nothing from this file']);
    expect(validateFile(opts(c))).toMatchObject({ ok: true });
    expect(listServers(opts(c)).servers).toEqual([]);
    upsertServer(opts(c));
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(Object.keys(config)).toEqual(['mcpServers']);
    expect(Object.keys(config.mcpServers)).toEqual([SERVER]);
    expect(validateFile(opts(c))).toMatchObject({ ok: true });
  });

  it.each(COPILOT)('$id: an upsert into {} writes the mcpServers wrapper', c => {
    const file = writeText(c, '{}\n');
    expect(upsertServer(opts(c))).toMatchObject({ ok: true, action: 'upsert' });
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(Object.keys(config)).toEqual(['mcpServers']);
    expect(Object.keys(config.mcpServers)).toEqual([SERVER]);
    expect(validateFile(opts(c)).ok).toBe(true);
  });

  it.each(COPILOT)('$id: validate on {} follows the CLI: empty on a workspace file, invalid on the user file', c => {
    writeText(c, '{}\n');
    const validation = validateFile(opts(c));
    expect(listServers(opts(c)).servers).toEqual([]);
    // CLI 1.0.105: an empty workspace file loads nothing with no warning; an
    // empty user file fails `copilot mcp list` with "mcpServers: Required".
    if (c.target === 'copilot-cli') {
      expect(validation.ok).toBe(false);
      expect(validation.validation?.errors).toEqual([EMPTY_USER_FILE_ERROR]);
    } else {
      expect(validation.ok).toBe(true);
      expect(validation.validation?.errors).toEqual([]);
    }
  });

  it.each(WORKSPACE)('$id: a VS Code servers wrapper beside a bare server is bare, as the CLI reads it (V2)', c => {
    const text = '{\n  "servers": { "v-one": { "type": "local", "command": "npx", "args": ["x"] } },\n  "b-one": {"command": "npx", "args": ["y"]}\n}\n';
    const file = writeText(c, text);
    const hint = '"servers": invalid entry, skipped by the Copilot CLI (this looks like a VS Code "servers" wrapper; Copilot CLI reads servers at the top level or under "mcpServers")';
    expect(listServers(opts(c))).toMatchObject({ bareFormat: true, servers: ['b-one'], warnings: [hint] });
    expect(validateFile(opts(c))).toMatchObject({ ok: true, bareFormat: true, warnings: [hint] });
    expect(() => upsertServer(opts(c, { name: 'servers' }))).toThrow('top-level key "servers" is not a server entry');
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    upsertServer(opts(c));
    const upserted = fs.readFileSync(file, 'utf8');
    expectStillBare(upserted);
    expectOnlyKeyAppended(text, upserted, SERVER);
    expect(topSpan(upserted, 'servers')).toBe(topSpan(text, 'servers'));
  });

  it('a bare USER file is invalid, not editable-bare: validate fails, and upsert/remove refuse', () => {
    const text = fs.readFileSync(BARE, 'utf8');
    const file = writeText(USER, text);
    const validation = validateFile(opts(USER));
    expect(validation.ok).toBe(false);
    expect(validation.bareFormat).toBeUndefined();
    expect(validation.validation?.errors).toEqual([BARE_USER_FILE_ERROR]);
    expect(BARE_USER_FILE_ERROR).toContain('the user file must use "mcpServers"');
    const list = listServers(opts(USER));
    expect(list.bareFormat).toBeUndefined();
    expect(list.servers).toEqual([]);
    expect(list.note).toBe(`invalid: ${BARE_USER_FILE_ERROR}`);
    expect(() => upsertServer(opts(USER))).toThrow('the user file must use "mcpServers"');
    expect(() => removeServer(opts(USER, { name: 'playwright' }))).toThrow('the user file must use "mcpServers"');
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });

  it.each(COPILOT)('$id: a mixed file (mcpServers plus top-level servers) is refused, and validate says the CLI ignores them', c => {
    const text = `${JSON.stringify({ mcpServers: { wrapped: SRV }, 'm-bare': SRV }, null, 2)}\n`;
    const file = writeText(c, text);
    const message = 'top-level server "m-bare" sits beside "mcpServers": Copilot CLI loads only "mcpServers" and silently ignores it';
    const validation = validateFile(opts(c));
    expect(validation.ok).toBe(false);
    expect(validation.validation?.errors.some(e => e.startsWith(message))).toBe(true);
    const list = listServers(opts(c));
    expect(list.servers).toEqual(['wrapped']);
    expect(list.warnings?.[0]).toContain(message);
    expect(() => upsertServer(opts(c))).toThrow(message);
    expect(() => removeServer(opts(c, { name: 'wrapped' }))).toThrow(message);
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });

  it('is not bare: an empty object, any mcpServers key, a servers wrapper alone, a non-Copilot format, or no server-shaped value', () => {
    expect(isBareFormat('copilot-cli', {})).toBe(false);
    expect(isBareFormat('copilot-cli', { mcpServers: {} })).toBe(false);
    expect(isBareFormat('copilot-cli', { servers: { a: { command: 'x' } } })).toBe(false);
    expect(isBareFormat('claude', { a: { command: 'x' } })).toBe(false);
    expect(isBareFormat('copilot-cli', { a: 'x', b: 1, c: [] })).toBe(false);
    expect(isBareFormat('copilot-cli', { a: { url: 'https://example.com' } })).toBe(true);
    // Any `mcpServers` key makes the CLI read the file as wrapped, even a
    // server-shaped one: CLI 1.0.105 loaded nothing from this file (#754 N1).
    expect(isBareFormat('copilot-cli', { mcpServers: SRV, other: SRV })).toBe(false);
    // A server-shaped `servers` value is a bare server the CLI loads (#754 N2).
    expect(isBareFormat('copilot-cli', { servers: { type: 'http', url: 'https://example.com/mcp' } })).toBe(true);
    // A servers wrapper beside a bare server: the CLI skips `servers` and loads
    // the server (#754 V2, Morpheus ruling 1 on #854).
    expect(isBareFormat('copilot-cli', { servers: { a: SRV }, b: SRV })).toBe(true);
    // `{}` is not bare. It has no form to preserve, so an upsert writes the
    // wrapper (Morpheus ruling 3 on #854; it used to be refused).
    const c = WORKSPACE[0];
    const file = writeText(c, '{}\n');
    expect(upsertServer(opts(c))).toMatchObject({ ok: true });
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')) as object)).toEqual(['mcpServers']);
    expect(validateFile(opts(c)).bareFormat).toBeUndefined();
  });

  it('a server-shaped mcpServers value is read as a wrapper, as the CLI does, so the file is refused', () => {
    const c = WORKSPACE[0];
    const text = `${JSON.stringify({ mcpServers: SRV, other: SRV }, null, 2)}\n`;
    const file = writeText(c, text);
    expect(validateFile(opts(c))).toMatchObject({ ok: false });
    expect(validateFile(opts(c)).bareFormat).toBeUndefined();
    expect(() => upsertServer(opts(c))).toThrow('MCP config validation failed during read');
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });

  it('validate checks each bare server entry in full; non-server keys are warnings, not errors', () => {
    const result = validateConfigObject('copilot-cli', {
      good: { type: 'http', url: 'https://example.com/mcp' },
      badArgs: { command: 'npx', args: 'not-an-array' },
      badCommand: { command: 5, args: ['x'], type: 'local' },
      badEnv: { command: 'npx', args: ['x'], env: { INDEX_SERVER_NOT_A_FLAG: '1' } },
      note: 'scalar keys are not server entries',
      meta: { owner: 'me' },
    }, 'copilot-cli-workspace');
    expect(result.bareFormat).toBe(true);
    expect(result.ok).toBe(false);
    // Paths name the bare entry, not the internal `mcpServers` wrapper.
    expect(result.errors.some(e => e.startsWith('/badArgs'))).toBe(true);
    expect(result.errors.some(e => e.startsWith('/badCommand'))).toBe(true);
    expect(result.errors).toContain('env contains unsupported INDEX_SERVER key: INDEX_SERVER_NOT_A_FLAG');
    expect(result.errors.filter(e => /^\/(good|note|meta)\b/.test(e) || e.includes('mcpServers'))).toEqual([]);
    expect(result.warnings).toEqual(['"note": invalid entry, skipped by the Copilot CLI', '"meta": invalid entry, skipped by the Copilot CLI']);
  });

  it.each(WORKSPACE)('$id: get returns null for an inherited property name, bare or wrapped', c => {
    writeText(c, fs.readFileSync(BARE, 'utf8'));
    expect(getServer(opts(c, { name: 'constructor' })).server).toBeNull();
    writeText(c, `${JSON.stringify({ mcpServers: { a: { command: 'npx', args: ['x'] } } })}\n`);
    expect(getServer(opts(c, { name: 'constructor' })).server).toBeNull();
    expect(getServer(opts(c, { name: 'a' })).server).toEqual({ command: 'npx', args: ['x'] });
  });
});

describe('#704 strict-JSON targets stay strict', () => {
  it.each(CASES.filter(c => !isJsonc(c.format)))('$id: strict JSON rejects a commented file instead of rewriting it', c => {
    const info = resolveCase(c);
    const commented = '// not valid for this client\n{ "mcpServers": {} }\n';
    fs.mkdirSync(path.dirname(info.path), { recursive: true });
    fs.writeFileSync(info.path, commented);
    expect(() => upsertServer(opts(c))).toThrow();
    expect(fs.readFileSync(info.path, 'utf8')).toBe(commented);
  });
});

describe('#704 Copilot CLI disabled state is a separate, read-only resource', () => {
  it('lists disabledMcpServers from settings.json and never writes it', () => {
    const copilotHome = path.join(dirs.home, '.copilot');
    const userSettings = path.join(copilotHome, 'settings.json');
    const repoSettings = path.join(dirs.root, '.github', 'copilot', 'settings.json');
    fs.mkdirSync(path.dirname(userSettings), { recursive: true });
    fs.mkdirSync(path.dirname(repoSettings), { recursive: true });
    // The CLI reads the repository settings at the git root only (#755).
    fs.mkdirSync(path.join(dirs.root, '.git'));
    fs.writeFileSync(userSettings, '{\n  // JSONC is allowed here\n  "disabledMcpServers": ["foreign-local"],\n  "model": "x"\n}\n');
    fs.writeFileSync(repoSettings, '{ "disabledMcpServers": ["foreign-http", "foreign-local"] }\n');
    const userBefore = fs.readFileSync(userSettings, 'utf8');
    const repoBefore = fs.readFileSync(repoSettings, 'utf8');

    const user = CASES.find(c => c.id === 'copilot-cli')!;
    const workspace = CASES.find(c => c.id === 'copilot-cli-workspace')!;
    for (const c of [user, workspace]) {
      const info = resolveCase(c);
      fs.mkdirSync(path.dirname(info.path), { recursive: true });
      fs.writeFileSync(info.path, fs.readFileSync(fixtureFor(c.format), 'utf8'));
    }

    const userList = listServers(opts(user));
    expect(userList.servers).toEqual(['foreign-local', 'index-server', 'foreign-http']);
    expect(userList.disabled).toEqual(['foreign-local']);
    const workspaceList = listServers(opts(workspace));
    expect(workspaceList.disabled).toEqual(['foreign-local', 'foreign-http']);
    // Disabled servers are still defined: not removed from the definition list.
    expect(workspaceList.servers).toContain('foreign-http');
    // Non-Copilot targets carry no disabled state.
    expect(listServers(opts(CASES[0])).disabled).toBeUndefined();

    upsertServer(opts(user));
    removeServer(opts(user, { name: SERVER }));
    upsertServer(opts(workspace));
    expect(fs.readFileSync(userSettings, 'utf8')).toBe(userBefore);
    expect(fs.readFileSync(repoSettings, 'utf8')).toBe(repoBefore);
  });
});
