/**
 * Licence notices in the container image — issue #745 (Briggs R3/R6 on #832).
 *
 * The runtime stage copies node_modules whole, so the image redistributes
 * what npm only installs, and the dashboard's ELK files point to
 * THIRD-PARTY-LICENSES.md. The notices therefore have to reach /app, which
 * takes two things: the runtime stage COPYs them, and `.dockerignore` lets
 * them into the build context (`*.md` excludes THIRD-PARTY-LICENSES.md
 * unless a `!` line re-includes it). docker-build.yml checks the built image,
 * but it does not run on jagilber-dev, so these rows check the two inputs.
 *
 * `excluded()` follows Docker's .dockerignore rules: patterns are relative to
 * the context root, a pattern that matches a parent directory excludes
 * everything under it, `!` re-includes, and the last matching line wins.
 * The matcher rows falsify it, so a matcher that never excludes cannot pass.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

interface Rule { negate: boolean; re: RegExp; line: string }

function toRegex(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function parseDockerignore(text: string): Rule[] {
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((line) => {
    const negate = line.startsWith('!');
    const pattern = (negate ? line.slice(1) : line).trim().replace(/^\/+/, '').replace(/\/+$/, '');
    return { negate, re: toRegex(pattern), line };
  });
}

/** Whether Docker leaves `rel` out of the build context. */
function excluded(rules: Rule[], rel: string): boolean {
  const parts = rel.split('/');
  const candidates = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  let out = false;
  for (const r of rules) {
    if (candidates.some((c) => r.re.test(c))) out = !r.negate;
  }
  return out;
}

interface Copy { from: string | null; sources: string[]; dest: string }

/** COPY instructions of the stage named `stage`, continuation lines joined. */
function stageCopies(dockerfile: string, stage: string): Copy[] {
  const lines = dockerfile.replace(/\\\n/g, ' ').split('\n');
  const start = lines.findIndex((l) => new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${stage}\\s*$`, 'i').test(l.trim()));
  if (start < 0) throw new Error(`Dockerfile has no \`FROM ... AS ${stage}\` stage`);
  const end = lines.findIndex((l, i) => i > start && /^FROM\s/i.test(l.trim()));
  return lines.slice(start, end < 0 ? undefined : end)
    .map((l) => l.trim())
    .filter((l) => /^COPY\s/i.test(l))
    .map((l) => {
      const tokens = l.split(/\s+/).slice(1);
      const from = tokens.find((t) => t.startsWith('--from='))?.slice('--from='.length) ?? null;
      const args = tokens.filter((t) => !t.startsWith('--'));
      return { from, sources: args.slice(0, -1), dest: args[args.length - 1] };
    });
}

const norm = (p: string) => p.replace(/^\.\//, '').replace(/^\/app\/?/, '').replace(/\/+$/, '');

/** Whether the stage copies `source` from the build context to `dest` under /app. */
function copiesFromContext(copies: Copy[], source: string, dest: string): boolean {
  return copies.some((c) => c.from === null && c.sources.some((s) => norm(s) === source) && norm(c.dest) === dest);
}

describe('.dockerignore matcher (falsifies the rows below)', () => {
  const rules = parseDockerignore(read('.dockerignore'));

  it('excludes what the file excludes', () => {
    expect(excluded(rules, 'CHANGELOG.md')).toBe(true);
    expect(excluded(rules, 'docs/architecture.md')).toBe(true);
    expect(excluded(rules, 'scripts/hooks/pre-commit.mjs')).toBe(true);
    expect(excluded(rules, 'node_modules/onnxruntime-node/package.json')).toBe(true);
  });

  it('keeps what a `!` line re-includes, and what nothing excludes', () => {
    expect(excluded(rules, 'README.md')).toBe(false);
    expect(excluded(rules, 'scripts/build/prune-foreign-native-binaries.mjs')).toBe(false);
    expect(excluded(rules, 'package.json')).toBe(false);
  });

  it('lets the last matching line win', () => {
    const r = parseDockerignore('*.md\n!NOTICE.md\nNOTICE.md\nlicenses/\n!licenses/keep.txt');
    expect(excluded(r, 'NOTICE.md')).toBe(true);
    expect(excluded(r, 'licenses/x.txt')).toBe(true);
    expect(excluded(r, 'licenses/keep.txt')).toBe(false);
  });
});

describe('Container image licence notices (#745)', () => {
  const rules = parseDockerignore(read('.dockerignore'));
  let copies: Copy[] = [];
  beforeAll(() => { copies = stageCopies(read('Dockerfile'), 'runtime'); });

  it('the runtime stage copies LICENSE and THIRD-PARTY-LICENSES.md into /app', () => {
    expect(copiesFromContext(copies, 'LICENSE', ''), 'runtime stage does not COPY LICENSE to /app').toBe(true);
    expect(copiesFromContext(copies, 'THIRD-PARTY-LICENSES.md', ''), 'runtime stage does not COPY THIRD-PARTY-LICENSES.md to /app').toBe(true);
  });

  it('the runtime stage copies licenses/ to /app/licenses', () => {
    expect(copiesFromContext(copies, 'licenses', 'licenses'), 'runtime stage does not COPY licenses/ to /app/licenses').toBe(true);
  });

  it('.dockerignore lets LICENSE and THIRD-PARTY-LICENSES.md into the build context', () => {
    expect(excluded(rules, 'LICENSE'), '.dockerignore excludes LICENSE').toBe(false);
    expect(excluded(rules, 'THIRD-PARTY-LICENSES.md'), '.dockerignore excludes THIRD-PARTY-LICENSES.md: `*.md` needs `!THIRD-PARTY-LICENSES.md` after it').toBe(false);
  });

  it('nothing in .dockerignore excludes licenses/*.txt, present or future', () => {
    const present = fs.readdirSync(path.join(REPO_ROOT, 'licenses'));
    const sources = Object.keys(JSON.parse(read('licenses/SOURCES.json')) as Record<string, unknown>);
    expect(sources.length).toBeGreaterThan(0);
    for (const f of [...new Set([...present, ...sources, 'CONTAINER-NOTICES.txt', 'A-FUTURE-TEXT.txt'])]) {
      expect(excluded(rules, `licenses/${f}`), `.dockerignore excludes licenses/${f}`).toBe(false);
    }
  });

  it('licenses/ stays out of the npm tarball (package.json#files)', () => {
    const files = (JSON.parse(read('package.json')) as { files?: string[] }).files ?? [];
    expect(files.filter((f) => /^\.?\/?licenses(\/|$)/.test(f))).toEqual([]);
  });
});
