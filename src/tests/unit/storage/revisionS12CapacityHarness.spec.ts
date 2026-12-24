/**
 * Epic #668 S12: the capacity harness (scripts/diagnostics/measure-revision-capacity.mjs)
 * runs end to end and its budget check can fail.
 *
 * SLOW (scripts/testing/slow-tests.mjs). The capacity NUMBERS are not asserted
 * here: timings on a shared CI runner are not the §3 hardware class, and the
 * budget verdict belongs to a quiet run on the maintainer's machine (the PR
 * body and design §3 "S12 measured" carry those). What this pins is that the
 * harness drives the real stores, reports every §3 budget row, writes its
 * JSON report, and that a budget it cannot meet turns it red (exit 1), so a
 * green capacity run is evidence.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

const SCRIPT = path.join(process.cwd(), 'scripts', 'diagnostics', 'measure-revision-capacity.mjs');
const SMALL = ['--synthetic', '24', '--revs', '4', '--iters', '30', '--reads', '30', '--cap', '60', '--at-cap', '5'];
let work = '';

beforeAll(() => { work = fs.mkdtempSync(path.join(os.tmpdir(), 'rev668-s12-capacity-')); });
afterAll(() => { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });

function run(args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += String(d); });
    child.stderr.on('data', d => { out += String(d); });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out }));
  });
}

const BUDGET_ROWS = [
  'CAS + capture overhead over today\'s write, p50',
  'CAS + capture p99',
  'SQLite revision bytes on disk ÷ raw snapshot JSON',
  'listRevisions(50) p99 at 4 revisions/entry (SQLite)',
  'getRevision p99 (SQLite)',
  'JSON listRevisions(50) p99 at 24 × 4',
  'JSON startup recovery scan, no intents, at 24 × 4 (max of 20)',
  'at-cap capture (capture + cap prune) p99 vs today\'s p99, same body size, from 60 lifetime edits (sqlite)', // SMALL's --cap 60; --lifetime defaults to it (7f23cc7a)
  'at-cap capture (capture + cap prune) p99 vs today\'s p99, same body size, from 60 lifetime edits (json)', // SMALL's --cap 60; --lifetime defaults to it (7f23cc7a)
  'one-year projection, measured rate, replayed (sqlite)',
  'one-year projection, measured rate, replayed (json)',
];

describe('S12 capacity harness', () => {
  it('drives both real stores, reports every §3 budget row and writes its report', async () => {
    const out = path.join(work, 'report.json');
    const r = await run([...SMALL, '--out', out]);
    expect([0, 1], `harness crashed or misused (exit ${r.code}):\n${r.out.slice(-3000)}`).toContain(r.code);
    for (const row of BUDGET_ROWS) expect(r.out, `budget row "${row}"`).toContain(`| ${row} |`);
    const report = JSON.parse(fs.readFileSync(out, 'utf8')) as { metrics: Record<string, unknown>; verdicts: Array<{ metric: string; ok: boolean }> };
    expect(Object.keys(report.metrics).sort()).toEqual(['cap', 'json', 'project', 'sqlite']);
    expect(report.verdicts.map(v => v.metric)).toEqual(BUDGET_ROWS);
    const sqlite = report.metrics.sqlite as { revisions: number; perEntry: number };
    expect(sqlite.perEntry, 'the fill really reached --revs per entry').toBe(4);
    const cap = report.metrics.cap as Record<string, { at: Record<string, unknown> }>;
    expect(Object.keys(cap.sqlite.at).sort(), 'the cap phase sampled at 50 and at --cap kept').toEqual(['50', '60']);
    const atCap = (cap as unknown as Record<string, { atCap: { edits: number; capture: { n: number }; today: { n: number } } }>);
    for (const b of ['sqlite', 'json']) {
      expect(atCap[b].atCap.edits, `${b}: --at-cap edits made`).toBe(5);
      expect([atCap[b].atCap.capture.n, atCap[b].atCap.today.n], `${b}: one at-cap capture and one today's write per edit`).toEqual([5, 5]);
    }
  }, 300_000);

  it('a budget it cannot meet turns it red: --budget-scale 0.000001 exits 1 and names OUTSIDE rows', async () => {
    const r = await run([...SMALL, '--skip-cap', '--budget-scale', '0.000001']);
    expect(r.code, r.out.slice(-2000)).toBe(1);
    expect(r.out).toMatch(/\*\*OUTSIDE\*\*/);
    expect(r.out).toMatch(/metric\(s\) OUTSIDE the S0 budget/);
  }, 300_000);

  it('usage error exits 2', async () => {
    expect((await run([])).code).toBe(2);
  });
});
