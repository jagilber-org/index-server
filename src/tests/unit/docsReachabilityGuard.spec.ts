/**
 * guard:docs (scripts/governance/check-docs-reachability.mjs) must fail for a
 * doc nothing links to, a dead index link, and a doc name that breaks
 * constitution G-6 (#867). Before #867 the naming rule was prose only, and
 * docs/ held TOOLS-GENERATED.md, network-privacy.md and four other names it
 * forbids. Each case builds a small git tree and runs the real check on it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const guardPath = path.join(repoRoot, 'scripts', 'governance', 'check-docs-reachability.mjs');

type Result = { error?: string; dead: { raw: string }[]; orphans: string[]; badNames: string[]; legacyExamples: { rel: string; line: number }[]; docs: string[] };
const load = async () => (await import(pathToFileURL(guardPath).href)) as {
  checkDocs: (o: { repoRoot: string; minTracked?: number }) => Result;
  DOC_NAME_RE: RegExp;
  unlabelledLegacyServerBlocks: (text: string) => { line: number }[];
};

/** A git tree whose README links every doc it is given, plus an index. */
function tree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-guard-'));
  execFileSync('git', ['init', '--quiet'], { cwd: dir });
  const all: Record<string, string> = { 'docs/docs_index.md': '# Index\n', ...files };
  for (const [rel, body] of Object.entries(all)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  execFileSync('git', ['add', '.'], { cwd: dir });
  return dir;
}

const readmeLinking = (...docs: string[]) => '# R\n\n' + docs.map((d) => `[${d}](${d})`).join('\n') + '\n';

describe('guard:docs', () => {
  it('passes a tree where every doc is linked and well named', async () => {
    const { checkDocs } = await load();
    const dir = tree({
      'README.md': readmeLinking('docs/good_name.md', 'docs/release_notes_1.50.0.md', 'docs/examples/x/README.md', 'docs/panels/lifecycle-hooks.md'),
      'docs/good_name.md': '# Good\n',
      'docs/release_notes_1.50.0.md': '# Notes\n',
      'docs/examples/x/README.md': '# Example\n',
      'docs/panels/lifecycle-hooks.md': '# Panel\n',
    });
    try {
      const r = checkDocs({ repoRoot: dir, minTracked: 0 });
      expect(r.error).toBeUndefined();
      expect(r.dead).toEqual([]);
      expect(r.orphans).toEqual([]);
      expect(r.badNames).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a doc that neither README nor the index links', async () => {
    const { checkDocs } = await load();
    const dir = tree({ 'README.md': readmeLinking('docs/linked.md'), 'docs/linked.md': '# L\n', 'docs/lonely.md': '# Lonely\n' });
    try {
      expect(checkDocs({ repoRoot: dir, minTracked: 0 }).orphans).toEqual(['docs/lonely.md']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a link to a doc that does not exist, case-sensitively', async () => {
    const { checkDocs } = await load();
    const dir = tree({ 'README.md': readmeLinking('docs/Real.md'), 'docs/real.md': '# R\n' });
    try {
      const r = checkDocs({ repoRoot: dir, minTracked: 0 });
      expect(r.dead.map((d) => d.raw)).toEqual(['docs/Real.md']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports doc names that break the lowercase_underscore rule, even when linked', async () => {
    const { checkDocs } = await load();
    const bad = ['docs/TOOLS-GENERATED.md', 'docs/network-privacy.md', 'docs/Quickstart.md', 'docs/sub/use-cases.md', 'docs/examples/x/Notes.md'];
    const dir = tree({
      'README.md': readmeLinking(...bad, 'docs/ok_name.md'),
      'docs/ok_name.md': '# ok\n',
      ...Object.fromEntries(bad.map((b) => [b, '# x\n'])),
    });
    try {
      const r = checkDocs({ repoRoot: dir, minTracked: 0 });
      expect(r.orphans).toEqual([]);
      expect([...r.badNames].sort()).toEqual([...bad].sort());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exempts only README.md and dashboard panel ids from the naming rule', async () => {
    const { DOC_NAME_RE } = await load();
    for (const ok of ['quickstart.md', 'tools_generated.md', 'release_notes_1.50.0.md', 'a1.md']) expect(DOC_NAME_RE.test(ok), ok).toBe(true);
    for (const no of ['README.md', 'use-cases.md', 'Tools.md', '_x.md', 'x.MD', 'x.txt']) expect(DOC_NAME_RE.test(no), no).toBe(false);
  });

  it('refuses to report a clean result for an implausibly small tree', async () => {
    const { checkDocs } = await load();
    const dir = tree({ 'README.md': '# R\n' });
    try {
      expect(checkDocs({ repoRoot: dir }).error).toMatch(/refusing to report a clean result/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // #872: docs/lifecycle_hooks.md showed `"servers"` with no label; copied into
  // .mcp.json, that example loads nothing in Copilot, Claude Code or Claude Desktop.
  const FENCE = '`'.repeat(3);
  const block = (key: string, lead = 'Add it to the MCP configuration:') =>
    `${lead}\n\n${FENCE}json\n{\n  "${key}": {\n    "index-server": { "command": "node", "args": ["x.js"] }\n  }\n}\n${FENCE}\n`;

  it('fails a published JSON example with a top-level "servers" key unless it is labelled legacy VS Code', async () => {
    const { checkDocs, unlabelledLegacyServerBlocks } = await load();
    expect(unlabelledLegacyServerBlocks(block('servers'))).toEqual([{ line: 3 }]);
    expect(unlabelledLegacyServerBlocks(block('mcpServers'))).toEqual([]);
    expect(unlabelledLegacyServerBlocks(block('servers', 'The legacy VS Code Local format (.vscode/mcp.json), for reference:'))).toEqual([]);
    // "legacy" alone, or a nested "servers", is not enough / not a match
    expect(unlabelledLegacyServerBlocks(block('servers', 'A legacy example:'))).toHaveLength(1);
    expect(unlabelledLegacyServerBlocks(`${FENCE}json\n{ "x": { "servers": {} } }\n${FENCE}\n`)).toEqual([]);
    const dir = tree({
      'README.md': readmeLinking('docs/hooks.md', 'docs/ok.md') + block('servers'),
      'docs/hooks.md': '# Hooks\n\n' + block('servers'),
      'docs/ok.md': '# Ok\n\n' + block('mcpServers'),
    });
    try {
      const r = checkDocs({ repoRoot: dir, minTracked: 0 });
      expect(r.legacyExamples.map(l => l.rel)).toEqual(['README.md', 'docs/hooks.md']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes on this repository, and runs in guard:docs and guard:all', async () => {
    const { checkDocs } = await load();
    const r = checkDocs({ repoRoot });
    expect(r.error).toBeUndefined();
    expect({ dead: r.dead.length, orphans: r.orphans, badNames: r.badNames, legacyExamples: r.legacyExamples }).toEqual({ dead: 0, orphans: [], badNames: [], legacyExamples: [] });
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['guard:docs']).toMatch(/check-docs-reachability\.mjs/);
    expect(pkg.scripts['guard:all']).toMatch(/guard:docs/);
  });
});
