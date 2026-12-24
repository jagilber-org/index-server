/**
 * @vitest-environment jsdom
 *
 * Catalog chart time-window buttons, wired end to end through the real
 * admin.performance.js fetch loop and admin.performance.chart.js renderer
 * (#771).
 *
 * The old green tests only checked active-button styling. These click the
 * real buttons and assert what each click REQUESTS and what span the chart
 * then DRAWS — including a slow response for an earlier click that arrives
 * after a newer one and must not overwrite it.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const JS_DIR = path.resolve(__dirname, '..', 'dashboard', 'client', 'js');
const CHART_JS = fs.readFileSync(path.join(JS_DIR, 'admin.performance.chart.js'), 'utf8');
const PERF_JS = fs.readFileSync(path.join(JS_DIR, 'admin.performance.js'), 'utf8');

const DAY = 86_400_000;
type W = Window & typeof globalThis & Record<string, any>;

interface Pending { url: string; resolve: (body: unknown) => void }

function setup() {
  const w = window as unknown as W;
  document.body.innerHTML = `
    <div id="catalog-history" hidden>
      <canvas id="catalog-history-chart" width="400" height="198"></canvas>
    </div>`;
  const calls: Pending[] = [];
  w.adminAuth = {
    adminFetch: (url: string) => new Promise(resolve => {
      calls.push({ url, resolve: (body) => resolve({ ok: true, json: async () => body }) });
    }),
  };
  w.eval(CHART_JS);
  w.eval(PERF_JS);
  return { w, calls };
}

function sinceOf(url: string): number | null {
  const m = /[?&]since=(\d+)/.exec(url);
  return m ? Number(m[1]) : null;
}

/** A response whose catalog samples run from `since` (or `oldest`) to `until`. */
function bodyFor(url: string, oldest: number) {
  const until = Date.now();
  const since = sinceOf(url) ?? oldest;
  const catalogHistory = [];
  for (let t = since; t <= until; t += Math.max(60_000, Math.floor((until - since) / 50))) {
    catalogHistory.push({ timestamp: t, indexCount: 7, usageTotal: 0, signalCount: 0, retrievedOnly: 0, neverUsed: 7 });
  }
  return {
    success: true,
    data: { samples: [] },
    catalogHistory,
    catalogWindow: {
      since: sinceOf(url), until, maxPoints: 1000, observedCount: catalogHistory.length,
      returnedCount: catalogHistory.length, bucketMs: 0, oldestRetained: oldest, retentionDays: 90, source: 'durable',
    },
  };
}

const flush = () => new Promise(r => setTimeout(r, 0));

function button(label: string): HTMLButtonElement {
  const btn = Array.from(document.querySelectorAll<HTMLButtonElement>('.catalog-chart-tw-btn'))
    .find(b => b.textContent === label);
  if (!btn) throw new Error(`no ${label} button`);
  return btn;
}

describe('catalog chart time-window buttons (#771)', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    const w = window as unknown as W;
    delete w.adminAuth;
    delete w.__catalogChartInstance;
    delete w.__catalogTimeWindow;
    delete w.renderCatalogChart;
  });

  it('requests each window with its own since and a point budget, never only a row limit', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] });
    const { calls } = setup();
    const oldest = Date.now() - 60 * DAY;
    calls[0].resolve(bodyFor(calls[0].url, oldest));
    await flush();

    for (const [label, days] of [['1d', 1], ['7d', 7], ['30d', 30], ['90d', 90]] as const) {
      const before = Date.now();
      button(label).click();
      const call = calls[calls.length - 1];
      expect(call.url).toContain('catalogMaxPoints=1000');
      const since = sinceOf(call.url)!;
      expect(Math.abs(since - (before - days * DAY))).toBeLessThan(5_000);
      call.resolve(bodyFor(call.url, oldest));
      await flush();
      // What is DRAWN: the domain starts at the requested since.
      const inst = (window as unknown as W).__catalogChartInstance;
      expect(inst.domain.start).toBe(since);
      expect(inst.domain.end - inst.domain.start).toBeGreaterThan(days * DAY - 10_000);
    }

    button('All').click();
    const all = calls[calls.length - 1];
    expect(sinceOf(all.url)).toBeNull();
    all.resolve(bodyFor(all.url, oldest));
    await flush();
    expect((window as unknown as W).__catalogChartInstance.domain.start).toBe(oldest);
  });

  it('ignores a slow response for an earlier click that lands after a newer one', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] });
    const { calls } = setup();
    const oldest = Date.now() - 120 * DAY;
    calls[0].resolve(bodyFor(calls[0].url, oldest));
    await flush();

    button('90d').click();
    const slow = calls[calls.length - 1];
    button('1d').click();
    const fast = calls[calls.length - 1];

    fast.resolve(bodyFor(fast.url, oldest));
    await flush();
    slow.resolve(bodyFor(slow.url, oldest));
    await flush();

    const inst = (window as unknown as W).__catalogChartInstance;
    expect(inst.domain.start).toBe(sinceOf(fast.url));
    expect(button('1d').getAttribute('aria-pressed')).toBe('true');
    expect(button('90d').getAttribute('aria-pressed')).toBe('false');
  });
});
