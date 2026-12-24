/**
 * 1.50.0 path defaults.
 *
 * D-S10: with INDEX_SERVER_DIR unset, a NEW install keeps its catalog under the
 * state root (one catalog per user, wherever the MCP client starts the server),
 * while an existing `<cwd>/instructions` that holds entries keeps being used, so
 * nobody's catalog moves.
 *
 * `~` expansion: MCP clients pass env values without a shell, so `~/x` reached
 * the server literally and became `<cwd>/~/x`. A leading `~`, `~/` (and `~\` on
 * Windows) now means the home directory, except where an existing literal
 * `<base>/~/...` already holds the data and the expanded path does not exist.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { defaultInstructionsDir, resetDefaultInstructionsDirCache } from '../../../config/pathResolution';
import { expandHome, drainPathWarnings } from '../../../config/configUtils';

let tmp: string;
let cwd: string;
let stateRoot: string;
let home: string;
const entry = (dir: string, id: string) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, title: id, body: 'b' }));
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-loc-'));
  cwd = path.join(tmp, 'project');
  stateRoot = path.join(tmp, 'state');
  home = path.join(tmp, 'home');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  resetDefaultInstructionsDirCache();
  drainPathWarnings();
});
afterEach(() => {
  resetDefaultInstructionsDirCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('default catalog location (INDEX_SERVER_DIR unset)', () => {
  it('a new install (no <cwd>/instructions) uses <STATE_ROOT>/instructions, not the project folder', () => {
    const d = defaultInstructionsDir(cwd, stateRoot);
    expect(d.dir).toBe(path.join(stateRoot, 'instructions'));
    expect(d.reason).toMatch(/lives under the state root/); // round 2: the reason no longer claims "new install"
    expect(fs.existsSync(path.join(cwd, 'instructions'))).toBe(false);
  });

  it('an empty <cwd>/instructions does not count as a catalog', () => {
    fs.mkdirSync(path.join(cwd, 'instructions'));
    expect(defaultInstructionsDir(cwd, stateRoot).dir).toBe(path.join(stateRoot, 'instructions'));
  });

  it('an existing <cwd>/instructions with entries (a 1.42.x catalog) keeps being used', () => {
    entry(path.join(cwd, 'instructions'), 'team-rule');
    const d = defaultInstructionsDir(cwd, stateRoot);
    expect(d.dir).toBe(path.join(cwd, 'instructions'));
    expect(d.reason).toMatch(/existing catalog/);
  });

  it('two projects without a catalog of their own share the one state-root catalog', () => {
    const other = path.join(tmp, 'other-project');
    fs.mkdirSync(other);
    expect(defaultInstructionsDir(other, stateRoot).dir).toBe(defaultInstructionsDir(cwd, stateRoot).dir);
  });

  it('is decided once per process: a later look does not move a running server', () => {
    const first = defaultInstructionsDir(cwd, stateRoot).dir;
    entry(path.join(cwd, 'instructions'), 'appeared-later');
    expect(defaultInstructionsDir(cwd, stateRoot).dir).toBe(first);
  });
});

describe('expandHome', () => {
  it('expands ~, ~/x and (on Windows) ~\\x against the home directory', () => {
    expect(expandHome('~', cwd, home)).toBe(home);
    expect(expandHome('~/.index-server/instructions', cwd, home)).toBe(path.join(home, '.index-server', 'instructions'));
    if (process.platform === 'win32') expect(expandHome('~\\cat', cwd, home)).toBe(path.join(home, 'cat'));
  });

  it('leaves ~user, a ~ in the middle, and plain paths alone', () => {
    expect(expandHome('~bob/x', cwd, home)).toBe('~bob/x');
    expect(expandHome('a/~/b', cwd, home)).toBe('a/~/b');
    expect(expandHome('rel/x', cwd, home)).toBe('rel/x');
  });

  it('keeps an existing literal <base>/~/... catalog when the expanded path does not exist, and says so', () => {
    const literal = path.join(cwd, '~', 'cat');
    entry(literal, 'kept');
    expect(expandHome('~/cat', cwd, home)).toBe('~/cat'); // resolved later against cwd, as before
    const w = drainPathWarnings();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/literal/);
    expect(w[0]).toContain(literal);
  });

  it('prefers the home directory when both exist, and names the literal one in a warning', () => {
    entry(path.join(cwd, '~', 'cat'), 'old');
    entry(path.join(home, 'cat'), 'new');
    expect(expandHome('~/cat', cwd, home)).toBe(path.join(home, 'cat'));
    const w = drainPathWarnings();
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(path.join(cwd, '~', 'cat'));
  });
});
