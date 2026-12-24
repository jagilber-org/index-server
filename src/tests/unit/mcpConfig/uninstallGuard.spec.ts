/**
 * B1 / S7: the uninstaller deletes only what index-server is known to create,
 * by name, and only in a folder that is recognisably an index-server data
 * folder. It never deletes a folder recursively as a whole, never follows a
 * link out of the folder, and refuses a drive root, the home folder or a parent
 * of it, the current project, a repository root and system folders.
 *
 * Every root here is inside a sandbox. Drive-root and real-home cases are only
 * PLANNED (planUninstall refuses them); applyUninstallPlan is never called on
 * them.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { applyUninstallPlan, checkDataRoot, formatUninstallPlan, planUninstall, type UninstallSelection } from '../../../services/mcpConfig/uninstallPlan';
import { STATE_ROOT } from '../../../config/configUtils';
import { defaultCatalogDbPath, legacyDbPath } from '../../../config/storageBackendChoice';

let base: string;
let home: string;
let root: string;
let cwd: string;

function write(file: string, text = 'x'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const ALL: UninstallSelection = {
  clients: [],
  data: ['env', 'certs', 'logs', 'metrics', 'model-cache', 'embeddings', 'state', 'feedback', 'messaging', 'audit', 'instructions', 'sqlite', 'backups', 'base'],
  packages: [],
  deleteProtected: true,
};

/** A data folder as setup + deploy + a server run leave it. */
function seedIndexServerRoot(dir: string): void {
  write(path.join(dir, '.env'), '# Index Server Configuration\n# Profile: default\nINDEX_SERVER_DIR=x\n');
  write(path.join(dir, 'package.json'), JSON.stringify({ name: 'index-server-runtime', private: true }));
  write(path.join(dir, 'instructions', 'a.json'), '{}');
  write(path.join(dir, 'instructions', '.revisions', 'a', '1.json'), '{}');
  write(path.join(dir, 'data', 'index.db'), 'db');
  write(path.join(dir, 'data', 'index.db-wal'), 'w');
  write(path.join(dir, 'logs', 'mcp-server.log'));
  write(path.join(dir, 'certs', 'server.crt'));
  // R2-S3: a backup is named <prefix><stamp> (backupNames.ts); an arbitrary b.zip would be the user's.
  write(path.join(dir, 'backups', 'instructions-2026-11-20-020030-123.zip'));
  write(path.join(dir, 'node_modules', '@jagilber-org', 'index-server', 'package.json'), '{}');
}

let loc: { root: string; workspace: string; home: string; cwd: string };

beforeEach(() => {
  // The real path: on a hosted Windows runner os.tmpdir() is an 8.3 short path
  // (RUNNER~1) and the plan lists the long one, so the two never compared equal.
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-r2-guard-')));
  home = path.join(base, 'home');
  root = path.join(home, 'index-data');
  cwd = path.join(base, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  loc = { root, workspace: cwd, home, cwd };
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('B1: the data folder guard', () => {
  it('refuses the home folder, a parent of it, a drive root, the current project and a repository root', () => {
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    seedIndexServerRoot(home);
    for (const candidate of [home, base, path.parse(base).root, cwd, repo]) {
      const check = checkDataRoot(candidate, { home, cwd });
      expect(check.ok, candidate).toBe(false);
      const plan = planUninstall({ ...loc, root: candidate }, ALL);
      expect(plan.data, candidate).toEqual([]);
      expect(plan.refused, candidate).toMatch(/not removed/);
    }
  });

  it('refuses system folders', () => {
    const sys = process.platform === 'win32' ? [process.env.SystemRoot ?? 'C:\\Windows', process.env.ProgramFiles ?? 'C:\\Program Files'] : ['/usr', '/etc', '/var'];
    for (const candidate of sys) expect(checkDataRoot(candidate, { home, cwd }).ok, candidate).toBe(false);
  });

  it('refuses a folder that is not recognisably an index-server data folder, and deletes nothing in it', () => {
    write(path.join(root, '.env'), 'AWS_SECRET=unrelated\n');
    write(path.join(root, 'logs', 'app.log'));
    write(path.join(root, 'certs', 'my.pem'));
    const plan = planUninstall(loc, ALL);
    expect(plan.data).toEqual([]);
    applyUninstallPlan(plan, loc);
    for (const f of ['.env', path.join('logs', 'app.log'), path.join('certs', 'my.pem')]) expect(fs.existsSync(path.join(root, f)), f).toBe(true);
  });

  it('S7: in a recognised folder, an .env without the wizard header is kept', () => {
    seedIndexServerRoot(root);
    write(path.join(root, '.env'), 'AWS_SECRET=unrelated\n');
    applyUninstallPlan(planUninstall(loc, { clients: [], data: ['env'], packages: [], deleteProtected: false }), loc);
    expect(fs.existsSync(path.join(root, '.env'))).toBe(true);
  });

  it('base deletes only known names, lists every path in the plan, keeps unknown files and the folder that holds them', () => {
    seedIndexServerRoot(root);
    write(path.join(root, 'my-notes.txt'), 'mine');
    const plan = planUninstall(loc, ALL);
    const listed = plan.data.flatMap(d => d.paths.filter(p => fs.existsSync(p)));
    for (const known of ['.env', 'package.json', 'instructions', path.join('data', 'index.db'), 'logs', 'certs', 'backups', 'node_modules']) {
      expect(listed.map(p => path.resolve(p)), known).toContain(path.resolve(root, known));
    }
    expect(listed.map(p => path.resolve(p))).not.toContain(path.resolve(root));
    applyUninstallPlan(plan, loc);
    expect(fs.readdirSync(root)).toEqual(['my-notes.txt']);
  });

  it('base removes the folder itself when nothing else is left in it', () => {
    seedIndexServerRoot(root);
    applyUninstallPlan(planUninstall(loc, ALL), loc);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(home)).toBe(true);
  });

  it('never follows a link (junction) out of the folder: the link goes, its target stays', () => {
    seedIndexServerRoot(root);
    const outside = path.join(base, 'outside-target');
    write(path.join(outside, 'precious.txt'), 'keep');
    fs.symlinkSync(outside, path.join(root, 'instructions', 'linked'), 'junction');
    fs.symlinkSync(outside, path.join(root, 'dist'), 'junction');
    applyUninstallPlan(planUninstall(loc, ALL), loc);
    expect(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(root, 'dist'))).toBe(false);
  });

  it('resolves a root that is itself a link before deciding: a link to the home folder is refused', () => {
    seedIndexServerRoot(home);
    const link = path.join(base, 'looks-harmless');
    fs.symlinkSync(home, link, 'junction');
    expect(checkDataRoot(link, { home, cwd }).ok).toBe(false);
    const plan = planUninstall({ ...loc, root: link }, ALL);
    expect(plan.data).toEqual([]);
  });
});

describe('B1: a link inside the data folder never leads a delete outside it', () => {
  it('data/ as a junction to another folder: deleting the database leaves that folder\'s files alone', () => {
    seedIndexServerRoot(root);
    fs.rmSync(path.join(root, 'data'), { recursive: true, force: true });
    const outside = path.join(base, 'elsewhere');
    write(path.join(outside, 'index.db'), 'not ours to delete through a link');
    fs.symlinkSync(outside, path.join(root, 'data'), 'junction');
    applyUninstallPlan(planUninstall(loc, { clients: [], data: ['sqlite'], packages: [], deleteProtected: true }), loc);
    expect(fs.readFileSync(path.join(outside, 'index.db'), 'utf8')).toBe('not ours to delete through a link');
  });
});

describe('B1: each refusal stands on its own', () => {
  const IS_WINDOWS = process.platform === 'win32';
  it('a drive root is refused even when the home folder and the current folder are on another drive', () => {
    const elsewhere = IS_WINDOWS ? { home: 'Q:\\no-home', cwd: 'Q:\\no-project' } : { home, cwd };
    expect(checkDataRoot(path.parse(base).root, elsewhere)).toMatchObject({ ok: false, reason: expect.stringMatching(/drive|root|home|current/) });
    if (IS_WINDOWS) expect(checkDataRoot(path.parse(base).root, elsewhere).reason).toMatch(/drive or filesystem root/);
  });

  it('a repository root is refused even when it looks like a data folder', () => {
    const repo = path.join(base, 'repo');
    seedIndexServerRoot(repo);
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    expect(checkDataRoot(repo, { home, cwd })).toMatchObject({ ok: false, reason: 'it is a repository root' });
  });

  it('the root is checked again at apply: a junction re-pointed at the home folder after planning deletes nothing there', () => {
    const real = path.join(base, 'real-data');
    seedIndexServerRoot(real);
    seedIndexServerRoot(home);
    write(path.join(home, 'thesis.docx'), 'mine');
    const link = path.join(base, 'data-link');
    fs.symlinkSync(real, link, 'junction');
    const plan = planUninstall({ ...loc, root: link }, ALL);
    expect(plan.data.length).toBeGreaterThan(0);
    // A junction is removed as a directory on Windows; elsewhere the same call makes a symlink, removed as a file.
    if (process.platform === 'win32') fs.rmdirSync(link); else fs.unlinkSync(link);
    fs.symlinkSync(home, link, 'junction');
    const results = applyUninstallPlan(plan, loc);
    expect(results.some(r => r.kind === 'data' && !r.ok && /^not removed: it is your home folder/.test(r.error ?? ''))).toBe(true);
    expect(fs.readFileSync(path.join(home, 'thesis.docx'), 'utf8')).toBe('mine');
    expect(fs.existsSync(path.join(home, 'data', 'index.db'))).toBe(true);
  });
});

describe('S1: every place a catalog database can be', () => {
  it('sqlite removes <root>/data/index.db and this catalog\'s own per-catalog database, and never the shared pre-1.50 database', () => {
    // The test run's state root is a temp folder (setupStateIsolation); never the real one.
    expect(path.resolve(STATE_ROOT).startsWith(path.resolve(os.tmpdir()))).toBe(true);
    seedIndexServerRoot(root);
    const perCatalog = defaultCatalogDbPath(STATE_ROOT, path.join(root, 'instructions'));
    write(perCatalog, 'per-catalog');
    write(`${perCatalog}-wal`, 'w');
    const shared = legacyDbPath(STATE_ROOT);
    const sharedExisted = fs.existsSync(shared);
    if (!sharedExisted) write(shared, 'shared by other catalogs');
    try {
      const plan = planUninstall(loc, { clients: [], data: ['sqlite'], packages: [], deleteProtected: true });
      const listed = plan.data.flatMap(d => d.paths).map(p => path.resolve(p));
      expect(listed).toContain(path.resolve(perCatalog));
      expect(listed).toContain(path.resolve(root, 'data', 'index.db'));
      expect(listed).not.toContain(path.resolve(shared));
      expect(formatUninstallPlan(plan).join('\n')).toContain(shared);
      applyUninstallPlan(plan, loc);
      expect(fs.existsSync(perCatalog)).toBe(false);
      expect(fs.existsSync(`${perCatalog}-wal`)).toBe(false);
      expect(fs.existsSync(path.join(root, 'data', 'index.db'))).toBe(false);
      expect(fs.existsSync(shared)).toBe(true);
    } finally {
      fs.rmSync(path.dirname(perCatalog), { recursive: true, force: true });
      if (!sharedExisted) fs.rmSync(shared, { force: true });
    }
  });
});
