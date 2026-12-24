/**
 * #614: the event-loop-yield hook still runs when a spec fakes timers in a beforeAll.
 *
 * setupEventLoopYield.ts awaits two setImmediate hops before every test. It
 * captures the real setImmediate when it loads, before any spec can install
 * fake timers. Without that capture, a spec that fakes setImmediate in a
 * beforeAll never gets past the hook: a faked setImmediate fires only on
 * vi.advanceTimers*, and the hook times out (hookTimeout: 60 s forks, 15 s
 * threads) before the test. vi.setConfig cannot shorten that here: the setup
 * file's hook keeps the timeout it was registered with.
 *
 * In src/tests/unit/ so both vitest.config.ts and vitest.config.unit.ts run it,
 * and in a file of its own so the faked timers stay out of the other #614 rows.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

describe('#614 the yield hook uses the real setImmediate, whatever a spec fakes', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'Date'] });
  });
  afterAll(() => { vi.useRealTimers(); });

  it('a test runs after a beforeAll that faked setImmediate: the hook did not wait on a faked timer', () => {
    // Reaching this line is the row. If the hook used the faked setImmediate, it would time out first.
    expect(vi.isFakeTimers(), 'fixture: timers are faked for this test').toBe(true);
  });
});
