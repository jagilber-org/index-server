/**
 * Release dependency policy (#867, 1.50.0 release readiness).
 *
 * `@mermaid-js/layout-elk` (and the `mermaid` it pulls in, ~147 MB installed)
 * is only read at build time by scripts/build/copy-dashboard-assets.mjs, which
 * copies prebuilt browser bundles into dist/dashboard/client. Shipping it as a
 * runtime dependency made every `npm install -g` carry it for nothing.
 *
 * The override pins onnxruntime-node's `tar` to a release outside the open
 * node-tar advisories for installs rooted in this repo (CI, deploys). It does
 * not reach consumers: npm ignores a dependency's `overrides`.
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

  it('pins onnxruntime-node tar outside the node-tar advisory range', () => {
    expect(pkg.overrides?.['onnxruntime-node']?.tar).toMatch(/^\^?8\.(1\.\d+|[2-9]\.\d+)$/);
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
