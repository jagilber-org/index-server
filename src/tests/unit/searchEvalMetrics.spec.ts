/**
 * Metric math for the search eval harness (issue #678).
 *
 * scripts/eval/search-metrics.mjs is the arithmetic every #658 child is judged
 * by, so each case below is computed by hand in the comment beside it rather
 * than derived from the implementation. A metric that silently drifts would
 * move every before/after table without any ranking change behind it.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const METRICS = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'eval', 'search-metrics.mjs')).href;

interface ScoredQuery { rank: number | null; resultCount: number; latencyMs: number }
interface Summary {
  queries: number;
  hitAt1: number; hitAt3: number; hitAt10: number;
  mrr: number;
  zeroResult: number;
  latencyP50Ms: number; latencyMaxMs: number;
}
interface MetricsModule {
  firstRelevantRank(resultIds: string[], want: string[]): number | null;
  reciprocalRank(rank: number | null): number;
  hitAtK(rank: number | null, k: number): boolean;
  percentile(values: number[], p: number): number;
  summarize(scored: ScoredQuery[]): Summary;
  checkThresholds(
    summaries: Record<string, Summary>,
    floors: Record<string, Record<string, number>>,
  ): { mode: string; metric: string; value: number | null; floor: number | null }[];
  checkClassThresholds(
    byClassByMode: Record<string, Record<string, Summary>>,
    classFloors: Record<string, Record<string, Record<string, number>>>,
    required?: string[],
  ): { mode: string; class: string; metric: string; value: number | null; floor: number | null }[];
}

async function load(): Promise<MetricsModule> {
  return (await import(METRICS)) as MetricsModule;
}

describe('search eval metrics (#678)', () => {
  it('firstRelevantRank is 1-based and takes the FIRST wanted id', async () => {
    const m = await load();
    expect(m.firstRelevantRank(['a', 'b', 'c'], ['a'])).toBe(1);
    expect(m.firstRelevantRank(['a', 'b', 'c'], ['c'])).toBe(3);
    // multi-intent: either wanted id counts, the earlier one wins -> rank 2
    expect(m.firstRelevantRank(['x', 'b', 'c'], ['c', 'b'])).toBe(2);
    expect(m.firstRelevantRank(['x', 'y'], ['a'])).toBeNull();
    expect(m.firstRelevantRank([], ['a'])).toBeNull();
  });

  it('firstRelevantRank refuses an empty want list instead of scoring it as a miss', async () => {
    const m = await load();
    expect(() => m.firstRelevantRank(['a'], [])).toThrow(/want/);
  });

  it('reciprocalRank and hitAtK', async () => {
    const m = await load();
    expect(m.reciprocalRank(1)).toBe(1);
    expect(m.reciprocalRank(4)).toBe(0.25);
    expect(m.reciprocalRank(null)).toBe(0);
    expect(m.hitAtK(3, 3)).toBe(true);
    expect(m.hitAtK(4, 3)).toBe(false);
    expect(m.hitAtK(null, 10)).toBe(false);
  });

  it('percentile uses nearest-rank (no interpolation)', async () => {
    const m = await load();
    // n=4 sorted [10,20,30,40]: p50 -> ceil(0.5*4)=2nd -> 20; p100 -> 40
    expect(m.percentile([40, 10, 30, 20], 50)).toBe(20);
    expect(m.percentile([40, 10, 30, 20], 100)).toBe(40);
    // n=5 sorted [1,2,3,4,5]: p50 -> ceil(2.5)=3rd -> 3
    expect(m.percentile([5, 1, 4, 2, 3], 50)).toBe(3);
    expect(m.percentile([7], 50)).toBe(7);
    expect(Number.isNaN(m.percentile([], 50))).toBe(true);
  });

  it('summarize on a hand-computed set', async () => {
    const m = await load();
    // ranks 1, 2, 5, null(zero results), null(results but no hit)
    // hit@1 = 1 (rank 1), hit@3 = 2 (ranks 1,2), hit@10 = 3 (ranks 1,2,5)
    // MRR = (1 + 1/2 + 1/5 + 0 + 0) / 5 = 1.7 / 5 = 0.34
    // zeroResult = 1; latencies [5,1,4,2,3] -> p50 3, max 5
    const s = m.summarize([
      { rank: 1, resultCount: 10, latencyMs: 5 },
      { rank: 2, resultCount: 10, latencyMs: 1 },
      { rank: 5, resultCount: 7, latencyMs: 4 },
      { rank: null, resultCount: 0, latencyMs: 2 },
      { rank: null, resultCount: 3, latencyMs: 3 },
    ]);
    expect(s.queries).toBe(5);
    expect(s.hitAt1).toBe(1);
    expect(s.hitAt3).toBe(2);
    expect(s.hitAt10).toBe(3);
    expect(s.mrr).toBeCloseTo(0.34, 10);
    expect(s.zeroResult).toBe(1);
    expect(s.latencyP50Ms).toBe(3);
    expect(s.latencyMaxMs).toBe(5);
  });

  it('a rank beyond 10 counts toward MRR but not hit@10', async () => {
    const m = await load();
    // MRR = (1/11) / 1
    const s = m.summarize([{ rank: 11, resultCount: 20, latencyMs: 1 }]);
    expect(s.hitAt10).toBe(0);
    expect(s.mrr).toBeCloseTo(1 / 11, 10);
  });

  it('reversing a ranking lowers MRR (the property the falsification run relies on)', async () => {
    const m = await load();
    const results = ['want', 'b', 'c', 'd'];
    const forward = m.firstRelevantRank(results, ['want']);
    const reversed = m.firstRelevantRank([...results].reverse(), ['want']);
    expect(forward).toBe(1);
    expect(reversed).toBe(4);
    expect(m.reciprocalRank(reversed)).toBeLessThan(m.reciprocalRank(forward));
  });
});

describe('checkThresholds: the gate that lets a ranking regression fail the run', () => {
  // keyword baseline shape: 23 of 43 at rank 1, MRR 0.535
  const kw = { queries: 43, hitAt1: 23, hitAt3: 23, hitAt10: 23, mrr: 0.535, zeroResult: 20, latencyP50Ms: 9, latencyMaxMs: 17 };

  it('passes when every metric meets its floor, including exactly at the floor', async () => {
    const m = await load();
    // hitAt1Rate = 23/43 = 0.53488...; a floor of exactly 23/43 must pass
    expect(m.checkThresholds({ keyword: kw }, { keyword: { hitAt1Rate: 23 / 43, mrr: 0.535 } })).toEqual([]);
  });

  it('reports each metric below its floor, with the value and the floor', async () => {
    const m = await load();
    // drop-top on keyword: nothing at rank 1, MRR 0
    const broken = { ...kw, hitAt1: 0, hitAt3: 0, hitAt10: 0, mrr: 0 };
    const v = m.checkThresholds({ keyword: broken }, { keyword: { hitAt1Rate: 0.5, mrr: 0.5 } });
    expect(v).toEqual([
      { mode: 'keyword', metric: 'hitAt1Rate', value: 0, floor: 0.5 },
      { mode: 'keyword', metric: 'mrr', value: 0, floor: 0.5 },
    ]);
  });

  it('fails a mode that ran with no floors, so the gate cannot be silently empty', async () => {
    const m = await load();
    const v = m.checkThresholds({ keyword: kw, hybrid: kw }, { keyword: { hitAt1Rate: 0.5, mrr: 0.5 } });
    expect(v).toEqual([{ mode: 'hybrid', metric: '(none)', value: null, floor: null }]);
  });

  it('throws on an unknown metric name, so a typo cannot disable a floor', async () => {
    const m = await load();
    expect(() => m.checkThresholds({ keyword: kw }, { keyword: { hitAt1: 0.5 } })).toThrow(/unknown threshold metric "hitAt1"/);
  });
});

describe('checkClassThresholds: per-class floors (#676 S0)', () => {
  // long-body keyword baseline shape: 20 queries, hit@1 5, hit@3 9, MRR 0.38
  const lb = { queries: 20, hitAt1: 5, hitAt3: 9, hitAt10: 14, mrr: 0.38, zeroResult: 0, latencyP50Ms: 9, latencyMaxMs: 12 };
  const para = { queries: 13, hitAt1: 8, hitAt3: 8, hitAt10: 10, mrr: 0.5, zeroResult: 0, latencyP50Ms: 9, latencyMaxMs: 12 };
  const floors = { keyword: { 'long-body': { hitAt3Rate: 0.4, mrr: 0.35 } } };

  it('passes at and above the floor; hitAt3Rate is hit@3 / queries', async () => {
    const m = await load();
    // 9/20 = 0.45 >= 0.4; exactly 8/20 = 0.4 must pass too
    expect(m.checkClassThresholds({ keyword: { paraphrase: para, 'long-body': lb } }, floors, ['long-body'])).toEqual([]);
    expect(m.checkClassThresholds({ keyword: { 'long-body': { ...lb, hitAt3: 8 } } }, floors)).toEqual([]);
  });

  it('reports a seeded long-body regression, with the class, value and floor', async () => {
    const m = await load();
    // 7/20 = 0.35 < 0.4; MRR 0.2 < 0.35. The other class is ungated and ignored.
    const v = m.checkClassThresholds({ keyword: { paraphrase: { ...para, hitAt3: 0 }, 'long-body': { ...lb, hitAt3: 7, mrr: 0.2 } } }, floors);
    expect(v).toEqual([
      { mode: 'keyword', class: 'long-body', metric: 'hitAt3Rate', value: 0.35, floor: 0.4 },
      { mode: 'keyword', class: 'long-body', metric: 'mrr', value: 0.2, floor: 0.35 },
    ]);
  });

  it('fails a class that has floors but is missing from the report (dropped, or a typo)', async () => {
    const m = await load();
    expect(m.checkClassThresholds({ keyword: { paraphrase: para } }, floors)).toEqual([
      { mode: 'keyword', class: 'long-body', metric: '(missing)', value: null, floor: null },
    ]);
    expect(m.checkClassThresholds({ keyword: { 'long-body': { ...lb, queries: 0 } } }, floors)).toEqual([
      { mode: 'keyword', class: 'long-body', metric: '(missing)', value: null, floor: null },
    ]);
  });

  it('fails a mode that ran with no floors for a required class', async () => {
    const m = await load();
    const v = m.checkClassThresholds({ keyword: { 'long-body': lb }, semantic: { 'long-body': lb } }, floors, ['long-body']);
    expect(v).toEqual([{ mode: 'semantic', class: 'long-body', metric: '(none)', value: null, floor: null }]);
    // an empty floor object is no gate either
    const empty = m.checkClassThresholds({ keyword: { 'long-body': lb } }, { keyword: { 'long-body': {} } }, ['long-body']);
    expect(empty).toEqual([{ mode: 'keyword', class: 'long-body', metric: '(none)', value: null, floor: null }]);
  });

  it('ignores floors for a mode that did not run', async () => {
    const m = await load();
    expect(m.checkClassThresholds({ keyword: { 'long-body': lb } }, { ...floors, semantic: { 'long-body': { mrr: 0.9 } } })).toEqual([]);
  });

  it('throws on an unknown metric name', async () => {
    const m = await load();
    expect(() => m.checkClassThresholds({ keyword: { 'long-body': lb } }, { keyword: { 'long-body': { hitAt3: 0.4 } } }))
      .toThrow(/unknown threshold metric "hitAt3" for mode keyword class long-body/);
  });
});
