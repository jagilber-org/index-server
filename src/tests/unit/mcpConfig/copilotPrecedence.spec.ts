/**
 * #755: `.github/copilot/settings.local.json` and the cross-layer precedence
 * report for Copilot CLI MCP servers. Every row follows what Copilot CLI 1.0.105
 * itself did (`copilot mcp list --json` in a trusted sandbox with a throwaway
 * COPILOT_HOME); the probe id (P1, S2, W1, ...) is the case in the PR body.
 * Where the CLI and its docs disagree, the row follows the CLI.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { formatCopilotPrecedence, listCopilotDisabledServers, listCopilotPrecedence, listServers, SHADOWED_GITHUB_REASON, SHADOWED_TARGET_WARNING, upsertServer, validateFile } from '../../../services/mcpConfig';
import { BARE_USER_FILE_ERROR } from '../../../services/mcpConfig/formats';

let base: string;
let root: string;
let home: string;
let copilotHome: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-755-'));
  root = path.join(base, 'repo');
  home = path.join(base, 'home');
  copilotHome = path.join(home, '.copilot');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(copilotHome, { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function write(file: string, content: unknown): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  return file;
}

/** A wrapped Copilot CLI file defining each name; the tag says which file won. */
function wrapped(tag: string, ...names: string[]): unknown {
  return { mcpServers: Object.fromEntries(names.map(name => [name, { command: 'node', args: [`${tag}.js`] }])) };
}

const userFile = () => path.join(copilotHome, 'mcp-config.json');
const dotMcp = (dir: string) => path.join(dir, '.mcp.json');
const githubMcp = (dir: string) => path.join(dir, '.github', 'mcp.json');
const repoSettings = (dir: string, name = 'settings.json') => path.join(dir, '.github', 'copilot', name);

function precedence(cwd: string) {
  return listCopilotPrecedence({ cwd, home, copilotHome });
}

/**
 * The no-git-root rows walk up from os.tmpdir() to the drive root, as the CLI
 * would. A stray `.git` above TEMP would make them read a real repository, so
 * they fail loudly on such a machine instead of passing for the wrong reason.
 */
function assertNoGitAbove(dir: string): void {
  const found: string[] = [];
  for (let at = path.dirname(dir); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) found.push(at);
    if (path.dirname(at) === at) break;
  }
  expect(found, 'a .git above os.tmpdir() would be read as the git root: remove it or set TMP elsewhere').toEqual([]);
}

function server(result: ReturnType<typeof precedence>, name: string) {
  const found = result.servers.find(entry => entry.name === name);
  if (!found) throw new Error(`server ${name} not reported: ${JSON.stringify(result.servers.map(entry => entry.name))}`);
  return found;
}

describe('#755 settings.local.json disabledMcpServers', () => {
  it('a server disabled only in settings.local.json is reported disabled (P1)', () => {
    write(userFile(), wrapped('user', 'a', 'b'));
    const local = write(repoSettings(root, 'settings.local.json'), { disabledMcpServers: ['a'] });

    const result = listCopilotDisabledServers({ copilotHome, root });
    expect(result.disabled).toEqual(['a']);
    expect(result.sources.map(source => source.path)).toContain(local);
    expect(listServers({ target: 'copilot-cli-workspace', root, home, copilotHome }).disabled).toEqual(['a']);
    expect(server(precedence(root), 'a').disabled).toBe(true);
    expect(server(precedence(root), 'b').disabled).toBe(false);
  });

  it('merges as a union: settings.local.json adds names and cannot re-enable one (S1, S2, S3)', () => {
    write(path.join(copilotHome, 'settings.json'), { disabledMcpServers: ['a'] });
    write(repoSettings(root), { disabledMcpServers: ['c'] });
    write(repoSettings(root, 'settings.local.json'), { disabledMcpServers: [] });
    expect(listCopilotDisabledServers({ copilotHome, root }).disabled).toEqual(['a', 'c']);

    write(repoSettings(root, 'settings.local.json'), { disabledMcpServers: ['b'] });
    expect(listCopilotDisabledServers({ copilotHome, root }).disabled).toEqual(['a', 'c', 'b']);
  });

  it.each([
    ['a comment (S4)', '{\n  // comment\n  "disabledMcpServers": ["b"]\n}\n'],
    ['a trailing comma (S4c)', '{"disabledMcpServers": ["b"],}\n'],
    ['a non-array value (S4d)', '{"disabledMcpServers": "b"}\n'],
  ])('a settings.local.json with %s is skipped with a warning, as the CLI skips it', (_label, text) => {
    write(repoSettings(root), { disabledMcpServers: ['a'] });
    const local = write(repoSettings(root, 'settings.local.json'), text);

    const result = listCopilotDisabledServers({ copilotHome, root });
    expect(result.disabled).toEqual(['a']);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(local);
    expect(result.warnings[0]).toContain('Copilot CLI skips this file');
    const list = listServers({ target: 'copilot-cli-workspace', root, home, copilotHome });
    expect(list.disabled).toEqual(['a']);
    expect(list.warnings).toEqual(result.warnings);
  });

  it.each([
    ['a comment (S4a)', '{\n  // comment\n  "disabledMcpServers": ["a"]\n}\n'],
    ['a non-array value (R1-1)', '{"disabledMcpServers": "a", "model": "x"}\n'],
    ['a non-string item (R1-5)', '{"disabledMcpServers": ["a", 1]}\n'],
  ])('the repository settings.json with %s disables nothing and warns, never throws (ruling R1)', (_label, text) => {
    const file = write(repoSettings(root), text);
    write(repoSettings(root, 'settings.local.json'), { disabledMcpServers: ['b'] });

    const result = listCopilotDisabledServers({ copilotHome, root });
    expect(result.disabled).toEqual(['b']);
    expect(result.warnings).toEqual([expect.stringContaining(`"${file}": Copilot CLI skips this file (`)]);
    expect(result.warnings[0]).toContain('its disabledMcpServers are not applied');
    expect(listServers({ target: 'copilot-cli-workspace', root, home, copilotHome }).disabled).toEqual(['b']);
  });

  it('the user settings.json stays lenient, and a malformed one applies nothing without throwing (R1-2/3/4/6)', () => {
    const user = path.join(copilotHome, 'settings.json');
    write(user, '{\n  // comment\n  "disabledMcpServers": ["a"],\n}\n');
    expect(listCopilotDisabledServers({ copilotHome, root })).toMatchObject({ disabled: ['a'], warnings: [] });

    for (const text of ['{"disabledMcpServers": "a"}', '{"disabledMcpServers": ["a", 1]}', '{ not json']) {
      write(user, text);
      const result = listCopilotDisabledServers({ copilotHome, root });
      expect(result.disabled, text).toEqual([]);
      expect(result.warnings, text).toEqual([expect.stringContaining(`"${user}": Copilot CLI does not apply this file's disabledMcpServers (`)]);
      expect(() => listServers({ target: 'copilot-cli', home, copilotHome }), text).not.toThrow();
    }
  });

  it('reads settings.local.json only in the repository, not in COPILOT_HOME (S7)', () => {
    write(path.join(copilotHome, 'settings.local.json'), { disabledMcpServers: ['b'] });
    expect(listCopilotDisabledServers({ copilotHome, root }).disabled).toEqual([]);
  });

  it.each([
    ['an array', '["a"]\n'],
    ['a string', '"a"\n'],
    ['a number', '42\n'],
  ])('a repository settings file whose top level is %s is skipped with "expected an object" (#862 advisory 4)', (_label, text) => {
    write(userFile(), wrapped('user', 'a', 'b'));
    const repo = write(repoSettings(root), text);
    const local = write(repoSettings(root, 'settings.local.json'), text);

    const result = listCopilotDisabledServers({ copilotHome, root });
    expect(result.disabled).toEqual([]);
    expect(result.warnings).toEqual([
      `"${repo}": Copilot CLI skips this file (Invalid JSON: expected an object); its disabledMcpServers are not applied`,
      `"${local}": Copilot CLI skips this file (Invalid JSON: expected an object); its disabledMcpServers are not applied`,
    ]);
    expect(listServers({ target: 'copilot-cli-workspace', root, home, copilotHome }).warnings).toEqual(result.warnings);
  });

  it('a parse error names the position, never the file bytes: a planted secret stays out of every warning and reason (#862 advisory 3, follow-up 2)', () => {
    const sentinel = 'LEAK755SENTINEL';
    const planted = `{"note":${sentinel}}\n`;
    for (const file of [repoSettings(root), repoSettings(root, 'settings.local.json'), path.join(copilotHome, 'settings.json'), dotMcp(root), userFile()]) {
      write(file, planted);
    }

    const settings = listCopilotDisabledServers({ copilotHome, root });
    expect(settings.warnings).toHaveLength(3);
    // Strict repository files report an offset; the lenient user settings.json (JSONC) a line and column (#872).
    for (const warning of settings.warnings) expect(warning).toMatch(/at offset \d+|at line \d+, column \d+/);
    const report = precedence(root);
    expect(report.layers.map(layer => layer.reason)).toEqual([expect.stringMatching(/^malformed: Invalid JSON: \w+ at offset \d+$/), expect.stringMatching(/^malformed: Invalid JSON: \w+ at offset \d+$/)]);
    expect(JSON.stringify(report)).not.toContain('LEAK');
    expect(formatCopilotPrecedence(report).join('\n')).not.toContain('LEAK');
    let listError = '';
    try {
      listServers({ target: 'copilot-cli-workspace', root, home, copilotHome });
    } catch (error) {
      listError = (error as Error).message;
    }
    expect(listError).toMatch(/^Invalid JSON: \w+ at offset \d+$/);
  });
});

describe('#755 Copilot CLI precedence report (--mcp-precedence)', () => {
  it('the same name in the user and a workspace file reports both, and the workspace wins (W1, W9)', () => {
    write(userFile(), wrapped('user', 'a', 'b'));
    write(dotMcp(root), wrapped('ws', 'a'));

    const result = precedence(root);
    expect(result.gitRoot).toBe(root);
    expect(server(result, 'a')).toEqual({
      name: 'a',
      winner: dotMcp(root),
      definedIn: [
        { path: dotMcp(root), target: 'copilot-cli-workspace', loaded: true },
        { path: userFile(), target: 'copilot-cli', loaded: true },
      ],
      disabled: false,
    });
    expect(server(result, 'b').winner).toBe(userFile());

    fs.rmSync(dotMcp(root));
    write(githubMcp(root), wrapped('gh', 'a'));
    expect(server(precedence(root), 'a').winner).toBe(githubMcp(root));
  });

  it('.mcp.json and .github/mcp.json in one directory: the CLI loads .mcp.json only (W2, W2b, W2c)', () => {
    write(dotMcp(root), wrapped('dot', 'a', 'c'));
    write(githubMcp(root), wrapped('gh', 'a', 'd'));

    const result = precedence(root);
    expect(server(result, 'a').winner).toBe(dotMcp(root));
    expect(server(result, 'a').definedIn).toEqual([
      { path: dotMcp(root), target: 'copilot-cli-workspace', loaded: true },
      { path: githubMcp(root), target: 'copilot-cli-github', loaded: false },
    ]);
    // Not a per-name merge: a name only in .github/mcp.json does not load either.
    expect(server(result, 'd').winner).toBeNull();
    const shadowed = result.layers.find(layer => layer.path === githubMcp(root))!;
    expect(shadowed.loaded).toBe(false);
    expect(shadowed.reason).toBe(SHADOWED_GITHUB_REASON);

    // Bare files and an empty .mcp.json follow the same rule.
    write(dotMcp(root), { a: { command: 'node', args: ['dot.js'] } });
    write(githubMcp(root), { d: { command: 'node', args: ['gh.js'] } });
    expect(server(precedence(root), 'a').winner).toBe(dotMcp(root));
    expect(server(precedence(root), 'd').winner).toBeNull();
    write(dotMcp(root), {});
    expect(server(precedence(root), 'd').winner).toBeNull();
  });

  it('walks from a nested working directory up to the git root, closest file first (W3-W7)', () => {
    write(dotMcp(base), wrapped('above', 'a', 'f'));
    write(githubMcp(root), wrapped('rootgh', 'a', 'b'));
    const sub = path.join(root, 'sub');
    write(dotMcp(sub), wrapped('sub', 'a', 'c'));
    const deeper = path.join(sub, 'deeper');
    write(githubMcp(deeper), wrapped('deepgh', 'a', 'e'));
    const cwd = path.join(deeper, 'leaf');
    fs.mkdirSync(cwd, { recursive: true });

    const result = precedence(cwd);
    expect(result.gitRoot).toBe(root);
    expect(server(result, 'a').winner).toBe(githubMcp(deeper));
    expect(server(result, 'a').definedIn.map(entry => entry.path)).toEqual([githubMcp(deeper), dotMcp(sub), githubMcp(root)]);
    expect(server(result, 'b').winner).toBe(githubMcp(root));
    expect(server(result, 'c').winner).toBe(dotMcp(sub));
    expect(server(result, 'e').winner).toBe(githubMcp(deeper));
    // Above the git root is never read.
    expect(result.servers.map(entry => entry.name)).not.toContain('f');
    expect(result.layers.map(layer => layer.path)).toEqual([githubMcp(deeper), dotMcp(sub), githubMcp(root)]);
  });

  it('stops at the nearest .git, a worktree .git file included (W11)', () => {
    write(dotMcp(root), wrapped('root', 'a', 'k'));
    const sub = path.join(root, 'sub');
    write(path.join(sub, '.git'), 'gitdir: elsewhere\n');
    write(dotMcp(sub), wrapped('sub', 'a'));

    const result = precedence(sub);
    expect(result.gitRoot).toBe(sub);
    expect(result.servers.map(entry => entry.name)).toEqual(['a']);
  });

  it('reads repository settings at the git root only, not in subdirectories (S5, S6, S10)', () => {
    write(userFile(), wrapped('user', 'a', 'b', 'c'));
    write(repoSettings(root, 'settings.local.json'), { disabledMcpServers: ['a'] });
    const sub = path.join(root, 'sub');
    write(repoSettings(sub, 'settings.local.json'), { disabledMcpServers: ['b'] });
    write(repoSettings(sub), { disabledMcpServers: ['c'] });

    const result = precedence(sub);
    expect(result.disabled).toEqual(['a']);
    expect(result.servers.filter(entry => entry.disabled).map(entry => entry.name)).toEqual(['a']);
  });

  it('--mcp-list from a subdirectory reads both repository settings at the git root, as --mcp-precedence does (#862 advisory 1, follow-up 1)', () => {
    write(userFile(), wrapped('user', 'rootLocal', 'rootRepo', 'subLocal', 'subRepo'));
    write(repoSettings(root, 'settings.local.json'), { disabledMcpServers: ['rootLocal'] });
    write(repoSettings(root), { disabledMcpServers: ['rootRepo'] });
    const sub = path.join(root, 'sub');
    write(repoSettings(sub, 'settings.local.json'), { disabledMcpServers: ['subLocal'] });
    write(repoSettings(sub), { disabledMcpServers: ['subRepo'] });

    expect(precedence(sub).disabled).toEqual(['rootRepo', 'rootLocal']);
    for (const target of ['copilot-cli-workspace', 'copilot-cli-github'] as const) {
      expect(listServers({ target, root: sub, home, copilotHome }).disabled, target).toEqual(['rootRepo', 'rootLocal']);
    }
  });

  it('--mcp-list with no git root reads no repository settings (#862 advisory 1, S9)', () => {
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    assertNoGitAbove(root);
    write(repoSettings(root, 'settings.local.json'), { disabledMcpServers: ['a'] });
    write(repoSettings(root), { disabledMcpServers: ['b'] });

    expect(listServers({ target: 'copilot-cli-workspace', root, home, copilotHome }).disabled).toEqual([]);
    expect(precedence(root).disabled).toEqual([]);
  });

  it('a skipped settings file reaches the report as a warning, in JSON and in plain text (#862 advisory 2)', () => {
    write(userFile(), wrapped('user', 'a'));
    const local = write(repoSettings(root, 'settings.local.json'), '{\n  // comment\n  "disabledMcpServers": ["a"]\n}\n');

    const result = precedence(root);
    expect(result.disabled).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining(`"${local}": Copilot CLI skips this file (`)]);
    expect(formatCopilotPrecedence(result)).toContain(`Warning: ${result.warnings![0]}`);
  });

  it('refuses a working directory that does not exist or is a file (#862 advisory 5)', () => {
    const missing = path.join(root, 'typo');
    expect(() => precedence(missing)).toThrow(`--cwd must be an existing directory: ${missing}`);
    const file = write(path.join(root, 'file.txt'), 'x');
    expect(() => precedence(file)).toThrow(`--cwd must be an existing directory: ${file}`);
  });

  it('with no git root, reads the working directory only and no repository settings, and says so (W8, W10, S9)', () => {
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    assertNoGitAbove(root);
    write(dotMcp(root), wrapped('root', 'g'));
    const sub = path.join(root, 'sub');
    write(dotMcp(sub), wrapped('sub', 'a'));
    write(repoSettings(sub, 'settings.local.json'), { disabledMcpServers: ['a'] });

    const result = precedence(sub);
    expect(result.gitRoot).toBeNull();
    expect(result.servers.map(entry => entry.name)).toEqual(['a']);
    expect(result.disabled).toEqual([]);
    expect(result.note).toContain('no git root');
  });

  it('uses the #754 layout rules: a bare workspace file lists its servers, a bare user file loads nothing', () => {
    write(dotMcp(root), { a: { command: 'node' }, 'x-note': 'text' });
    write(userFile(), { b: { command: 'node' } });

    const result = precedence(root);
    const workspace = result.layers.find(layer => layer.path === dotMcp(root))!;
    expect(workspace).toMatchObject({ loaded: true, servers: ['a'], bareFormat: true });
    expect(workspace.warnings).toEqual(['"x-note": invalid entry, skipped by the Copilot CLI']);
    const user = result.layers.find(layer => layer.path === userFile())!;
    expect(user).toMatchObject({ loaded: false, servers: [] });
    expect(user.reason).toBe(BARE_USER_FILE_ERROR);
  });

  it('a malformed workspace file is reported, not thrown, and still takes the place of .github/mcp.json (W2d)', () => {
    write(dotMcp(root), '{ not json');
    write(githubMcp(root), wrapped('gh', 'd'));

    const result = precedence(root);
    expect(result.layers.find(layer => layer.path === dotMcp(root))).toMatchObject({ loaded: false, servers: [] });
    expect(server(result, 'd').winner).toBeNull();
  });

  it.each(['list', 'validate', 'upsert'] as const)('--target copilot-cli-github %s warns when a sibling .mcp.json shadows it (ruling R3)', op => {
    fs.mkdirSync(path.join(root, 'dist', 'server'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'server', 'index-server.js'), '');
    write(githubMcp(root), wrapped('gh', 'a'));
    const options = { target: 'copilot-cli-github' as const, root, home, copilotHome, profile: 'default' as const, dryRun: true };
    const run = () => (op === 'list' ? listServers(options) : op === 'validate' ? validateFile(options) : upsertServer(options));

    expect(run().warnings ?? []).not.toContain(SHADOWED_TARGET_WARNING);
    write(dotMcp(root), {});
    expect(run().warnings).toContain(SHADOWED_TARGET_WARNING);
  });

  it('is read-only: every file keeps its bytes', () => {
    const files = [
      write(userFile(), wrapped('user', 'a')),
      write(dotMcp(root), wrapped('ws', 'a')),
      write(githubMcp(root), wrapped('gh', 'b')),
      write(repoSettings(root, 'settings.local.json'), { disabledMcpServers: ['a'] }),
    ];
    const before = files.map(file => fs.readFileSync(file, 'utf8'));
    const entriesBefore = fs.readdirSync(root).sort();
    precedence(root);
    expect(files.map(file => fs.readFileSync(file, 'utf8'))).toEqual(before);
    expect(fs.readdirSync(root).sort()).toEqual(entriesBefore);
  });
});
