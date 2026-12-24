/**
 * Epic #668 S12 (plan S12 "max-size bodies at bodyWarnLength" and "an
 * edit-loop abuse that hits the 1000 hard cap: WARN plus audit, bounded
 * storage"; design §3 "one abusive id, 50,000-char body, at the cap",
 * §10.2, §11.2 "A malicious or runaway edit loop").
 *
 * SLOW (scripts/testing/slow-tests.mjs): 1,010 max-size captured edits per
 * backend through the public add-overwrite handler, about 100 MB of history
 * each (~5 min on JSON). S8's revisionRetention.spec.ts proves the 999/1000/1001 boundary on
 * seeded records; these rows drive the same bound end to end, with the
 * largest body the server accepts, and measure the bytes it leaves.
 *
 *   - a body of exactly bodyWarnLength is captured whole, pages back
 *     byte-exact through getRevision, and diffs within the response bound;
 *     one character more is refused as `body_too_large` and captures nothing;
 *   - the edit loop, with NO retention pass (Morpheus R-A on #818: the cap is
 *     enforced at capture time): the id keeps exactly the hard cap, oldest
 *     pruned first, with ONE log('WARN') and ONE `revision_hard_cap` audit
 *     row (counts, no content) for the whole loop, and the hard-cap counter
 *     counts every pruned revision (10); integrity clean;
 *   - a retention pass after the loop finds nothing left to cap, and resets
 *     the WARN throttle: the next capture-time cap prune warns and audits
 *     once more, and later ones in the same interval do not;
 *   - at the cap the id's bytes reproduce the corrected §3 figure (R-B):
 *     N·B + c·N·(L − (N − 1)/2), measured 101,098,402 B at L = 1,010.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const spies = vi.hoisted(() => ({ log: vi.fn(), logAudit: vi.fn() }));
vi.mock('../../../services/logger', async orig => ({ ...(await orig<Record<string, unknown>>()), log: spies.log }));
vi.mock('../../../services/auditLog', async orig => ({ ...(await orig<Record<string, unknown>>()), logAudit: spies.logAudit }));

import { getRuntimeConfig, reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { SqliteStore } from '../../../services/storage/sqliteStore.js';
import { pruneRevisions } from '../../../services/storage/revisionRetention.js';
import { getCounters } from '../../../services/features.js';
import { verifyRevisionIntegrity } from '../../../services/storage/revisionIntegrity.js';
import { revisionsRoot } from '../../../services/storage/revisionPaths.js';
import type { IInstructionStore } from '../../../services/storage/types.js';
import {
  ENV_KEYS, TMP, type BackendName, type Catalog, type Rec,
  call, closeAll, create, dispatch, enterCatalog, refresh, setFlag,
} from '../../helpers/revisionS9Harness.js';

const saved: Record<string, string | undefined> = {};
const CAP = 1000;
const EDITS = CAP + 10;
/**
 * §3 as corrected by S12 (R-B): one abusive id, 50,000-char body, at the cap after 1,010 lifetime
 * auto-bump edits holds 101,098,402 B of snapshots (both backends). The S0 figure was 51.9 MB.
 */
const AT_CAP_BYTES = 101_098_402;
/** Edits after the pass that resets the WARN throttle (R-A 3). */
const MORE = 3;
const HARD_CAP_COUNTER = 'revisions:hardCap';

/**
 * The cap notice's own text (Morpheus round 2 (3b) on #818): a bare /hard cap/ also matched the
 * capture-time failure WARN below, so a loop whose cap prune failed could still pass the one-WARN row.
 */
const hardCapWarns = (id: string): unknown[][] => spies.log.mock.calls.filter(c => c[0] === 'WARN' && String(c[1]).includes('over the hard cap of') && String(c[1]).includes(`"${id}"`));
/** The `catch` in capAfterCapture: a capture-time cap prune that threw. */
const hardCapFailureWarns = (id: string): unknown[][] => spies.log.mock.calls.filter(c => c[0] === 'WARN' && String(c[1]).includes(`capture-time hard cap for "${id}" failed`));
const hardCapAudits = (id: string): unknown[][] => spies.logAudit.mock.calls.filter(c => c[0] === 'revision_hard_cap' && c[1] === id);
const counter = (): number => getCounters()[HARD_CAP_COUNTER] ?? 0;
async function edit(n: number, len: number): Promise<void> {
  const r = await call('index_add', { entry: { id: 'abuse', title: 'T:abuse', body: body(n, len), priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, overwrite: true, lax: true });
  if (r.error) throw new Error(`edit ${n} refused: ${JSON.stringify(r).slice(0, 300)}`);
  refresh();
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  forceBootstrapConfirmForTests('s12-revision-abuse');
});

afterAll(() => {
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
});

/** A body of exactly `len` characters, 1,000 lines, every line naming edit `n`. */
function body(n: number, len: number): string {
  const lines = Array.from({ length: 1000 }, (_, l) => `edit ${n} line ${l} `.padEnd(Math.floor(len / 1000) - 1, '.'));
  const b = lines.join('\n');
  return b + 'z'.repeat(len - b.length);
}

function openStore(c: Catalog): IInstructionStore {
  closeAll();
  return c.backend === 'sqlite' ? new SqliteStore(c.dbPath!) : new JsonFileStore(c.dir);
}

function dirBytes(d: string): number {
  if (!fs.existsSync(d)) return 0;
  let n = 0;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    n += e.isDirectory() ? dirBytes(p) : fs.statSync(p).size;
  }
  return n;
}

for (const backend of ['json', 'sqlite'] as BackendName[]) {
  describe(`S12 max-size bodies and the edit-loop abuse (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;
    let max = 0;
    let keptAfterLoop = -1;
    let numsAfterLoop: number[] = [];
    let loopWarns: unknown[][] = [];
    let loopFailureWarns: unknown[][] = [];
    let loopAudits: unknown[][] = [];
    let loopCounter = -1;
    let loopFindings: unknown[] = [];
    let loopMs = 0;
    let afterPassBytes = -1;
    let afterPassDiskBytes = -1;

    beforeAll(async () => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `s12-abuse-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      setFlag(true);
      cat = enterCatalog(sandbox, 'cat', backend);
      max = getRuntimeConfig().index.bodyWarnLength;
      expect(getRuntimeConfig().revision.hardCapPerEntry ?? CAP, 'the default hard cap').toBe(CAP);
      // The loop: EDITS max-size overwrites of one id through the public handler.
      const t0 = Date.now();
      await create('abuse', { body: body(0, max) });
      spies.log.mockClear(); spies.logAudit.mockClear();
      const counter0 = counter();
      for (let n = 1; n <= EDITS; n++) {
        await edit(n, max);
        // A resolved await is a microtask: without a macrotask turn the worker never answers vitest's
        // RPC heartbeat during this loop ("Timeout calling onTaskUpdate", measured on the first run).
        await new Promise(r => setImmediate(r));
      }
      loopMs = Date.now() - t0;
      loopWarns = hardCapWarns('abuse');
      loopFailureWarns = hardCapFailureWarns('abuse');
      loopAudits = hardCapAudits('abuse');
      loopCounter = counter() - counter0;
      // No retention pass has run: nothing in this file calls pruneRevisions before this point, and the
      // harness does not start the scheduler.
      const s = openStore(cat);
      try {
        numsAfterLoop = s.revisionAccess().history.revisionNumbers('abuse');
        keptAfterLoop = numsAfterLoop.length;
        loopFindings = verifyRevisionIntegrity(s, cat.dir).findings;
      } finally { s.close(); }
    }, 900_000);

    afterAll(() => {
      closeAll();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    it('fixture: every edit was a max-size body and captured one revision', () => {
      expect(max, 'bodyWarnLength default').toBe(50_000);
      expect(keptAfterLoop, `kept after ${EDITS} captured edits, no pass yet (${loopMs} ms for the loop)`).toBeGreaterThanOrEqual(CAP);
    });

    it('a body of exactly bodyWarnLength is captured whole and pages back byte-exact; diffRevisions stays bounded', async () => {
      const r1 = await dispatch('getRevision', { id: 'abuse', revision: EDITS, bodyOffset: 0, bodyLimit: 1 });
      expect(r1.error, JSON.stringify(r1).slice(0, 300)).toBeUndefined();
      expect(r1.bodyLength, 'the newest kept revision holds the full max-size body').toBe(max);
      let paged = '';
      for (let off = 0; off < max; off += 12_000) {
        const r = await dispatch('getRevision', { id: 'abuse', revision: EDITS, bodyOffset: off, bodyLimit: 12_000 });
        paged += String(((r.entry as Rec).body));
      }
      expect(paged, 'pages reassemble the captured body exactly').toBe(body(EDITS - 1, max));
      const d = await dispatch('diffRevisions', { id: 'abuse', from: EDITS - 1, to: 'current' });
      expect(d.error, JSON.stringify(d).slice(0, 300)).toBeUndefined();
      expect((d.body as Rec).changed).toBe(true);
      expect((d.body as Rec).truncated, 'every one of 1,000 lines changed: the 200-line default cuts the diff').toBe(true);
      expect(JSON.stringify(d).length, 'the diff response stays bounded, far under two max-size bodies').toBeLessThan(2 * max);
    });

    it('one character over bodyWarnLength is refused and captures nothing', async () => {
      const before = (await dispatch('listRevisions', { id: 'abuse', limit: 1 })).total;
      const r = await call('index_add', { entry: { id: 'abuse', title: 'T:abuse', body: body(9999, max + 1), priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, overwrite: true, lax: true });
      refresh();
      // Pinned to the handler's code (Morpheus round 2 (4) on #818): with the handler check off (M7) the
      // store write refuses instead, as an opaque `write_failed` (measured on both backends).
      expect(r.error, `refused as body_too_large: ${JSON.stringify(r).slice(0, 300)}`).toBe('body_too_large');
      expect(r.success).toBe(false);
      expect((await dispatch('listRevisions', { id: 'abuse', limit: 1 })).total, 'no revision captured by a refused write').toBe(before);
    });

    it(`the per-id bound holds before any retention pass: ${EDITS} edits keep exactly ${CAP}, oldest pruned first, integrity clean (R-A 1, 5)`, () => {
      // R-A: "when a capturing write returns, the id's kept revisions are <= HARD_CAP_PER_ENTRY". Before
      // R-A the cap waited for the retention pass (CLEANUP_INTERVAL_MS, 24 h by default): 1,010 kept.
      expect(keptAfterLoop, 'revisions kept by one id right after the loop, no pass run').toBe(CAP);
      expect(numsAfterLoop[0], 'the oldest were pruned first').toBe(EDITS - CAP + 1);
      expect(numsAfterLoop[numsAfterLoop.length - 1], 'the newest kept is the last displaced revision').toBe(EDITS);
      expect(loopFindings, 'the capture-time prune is prefix-only and anchored').toEqual([]);
    });

    it(`capture-time cap over ${EDITS} edits, no pass: exactly one WARN, one audit row (counts only), and a counter of ${EDITS - CAP} (R-A 3, 5)`, () => {
      expect(loopWarns, `hard-cap WARNs for the id during the loop: ${JSON.stringify(loopWarns).slice(0, 400)}`).toHaveLength(1);
      expect(loopFailureWarns, `capture-time cap failures for the id during the loop: ${JSON.stringify(loopFailureWarns).slice(0, 400)}`).toEqual([]);
      expect(loopAudits, 'revision_hard_cap audit rows for the id during the loop').toHaveLength(1);
      expect(JSON.stringify(loopAudits[0]), 'the audit row carries counts, never content').not.toMatch(/edit \d+ line/);
      expect(loopCounter, `${HARD_CAP_COUNTER} counts every pruned revision, not every WARN`).toBe(EDITS - CAP);
    });

    it('a retention pass after the loop finds nothing left to cap; the next capture-time cap prune warns once more, later ones in the interval do not (R-A 3)', async () => {
      spies.log.mockClear(); spies.logAudit.mockClear();
      let s = openStore(cat);
      try {
        const report = pruneRevisions(s, { dryRun: false });
        // Read before this row's assertions, so the R-B bytes row below does not inherit an R-A red.
        afterPassBytes = s.revisionAccess().history.stats('abuse').bytes;
        if (backend === 'json') afterPassDiskBytes = dirBytes(path.join(revisionsRoot(cat.dir), 'abuse'));
        expect(report.pruned, 'the pass prunes nothing: capture already held the cap').toEqual([]);
        expect(report.hardCapped, 'and caps nothing').toEqual([]);
        expect(hardCapWarns('abuse'), 'and warns nothing').toEqual([]);
        expect(hardCapAudits('abuse'), 'and audits nothing').toEqual([]);
      } finally { s.close(); }

      // The pass reset the throttle: MORE further edits each prune one revision, and only the first warns.
      const c0 = counter();
      for (let k = 1; k <= MORE; k++) await edit(EDITS + k, max);
      expect(hardCapWarns('abuse'), 'one WARN for the first capture-time cap prune after the pass').toHaveLength(1);
      expect(hardCapFailureWarns('abuse'), 'and no capture-time cap failure').toEqual([]);
      expect(hardCapAudits('abuse'), 'one audit row for it').toHaveLength(1);
      expect(counter() - c0, 'the counter counts each of the MORE pruned revisions').toBe(MORE);
      s = openStore(cat);
      try {
        const nums = s.revisionAccess().history.revisionNumbers('abuse');
        expect(nums.length, 'still exactly the cap').toBe(CAP);
        expect(nums[nums.length - 1], 'the newest kept is the last displaced revision').toBe(EDITS + MORE);
        expect(verifyRevisionIntegrity(s, cat.dir).findings, 'integrity clean').toEqual([]);
      } finally { s.close(); }
    });

    it(`at the cap, one id's history reproduces the corrected §3 figure: ${AT_CAP_BYTES.toLocaleString('en-US')} B after ${EDITS} edits (R-B)`, () => {
      // Every snapshot carries the entry's whole changeLog, and each overwrite appends an auto-bump entry
      // (~97 B), so snapshot k is 51,690 B + k·c and the kept 1,000 grow with the lifetime edit count.
      // Read after the pass in the row above, before its MORE edits.
      expect(afterPassBytes, 'fixture: the pass ran').toBeGreaterThan(CAP * max);
      expect(Math.abs(afterPassBytes / AT_CAP_BYTES - 1), `stored snapshot bytes at the cap: ${afterPassBytes}`).toBeLessThanOrEqual(0.005);
      // JSON revision files hold record metadata and pretty-printed JSON: 124,363,013 B on disk (1.23x) measured 2026-11-19.
      if (backend === 'json') expect(afterPassDiskBytes / AT_CAP_BYTES, `JSON files on disk: ${afterPassDiskBytes} B`).toBeLessThanOrEqual(1.25);
    });
  });
}
