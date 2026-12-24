// Pure ranking-metric math for the search eval harness (issue #678).
//
// Kept apart from search-eval.mjs so the arithmetic is unit-tested without
// spawning a server (src/tests/unit/searchEvalMetrics.spec.ts). Definitions:
//
//   rank      1-based position of the FIRST result whose id is in `want`;
//             null when no wanted id was returned. Multi-intent queries list
//             several ids and any one of them counts.
//   hit@k     rank !== null && rank <= k
//   MRR       mean of 1/rank (0 for a miss). Bounded by the harness's result
//             limit, so with limit 10 it is MRR@10.
//   zero      queries that returned no results at all
//   latency   nearest-rank percentile, no interpolation

export function firstRelevantRank(resultIds, want) {
  if (!Array.isArray(want) || want.length === 0) {
    throw new Error('firstRelevantRank: want must list at least one id');
  }
  const wanted = new Set(want);
  const idx = resultIds.findIndex(id => wanted.has(id));
  return idx === -1 ? null : idx + 1;
}

export function reciprocalRank(rank) {
  return rank === null ? 0 : 1 / rank;
}

export function hitAtK(rank, k) {
  return rank !== null && rank <= k;
}

export function percentile(values, p) {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.min(idx, sorted.length - 1)];
}

/**
 * @param {{ rank: number|null, resultCount: number, latencyMs: number }[]} scored
 */
export function summarize(scored) {
  const n = scored.length;
  const count = pred => scored.filter(pred).length;
  const latencies = scored.map(s => s.latencyMs);
  return {
    queries: n,
    hitAt1: count(s => hitAtK(s.rank, 1)),
    hitAt3: count(s => hitAtK(s.rank, 3)),
    hitAt10: count(s => hitAtK(s.rank, 10)),
    mrr: n === 0 ? 0 : scored.reduce((sum, s) => sum + reciprocalRank(s.rank), 0) / n,
    zeroResult: count(s => s.resultCount === 0),
    latencyP50Ms: percentile(latencies, 50),
    latencyMaxMs: n === 0 ? Number.NaN : Math.max(...latencies),
  };
}

// Floors a run must meet (eval/thresholds.json). hitAt1Rate / hitAt3Rate are
// hit@k / queries, so a floor survives growth of the query set; mrr is read as
// reported.
export const THRESHOLD_METRICS = {
  hitAt1Rate: s => (s.queries === 0 ? 0 : s.hitAt1 / s.queries),
  hitAt3Rate: s => (s.queries === 0 ? 0 : s.hitAt3 / s.queries),
  mrr: s => s.mrr,
};

function checkMetrics(summary, metricFloors, where, violation) {
  const out = [];
  for (const [metric, floor] of Object.entries(metricFloors)) {
    const read = THRESHOLD_METRICS[metric];
    if (!read) {
      throw new Error(`unknown threshold metric "${metric}" for ${where}; known: ${Object.keys(THRESHOLD_METRICS).join(', ')}`);
    }
    const value = read(summary);
    if (value < floor) out.push({ ...violation, metric, value, floor });
  }
  return out;
}

/**
 * Compare per-mode summaries against per-mode floors. Returns one violation per
 * metric below its floor, plus one for any mode that ran with no floors at all:
 * an empty gate passes everything, so it is reported rather than allowed.
 * An unknown metric name throws, so a typo cannot silently disable a floor.
 *
 * @param {Record<string, ReturnType<typeof summarize>>} summaries
 * @param {Record<string, Record<string, number>>} floors
 */
export function checkThresholds(summaries, floors) {
  const violations = [];
  for (const [mode, summary] of Object.entries(summaries)) {
    const modeFloors = floors[mode];
    if (!modeFloors || Object.keys(modeFloors).length === 0) {
      violations.push({ mode, metric: '(none)', value: null, floor: null });
      continue;
    }
    violations.push(...checkMetrics(summary, modeFloors, `mode ${mode}`, { mode }));
  }
  return violations;
}

/**
 * Per-class floors (#676): classFloors[mode][class][metric]. Checked against
 * the per-class summaries of every mode that ran. Three ways to go red besides
 * a metric below its floor, because each would otherwise pass silently:
 *   - a class with floors that has no queries in the report (dropped from the
 *     query set, or a typo in the class name): metric '(missing)'
 *   - a `required` class with no floors for a mode that ran: metric '(none)'
 *   - an unknown metric name: throws, as for the mode floors
 *
 * @param {Record<string, Record<string, ReturnType<typeof summarize>>>} byClassByMode
 * @param {Record<string, Record<string, Record<string, number>>>} classFloors
 * @param {string[]} [required]
 */
export function checkClassThresholds(byClassByMode, classFloors, required = []) {
  const violations = [];
  for (const [mode, byClass] of Object.entries(byClassByMode)) {
    const modeFloors = classFloors?.[mode] ?? {};
    for (const cls of required) {
      if (!modeFloors[cls] || Object.keys(modeFloors[cls]).length === 0) {
        violations.push({ mode, class: cls, metric: '(none)', value: null, floor: null });
      }
    }
    for (const [cls, floors] of Object.entries(modeFloors)) {
      const summary = byClass[cls];
      if (!summary || summary.queries === 0) {
        violations.push({ mode, class: cls, metric: '(missing)', value: null, floor: null });
        continue;
      }
      violations.push(...checkMetrics(summary, floors, `mode ${mode} class ${cls}`, { mode, class: cls }));
    }
  }
  return violations;
}
