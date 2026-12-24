/**
 * Dashboard client modules start setInterval timers when they load, and keep
 * most handles private. In a jsdom spec such a timer outlives the test; if the
 * worker is still alive when it fires, after the environment is torn down, the
 * callback touches `document` and the run fails with "document is not defined"
 * (#867 round 4). Install this before a module is evaluated; the returned stop
 * function clears every interval started since and restores the originals.
 */
export function trackIntervals(): () => number {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const live = new Set<ReturnType<typeof setInterval>>();
  globalThis.setInterval = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const h = realSet(fn, ms, ...args);
    live.add(h);
    return h;
  }) as typeof setInterval;
  globalThis.clearInterval = ((h?: ReturnType<typeof setInterval>) => {
    if (h !== undefined) live.delete(h);
    realClear(h);
  }) as typeof clearInterval;
  return () => {
    const n = live.size;
    for (const h of live) realClear(h);
    live.clear();
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
    return n;
  };
}
