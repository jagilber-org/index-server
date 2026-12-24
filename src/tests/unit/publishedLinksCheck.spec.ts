/**
 * Published files must not link to files the publish strips (#867, SR-22).
 *
 * SECURITY.md (also in the npm tarball) linked CODE_SECURITY_REVIEW.md, and
 * docs/docs_index.md linked 17 specs/ files, CODE_SECURITY_REVIEW.md and
 * PR330-REMEDIATION.md — none of which exist on the public mirror. guard:docs
 * skipped itself there, so nothing caught it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
type Finding = { file: string; line: number; target: string };
const load = async () => (await import(pathToFileURL(path.join(repoRoot, 'scripts', 'governance', 'check-published-links.mjs')).href)) as {
  findExcludedLinks: (o: { cwd: string }) => { findings: Finding[]; scanned: number };
};

describe('published links', () => {
  it('reports a published markdown link to an excluded file, and ignores excluded sources', async () => {
    const { findExcludedLinks } = await load();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'published-links-'));
    try {
      const w = (rel: string, body: string) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
      execFileSync('git', ['init', '--quiet'], { cwd: dir });
      w('.publish-exclude', 'internal/\nSECRET_REVIEW.md\n');
      w('README.md', '# R\n\nSee [review](SECRET_REVIEW.md) and [guide](docs/guide.md).\n');
      w('docs/guide.md', '# G\n\n[spec](../internal/spec.md#x)\n\n```\n[ignored](../internal/in-fence.md)\n```\n');
      w('internal/spec.md', '# S\n\n[back](../README.md) [other](../SECRET_REVIEW.md)\n');
      w('SECRET_REVIEW.md', '# private\n');
      execFileSync('git', ['add', '.'], { cwd: dir });
      const { findings } = findExcludedLinks({ cwd: dir });
      expect(findings.map((f) => `${f.file}:${f.line} -> ${f.target}`).sort()).toEqual([
        'README.md:3 -> SECRET_REVIEW.md',
        'docs/guide.md:3 -> internal/spec.md',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the generated docs index lists no unpublished document', async () => {
    const { findExcludedLinks } = await load();
    const { findings } = findExcludedLinks({ cwd: repoRoot });
    expect(findings.filter((f) => f.file === 'docs/docs_index.md')).toEqual([]);
  });

  it('ships docs/panels in the npm package, and no panel links to an unpublished file', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.files).toContain('docs/panels/');
    const { findExcludedLinks } = await load();
    expect(findExcludedLinks({ cwd: repoRoot }).findings.filter((f) => f.file.startsWith('docs/panels/'))).toEqual([]);
  });

  it('runs in guard:all', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['guard:published-links']).toMatch(/check-published-links\.mjs/);
    expect(pkg.scripts['guard:all']).toMatch(/guard:published-links/);
  });
});
