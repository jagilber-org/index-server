/**
 * @vitest-environment jsdom
 *
 * Performance chart client tests — issue #525.
 *
 * Tests the themeVar() helper (admin.utils.js) and the index growth
 * timeline chart renderer (admin.performance.chart.js).
 *
 * Follows the eval-into-jsdom pattern from dashboardNavBubbles.spec.ts.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const UTILS_JS = path.resolve(__dirname, '..', 'dashboard', 'client', 'js', 'admin.utils.js');
const CHART_JS = path.resolve(__dirname, '..', 'dashboard', 'client', 'js', 'admin.performance.chart.js');

const utilsSource = fs.readFileSync(UTILS_JS, 'utf8');

let chartSource: string | null = null;
try {
  chartSource = fs.readFileSync(CHART_JS, 'utf8');
} catch {
  // file does not exist yet
}

type W = Window & typeof globalThis & Record<string, any>;

function buildPerformanceDom(): W {
  const w = window as unknown as W;
  document.body.innerHTML = `
    <div class="admin-container">
      <div class="admin-card">
        <div id="performance-stats" class="metrics-list">
          <div class="stat-row"><span class="stat-label">Total Connections</span><span class="stat-value">2</span></div>
          <div class="stat-row"><span class="stat-label">Error Rate</span><span class="stat-value">0.00%</span></div>
          <div class="stat-row"><span class="stat-label">Response Time</span><span class="stat-value">1.1ms</span></div>
        </div>
        <div id="catalog-history">
          <canvas id="catalog-history-chart" width="400" height="120"></canvas>
        </div>
      </div>
    </div>
  `;
  w.adminAuth = {
    adminFetch: async () => ({ ok: true, json: async () => ({ success: true, data: { samples: [] }, catalogHistory: [] }) }),
  };
  return w;
}

function loadUtils(): W {
  const w = buildPerformanceDom();
  w.eval(utilsSource);
  return w;
}

function loadChart(w: W): W {
  if (!chartSource) throw new Error('admin.performance.chart.js does not exist yet');
  w.eval(chartSource);
  return w;
}

/**
 * Current-shape catalog samples, as CatalogSampler now emits them: real
 * wall-clock timestamps with coverage and per-signal buckets.
 */
function makeTimeline(count: number) {
  const now = Date.now();
  return Array.from({ length: count }, (_, i) => {
    const indexCount = i + 1;
    const signalCount = Math.floor(i / 10);
    const sigApplied = Math.ceil(signalCount / 2);
    const sigHelpful = signalCount - sigApplied;
    const retrievedOnly = Math.min(indexCount - signalCount, Math.floor(i / 2));
    return {
      timestamp: now - (count - i) * 86400_000,
      indexCount,
      usageTotal: Math.floor(i * 2.5),
      signalCount,
      sigApplied,
      sigHelpful,
      sigNotRelevant: 0,
      sigOutdated: 0,
      retrievedOnly,
      neverUsed: indexCount - signalCount - retrievedOnly,
    };
  });
}

/**
 * Minimal recording 2D context.
 *
 * jsdom ships no canvas backend, so `canvas.getContext('2d')` returns null and
 * the renderer's guard makes every draw a no-op. That silently reduces the
 * chart specs to "the module loaded" — a paint defect cannot fail them. This
 * stub records what would have been painted so drawing can be asserted.
 *
 * `painted` collects filled regions: `fillRect` calls directly, and for path
 * fills the bounding box of the points since the last `beginPath()`.
 */
function makeRecordingContext() {
  const painted: Array<{ w: number; h: number; color: string; minX?: number; maxX?: number }> = [];
  const texts: Array<{ text: string; x: number; y: number }> = [];
  let pts: Array<{ x: number; y: number }> = [];

  const ctx = {
    canvas: null as unknown,
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '',
    textAlign: '', textBaseline: '', globalAlpha: 1, lineJoin: '', lineCap: '',
    setTransform() { /* noop */ },
    save() { /* noop */ }, restore() { /* noop */ },
    clearRect() { /* noop */ },
    fillRect(x: number, _y: number, w: number, h: number) {
      painted.push({
        w: Math.abs(w), h: Math.abs(h), color: String(ctx.fillStyle),
        minX: Math.min(x, x + w), maxX: Math.max(x, x + w),
      });
    },
    strokeRect() { /* noop */ },
    beginPath() { pts = []; },
    closePath() { /* noop */ },
    moveTo(x: number, y: number) { pts.push({ x, y }); },
    lineTo(x: number, y: number) { pts.push({ x, y }); },
    quadraticCurveTo(_cx: number, _cy: number, x: number, y: number) { pts.push({ x, y }); },
    fill() {
      if (!pts.length) return;
      const xs = pts.map(p => p.x); const ys = pts.map(p => p.y);
      painted.push({
        w: Math.max(...xs) - Math.min(...xs),
        h: Math.max(...ys) - Math.min(...ys),
        color: String(ctx.fillStyle),
        minX: Math.min(...xs),
        maxX: Math.max(...xs),
      });
    },
    stroke() { /* strokes are separators/axes, not filled area */ },
    fillText(text: string, x: number, y: number) { texts.push({ text: String(text), x, y }); },
    measureText() { return { width: 0 }; },
  };
  return { ctx, painted, texts };
}

/** Legacy shape: pre-bucket servers sent only count/usageTotal/signalCount. */
function makeLegacyTimeline(count: number) {
  const now = Date.now();
  return Array.from({ length: count }, (_, i) => ({
    timestamp: now - (count - i) * 86400_000,
    count: i + 1,
    usageTotal: Math.floor(i * 2.5),
    signalCount: Math.floor(i / 10),
  }));
}

// ====================================================================
// themeVar(name, fallback) — admin.utils.js
// ====================================================================

describe('themeVar(name, fallback) helper', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    const w = window as unknown as W;
    delete w.adminUtils;
  });

  it('themeVar is exposed on window.adminUtils', () => {
    const w = loadUtils();
    expect(w.adminUtils).toBeDefined();
    expect(typeof w.adminUtils.themeVar).toBe('function');
  });

  it('returns the resolved CSS custom property value (trimmed)', () => {
    const w = loadUtils();
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      getPropertyValue: (name: string) => {
        if (name === '--admin-accent') return ' #3b82f6';
        return '';
      },
    } as any);
    const result = w.adminUtils.themeVar('--admin-accent', '#fallback');
    expect(result).toBe('#3b82f6');
    vi.mocked(window.getComputedStyle).mockRestore();
  });

  it('returns fallback when getPropertyValue returns empty string', () => {
    const w = loadUtils();
    const result = w.adminUtils.themeVar('--admin-accent', '#3b82f6');
    expect(result).toBe('#3b82f6');
  });

  it('.trim() is applied', () => {
    const w = loadUtils();
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      getPropertyValue: () => '   #ff9830   ',
    } as any);
    const result = w.adminUtils.themeVar('--admin-warn', '#000');
    expect(result).toBe('#ff9830');
    vi.mocked(window.getComputedStyle).mockRestore();
  });
});

// ====================================================================
// Index growth timeline chart
// ====================================================================

describe('Index growth timeline chart', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    const w = window as unknown as W;
    delete w.adminUtils;
    delete w.__catalogChartInstance;
  });

  it('renders without throwing on empty timeline', () => {
    const w = loadUtils();
    loadChart(w);
    const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
    expect(typeof w.renderCatalogChart).toBe('function');
    expect(() => w.renderCatalogChart(canvas, [])).not.toThrow();
  });

  it('renders without throwing on single entry', () => {
    const w = loadUtils();
    loadChart(w);
    const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
    expect(() => w.renderCatalogChart(canvas, makeTimeline(1))).not.toThrow();
  });

  it('paints a visible band for a lone sample instead of a zero-width sliver', () => {
    const w = loadUtils();
    loadChart(w);
    const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;

    // "Does not throw" passed while the panel rendered as bare axes: a single
    // observation has no width, so the stacked-area path collapsed and filled
    // nothing while the legend showed real numbers. Every fresh deploy and
    // every restart shows exactly this for the first sampling interval, so
    // assert that a fill is actually reached with a non-zero width.
    //
    // jsdom has no canvas backend and returns null from getContext, which the
    // renderer treats as "nothing to draw" — so without this recording stub
    // NONE of the drawing code runs and no chart test can observe a paint bug.
    const { ctx, painted } = makeRecordingContext();
    (canvas as unknown as { getContext: () => unknown }).getContext = () => ctx;

    // One sample: 1 entry, retrieved, unsignalled -> exactly one visible band.
    w.renderCatalogChart(canvas, [{
      timestamp: Date.now(),
      indexCount: 1, usageTotal: 3, signalCount: 0,
      sigApplied: 0, sigHelpful: 0, sigNotRelevant: 0, sigOutdated: 0,
      retrievedOnly: 1, neverUsed: 0,
    }]);

    // Assert on the "retrieved" band's own colour, not on "something was
    // painted": the full-canvas background wash is also a fillRect with real
    // width and height, so a colour-blind assertion here passes even with the
    // renderer reverted — a check that cannot fail.
    // Fill colour, not the legend swatch. The bands are painted at 70% alpha
    // (`B3`) so the chart sits at the same visual weight as the resource-trend
    // canvases; `swatch` carries the opaque hex for the legend. Hardcoded on
    // purpose — deriving it from the module under test would stop this case
    // noticing a palette change, and noticing one is why it exists.
    const RETRIEVED = '#1baf7ab3';
    const band = painted.filter(p => p.color.toLowerCase() === RETRIEVED && p.w > 1 && p.h > 1);
    expect(band.length).toBeGreaterThan(0);
  });

  it('renders without throwing on 136 entries', () => {
    const w = loadUtils();
    loadChart(w);
    const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
    expect(() => w.renderCatalogChart(canvas, makeTimeline(136))).not.toThrow();
  });

  it('summary reports absolute counts and the sampled span, not ratios', () => {
    const w = loadUtils();
    loadChart(w);
    const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
    w.renderCatalogChart(canvas, makeTimeline(50));
    const text = canvas.parentElement!.textContent ?? '';

    expect(text).toContain('50 samples');
    expect(text).toContain('index 50');
    expect(text).toContain('signalled 4');

    // The old readout printed "usage 244.0%" and "signals 8.0%" side by side.
    // Neither was a share of a common whole -- usage was usages-per-entry and
    // could exceed 100% -- and the two were drawn on independently scaled
    // axes. Absolute counts on a shared axis replace both.
    expect(text).not.toContain('%');
  });

  it('legend names every band in both panels', () => {
    const w = loadUtils();
    loadChart(w);
    const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
    w.renderCatalogChart(canvas, makeTimeline(30));
    const legend = document.getElementById('catalog-history-legend')!;
    const text = legend.textContent ?? '';

    // Identity is never colour-alone: every band is named.
    for (const label of ['never used', 'retrieved', 'signalled', 'applied', 'helpful', 'not-relevant', 'outdated']) {
      expect(text).toContain(label);
    }
  });

  it('offers a data table carrying the same numbers as the bands', () => {
    const w = loadUtils();
    loadChart(w);
    const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
    w.renderCatalogChart(canvas, makeTimeline(12));

    const toggle = document.getElementById('catalog-history-table-toggle') as HTMLButtonElement;
    const table = document.getElementById('catalog-history-table') as HTMLElement;
    expect(toggle).toBeTruthy();
    expect(table.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    toggle.click();
    expect(table.hidden).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    // Header names each band; body carries a row per sample (newest first).
    // makeTimeline spaces samples a day apart, so gap rows (#770) sit between
    // them; count the observation rows.
    expect(table.querySelectorAll('thead th').length).toBe(9);
    expect(table.querySelectorAll('tbody tr:not(.catalog-chart-gap-row)').length).toBe(12);
  });

  it('derives coverage bands from a legacy sample that lacks them', () => {
    const w = loadUtils();
    loadChart(w);
    const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;

    // A mixed-version response must still render real numbers rather than
    // reporting every band as zero.
    expect(() => w.renderCatalogChart(canvas, makeLegacyTimeline(30))).not.toThrow();
    const text = canvas.parentElement!.textContent ?? '';
    expect(text).toContain('index 30');
    expect(text).toContain('signalled 2');
  });

  it('two consecutive renders do NOT stack listeners', () => {
    const w = loadUtils();
    loadChart(w);
    const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
    const tl = makeTimeline(10);
    w.renderCatalogChart(canvas, tl);
    const spy = vi.spyOn(canvas, 'addEventListener');
    w.renderCatalogChart(canvas, tl);
    expect(spy.mock.calls.length).toBe(0);
    spy.mockRestore();
  });

  describe('requested time window (#771)', () => {
    const DAY = 86_400_000;
    const RETRIEVED = '#1baf7ab3';

    function samplesBetween(start: number, end: number, step: number) {
      const out = [];
      for (let t = start; t <= end; t += step) {
        out.push({
          timestamp: t, indexCount: 10, usageTotal: 5, signalCount: 0,
          sigApplied: 0, sigHelpful: 0, sigNotRelevant: 0, sigOutdated: 0,
          retrievedOnly: 4, neverUsed: 6,
        });
      }
      return out;
    }

    it('spans the x-axis over the requested window, not the returned samples', () => {
      const w = loadUtils();
      loadChart(w);
      const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
      const { ctx, painted } = makeRecordingContext();
      (canvas as unknown as { getContext: () => unknown }).getContext = () => ctx;

      // A 7d window whose observations only cover its last day.
      const until = Date.UTC(2026, 9, 15, 15, 0, 0);
      const since = until - 7 * DAY;
      w.renderCatalogChart(canvas, samplesBetween(until - DAY, until, 300_000), { days: 7, since, until });

      expect(w.__catalogChartInstance.domain).toEqual({ start: since, end: until });
      const band = painted.filter(p => p.color.toLowerCase() === RETRIEVED && p.w > 1)[0];
      expect(band).toBeTruthy();
      // jsdom has no layout, so sizeCanvas uses its 320px fallback: plot
      // left=34, width = 320-34-8 = 278. One day of seven starts at 6/7 of the
      // width; the old renderer stretched it across the whole plot (minX=34).
      const plotLeft = 34;
      const plotWidth = 278;
      expect(band.minX!).toBeCloseTo(plotLeft + plotWidth * 6 / 7, 0);
    });

    it('labels a short window with time of day', () => {
      const w = loadUtils();
      loadChart(w);
      const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
      const { ctx, texts } = makeRecordingContext();
      (canvas as unknown as { getContext: () => unknown }).getContext = () => ctx;
      const until = new Date(2026, 9, 15, 15, 7).getTime();
      const since = until - DAY;
      w.renderCatalogChart(canvas, samplesBetween(since, until, 300_000), { days: 1, since, until });

      const labels = texts.map(t => t.text);
      expect(labels).toContain('10/14 15:07');
      expect(labels).toContain('10/15 15:07');
      const summary = canvas.getAttribute('aria-label') ?? '';
      expect(summary).toContain('10/14 15:07');
    });

    it('labels a long window with dates only', () => {
      const w = loadUtils();
      loadChart(w);
      const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
      const { ctx, texts } = makeRecordingContext();
      (canvas as unknown as { getContext: () => unknown }).getContext = () => ctx;
      const until = new Date(2026, 9, 15, 15, 7).getTime();
      const since = until - 30 * DAY;
      w.renderCatalogChart(canvas, samplesBetween(since, until, 3_600_000), { days: 30, since, until });
      const labels = texts.map(t => t.text);
      expect(labels).toContain('9/15');
      expect(labels).toContain('10/15');
    });

    it('says when a window was downsampled and what All covers', () => {
      const w = loadUtils();
      loadChart(w);
      const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
      const until = Date.now();
      const oldest = until - 20 * DAY;
      w.renderCatalogChart(canvas, samplesBetween(oldest, until, 30 * 60_000), {
        days: 0, since: null, until,
        window: { observedCount: 5760, bucketMs: 30 * 60_000, oldestRetained: oldest, retentionDays: 90, source: 'durable' },
      });

      expect(w.__catalogChartInstance.domain.start).toBe(oldest);
      const coverage = document.getElementById('catalog-history-coverage')!;
      expect(coverage.hidden).toBe(false);
      expect(coverage.textContent).toContain('downsampled from 5760 observations (latest per 30 min)');
      expect(coverage.textContent).toContain('all retained history since');
      expect(coverage.textContent).toContain('90-day retention');
      // Same facts reach assistive tech through the canvas label.
      expect(canvas.getAttribute('aria-label')).toContain('downsampled from 5760');
    });

    it('reports an empty window as such rather than as no history at all', () => {
      const w = loadUtils();
      loadChart(w);
      const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
      const until = Date.now();
      w.renderCatalogChart(canvas, [], { days: 1, since: until - DAY, until, window: { observedCount: 0, bucketMs: 0 } });
      expect(canvas.getAttribute('aria-label')).toBe('No observations in the selected window');
      expect(w.__catalogChartInstance.domain).toEqual({ start: until - DAY, end: until });
    });

    it('marks the rendered window button as pressed', () => {
      const w = loadUtils();
      loadChart(w);
      const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
      const until = Date.now();
      w.renderCatalogChart(canvas, samplesBetween(until - DAY, until, 3_600_000), { days: 90, since: until - 90 * DAY, until });
      const pressed = Array.from(document.querySelectorAll('.catalog-chart-tw-btn[aria-pressed="true"]'));
      expect(pressed.map(b => b.textContent)).toEqual(['90d']);
      expect(document.querySelector('.catalog-chart-timewindow')!.getAttribute('role')).toBe('group');
    });
  });

  describe('missing observations (#770)', () => {
    const MIN = 60_000;
    const HOUR = 60 * MIN;
    const RETRIEVED = '#1baf7ab3';
    // Gaps are carried forward in a lighter tint since #849 (was a neutral
    // hatched wash, rgba(142, 149, 158, 0.08), under #770).
    const CARRIED_RETRIEVED = '#1baf7a4d';
    const isCarried = (c: string) => /^#[0-9a-f]{6}4d$/i.test(c);
    // jsdom fallback geometry: plot left 34, width 320-34-8.
    const LEFT = 34;
    const WIDTH = 278;
    const T0 = Date.UTC(2026, 9, 13, 0, 0, 0);

    function pt(timestamp: number, extra: Record<string, number> = {}) {
      return {
        timestamp, indexCount: 100, usageTotal: 10, signalCount: 10,
        sigApplied: 10, sigHelpful: 0, sigNotRelevant: 0, sigOutdated: 0,
        retrievedOnly: 40, neverUsed: 50, ...extra,
      };
    }
    function every(start: number, end: number, step: number, extra?: Record<string, number>) {
      const out = [];
      for (let t = start; t <= end; t += step) out.push(pt(t, extra));
      return out;
    }
    function setup() {
      const w = loadUtils();
      loadChart(w);
      const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
      const rec = makeRecordingContext();
      (canvas as unknown as { getContext: () => unknown }).getContext = () => rec.ctx;
      return { w, canvas, ...rec };
    }
    function hover(canvas: HTMLCanvasElement, x: number): string {
      canvas.dispatchEvent(new MouseEvent('mousemove', { clientX: x, bubbles: true }));
      return document.getElementById('catalog-history-readout')!.textContent ?? '';
    }

    it('breaks the band across a multi-hour gap instead of interpolating', () => {
      // The isolated repro from #770: t=0, t=5min, t=12h.
      const { w, canvas, painted } = setup();
      w.renderCatalogChart(canvas, [pt(T0), pt(T0 + 5 * MIN), pt(T0 + 12 * HOUR)]);

      const inst = w.__catalogChartInstance;
      expect(inst.gaps).toEqual([{ start: T0 + 5 * MIN, end: T0 + 12 * HOUR, edge: null }]);
      expect(inst.segments).toEqual([{ from: 0, to: 1 }, { from: 2, to: 2 }]);

      const span = 12 * HOUR;
      const xGapStart = LEFT + (5 * MIN / span) * WIDTH;
      const xGapEnd = LEFT + WIDTH;
      const bands = painted.filter(p => p.color.toLowerCase() === RETRIEVED);
      expect(bands.length).toBeGreaterThan(0);
      // No retrieved fill reaches across the unobserved interval.
      for (const b of bands) {
        const minX = b.minX ?? 0;
        const maxX = b.maxX ?? minX + b.w;
        expect(minX < xGapStart + 1 && maxX > xGapEnd - 5).toBe(false);
      }
      // The interval itself carries the last observation forward, lighter.
      expect(painted.some(p => p.color.toLowerCase() === CARRIED_RETRIEVED && p.w > WIDTH * 0.9)).toBe(true);
    });

    it('explains the gap in the readout, aria-label, coverage note and legend', () => {
      const { w, canvas } = setup();
      const until = T0 + 12 * HOUR;
      w.renderCatalogChart(canvas, [pt(T0), pt(T0 + 5 * MIN), pt(until)], {
        days: 1, since: T0, until, window: { observedCount: 3, bucketMs: 0, sampleIntervalMs: 5 * MIN },
      });
      const label = canvas.getAttribute('aria-label') ?? '';
      // 715 min; durations of 10 h and over round to whole hours.
      expect(label).toContain('1 interval without observations (longest 12 h');
      expect(label).toContain('observations cover');
      expect(label).not.toContain('%');
      const coverage = document.getElementById('catalog-history-coverage')!;
      expect(coverage.hidden).toBe(false);
      expect(coverage.textContent).toContain('carried forward, lighter, not interpolated');
      const legend = document.getElementById('catalog-history-legend')!.textContent ?? '';
      expect(legend).toContain('carried forward (not observed)');
    });

    it('does not present an hours-old observation as a reading inside the gap', () => {
      const { w, canvas } = setup();
      w.renderCatalogChart(canvas, [pt(T0), pt(T0 + 5 * MIN), pt(T0 + 12 * HOUR)]);

      // Since #849 the gap shows the carried value, so the readout names it
      // as carried, never as a reading at the pointer's time.
      const inGap = hover(canvas, LEFT + WIDTH / 2);
      expect(inGap).toMatch(/^Carried forward from /);
      expect(inGap).toContain('not observed: no observations');

      // At an observation the readout is the measurement again.
      expect(hover(canvas, LEFT + WIDTH)).toContain('index 100');
    });

    it('lists the gap in the data table where it happened', () => {
      const { w, canvas } = setup();
      w.renderCatalogChart(canvas, [pt(T0), pt(T0 + 5 * MIN), pt(T0 + 12 * HOUR)]);
      const rows = Array.from(document.querySelectorAll('#catalog-history-table tbody tr'));
      // Newest first: 12h row, then the gap, then the 5min and 0 rows.
      expect(rows.map(r => r.classList.contains('catalog-chart-gap-row'))).toEqual([false, true, false, false]);
      expect(rows[1].textContent).toContain('Carried forward from');
      expect((rows[1].querySelector('td') as HTMLTableCellElement).colSpan).toBe(9);
    });

    it('says when gaps fall before the 40 rows the table shows', () => {
      const { w, canvas } = setup();
      // Two old gaps, then 60 observations at cadence: the table keeps only
      // the newest 40, so neither gap has a row to sit under.
      const recentStart = T0 + 30 * HOUR;
      w.renderCatalogChart(canvas, [
        pt(T0), pt(T0 + 12 * HOUR),
        ...every(recentStart, recentStart + 59 * 5 * MIN, 5 * MIN),
      ]);
      expect(w.__catalogChartInstance.gaps).toHaveLength(2);
      const rows = Array.from(document.querySelectorAll('#catalog-history-table tbody tr'));
      const notes = rows.filter(r => r.classList.contains('catalog-chart-gap-row'));
      expect(notes).toHaveLength(1);
      expect(rows[rows.length - 1]).toBe(notes[0]);
      expect(notes[0].textContent).toContain('2 older gaps omitted');
      expect(rows.length).toBe(41);
    });

    it('adds no omitted-gaps note when every gap is listed', () => {
      const { w, canvas } = setup();
      w.renderCatalogChart(canvas, [pt(T0), pt(T0 + 5 * MIN), pt(T0 + 12 * HOUR)]);
      expect(document.querySelector('#catalog-history-table')!.textContent).not.toContain('omitted');
    });

    it('draws nothing across an entirely unobserved window', () => {
      const { w, canvas, painted } = setup();
      const until = T0 + 24 * HOUR;
      w.renderCatalogChart(canvas, [], { days: 1, since: T0, until, window: { observedCount: 0, bucketMs: 0 } });
      expect(w.__catalogChartInstance.gaps).toEqual([{ start: T0, end: until, edge: 'all' }]);
      // No observation to carry (#849): no series fill at all, and no wash.
      expect(painted.filter(p => p.color !== '#13151a')).toEqual([]);
      expect(canvas.getAttribute('aria-label')).toBe('No observations in the selected window');
    });

    it('carries the stretch since the last observation as a trailing gap', () => {
      // The sampler stopped (or the server is down) two hours in. Since #849
      // the last reading is carried to the window end (in the past here, so
      // before now) in the lighter tint and labelled as not observed.
      const { w, canvas, painted } = setup();
      const last = T0 + 2 * HOUR;
      const until = T0 + 6 * HOUR;
      w.renderCatalogChart(canvas, every(T0, last, 5 * MIN), {
        days: 1, since: T0, until, window: { observedCount: 25, bucketMs: 0, sampleIntervalMs: 5 * MIN },
      });

      const gaps = w.__catalogChartInstance.gaps;
      expect(gaps).toHaveLength(1);
      expect(gaps.at(-1)).toEqual({ start: last, end: until, edge: 'end' });
      // Carried from the last observation to the right edge: 4 of the 6 hours.
      expect(painted.some(p => p.color.toLowerCase() === CARRIED_RETRIEVED && Math.abs(p.w - WIDTH * 4 / 6) < 2)).toBe(true);

      expect(hover(canvas, LEFT + WIDTH - 1)).toMatch(/^Carried forward from .*no observations since/);
      // Newest first, so the trailing gap heads the table.
      const rows = Array.from(document.querySelectorAll('#catalog-history-table tbody tr'));
      expect(rows[0].classList.contains('catalog-chart-gap-row')).toBe(true);
      expect(rows[0].textContent).toContain('no observations since');
      expect(rows[0].textContent).toContain('Carried forward from');
      expect(rows[0].textContent).toContain('(4 h)');
      expect(canvas.getAttribute('aria-label')).toContain('1 interval without observations');
    });

    it('reads a window edge inside a leading or trailing gap as the gap, not the nearest reading', () => {
      // The gap-edge slack keeps an observation hoverable; a window edge is not
      // an observation, so the outermost pixels must not show a stale reading.
      const { w, canvas } = setup();
      const until = T0 + 6 * HOUR;
      w.renderCatalogChart(canvas, every(T0 + 2 * HOUR, T0 + 4 * HOUR, 5 * MIN), {
        days: 1, since: T0, until, window: { observedCount: 25, bucketMs: 0, sampleIntervalMs: 5 * MIN },
      });
      expect(w.__catalogChartInstance.gaps.map((g: { edge: string | null }) => g.edge)).toEqual(['start', 'end']);
      for (const x of [LEFT, LEFT + 1]) expect(hover(canvas, x)).toContain('No observations before');
      for (const x of [LEFT + WIDTH - 1, LEFT + WIDTH]) expect(hover(canvas, x)).toMatch(/^Carried forward from .*no observations since/);
      // An observation at a gap's inner edge still reads as the measurement.
      expect(hover(canvas, LEFT + WIDTH / 3)).toContain('index 100');
      expect(hover(canvas, LEFT + WIDTH * 2 / 3)).toContain('index 100');
    });

    it('keeps a real zero-activity stretch as observed zeros, not a gap', () => {
      const { w, canvas, painted } = setup();
      const zeros = { signalCount: 0, sigApplied: 0, retrievedOnly: 0, neverUsed: 100 };
      const until = T0 + 6 * HOUR;
      w.renderCatalogChart(canvas, every(T0, until, 5 * MIN, zeros), {
        days: 1, since: T0, until, window: { observedCount: 73, bucketMs: 0, sampleIntervalMs: 5 * MIN },
      });
      expect(w.__catalogChartInstance.gaps).toEqual([]);
      expect(painted.some(p => isCarried(p.color))).toBe(false);
      const legend = document.getElementById('catalog-history-legend')!.textContent ?? '';
      expect(legend).not.toContain('no observations');
      expect(legend).not.toContain('carried forward');
      expect(canvas.getAttribute('aria-label')).not.toContain('without observations');
    });

    it('marks a restart longer than the threshold and ignores a quick one', () => {
      const { w, canvas } = setup();
      const before = every(T0, T0 + 2 * HOUR, 5 * MIN);
      const resumeLong = T0 + 2 * HOUR + 40 * MIN;
      w.renderCatalogChart(canvas, [...before, ...every(resumeLong, resumeLong + 2 * HOUR, 5 * MIN)]);
      expect(w.__catalogChartInstance.gaps).toEqual([{ start: T0 + 2 * HOUR, end: resumeLong, edge: null }]);

      const resumeQuick = T0 + 2 * HOUR + 20 * MIN;
      w.renderCatalogChart(canvas, [...before, ...every(resumeQuick, resumeQuick + 2 * HOUR, 5 * MIN)]);
      expect(w.__catalogChartInstance.gaps).toEqual([]);
    });

    it('does not report irregular multi-instance cadence as gaps', () => {
      const { w, canvas } = setup();
      const pts = [];
      // Two processes, 5-min cadence each, offset ~2.5 min, with up to 90s jitter.
      for (let i = 0; i < 72; i++) {
        pts.push(pt(T0 + i * 5 * MIN + ((i * 37) % 90) * 1000));
        pts.push(pt(T0 + i * 5 * MIN + 150_000 + ((i * 53) % 90) * 1000));
      }
      w.renderCatalogChart(canvas, pts);
      expect(w.__catalogChartInstance.gaps).toEqual([]);
      expect(w.__catalogChartInstance.segments).toHaveLength(1);
    });

    it('scales the threshold to the bucket width of a downsampled window', () => {
      const { w, canvas } = setup();
      const bucketMs = 2 * HOUR; // threshold 6 h
      const pts = [...every(T0, T0 + 24 * HOUR, 4 * HOUR)];
      // An 8.46 h hole, as observed live on 2026-10-15.
      const holeEnd = T0 + 24 * HOUR + 8.46 * HOUR;
      pts.push(...every(holeEnd, holeEnd + 12 * HOUR, 2 * HOUR));
      const until = pts[pts.length - 1].timestamp;
      w.renderCatalogChart(canvas, pts, {
        days: 7, since: T0, until, window: { observedCount: 4000, bucketMs, sampleIntervalMs: 5 * MIN },
      });
      const gaps = w.__catalogChartInstance.gaps;
      expect(gaps).toHaveLength(1);
      expect(gaps[0].end - gaps[0].start).toBeCloseTo(8.46 * HOUR, -3);
    });

    it('calls a leading gap before the oldest retained row a retention boundary', () => {
      const { w, canvas } = setup();
      const until = T0 + 90 * 24 * HOUR;
      const first = until - 7 * 24 * HOUR;
      w.renderCatalogChart(canvas, every(first, until, HOUR), {
        days: 90, since: T0, until,
        // Downsampled to hourly buckets, so hourly spacing is not itself a gap.
        window: { observedCount: 2016, bucketMs: HOUR, sampleIntervalMs: 5 * MIN, oldestRetained: first },
      });
      const gaps = w.__catalogChartInstance.gaps;
      expect(gaps).toHaveLength(1);
      expect(gaps[0]).toMatchObject({ edge: 'start', beforeRetention: true });
      const coverage = document.getElementById('catalog-history-coverage')!.textContent ?? '';
      expect(coverage).toContain('no retained history before');
      expect(coverage).not.toContain('without observations');
    });

    it('measures coverage against the retained part of the window', () => {
      const { w, canvas } = setup();
      const DAY = 24 * HOUR;
      const until = T0 + 7 * DAY;
      const first = until - 3 * DAY;
      // 3 retained days with one 12 h hole: 2.5 d of 3 d observed.
      const pts = [...every(first, first + DAY, 5 * MIN), ...every(first + 1.5 * DAY, until, 5 * MIN)];
      w.renderCatalogChart(canvas, pts, {
        days: 7, since: T0, until,
        window: { observedCount: pts.length, bucketMs: 0, sampleIntervalMs: 5 * MIN, oldestRetained: first },
      });
      const coverage = document.getElementById('catalog-history-coverage')!.textContent ?? '';
      expect(coverage).toContain('observations cover 2.5 d of 3 d');
    });

    describe('retention boundary on a latest-per-bucket window', () => {
      const DAY = 24 * HOUR;
      const SINCE = T0;
      const UNTIL = T0 + 30 * DAY;
      // 30d window, catalogMaxPoints 1000: 43.2 min buckets, threshold 129.6 min.
      const BUCKET = (UNTIL - SINCE) / 1000;

      /**
       * What the store returns for a downsampled window: raw 5-minute rows,
       * reduced to the LATEST row in each bucket (buckets aligned to `since`).
       */
      function latestPerBucket(rawStart: number, rawEnd: number) {
        const latest = new Map<number, number>();
        for (let t = rawStart; t <= rawEnd; t += 5 * MIN) {
          latest.set(Math.floor((t - SINCE) / BUCKET), t);
        }
        return [...latest.values()].sort((a, b) => a - b).map(t => pt(t));
      }
      function render(oldestRetained: number, firstObserved: number) {
        const { w, canvas } = setup();
        const pts = latestPerBucket(firstObserved, UNTIL);
        w.renderCatalogChart(canvas, pts, {
          days: 30, since: SINCE, until: UNTIL,
          window: { observedCount: Math.floor((UNTIL - firstObserved) / (5 * MIN)) + 1, bucketMs: BUCKET, sampleIntervalMs: 5 * MIN, oldestRetained },
        });
        return {
          pts,
          gaps: w.__catalogChartInstance.gaps,
          label: canvas.getAttribute('aria-label') ?? '',
          coverage: document.getElementById('catalog-history-coverage')!.textContent ?? '',
        };
      }

      // A 7-day-old install: 2,017 rows at 5-minute spacing, all retained.
      const OLDEST = UNTIL - 7 * DAY;

      it('fixture: the first returned sample lands inside the oldest bucket, after oldestRetained', () => {
        const { pts } = render(OLDEST, OLDEST);
        const lag = pts[0].timestamp - OLDEST;
        expect(lag).toBe(10 * MIN);
        expect(lag).toBeLessThan(BUCKET);
      });

      it('flags the leading gap as beforeRetention when the first sample trails oldestRetained by under a bucket', () => {
        const { gaps } = render(OLDEST, OLDEST);
        expect(gaps).toHaveLength(1);
        expect(gaps[0]).toMatchObject({ edge: 'start', beforeRetention: true });
      });

      it('does not count the pre-retention span as an observation gap in the aria-label or coverage', () => {
        const { label, coverage } = render(OLDEST, OLDEST);
        expect(label).not.toContain('without observations');
        expect(coverage).not.toContain('without observations');
        expect(coverage).not.toContain('longest 23 d');
      });

      it('shows the "no retained history before" note', () => {
        const { coverage } = render(OLDEST, OLDEST);
        expect(coverage).toContain('no retained history before');
      });

      it('control: a leading outage with history retained from before the window still counts as a gap', () => {
        const { gaps, label, coverage } = render(SINCE - 60 * DAY, OLDEST);
        expect(gaps).toHaveLength(1);
        expect(gaps[0]).toMatchObject({ edge: 'start', beforeRetention: false });
        expect(label).toContain('1 interval without observations (longest 23 d');
        expect(coverage).not.toContain('no retained history before');
      });

      it('control: retention starting more than a bucket before the first sample is an outage, not a boundary', () => {
        const { gaps, coverage } = render(OLDEST - 3 * DAY, OLDEST);
        expect(gaps).toHaveLength(1);
        expect(gaps[0]).toMatchObject({ edge: 'start', beforeRetention: false });
        expect(coverage).toContain('without observations');
        expect(coverage).not.toContain('no retained history before');
      });
    });
  });

  describe('carry forward across observation gaps (#849)', () => {
    const MIN = 60_000;
    const HOUR = 60 * MIN;
    const DAY = 24 * HOUR;
    // jsdom fallback geometry: plot left 34, width 320-34-8.
    const LEFT = 34;
    const WIDTH = 278;
    // Panel heights: index composition 96, signals by type 58.
    const PANEL1_H = 96;
    const T0 = Date.UTC(2026, 9, 13, 0, 0, 0);
    // Observed fills are the series hue at 70% alpha (`B3`). Carried spans are
    // the SAME hue, lighter. Pinned here, not read from the module, so a
    // palette change is noticed.
    const RETRIEVED = '#1baf7ab3';
    const CARRIED_RETRIEVED = '#1baf7a4d';
    const CARRIED_NEVER_USED = '#12664f4d';
    const CARRIED_APPLIED = '#2a78d64d';

    function pt(timestamp: number, extra: Record<string, number> = {}) {
      return {
        timestamp, indexCount: 100, usageTotal: 10, signalCount: 10,
        sigApplied: 10, sigHelpful: 0, sigNotRelevant: 0, sigOutdated: 0,
        retrievedOnly: 40, neverUsed: 50, ...extra,
      };
    }
    function every(start: number, end: number, step: number, extra?: Record<string, number>) {
      const out = [];
      for (let t = start; t <= end; t += step) out.push(pt(t, extra));
      return out;
    }
    function setup() {
      const w = loadUtils();
      loadChart(w);
      const canvas = document.getElementById('catalog-history-chart') as HTMLCanvasElement;
      const rec = makeRecordingContext();
      (canvas as unknown as { getContext: () => unknown }).getContext = () => rec.ctx;
      return { w, canvas, ...rec };
    }
    function hover(canvas: HTMLCanvasElement, x: number): string {
      canvas.dispatchEvent(new MouseEvent('mousemove', { clientX: x, bubbles: true }));
      return document.getElementById('catalog-history-readout')!.textContent ?? '';
    }
    /** The renderer's timestamp format, evaluated in the same environment. */
    function fmt(ts: number) {
      const d = new Date(ts);
      return d.toLocaleDateString() + ' ' + d.toLocaleTimeString();
    }
    /** Series fills carry an alpha suffix; the background wash does not. */
    function seriesFills(painted: Array<{ color: string }>) {
      return painted.filter(p => /^#[0-9a-f]{8}$/i.test(p.color));
    }
    function fillsOf(painted: Array<{ color: string }>, color: string) {
      return painted.filter(p => p.color.toLowerCase() === color) as Array<{ w: number; h: number; color: string; minX?: number; maxX?: number }>;
    }

    // The #770 repro, with the catalog changing across the gap: before it 40
    // retrieved / 50 never used, after it 70 / 20. A carried span must hold
    // the value BEFORE the gap, never preview the one after it.
    const BEFORE_GAP = T0 + 5 * MIN;
    const AFTER_GAP = T0 + 12 * HOUR;
    function renderRepro() {
      const s = setup();
      s.w.renderCatalogChart(s.canvas, [pt(T0), pt(BEFORE_GAP), pt(AFTER_GAP, { retrievedOnly: 70, neverUsed: 20 })]);
      return s;
    }
    const X_GAP_START = LEFT + (5 * MIN / (12 * HOUR)) * WIDTH;
    const X_GAP_END = LEFT + WIDTH;

    it('holds the last observed value flat across an interior gap', () => {
      const { w, painted } = renderRepro();
      expect(w.__catalogChartInstance.carries).toMatchObject([{ start: BEFORE_GAP, end: AFTER_GAP, from: 1 }]);

      const carried = fillsOf(painted, CARRIED_RETRIEVED);
      expect(carried).toHaveLength(1);
      expect(carried[0].minX!).toBeCloseTo(X_GAP_START, 0);
      expect(carried[0].maxX!).toBeCloseTo(X_GAP_END, 0);
      // Step, not slope: the band keeps the pre-gap height (40 of 100 on a
      // 96px panel) for the whole span; 70 would be the post-gap value.
      expect(carried[0].h).toBeCloseTo(40 / 100 * PANEL1_H, 1);
      const never = fillsOf(painted, CARRIED_NEVER_USED);
      expect(never).toHaveLength(1);
      expect(never[0].h).toBeCloseTo(50 / 100 * PANEL1_H, 1);
    });

    it('draws carried spans in a lighter tint of the same series hue', () => {
      const { painted } = renderRepro();
      const carried = fillsOf(painted, CARRIED_RETRIEVED);
      expect(carried.length).toBeGreaterThan(0);
      const observedAlpha = parseInt(RETRIEVED.slice(7), 16);
      const carriedAlpha = parseInt(CARRIED_RETRIEVED.slice(7), 16);
      expect(CARRIED_RETRIEVED.slice(0, 7)).toBe(RETRIEVED.slice(0, 7));
      // Visibly lighter than observed data, but still visibly there.
      expect(carriedAlpha).toBeLessThanOrEqual(observedAlpha / 2);
      expect(carriedAlpha).toBeGreaterThanOrEqual(0x26);
      // The observed fill still stops at the gap: nothing at full strength
      // claims the carried interval was measured.
      for (const b of fillsOf(painted, RETRIEVED)) {
        expect(b.minX! < X_GAP_START + 1 && b.maxX! > X_GAP_END - 5).toBe(false);
      }
      // No neutral hatch/wash is painted any more (#770's rendering replaced).
      expect(painted.some(p => p.color.startsWith('rgba(142, 149, 158'))).toBe(false);
    });

    it('keys the carried style in the legend instead of the hatch', () => {
      renderRepro();
      const legend = document.getElementById('catalog-history-legend')!;
      expect(legend.textContent).toContain('carried forward (not observed)');
      expect(legend.querySelector('.catalog-chart-swatch--carried')).toBeTruthy();
      expect(legend.textContent).not.toContain('no observations');
      expect(legend.querySelector('.catalog-chart-swatch--gap')).toBeNull();
      // Gap count and coverage survive the change of rendering.
      const coverage = document.getElementById('catalog-history-coverage')!.textContent ?? '';
      expect(coverage).toContain('1 interval without observations');
      expect(coverage).toContain('carried forward');
      expect(coverage).not.toContain('shaded');
    });

    it('shows no carried key when nothing is carried', () => {
      const { w, canvas } = setup();
      // Only a leading gap: nothing before the first observation is drawn.
      const until = T0 + 6 * HOUR;
      w.renderCatalogChart(canvas, every(T0 + 2 * HOUR, until, 5 * MIN), {
        days: 1, since: T0, until, window: { observedCount: 49, bucketMs: 0, sampleIntervalMs: 5 * MIN },
      });
      expect(w.__catalogChartInstance.gaps).toHaveLength(1);
      expect(w.__catalogChartInstance.carries).toEqual([]);
      const legend = document.getElementById('catalog-history-legend')!;
      expect(legend.querySelector('.catalog-chart-swatch--carried')).toBeNull();
      expect(legend.textContent).not.toContain('carried forward');
    });

    it('marks a carried span in the readout with its source timestamp, never as an observation', () => {
      const { canvas } = renderRepro();
      const inGap = hover(canvas, LEFT + WIDTH / 2);
      expect(inGap).toMatch(/^Carried forward/);
      expect(inGap).toContain('not observed');
      expect(inGap).toContain('from ' + fmt(BEFORE_GAP));
      // The value shown is the one carried: the pre-gap 40, not the post-gap 70.
      expect(inGap).toContain('retrieved 40');
      expect(inGap).not.toContain('retrieved 70');
      // An observation readout opens with its own timestamp; this must not.
      expect(inGap.startsWith(fmt(BEFORE_GAP))).toBe(false);
      // At an observation the readout is the measurement again.
      expect(hover(canvas, LEFT + WIDTH)).toMatch(new RegExp('^' + fmt(AFTER_GAP).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + ' — index 100'));
    });

    it('marks a carried span in the data table with its source timestamp', () => {
      renderRepro();
      const rows = Array.from(document.querySelectorAll('#catalog-history-table tbody tr'));
      // Newest first: 12h row, the carried span, then its source (5 min) row.
      expect(rows.map(r => r.classList.contains('catalog-chart-gap-row'))).toEqual([false, true, false, false]);
      expect(rows[1].textContent).toContain('Carried forward from ' + fmt(BEFORE_GAP));
      expect(rows[1].textContent).toContain('not observed');
      expect(rows[1].classList.contains('catalog-chart-carried-row')).toBe(true);
      expect(rows[2].textContent).toContain(fmt(BEFORE_GAP));
    });

    it('does not back-fill before the first observation in the window', () => {
      const { w, canvas, painted } = setup();
      const until = T0 + 6 * HOUR;
      const first = T0 + 2 * HOUR;
      w.renderCatalogChart(canvas, every(first, until, 5 * MIN), {
        days: 1, since: T0, until, window: { observedCount: 49, bucketMs: 0, sampleIntervalMs: 5 * MIN },
      });
      const xFirst = LEFT + WIDTH / 3;
      const fills = seriesFills(painted);
      expect(fills.length).toBeGreaterThan(0);
      for (const f of fills) expect((f as { minX?: number }).minX!).toBeGreaterThanOrEqual(xFirst - 0.5);
      expect(hover(canvas, LEFT + 1)).toContain('No observations before');
    });

    it('carries the latest observation up to now and draws nothing past now', () => {
      const { w, canvas, painted } = setup();
      const now = Date.now();
      const since = now - 6 * HOUR;
      // A window ending in the future (clock skew, a stale `until`).
      const until = now + 6 * HOUR;
      const last = now - 2 * HOUR;
      w.renderCatalogChart(canvas, every(since, last, 5 * MIN), {
        days: 1, since, until, window: { observedCount: 49, bucketMs: 0, sampleIntervalMs: 5 * MIN },
      });
      const xLast = LEFT + WIDTH * 4 / 12;
      const xNow = LEFT + WIDTH / 2;
      const carried = fillsOf(painted, CARRIED_RETRIEVED);
      expect(carried).toHaveLength(1);
      expect(carried[0].minX!).toBeCloseTo(xLast, 0);
      expect(carried[0].maxX!).toBeCloseTo(xNow, 0);
      for (const f of seriesFills(painted)) expect((f as { maxX?: number }).maxX!).toBeLessThanOrEqual(xNow + 0.5);
      // Before now the readout is the carried value; past now it is not.
      expect(hover(canvas, LEFT + WIDTH * 5 / 12)).toMatch(/^Carried forward/);
      const pastNow = hover(canvas, LEFT + WIDTH * 0.9);
      expect(pastNow).not.toMatch(/^Carried forward/);
      expect(pastNow).toContain('No observations since');
    });

    it.each([
      ['1d', 1], ['7d', 7], ['30d', 30], ['90d', 90], ['All', 0],
    ])('carries forward in both charts on the %s window', (_label, days) => {
      const { w, canvas, painted } = setup();
      const spanDays = days || 20;
      const since = T0;
      const until = T0 + spanDays * DAY;
      const span = until - since;
      // catalogMaxPoints 1000: a bucket of span/1000, so the threshold scales
      // with the window exactly as the server reports it.
      const bucketMs = Math.max(5 * MIN, span / 1000);
      const pts = [...every(since, since + span / 5, bucketMs), ...every(until - span / 5, until, bucketMs)];
      w.renderCatalogChart(canvas, pts, {
        days, since: days ? since : null, until,
        window: { observedCount: pts.length, bucketMs, sampleIntervalMs: 5 * MIN, oldestRetained: since },
      });
      expect(w.__catalogChartInstance.carries).toHaveLength(1);
      for (const color of [CARRIED_RETRIEVED, CARRIED_APPLIED]) {
        const fills = fillsOf(painted, color);
        expect(fills, color).toHaveLength(1);
        // Roughly the middle three fifths of the plot.
        expect(fills[0].w).toBeGreaterThan(WIDTH * 0.55);
        expect(fills[0].w).toBeLessThan(WIDTH * 0.65);
      }
    });
  });

  it('stat rows above chart still render when endpoint 404s', async () => {
    const w = loadUtils();
    w.adminAuth = {
      adminFetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    };
    loadChart(w);
    const statRows = document.querySelectorAll('.stat-row');
    expect(statRows.length).toBeGreaterThanOrEqual(3);
    const labels = Array.from(document.querySelectorAll('.stat-label')).map(el => el.textContent);
    expect(labels).toContain('Total Connections');
  });
});
