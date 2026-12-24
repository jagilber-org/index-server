/**
 * #872: the pre-push CodeQL hook decides what blocks a push.
 *
 * It used to block only at severity 9.0, enforce only under src/ and scripts/,
 * and scan with a config that ignored tests. GitHub code scanning on the public
 * mirror reports "high" (7.0+) findings, in tests too, so nine findings reached
 * the first public pull request that the hook had seen and passed.
 *
 * These rows drive the hook's triage step alone (-TriageOnly <sarif>): no
 * CodeQL CLI, no database. Each row is a finding the hook must block or let by.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HOOK = path.resolve(__dirname, '../../../scripts/hooks/run-codeql-pre-push.ps1');
const CONFIG = path.resolve(__dirname, '../../../.github/codeql/codeql-config.yml');
const PRE_COMMIT = path.resolve(__dirname, '../../../.pre-commit-config.yaml');

let sandbox = '';

interface Finding { rule: string; file: string; line: number }

function sarif(findings: Finding[], severities: Record<string, string>, viaExtension = false): string {
  const rules = Object.entries(severities).map(([id, sev]) => ({ id, properties: { 'security-severity': sev } }));
  const run = {
    tool: viaExtension
      ? { driver: { name: 'CodeQL', rules: [] }, extensions: [{ name: 'codeql/javascript-queries', rules }] }
      : { driver: { name: 'CodeQL', rules } },
    results: findings.map(f => ({
      ruleId: f.rule,
      message: { text: `finding in ${f.file}` },
      locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }],
    })),
  };
  return JSON.stringify({ version: '2.1.0', runs: [run] });
}

function triage(sarifText: string, baseline?: Record<string, number>, extra: string[] = []) {
  const sarifPath = path.join(sandbox, 'results.sarif');
  const baselinePath = path.join(sandbox, 'baseline.json');
  fs.writeFileSync(sarifPath, sarifText);
  if (baseline) fs.writeFileSync(baselinePath, JSON.stringify(baseline));
  const result = spawnSync(
    'pwsh',
    ['-NoProfile', '-File', HOOK, '-TriageOnly', sarifPath, '-BaselinePath', 'baseline.json', ...extra],
    { encoding: 'utf8', cwd: sandbox, env: { ...process.env, SKIP_CODEQL: '', CI: '', GITHUB_ACTIONS: '' } },
  );
  return { status: result.status, out: `${result.stdout}\n${result.stderr}`, baselinePath };
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codeql-triage-test-'));
});

afterEach(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const HIGH = { 'js/bad-tag-filter': '7.8' };
const IN_TEST: Finding = { rule: 'js/bad-tag-filter', file: 'src/tests/dashboardInlineHandlers.spec.ts', line: 27 };

describe('CodeQL pre-push triage (#872)', () => {
  it('blocks a high (7.8) finding in a test file and names it', () => {
    const r = triage(sarif([IN_TEST], HIGH));
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('src/tests/dashboardInlineHandlers.spec.ts:27');
    expect(r.out).toContain('js/bad-tag-filter');
  });

  it('blocks a high finding under tests/ (Playwright), which is outside src/ and scripts/', () => {
    const r = triage(sarif([{ rule: 'js/bad-tag-filter', file: 'tests/playwright/dashboard-panels.spec.ts', line: 102 }], HIGH));
    expect(r.status, r.out).toBe(1);
  });

  it('reads severity for a rule declared under tool.extensions, not only tool.driver', () => {
    const r = triage(sarif([IN_TEST], HIGH, true));
    expect(r.status, r.out).toBe(1);
  });

  it('lets a finding below 7.0 through', () => {
    const r = triage(sarif([IN_TEST], { 'js/bad-tag-filter': '6.9' }));
    expect(r.status, r.out).toBe(0);
  });

  it('lets a finding outside src/, scripts/ and tests/ through', () => {
    const r = triage(sarif([{ rule: 'js/bad-tag-filter', file: 'dist/server/index.js', line: 1 }], HIGH));
    expect(r.status, r.out).toBe(0);
  });

  it('lets a baselined finding through when its line number has moved', () => {
    const moved = { ...IN_TEST, line: 412 };
    const r = triage(sarif([moved], HIGH), { 'js/bad-tag-filter|src/tests/dashboardInlineHandlers.spec.ts': 1 });
    expect(r.status, r.out).toBe(0);
  });

  it('blocks a second finding of a baselined rule in the same file', () => {
    const r = triage(sarif([IN_TEST, { ...IN_TEST, line: 126 }], HIGH), { 'js/bad-tag-filter|src/tests/dashboardInlineHandlers.spec.ts': 1 });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('found 2, baseline 1');
  });

  it('-UpdateBaseline writes one count per rule and file and exits 0', () => {
    const r = triage(sarif([IN_TEST, { ...IN_TEST, line: 126 }, { rule: 'js/bad-tag-filter', file: 'scripts/x.mjs', line: 3 }], HIGH), undefined, ['-UpdateBaseline']);
    expect(r.status, r.out).toBe(0);
    expect(JSON.parse(fs.readFileSync(r.baselinePath, 'utf8'))).toEqual({
      'js/bad-tag-filter|scripts/x.mjs': 1,
      'js/bad-tag-filter|src/tests/dashboardInlineHandlers.spec.ts': 2,
    });
  });
});

describe('CodeQL scan scope matches what the public mirror scans (#872)', () => {
  const config = fs.readFileSync(CONFIG, 'utf8');
  const active = config.split(/\r?\n/).filter(l => !l.trim().startsWith('#')).join('\n');

  it('scans tests/ and does not ignore test files', () => {
    expect(active).toMatch(/^paths:\n(?:\s+- .*\n)*\s+- tests\n/m);
    expect(active).not.toMatch(/- src\/tests\b/);
    expect(active).not.toMatch(/\*\.spec\.ts/);
    expect(active).not.toMatch(/\*\.test\.ts/);
  });

  it('excludes no query', () => {
    expect(active).not.toMatch(/query-filters/);
  });

  it('the hook default threshold is 7.0 and the pre-push entry passes no override', () => {
    expect(fs.readFileSync(HOOK, 'utf8')).toMatch(/\[double\]\$FailThreshold = 7\.0,/);
    expect(fs.readFileSync(PRE_COMMIT, 'utf8')).toMatch(/entry: pwsh -NoProfile -File hooks\/codeql-pre-push\.ps1\s*$/m);
  });
});
