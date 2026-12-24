/**
 * Workflow supply-chain pin rules (#867 F012, #872).
 *
 * guard:workflows (check-workflows.mjs) runs these before actionlint. The
 * "old line" rows are the exact text that was on main before the fix, so a
 * regression to either install shape goes red here and in the guard.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
type Finding = { file: string; line: number; rule: string; message: string; text: string };
type Mod = { findWorkflowPinViolations: (file: string, text: string) => Finding[] };
const load = async () => (await import(pathToFileURL(path.join(repoRoot, 'scripts', 'governance', 'workflow-pin-rules.mjs')).href)) as Mod;

const step = (body: string) => `jobs:\n  a:\n    steps:\n      - run: |\n${body.split('\n').map(l => `          ${l}`).join('\n')}\n`;

describe('workflow pin rules', () => {
  it('flags the old precommit.yml installs (pip upgrade and bare package names)', async () => {
    const { findWorkflowPinViolations } = await load();
    const found = findWorkflowPinViolations('precommit.yml', step([
      'pip_retry python -m pip install --upgrade pip',
      'pip_retry pip install pre-commit detect-secrets ggshield',
    ].join('\n')));
    expect(found.map(f => [f.rule, f.line])).toEqual([
      ['unpinned-pip-install', 5],
      ['unpinned-pip-install', 6],
    ]);
    expect(found[1].message).toContain('pre-commit, detect-secrets, ggshield');
  });

  it('flags the old release.yml releases/latest download', async () => {
    const { findWorkflowPinViolations } = await load();
    const old = 'curl -L "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_$(uname -s | tr \'[:upper:]\' \'[:lower:]\')_$(uname -m | sed \'s/x86_64/amd64/;s/aarch64/arm64/\').tar.gz" | tar xz mcp-publisher';
    const found = findWorkflowPinViolations('release.yml', step(old));
    expect(found.map(f => f.rule)).toEqual(['unpinned-release-download']);
  });

  it('accepts a hashed requirements install and exact pins', async () => {
    const { findWorkflowPinViolations } = await load();
    expect(findWorkflowPinViolations('x.yml', step([
      'pip_retry python -m pip install --require-hashes -r .github/precommit-tooling/requirements.txt',
      'pip install pre-commit==4.7.0 "ggshield==1.57.0"',
      'pip install --no-deps -r reqs.txt --require-hashes && echo done',
    ].join('\n')))).toEqual([]);
  });

  it('flags a requirements install without --require-hashes', async () => {
    const { findWorkflowPinViolations } = await load();
    const found = findWorkflowPinViolations('x.yml', step('pip install -r requirements.txt'));
    expect(found.map(f => f.message)).toEqual(['installs from a requirements file without --require-hashes']);
  });

  it('flags a range specifier and a package on a continuation line', async () => {
    const { findWorkflowPinViolations } = await load();
    expect(findWorkflowPinViolations('x.yml', step('pip install "ggshield>=1.57"')).length).toBe(1);
    const cont = findWorkflowPinViolations('x.yml', step('pip install pre-commit==4.7.0 \\\n  ggshield'));
    expect(cont.map(f => [f.rule, f.line])).toEqual([['unpinned-pip-install', 5]]);
  });

  it('ignores comment lines, so the explanation beside a pin may quote the old line', async () => {
    const { findWorkflowPinViolations } = await load();
    expect(findWorkflowPinViolations('x.yml', [
      '# was: pip install pre-commit detect-secrets ggshield',
      '      # used releases/latest/download before #872',
    ].join('\n'))).toEqual([]);
  });

  it('finds no violation in any committed workflow', async () => {
    const { findWorkflowPinViolations } = await load();
    const dir = path.join(repoRoot, '.github', 'workflows');
    const files = fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(5);
    const found = files.flatMap(f => findWorkflowPinViolations(f, fs.readFileSync(path.join(dir, f), 'utf8')));
    expect(found).toEqual([]);
  });

  it('precommit.yml installs its tooling from the hashed requirements file, and that file pins every line', () => {
    const wf = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'precommit.yml'), 'utf8');
    expect(wf).toMatch(/pip install --require-hashes -r \.github\/precommit-tooling\/requirements\.txt/);
    const req = fs.readFileSync(path.join(repoRoot, '.github', 'precommit-tooling', 'requirements.txt'), 'utf8');
    const specs = req.split(/\r?\n/).filter(l => /^[A-Za-z0-9]/.test(l));
    expect(specs.length).toBeGreaterThan(10);
    for (const s of specs) expect(s).toMatch(/^[A-Za-z0-9._-]+==[^\s]+ \\$/);
    for (const name of ['pre-commit', 'detect-secrets', 'ggshield', 'pip']) {
      expect(specs.some(s => s.startsWith(`${name}==`))).toBe(true);
    }
  });

  it('pins detect-secrets to the version .secrets.baseline and the pre-commit hook rev record', () => {
    const req = fs.readFileSync(path.join(repoRoot, '.github', 'precommit-tooling', 'requirements.txt'), 'utf8');
    const pinned = req.match(/^detect-secrets==(\S+)/m)?.[1];
    const baseline = JSON.parse(fs.readFileSync(path.join(repoRoot, '.secrets.baseline'), 'utf8')).version;
    const hook = fs.readFileSync(path.join(repoRoot, '.pre-commit-config.yaml'), 'utf8')
      .match(/repo: https:\/\/github\.com\/Yelp\/detect-secrets\s*\n\s*rev: v(\S+)/)?.[1];
    expect(pinned).toBeDefined();
    expect(pinned).toBe(baseline);
    expect(pinned).toBe(hook);
  });

  it('dependabot keeps the requirements file current', () => {
    const dep = fs.readFileSync(path.join(repoRoot, '.github', 'dependabot.yml'), 'utf8');
    expect(dep).toMatch(/package-ecosystem: pip\s*\n\s*directory: \/\.github\/precommit-tooling/);
  });
});
