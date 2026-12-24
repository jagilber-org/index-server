'use strict';

const PASSIVE_WORKLOADS = Object.freeze([
  Object.freeze({ name: 'status', method: 'GET', path: '/api/status', validate: (payload) => payload?.status === 'online' }),
  Object.freeze({ name: 'catalog-list', method: 'GET', path: '/api/instructions', validate: (payload) => payload?.success === true && Number.isInteger(payload?.count) }),
  Object.freeze({ name: 'categories', method: 'GET', path: '/api/instructions_categories', validate: (payload) => payload?.success === true && Number.isFinite(payload?.count) }),
  Object.freeze({ name: 'known-entry', method: 'GET', path: '/api/instructions/002-content-model', validate: (payload) => payload?.success === true && instructionId(payload) === '002-content-model' }),
]);

const PASSIVE_PATHS = [
  /^\/api\/status$/,
  /^\/api\/instructions$/,
  /^\/api\/instructions_categories$/,
  /^\/api\/instructions\/[a-z0-9](?:[a-z0-9-_]{0,118}[a-z0-9])?$/,
];

function assertPassiveWorkloads(workloads) {
  for (const workload of workloads) {
    const method = String(workload.method ?? 'GET').toUpperCase();
    const path = String(workload.path ?? '');
    if (method !== 'GET' || path.includes('?') || !PASSIVE_PATHS.some((pattern) => pattern.test(path))) {
      throw new Error(`Workload '${workload.name ?? 'unnamed'}' is not passive: ${method} ${path}`);
    }
  }
}

function percentile(sorted, percent) {
  if (!Array.isArray(sorted) || sorted.length === 0) return 0;
  const rank = Math.ceil((percent / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function summarize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { samples: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const round = (value) => +value.toFixed(3);
  return {
    samples: sorted.length,
    minMs: round(sorted[0]),
    meanMs: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    maxMs: round(sorted.at(-1)),
  };
}

function compareCatalogs(left, right) {
  const leftCount = Number(left?.count ?? 0);
  const rightCount = Number(right?.count ?? 0);
  const countDelta = rightCount - leftCount;
  const countDeltaPercent = leftCount === 0 ? 0 : +((countDelta / leftCount) * 100).toFixed(2);
  const responseBytesDelta = Number(right?.responseBytes ?? 0) - Number(left?.responseBytes ?? 0);
  const warnings = [];
  if (countDelta !== 0) warnings.push(`Catalog counts differ (left=${leftCount}, right=${rightCount}).`);
  const relativeDrift = Math.abs(countDelta) / Math.max(1, leftCount, rightCount);
  if (relativeDrift > 0.05) warnings.push('Catalog count drift exceeds 5%; latency comparison is not representative.');
  return {
    comparable: leftCount > 0 && rightCount > 0 && relativeDrift <= 0.05,
    exactCountMatch: countDelta === 0,
    countDelta,
    countDeltaPercent,
    responseBytesDelta,
    warnings,
  };
}

function validateWorkloadResponse(name, statusCode, payload, expectedEntryId = '002-content-model') {
  if (statusCode !== 200) throw new Error(`${name} returned HTTP ${statusCode}`);
  let valid = false;
  switch (name) {
    case 'status': valid = payload?.status === 'online'; break;
    case 'catalog-list': valid = payload?.success === true && Number.isInteger(payload?.count); break;
    case 'categories': valid = payload?.success === true && Number.isFinite(payload?.count); break;
    case 'known-entry': valid = payload?.success === true && instructionId(payload) === expectedEntryId; break;
    default: throw new Error(`Unknown workload '${name}'`);
  }
  if (!valid) throw new Error(`${name} response validation failed`);
  return payload;
}

function instructionId(payload) {
  return payload?.content?.id ?? payload?.instruction?.id ?? payload?.id;
}

module.exports = {
  PASSIVE_WORKLOADS,
  assertPassiveWorkloads,
  compareCatalogs,
  instructionId,
  percentile,
  summarize,
  validateWorkloadResponse,
};
