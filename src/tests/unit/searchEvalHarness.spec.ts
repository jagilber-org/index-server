/**
 * Smoke + contract tests for scripts/eval/search-eval.mjs (issue #678).
 *
 * The harness is the yardstick for every #658 ranking change, so it must be
 * able to go red: the end-to-end test runs it twice in keyword mode against
 * the committed fixture, once as-is and once with --falsify drop-top, and
 * requires the falsified run to score strictly lower AND to fail the run
 * (exit 1) against the committed floors in eval/thresholds.json. A harness
 * that only prints lower numbers cannot stop a regression. Semantic mode is not run
 * here (model download cost); that is a separate CI decision.
 *
 * #676 S0 adds the long-body class: its per-class floors must go red under the
 * same falsifier, and when the class disappears from the report; and a
 * long-body query whose answer is not buried in its wanted body must be
 * refused before any server starts.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const HARNESS = path.join(REPO_ROOT, 'scripts', 'eval', 'search-eval.mjs');
const FIXTURE = path.join(REPO_ROOT, 'eval', 'fixture', 'catalog.json');

interface Summary { queries: number; hitAt1: number; hitAt3: number; hitAt10: number; mrr: number; zeroResult: number }
interface Report {
  fixture: { entries: number; sha256: string };
  queries: { count: number; headline: number; headlineClasses: string[] };
  falsify: string | null;
  modes: Record<string, { summary: Summary; summaryAll: Summary; byClass: Record<string, Summary>; perQuery: { class: string }[] }>;
  isolation: { fixtureUnchanged: boolean; queriesUnchanged: boolean; usageSnapshotWritten: string[] };
  thresholds: { file: string; violations: { mode: string; class?: string; metric: string; value: number | null; floor: number | null }[] } | null;
}
interface Entry { id: string; title: string; semanticSummary?: string; body: string }
interface Query { class: string; q: string; want: string[]; answer?: string }
const QUERIES = path.join(REPO_ROOT, 'eval', 'queries.json');
const readQueries = () => (JSON.parse(fs.readFileSync(QUERIES, 'utf8')) as { queries: Query[] }).queries;
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

function withQueryFile<T>(queries: Query[], fn: (file: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-eval-q-'));
  const file = path.join(dir, 'queries.json');
  fs.writeFileSync(file, JSON.stringify({ queries }));
  return fn(file).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function runHarness(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [HARNESS, ...args], { cwd: REPO_ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });
}

interface HarnessModule {
  validateQuerySet(queries: unknown[], catalog: unknown[]): string[];
}

async function loadHarness(): Promise<HarnessModule> {
  return (await import(pathToFileURL(HARNESS).href)) as HarnessModule;
}

describe('search eval harness (#678)', () => {
  it('keyword run produces a well-formed report, and a falsified ranking scores lower', async () => {
    const [normal, falsified] = await Promise.all([
      runHarness(['--modes', 'keyword', '--json']),
      runHarness(['--modes', 'keyword', '--json', '--falsify', 'drop-top']),
    ]);
    expect(normal.code, normal.stderr).toBe(0);
    // The falsified ranking must FAIL the run, not just print lower numbers.
    expect(falsified.code, falsified.stderr).toBe(1);
    // The exact values are not pinned: since #677 keyword returns several
    // results per hit, so drop-top no longer zeroes every metric.
    expect(falsified.stderr).toMatch(/BELOW THRESHOLD: keyword hitAt1Rate \d\.\d{3} < floor/);
    expect(falsified.stderr).toMatch(/BELOW THRESHOLD: keyword mrr \d\.\d{3} < floor/);

    const report = JSON.parse(normal.stdout) as Report;
    const catalog = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as unknown[];
    expect(report.fixture.entries).toBe(catalog.length);
    expect(report.falsify).toBeNull();
    const kw = report.modes.keyword;
    // The headline summary covers the #678 classes only; long-body is per class.
    const longBody = readQueries().filter(q => q.class === 'long-body').length;
    expect(report.queries.headlineClasses).not.toContain('long-body');
    expect(report.queries.headline).toBe(report.queries.count - longBody);
    expect(kw.summary.queries).toBe(report.queries.headline);
    expect(kw.byClass['long-body'].queries).toBe(longBody);
    // The ungated all-query summary stays visible beside the scoped headline.
    expect(kw.summaryAll.queries).toBe(report.queries.count);
    expect(kw.summaryAll.hitAt1).toBe(Object.values(kw.byClass).reduce((n, s) => n + s.hitAt1, 0));
    expect(kw.perQuery).toHaveLength(report.queries.count);
    expect(kw.summary.hitAt1).toBeLessThanOrEqual(kw.summary.hitAt3);
    expect(kw.summary.hitAt3).toBeLessThanOrEqual(kw.summary.hitAt10);
    // Floor, not a baseline: the harness must find something, but ranking
    // changes (#658) are allowed to move the exact numbers.
    expect(kw.summary.hitAt10).toBeGreaterThan(0);
    expect(report.isolation).toEqual({ fixtureUnchanged: true, queriesUnchanged: true, usageSnapshotWritten: [] });
    expect(report.thresholds?.file).toBe("eval/thresholds.json");
    expect(report.thresholds?.violations).toEqual([]);

    const broken = (JSON.parse(falsified.stdout) as Report).modes.keyword.summary;
    expect((JSON.parse(falsified.stdout) as Report).falsify).toBe('drop-top');
    const brokenViolations = (JSON.parse(falsified.stdout) as Report).thresholds?.violations ?? [];
    expect(brokenViolations.filter(x => !x.class).map(x => x.metric)).toEqual(['hitAt1Rate', 'mrr']);
    // The per-class gate must catch the same regression on long-body.
    expect(brokenViolations.filter(x => x.class).map(x => `${x.class}:${x.metric}`)).toEqual(['long-body:hitAt3Rate', 'long-body:mrr']);
    expect(falsified.stderr).toMatch(/BELOW THRESHOLD: keyword\/long-body hitAt3Rate \d\.\d{3} < floor/);
    expect(broken.hitAt10).toBeLessThan(kw.summary.hitAt10);
    expect(broken.mrr).toBeLessThan(kw.summary.mrr);
  }, 120_000);

  it('fails the run when the long-body class is dropped from the report (#676)', async () => {
    const r = await withQueryFile(readQueries().filter(q => q.class !== 'long-body'), file =>
      runHarness(['--modes', 'keyword', '--json', '--queries', file]));
    expect(r.code, r.stderr).toBe(1);
    expect(r.stderr).toMatch(/BELOW THRESHOLD: keyword\/long-body has floors in eval\/thresholds\.json but the report has no long-body queries/);
    const report = JSON.parse(r.stdout) as Report;
    expect(report.thresholds?.violations).toEqual([{ mode: 'keyword', class: 'long-body', metric: '(missing)', value: null, floor: null }]);
  }, 60_000);

  it('fails the run when the thresholds file has no long-body floors for a mode that ran (#676)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-eval-t-'));
    try {
      const committed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'eval', 'thresholds.json'), 'utf8')) as { floors: unknown };
      const file = path.join(dir, 'thresholds.json');
      fs.writeFileSync(file, JSON.stringify({ floors: committed.floors }));
      const r = await runHarness(['--modes', 'keyword', '--json', '--thresholds', file]);
      expect(r.code, r.stderr).toBe(1);
      expect((JSON.parse(r.stdout) as Report).thresholds?.violations).toEqual([{ mode: 'keyword', class: 'long-body', metric: '(none)', value: null, floor: null }]);
      expect(r.stderr).toMatch(/BELOW THRESHOLD: keyword\/long-body ran with no floors in .*; add them/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('refuses a long-body query pointed at the wrong entry, before starting a server (#676)', async () => {
    const queries = readQueries();
    const i = queries.findIndex(q => q.class === 'long-body');
    const other = queries.find((q, j) => j !== i && q.class === 'long-body')!.want[0];
    queries[i] = { ...queries[i], want: [other] };
    const r = await withQueryFile(queries, file => runHarness(['--modes', 'keyword', '--queries', file]));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(`is not in the body of ${other}`);
    expect(r.stderr).not.toMatch(/temp state root/);
  }, 15_000);

  it('rejects an unregistered mode and points at the hybrid issue', async () => {
    const r = await runHarness(['--modes', 'hybrid']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/unknown mode "hybrid".*#660/);
  }, 15_000);

  it('refuses a query set whose wanted id is not in the fixture, before starting a server', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-eval-q-'));
    try {
      const qfile = path.join(dir, 'queries.json');
      fs.writeFileSync(qfile, JSON.stringify({ queries: [{ class: 'rare-term', q: 'x', want: ['no-such-id'] }] }));
      const r = await runHarness(['--modes', 'keyword', '--queries', qfile]);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/"no-such-id" is not in the fixture/);
      expect(r.stderr).not.toMatch(/temp state root/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it('validateQuerySet catches mislabelled probes', async () => {
    const { validateQuerySet } = await loadHarness();
    const catalog = [
      { id: 'a', title: 'Alpha title', semanticSummary: 'alpha summary', body: 'body has zeta' },
      { id: 'b', title: 'Beta', body: 'beta body' },
    ];
    expect(validateQuerySet([
      { class: 'body-only', q: 'zeta', want: ['a'] },
      { class: 'exact-id', q: 'a', want: ['a'] },
      { class: 'multi-intent', q: 'alpha and beta', want: ['a', 'b'] },
    ], catalog)).toEqual([]);

    const problems = validateQuerySet([
      { class: 'body-only', q: 'summary', want: ['a'] }, // in semanticSummary, and not in body
      { class: 'exact-id', q: 'alpha', want: ['a'] },
      { class: 'multi-intent', q: 'alpha', want: ['a'] },
      { class: 'nonsense', q: 'alpha', want: ['a'] },
      { class: 'rare-term', q: 'alpha', want: [] },
    ], catalog);
    expect(problems.join('\n')).toMatch(/not in the body of a/);
    expect(problems.join('\n')).toMatch(/not body-only/);
    expect(problems.join('\n')).toMatch(/exact-id query must equal a wanted id/);
    expect(problems.join('\n')).toMatch(/multi-intent needs at least two/);
    expect(problems.join('\n')).toMatch(/class must be one of/);
    expect(problems.join('\n')).toMatch(/want must list at least one id/);
  });

  it('the committed query set is valid against the committed fixture', async () => {
    const { validateQuerySet } = await loadHarness();
    const catalog = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as unknown[];
    const queries = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'eval', 'queries.json'), 'utf8')) as { queries: unknown[] }).queries;
    expect(validateQuerySet(queries, catalog)).toEqual([]);
  });

  it('validateQuerySet: a long-body answer must sit only in its wanted body, deep in a long body (#676)', async () => {
    const { validateQuerySet } = await loadHarness();
    const filler = (n: number) => Array.from({ length: n }, (_, k) => `w${k}`).join(' ');
    const deep = `${filler(600)} the zorbic lattice holds. ${filler(1000)}`;
    const catalog: Entry[] = [
      { id: 'h', title: 'Handbook', semanticSummary: 'how the team works', body: deep },
      { id: 'g', title: 'Other handbook', semanticSummary: 'how another team works', body: filler(1700) },
    ];
    const ok: Query = { class: 'long-body', q: 'a paraphrase of the deep section', want: ['h'], answer: 'zorbic lattice' };
    expect(validateQuerySet([ok], catalog)).toEqual([]);

    const problems = (qs: Query[], cat: Entry[] = catalog) => validateQuerySet(qs, cat).join('\n');
    expect(problems([{ ...ok, answer: undefined }])).toMatch(/needs an "answer" phrase/);
    expect(problems([{ ...ok, q: 'where is the zorbic lattice' }])).toMatch(/contains its answer .* not a paraphrase/);
    expect(problems([{ ...ok, want: ['g'] }])).toMatch(/not in the body of g/);
    expect(problems([{ ...ok, want: ['g'] }])).toMatch(/also appears in h, which is not wanted/);
    // the answer leaks into the title or summary
    expect(problems([ok], [{ ...catalog[0], semanticSummary: 'zorbic lattice notes' }, catalog[1]])).toMatch(/title or semanticSummary of h, so it is not body-only/);
    expect(problems([ok], [{ ...catalog[0], title: 'Zorbic Lattice' }, catalog[1]])).toMatch(/title or semanticSummary of h/);
    // the answer is shallow, or the body is short
    expect(problems([ok], [{ ...catalog[0], body: `the zorbic lattice holds. ${filler(1600)}` }, catalog[1]])).toMatch(/starts at word 1 of h; long-body needs it past word 540/);
    expect(problems([ok], [{ ...catalog[0], body: `${filler(600)} the zorbic lattice holds.` }, catalog[1]])).toMatch(/has 604 words; long-body needs at least 1500/);
  });

  it('the committed long-body set: at least 20 long entries, one distinct query each (#676)', () => {
    const catalog = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as Entry[];
    const long = catalog.filter(e => words(e.body) >= 1500);
    expect(long.length).toBeGreaterThanOrEqual(20);
    const lbq = readQueries().filter(q => q.class === 'long-body');
    expect(lbq.length).toBeGreaterThanOrEqual(20);
    const targets = lbq.flatMap(q => q.want);
    expect(new Set(targets).size).toBe(lbq.length);
    for (const id of targets) expect(long.map(e => e.id)).toContain(id);
  });

  it('the committed fixture is what build-fixture.mjs generates', async () => {
    const mod = (await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'eval', 'build-fixture.mjs')).href)) as { buildCatalog(): unknown[] };
    const committed = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as unknown[];
    expect(committed).toEqual(mod.buildCatalog());
  });
});
