/**
 * The committed lockfile resolves only to the public npm registry (#867, SR-21).
 *
 * Lockfile updates made where npm resolves through the Microsoft CFS proxy
 * recorded that feed's tarball host (ms-feed-*.pkgs.visualstudio.com) in
 * `resolved`: 70 entries on main, 39 in the published v1.42.4 lockfile. Public
 * clones then fetched from an internal feed. CFS stays the policy for our own
 * CI, but through NPM_CONFIG_REGISTRY in the workflows: npm's default
 * `replace-registry-host=npmjs` rewrites registry.npmjs.org URLs to the
 * configured registry at install time, so a lockfile that names
 * registry.npmjs.org serves both.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
type Mod = { normalizeLock: (lock: unknown) => { lock: Record<string, unknown>; changed: number }; foreignResolved: (lock: unknown) => string[] };
const load = async () => (await import(pathToFileURL(path.join(repoRoot, 'scripts', 'build', 'normalize-lockfile-registry.mjs')).href)) as Mod;

describe('lockfile registry', () => {
  it('rewrites internal-feed tarball URLs to registry.npmjs.org and keeps integrity', async () => {
    const { normalizeLock, foreignResolved } = await load();
    const lock = { packages: {
      'node_modules/@scope/a': { version: '1.0.0', resolved: 'https://ms-feed-12.pkgs.visualstudio.com/1es-public/_packaging/npm-public/npm/registry/@scope/a/-/a-1.0.0.tgz', integrity: 'sha512-x' },
      'node_modules/b': { version: '2.0.0', resolved: 'https://registry.npmjs.org/b/-/b-2.0.0.tgz', integrity: 'sha512-y' },
      '': { name: 'root' },
    } };
    expect(foreignResolved(lock)).toEqual(['node_modules/@scope/a']);
    const { lock: out, changed } = normalizeLock(lock);
    expect(changed).toBe(1);
    const pkgs = out.packages as Record<string, { resolved?: string; integrity?: string }>;
    expect(pkgs['node_modules/@scope/a'].resolved).toBe('https://registry.npmjs.org/@scope/a/-/a-1.0.0.tgz');
    expect(pkgs['node_modules/@scope/a'].integrity).toBe('sha512-x');
    expect(foreignResolved(out)).toEqual([]);
  });

  it('refuses to guess an unknown registry host', async () => {
    const { normalizeLock } = await load();
    const lock = { packages: { 'node_modules/c': { resolved: 'https://example.invalid/c/-/c-1.0.0.tgz' } } };
    expect(() => normalizeLock(lock)).toThrow(/unknown registry/i);
  });

  it('the committed lockfile names only registry.npmjs.org', async () => {
    const { foreignResolved } = await load();
    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
    expect(foreignResolved(lock)).toEqual([]);
  });

  it('is enforced in guard:all and on commit', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['guard:lockfile-registry']).toMatch(/normalize-lockfile-registry\.mjs --check/);
    expect(pkg.scripts['guard:all']).toMatch(/guard:lockfile-registry/);
    expect(fs.readFileSync(path.join(repoRoot, '.pre-commit-config.yaml'), 'utf8')).toMatch(/normalize-lockfile-registry\.mjs --check/);
  });
});
