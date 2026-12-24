/**
 * #614: the test worker returns to its event loop between tests.
 *
 * vitest's worker sends `onTaskUpdate` to the main process and arms a 60 s
 * birpc timer (vitest 3.2.7, not configurable for the forks or threads pool).
 * The reply is read in the poll phase. A file whose tests are async in name but
 * synchronous in effect (sync fs, node:sqlite) runs from beforeAll to afterAll
 * as one microtask chain, and the loop never turns: measured idle, 23.4 s for
 * revisionRestorePurge.spec.ts. Under load that passed 60 s (79.9 s), and when
 * the loop did turn, the timers phase ran before the poll phase that would
 * have delivered the reply: `Timeout calling "onTaskUpdate"`, with every test
 * passed. setupEventLoopYield.ts makes each test start after a full turn.
 *
 * The rows: a timer that is already due when a hook or a test ends has fired
 * before the next test starts. Without a turn between them it cannot have.
 *
 * In src/tests/unit/ so both vitest.config.ts (forks) and vitest.config.unit.ts
 * (threads) run it. The fake-timers row is workerEventLoopYieldFakeTimers.spec.ts:
 * timers faked in a beforeAll would leak into these rows.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/** Returns once `ms` have passed, without letting the event loop turn. */
const blockFor = (ms: number): void => { const t = Date.now(); while (Date.now() - t < ms) { /* synchronous */ } };

let firedAfterBeforeAll = false;

beforeAll(() => {
  setTimeout(() => { firedAfterBeforeAll = true; }, 0);
  blockFor(5);
});

describe('#614 the worker yields to its event loop between tests', () => {
  let fired = false;

  it('the first test starts only after a timer that fell due in a synchronous beforeAll has run', () => {
    // The file is started from an IPC callback, inside the poll phase. One setImmediate hop runs in
    // that same iteration's check phase, before any timer: only the second hop is after a timers phase.
    expect(firedAfterBeforeAll, 'no event-loop turn between a synchronous beforeAll and the first test: the hook needs two setImmediate hops, not one (#614)').toBe(true);
  });

  it('a test schedules a timer and returns after it is due, without awaiting it', () => {
    setTimeout(() => { fired = true; }, 0);
    blockFor(5);
    expect(fired, 'fixture: the timer fired inside the synchronous test').toBe(false);
  });

  it('the next test starts only after that timer has run: the loop turned in between', () => {
    expect(fired, 'no event-loop turn between two tests: a worker whose tests never yield cannot read an onTaskUpdate reply until the file ends (#614)').toBe(true);
  });
});

describe('#614 both vitest configs install the hook', () => {
  // Read as text, not imported: importing vitest.config*.ts would load vite into the worker. The rows above
  // catch a missing entry only under the config that is running; these catch either config in either run.
  for (const config of ['vitest.config.ts', 'vitest.config.unit.ts']) {
    it(`${config} lists src/tests/setupEventLoopYield.ts in setupFiles`, () => {
      const text = fs.readFileSync(path.resolve(__dirname, '../../..', config), 'utf8');
      const setupFiles = /setupFiles:\s*\[([^\]]*)\]/.exec(text)?.[1];
      expect(setupFiles, `fixture: no setupFiles array in ${config}`).toBeDefined();
      expect(setupFiles, `${config} does not install the #614 event-loop-yield hook: its workers can sit a whole file without reading an onTaskUpdate reply`).toMatch(/['"]src\/tests\/setupEventLoopYield\.ts['"]/);
    });
  }
});
