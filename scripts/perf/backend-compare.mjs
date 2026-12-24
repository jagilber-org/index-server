#!/usr/bin/env node

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import benchmarkCore from './backend-compare-core.cjs';

const {
  PASSIVE_WORKLOADS,
  assertPassiveWorkloads,
  compareCatalogs,
  instructionId,
  summarize,
  validateWorkloadResponse,
} = benchmarkCore;

function parseArgs(argv) {
  const args = {
    samples: 60,
    warmups: 5,
    leftLabel: 'json',
    rightLabel: 'sqlite',
    entryId: '002-content-model',
    insecure: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === '--insecure') { args.insecure = true; continue; }
    if (token === '--help' || token === '-h') { args.help = true; continue; }
    if (!token.startsWith('--')) throw new Error(`Unexpected argument '${token}'`);
    const key = token.slice(2).replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    const value = argv[++index];
    if (value === undefined) throw new Error(`Missing value for ${token}`);
    args[key] = value;
  }
  args.samples = positiveInteger(args.samples, '--samples');
  args.warmups = nonNegativeInteger(args.warmups, '--warmups');
  return args;
}

function positiveInteger(value, name) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function nonNegativeInteger(value, name) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative integer`);
  return parsed;
}

function buildWorkloads(entryId) {
  const workloads = PASSIVE_WORKLOADS.map((workload) => ({ ...workload }));
  const knownEntry = workloads.find((workload) => workload.name === 'known-entry');
  knownEntry.path = `/api/instructions/${entryId}`;
  knownEntry.validate = (payload) => payload?.success === true && instructionId(payload) === entryId;
  assertPassiveWorkloads(workloads);
  return workloads;
}

function createRequester(baseUrl, insecure) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol)) throw new Error(`Unsupported URL protocol: ${base.protocol}`);
  const transport = base.protocol === 'https:' ? https : http;
  const agent = base.protocol === 'https:'
    ? new https.Agent({ keepAlive: true, maxSockets: 2, rejectUnauthorized: !insecure })
    : new http.Agent({ keepAlive: true, maxSockets: 2 });

  return {
    async request(path) {
      return new Promise((resolve, reject) => {
        const started = performance.now();
        const request = transport.get(new URL(path, base), { agent }, (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            const body = Buffer.concat(chunks);
            let payload;
            try { payload = JSON.parse(body.toString('utf8')); }
            catch { return reject(new Error(`${path} returned non-JSON content`)); }
            resolve({
              elapsedMs: performance.now() - started,
              statusCode: response.statusCode ?? 0,
              responseBytes: body.length,
              payload,
            });
          });
        });
        request.setTimeout(30_000, () => request.destroy(new Error(`${path} timed out`)));
        request.on('error', reject);
      });
    },
    close() { agent.destroy(); },
  };
}

async function inspectTarget(label, requester) {
  const status = await requester.request('/api/status');
  validateWorkloadResponse('status', status.statusCode, status.payload);
  const catalog = await requester.request('/api/instructions');
  validateWorkloadResponse('catalog-list', catalog.statusCode, catalog.payload);
  const sqlite = await requester.request('/api/sqlite/info');
  if (sqlite.statusCode !== 200 || sqlite.payload?.success !== true) throw new Error(`${label} sqlite info validation failed`);
  return {
    label,
    version: status.payload.version ?? 'unknown',
    backend: sqlite.payload.active === true ? 'sqlite' : 'json',
    instructionsDir: status.payload.paths?.instructionsDir,
    catalog: { count: catalog.payload.count, responseBytes: catalog.responseBytes },
    sqlite: sqlite.payload.active === true ? {
      journalMode: sqlite.payload.pragmas?.journalMode,
      instructions: sqlite.payload.tableStats?.instructions,
    } : undefined,
  };
}

function relativePercent(right, left) {
  if (left === 0) return 0;
  return +((((right / left) - 1) * 100).toFixed(1));
}

export async function runComparison(options) {
  const workloads = buildWorkloads(options.entryId ?? '002-content-model');
  const targetConfigs = [
    { key: 'left', label: options.leftLabel ?? 'left', url: options.leftUrl },
    { key: 'right', label: options.rightLabel ?? 'right', url: options.rightUrl },
  ];
  for (const target of targetConfigs) if (!target.url) throw new Error(`Missing ${target.key} URL`);
  const requesters = Object.fromEntries(targetConfigs.map((target) => [target.key, createRequester(target.url, options.insecure === true)]));

  try {
    const targets = {};
    for (const target of targetConfigs) targets[target.key] = await inspectTarget(target.label, requesters[target.key]);
    const catalogComparison = compareCatalogs(targets.left.catalog, targets.right.catalog);
    const warnings = [...catalogComparison.warnings];
    if (targets.left.version !== targets.right.version) warnings.push(`Server versions differ (left=${targets.left.version}, right=${targets.right.version}).`);
    if (targets.left.backend === targets.right.backend) warnings.push(`Both targets use '${targets.left.backend}'; this is not a cross-backend comparison.`);

    const results = {};
    for (const workload of workloads) {
      for (let warmup = 0; warmup < options.warmups; warmup++) {
        for (const target of targetConfigs) {
          const response = await requesters[target.key].request(workload.path);
          validateWorkloadResponse(workload.name, response.statusCode, response.payload, options.entryId);
        }
      }
      const timings = { left: [], right: [] };
      const responseBytes = { left: new Set(), right: new Set() };
      for (let sample = 0; sample < options.samples; sample++) {
        const order = sample % 2 === 0 ? targetConfigs : [...targetConfigs].reverse();
        for (const target of order) {
          const response = await requesters[target.key].request(workload.path);
          validateWorkloadResponse(workload.name, response.statusCode, response.payload, options.entryId);
          timings[target.key].push(response.elapsedMs);
          responseBytes[target.key].add(response.responseBytes);
        }
      }
      const left = { ...summarize(timings.left), responseBytes: [...responseBytes.left] };
      const right = { ...summarize(timings.right), responseBytes: [...responseBytes.right] };
      results[workload.name] = {
        left,
        right,
        comparison: {
          rightVsLeftP50Percent: relativePercent(right.p50Ms, left.p50Ms),
          rightVsLeftP95Percent: relativePercent(right.p95Ms, left.p95Ms),
        },
      };
    }

    return {
      schemaVersion: 1,
      measuredAt: new Date().toISOString(),
      methodology: {
        kind: 'warm-live-dashboard-read',
        warmups: options.warmups,
        samplesPerTarget: options.samples,
        scheduling: 'sequential-interleaved',
        transport: 'HTTP(S) keep-alive',
        passiveRoutesOnly: true,
      },
      targets,
      catalogComparison,
      warnings,
      results,
      limitations: [
        'Measures warm dashboard/API reads from loaded index state, not cold startup or raw storage scans.',
        'Does not measure writes, migration duration, backup/restore, crash recovery, or concurrent writer behavior.',
        'Do not infer backend superiority when catalog counts, versions, hosts, or feature flags differ materially.',
      ],
    };
  } finally {
    for (const requester of Object.values(requesters)) requester.close();
  }
}

function printHelp() {
  console.log(`Usage: node scripts/perf/backend-compare.mjs --left-url <url> --right-url <url> [options]\n\nOptions:\n  --left-label <name>    Label for the left target (default: json)\n  --right-label <name>   Label for the right target (default: sqlite)\n  --entry-id <id>        Known instruction used for direct retrieval\n  --samples <n>          Measured samples per workload and target (default: 60)\n  --warmups <n>          Warmup requests per workload and target (default: 5)\n  --output <path>        Write the JSON report to a file\n  --insecure             Accept self-signed HTTPS certificates\n\nThe benchmark is passive but warm-cache only. It does not test startup, migration, writes, or recovery.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return; }
  const report = await runComparison(args);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.output) fs.writeFileSync(args.output, json, 'utf8');
  process.stdout.write(json);
  if (!report.catalogComparison.comparable) process.exitCode = 2;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().catch((error) => {
  console.error(`[backend-compare] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
