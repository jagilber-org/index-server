/**
 * Release dependency policy (#867, 1.50.0 release readiness).
 *
 * `@mermaid-js/layout-elk` (and the `mermaid` it pulls in, ~147 MB installed)
 * is only read at build time by scripts/build/copy-dashboard-assets.mjs, which
 * copies prebuilt browser bundles into dist/dashboard/client. Shipping it as a
 * runtime dependency made every `npm install -g` carry it for nothing.
 *
 * The production lockfile must not contain `tar`. A root override cannot
 * enforce this for consumers, so the packed install is audited separately.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..', '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

describe('release dependency policy', () => {
  it('keeps @mermaid-js/layout-elk out of runtime dependencies', () => {
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('@mermaid-js/layout-elk');
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('mermaid');
    expect(Object.keys(pkg.devDependencies ?? {})).toContain('@mermaid-js/layout-elk');
  });

  it('keeps tar out of the production dependency tree', () => {
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    const runtimeTar = Object.entries(lock.packages as Record<string, { dev?: boolean }>)
      .filter(([name, entry]) => /(?:^|\/)node_modules\/tar$/.test(name) && !entry.dev);
    expect(runtimeTar).toEqual([]);
  });

  it('no server-side source imports mermaid or layout-elk at runtime', () => {
    const tsOffenders: string[] = [];
    const tsWalk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'tests' && e.name !== 'client') tsWalk(p); }
        else if (/\.ts$/.test(e.name) && /(require\(|import\(|from )\s*['"](mermaid|@mermaid-js\/layout-elk)['"]/.test(fs.readFileSync(p, 'utf8'))) tsOffenders.push(p);
      }
    };
    tsWalk(path.join(root, 'src'));
    expect(tsOffenders).toEqual([]);
  });
});
