/* eslint-disable */
/**
 * admin.performance.chart.js — index composition timeline (issue #525)
 *
 * Two stacked-area panels sharing one x-axis, drawn from real sampled history
 * (CatalogSampler -> SQLite -> /api/system/resources.catalogHistory).
 *
 *   Panel 1 "coverage"  total height IS the instruction count, split into
 *                       never used / retrieved only / signalled. Because the
 *                       total is the entry count, signals and instruction
 *                       count share one axis and no second scale is needed.
 *
 *   Panel 2 "signals"   the signalled band decomposed by signal value, on its
 *                       own axis.
 *
 * Two panels rather than one plot with two y-scales: a dual-axis chart lets
 * any two series be made to look correlated by choosing the scales, and the
 * previous version of this chart was worse than that — it normalised EVERY
 * series to its own maximum, so a 10.8% line and a 289.6% line both touched
 * the top of the plot, with no ticks to reveal it.
 *
 * Colour is assigned by the job each scale does, and every palette below was
 * checked with the dataviz validator against this surface (#13151a):
 *   - coverage is ORDINAL (engagement depth), so it is a single-hue aqua ramp,
 *     darkest = least engaged. Monotone lightness, all gaps >= 0.06.
 *   - signals are DIVERGING (sentiment), blue arm positive / red arm negative,
 *     two steps each, no midpoint category. Worst adjacent pair (helpful vs
 *     not-relevant) CVD dE 11.6, normal-vision dE 15.1, all four >= 3:1 on
 *     surface.
 * The two scales use different hue families on purpose: reusing blue for both
 * "engagement" and "positive sentiment" would make one hue mean two things in
 * a single figure.
 */
(function (window, document) {
  'use strict';

  var META_ID = 'catalog-history-meta';
  var LEGEND_ID = 'catalog-history-legend';
  var READOUT_ID = 'catalog-history-readout';
  var TABLE_ID = 'catalog-history-table';
  var TOGGLE_ID = 'catalog-history-table-toggle';
  var COVERAGE_ID = 'catalog-history-coverage';

  var MINUTE_MS = 60000;
  var HOUR_MS = 60 * MINUTE_MS;
  var DAY_MS = 24 * HOUR_MS;
  // Windows at or under this span label the axis with time of day: a 1d
  // window whose ends both read "10/14"..."10/15" says nothing about which
  // hours it covers.
  var TIME_OF_DAY_SPAN_MS = 2 * DAY_MS;

  // Missing-observation detection (#770). The stock series is sparse: each
  // point is one sampler observation, nominally every 5 minutes. A longer
  // interval with none is missing coverage — the server was down, the host
  // slept, the sampler skipped. Threshold: three expected intervals, where a
  // downsampled window's interval is its bucket width, and never below 30 min
  // so a skipped settling sample or two is not reported as an outage.
  //
  // Across such a gap the band is CARRIED FORWARD (#849, owner decision): the
  // last observation is held flat (a step, never a slope towards the next
  // observation, so no value between two observations is invented) and drawn
  // in a lighter tint of the same series hue, so the chart reads as continuous
  // while a carried span is never mistaken for a measured one. Nothing is
  // drawn before the first observation (no back-fill) or past now. The gap
  // count and coverage notes from #770 stay, so how much was observed is
  // still stated.
  var DEFAULT_SAMPLE_INTERVAL_MS = 5 * MINUTE_MS;
  var GAP_CADENCE_FACTOR = 3;
  var GAP_MIN_MS = 30 * MINUTE_MS;

  // Layout (CSS px). Panel 2 is shorter: it is the drill-down, not the headline.
  var PAD_LEFT = 34;      // room for y-axis tick labels
  var PAD_RIGHT = 8;
  var PAD_TOP = 8;
  var PANEL1_H = 96;
  var PANEL_GAP = 20;
  var PANEL2_H = 58;
  var XAXIS_H = 16;
  var CHART_HEIGHT = PAD_TOP + PANEL1_H + PANEL_GAP + PANEL2_H + XAXIS_H;
  var FALLBACK_WIDTH = 320;

  // 2px surface-coloured gap between stacked segments so bands stay separable
  // where they meet, including for viewers who cannot separate them by hue.
  var SEGMENT_GAP = 2;

  var EMPTY_TEXT = 'No sampled history yet';
  var STATE_KEY = '__catalogChartState';

  // Panel 1: ordinal ramp, least -> most engaged. Order is bottom-to-top.
  //
  // `color` is the FILL, painted at 70% alpha (`B3`) so the chart sits at the
  // same visual weight as the resource-trend canvases. `swatch` is the opaque
  // hex used in the legend, where a translucent chip would read as a different
  // colour from the band it labels.
  //
  // NOTE: the contrast figures quoted in the file header were measured against
  // the OPAQUE values. Compositing at 70% over the #13151a surface lowers them
  // (e.g. retrieved #1baf7a -> approx #19815d), so those numbers describe the
  // swatches, not the bands as painted. Re-run the dataviz validator against
  // the composited fills before relying on them for an accessibility claim.
  //
  // `carried` is the fill for a carried-forward span (#849): the same hue at
  // 30% alpha (`4D`), under half the weight of an observed band.
  var COVERAGE_SERIES = [
    { key: 'neverUsed',     label: 'never used',    color: '#12664fB3', carried: '#12664f4D', swatch: '#12664f' },
    { key: 'retrievedOnly', label: 'retrieved',     color: '#1baf7aB3', carried: '#1baf7a4D', swatch: '#1baf7a' },
    { key: 'signalCount',   label: 'signalled',     color: '#8fe0c2B3', carried: '#8fe0c24D', swatch: '#8fe0c2' }
  ];

  // Panel 2: diverging, positive arm -> negative arm. Order is bottom-to-top.
  var SIGNAL_SERIES = [
    { key: 'sigApplied',     label: 'applied',      color: '#2a78d6B3', carried: '#2a78d64D', swatch: '#2a78d6' },
    { key: 'sigHelpful',     label: 'helpful',      color: '#9ec5f4B3', carried: '#9ec5f44D', swatch: '#9ec5f4' },
    { key: 'sigNotRelevant', label: 'not-relevant', color: '#e8a0a0B3', carried: '#e8a0a04D', swatch: '#e8a0a0' },
    { key: 'sigOutdated',    label: 'outdated',     color: '#c23434B3', carried: '#c234344D', swatch: '#c23434' }
  ];

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }

  /**
   * Normalise a server sample. Older servers sent only
   * {indexCount, usageTotal, signalCount}; the per-signal and coverage buckets
   * are derived so a mixed-version response still renders rather than drawing
   * a flat zero line. `count` is accepted as an alias because the API used it
   * before the sampler and the chart agreed on `indexCount`.
   */
  function normalize(raw) {
    return raw.map(function (pt) {
      var indexCount = num(pt.indexCount) || num(pt.count);
      var signalCount = num(pt.signalCount);
      var applied = num(pt.sigApplied);
      var helpful = num(pt.sigHelpful);
      var notRelevant = num(pt.sigNotRelevant);
      var outdated = num(pt.sigOutdated);
      var bucketed = applied + helpful + notRelevant + outdated;

      // Pre-bucket samples: attribute the whole signalled band to "unspecified"
      // rather than silently reporting every signal type as zero.
      var unspecified = Math.max(0, signalCount - bucketed);

      var retrievedOnly = pt.retrievedOnly !== undefined
        ? num(pt.retrievedOnly)
        : Math.max(0, indexCount - signalCount);
      var neverUsed = pt.neverUsed !== undefined
        ? num(pt.neverUsed)
        : Math.max(0, indexCount - signalCount - retrievedOnly);

      return {
        timestamp: num(pt.timestamp),
        indexCount: indexCount,
        usageTotal: num(pt.usageTotal),
        signalCount: signalCount,
        sigApplied: applied,
        sigHelpful: helpful,
        sigNotRelevant: notRelevant,
        sigOutdated: outdated,
        sigUnspecified: unspecified,
        retrievedOnly: retrievedOnly,
        neverUsed: neverUsed
      };
    }).sort(function (a, b) { return a.timestamp - b.timestamp; });
  }

  function themeVar(name, fallback) {
    var utils = window.adminUtils;
    if (utils && typeof utils.themeVar === 'function') return utils.themeVar(name, fallback);
    return fallback;
  }

  function resolvePalette() {
    return {
      grid: themeVar('--admin-border-muted', '#24282f'),
      axis: themeVar('--admin-border', '#2c3038'),
      // Text wears ink tokens, never a series colour.
      text: themeVar('--admin-text-dim', '#8e959e'),
      ink: themeVar('--admin-text', '#d0d4d8'),
      bg: themeVar('--admin-spark-bg', '#13151a')
    };
  }

  function getState(canvas) {
    if (!canvas[STATE_KEY]) {
      canvas[STATE_KEY] = { listenersBound: false, samples: [], geom: null, palette: null, meta: null };
    }
    return canvas[STATE_KEY];
  }

  // Mantissas allowed for the y-axis maximum. A bare 1/2/5 ladder rounds 278
  // up to 500, throwing away nearly half the panel height and flattening the
  // very trend the chart exists to show; the intermediate steps keep the data
  // filling the panel. All are divisible by 2 so the midpoint tick stays a
  // whole number.
  var NICE_STEPS = [1, 1.2, 1.4, 1.6, 1.8, 2, 2.4, 3, 4, 5, 6, 8, 10];

  /** Round a maximum up to the nearest readable tick value. */
  function niceMax(v) {
    if (!(v > 0)) return 1;
    var exp = Math.floor(Math.log(v) / Math.LN10);
    var pow = Math.pow(10, exp);
    var frac = v / pow;
    for (var i = 0; i < NICE_STEPS.length; i++) {
      if (frac <= NICE_STEPS[i]) return NICE_STEPS[i] * pow;
    }
    return 10 * pow;
  }

  function formatDate(ts) {
    var d = new Date(ts);
    return (d.getMonth() + 1) + '/' + d.getDate();
  }

  function formatDateTime(ts) {
    var d = new Date(ts);
    return d.toLocaleDateString() + ' ' + d.toLocaleTimeString();
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  /** Axis/summary label: date, plus time of day for short spans. */
  function formatTick(ts, spanMs) {
    if (spanMs > TIME_OF_DAY_SPAN_MS) return formatDate(ts);
    var d = new Date(ts);
    return formatDate(ts) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /** Human duration: "10 min", "2.5 h", "3 d". */
  function formatDuration(ms) {
    if (ms < HOUR_MS) return Math.max(1, Math.round(ms / MINUTE_MS)) + ' min';
    if (ms < 2 * DAY_MS) {
      var h = ms / HOUR_MS;
      return (h < 10 ? Math.round(h * 10) / 10 : Math.round(h)) + ' h';
    }
    var d = ms / DAY_MS;
    return (d < 10 ? Math.round(d * 10) / 10 : Math.round(d)) + ' d';
  }

  /**
   * The x-domain: the REQUESTED window when the caller supplied one, else the
   * span of the samples. Drawing the sample span made every window look the
   * same whenever the server returned the same rows (#771), and hid how much of
   * a window actually has observations.
   *
   * `range` (all optional): { days, since, until, window } where `window` is
   * the server catalogWindow metadata. "All" (since null) starts at the
   * oldest retained observation.
   */
  function resolveDomain(samples, range) {
    var first = samples.length ? samples[0].timestamp : null;
    var last = samples.length ? samples[samples.length - 1].timestamp : null;
    var win = range && range.window;
    var start = first;
    var end = last;
    if (range && typeof range.since === 'number') start = range.since;
    else if (win && typeof win.oldestRetained === 'number') start = win.oldestRetained;
    if (range && typeof range.until === 'number') end = range.until;
    if (start === null || end === null) return null;
    // Never clip a returned observation off either edge.
    if (first !== null && first < start) start = first;
    if (last !== null && last > end) end = last;
    return { start: start, end: end };
  }

  /** Spacing between returned rows: the sampler interval, or the bucket when downsampled. */
  function sampleCadence(range) {
    var win = range && range.window;
    return Math.max(
      num(win && win.sampleIntervalMs) || DEFAULT_SAMPLE_INTERVAL_MS,
      num(win && win.bucketMs));
  }

  /** Interval with no observation that counts as missing coverage. */
  function gapThreshold(range) {
    return Math.max(GAP_MIN_MS, GAP_CADENCE_FACTOR * sampleCadence(range));
  }

  /**
   * Intervals of the domain with no observation, longer than `threshold`.
   * Each gap runs from the last observation before it to the first after it,
   * so a carried span meets the observed bands exactly. `edge` marks a gap at the start or end of the window
   * (or the whole window when nothing was observed); `beforeRetention` marks
   * a leading gap that predates the oldest retained row, which is a retention
   * boundary rather than an outage; `retainedFrom` is where retention begins.
   */
  function findGaps(samples, domain, range, threshold) {
    var gaps = [];
    if (!domain || !(domain.end > domain.start)) return gaps;
    if (!samples.length) {
      gaps.push({ start: domain.start, end: domain.end, edge: 'all' });
      return gaps;
    }
    var first = samples[0].timestamp;
    var last = samples[samples.length - 1].timestamp;
    if (first - domain.start > threshold) {
      var win = range && range.window;
      var oldest = win && typeof win.oldestRetained === 'number' ? win.oldestRetained : null;
      // A downsampled window keeps the LATEST row per bucket, so the first
      // sample trails oldestRetained by up to one bucket (#770). Retention that
      // starts inside the gap and within one cadence of the first sample is a
      // boundary; retention reaching further back means rows were expected and
      // missing, so the gap stays an outage.
      var boundary = oldest !== null && oldest > domain.start && first - oldest <= sampleCadence(range);
      var gap = { start: domain.start, end: first, edge: 'start', beforeRetention: boundary };
      if (boundary) gap.retainedFrom = Math.min(oldest, first);
      gaps.push(gap);
    }
    for (var i = 1; i < samples.length; i++) {
      var prev = samples[i - 1].timestamp;
      var cur = samples[i].timestamp;
      if (cur - prev > threshold) gaps.push({ start: prev, end: cur, edge: null });
    }
    if (domain.end - last > threshold) gaps.push({ start: last, end: domain.end, edge: 'end' });
    return gaps;
  }

  /** Runs of consecutive samples not separated by an interior gap. */
  function findSegments(samples, threshold) {
    var segments = [];
    if (!samples.length) return segments;
    var from = 0;
    for (var i = 1; i < samples.length; i++) {
      if (samples[i].timestamp - samples[i - 1].timestamp > threshold) {
        segments.push({ from: from, to: i - 1 });
        from = i;
      }
    }
    segments.push({ from: from, to: samples.length - 1 });
    return segments;
  }

  /**
   * Gaps the chart carries the last observation across (#849): every interior
   * gap, and the trailing one up to `now`. `from` is the index of the
   * observation being held. A leading gap (or an empty window) has no earlier
   * observation to hold, so it is left blank rather than back-filled; a
   * trailing gap stops at now, so a window whose end is in the future never
   * shows a value for time that has not happened.
   */
  function findCarries(samples, gaps, now) {
    var carries = [];
    if (!samples.length || !gaps || !gaps.length) return carries;
    var indexAt = {};
    for (var i = 0; i < samples.length; i++) indexAt[samples[i].timestamp] = i;
    for (var g = 0; g < gaps.length; g++) {
      var gap = gaps[g];
      if (gap.edge !== null && gap.edge !== 'end') continue;
      var end = gap.edge === 'end' ? Math.min(gap.end, now) : gap.end;
      if (!(end > gap.start)) continue;
      var from = indexAt[gap.start];
      if (from === undefined) continue;
      carries.push({ start: gap.start, end: end, from: from, gap: gap });
    }
    return carries;
  }

  /** Readout and table text for a carried span: names the observation it holds. */
  function carriedText(carry, source) {
    var gap = carry.gap;
    var span = carry.end - carry.start;
    var when = gap.edge === 'end'
      ? 'since ' + formatDateTime(carry.start)
      : formatTick(carry.start, span) + '–' + formatTick(carry.end, span);
    return 'Carried forward from ' + formatDateTime(source.timestamp) +
      ', not observed: no observations ' + when + ' (' + formatDuration(span) + ')';
  }

  function gapText(gap) {
    var span = gap.end - gap.start;
    var when = formatTick(gap.start, span) + '–' + formatTick(gap.end, span);
    if (gap.edge === 'all') return 'No observations in the selected window (' + when + ')';
    if (gap.edge === 'start' && gap.beforeRetention) {
      return 'No retained history before ' + formatDateTime(gap.retainedFrom);
    }
    var lead = gap.edge === 'end'
      ? 'No observations since ' + formatDateTime(gap.start)
      : gap.edge === 'start'
        ? 'No observations before ' + formatDateTime(gap.end)
        : 'No observations ' + when;
    return lead + ' (' + formatDuration(span) + '); values in this interval are unknown, not zero';
  }

  /** Persistent coverage notes about missing observations. */
  function gapNotes(gaps, domain, threshold) {
    var notes = [];
    if (!gaps.length || !domain) return notes;
    if (gaps.length === 1 && gaps[0].edge === 'all') return notes; // the empty text says it
    var missing = 0;
    var longest = 0;
    var counted = 0;
    var unretained = 0;
    for (var i = 0; i < gaps.length; i++) {
      if (gaps[i].beforeRetention) { unretained += gaps[i].retainedFrom - gaps[i].start; continue; }
      var span = gaps[i].end - gaps[i].start;
      missing += span;
      if (span > longest) longest = span;
      counted++;
    }
    if (counted) {
      notes.push(counted + (counted === 1 ? ' interval' : ' intervals') +
        ' without observations (longest ' + formatDuration(longest) +
        '; gaps over ' + formatDuration(threshold) + ' show the last observation carried forward, lighter, not interpolated)');
    }
    // Durations rather than a percentage: "cover 2.1 d of 7 d" names both the
    // part and the whole, so it cannot be misread as a share of something else.
    // Measured against the retained part of the window: time before the oldest
    // retained row was never available to observe, so it is neither covered
    // nor an outage.
    var whole = domain.end - domain.start - unretained;
    if (whole > 0 && missing > 0) {
      notes.push('observations cover ' + formatDuration(Math.max(0, whole - missing)) + ' of ' + formatDuration(whole));
    }
    for (var k = 0; k < gaps.length; k++) {
      if (gaps[k].beforeRetention) notes.push('no retained history before ' + formatDate(gaps[k].retainedFrom));
    }
    return notes;
  }

  // ── DOM chrome ────────────────────────────────────────────────────────────

  function ensureMeta(canvas) {
    var parent = canvas.parentElement;
    if (!parent) return null;
    var existing = parent.querySelector('#' + META_ID);
    if (existing) return existing;

    var meta = document.createElement('div');
    meta.id = META_ID;
    meta.className = 'catalog-chart-meta';

    // Time window selector
    var twBar = document.createElement('div');
    twBar.className = 'catalog-chart-timewindow';
    twBar.setAttribute('role', 'group');
    twBar.setAttribute('aria-label', 'Time window');
    var windows = window.__catalogTimeWindows || [
      { label: '1d', days: 1 }, { label: '7d', days: 7 },
      { label: '30d', days: 30 }, { label: '90d', days: 90 },
      { label: 'All', days: 0 }
    ];
    // `|| 30` would treat the "All" window (days: 0) as falsy and silently
    // re-light the 30d button instead, so the selected window and the
    // highlighted button disagree. Check for the property explicitly.
    var currentDays = (window.__catalogTimeWindow && typeof window.__catalogTimeWindow.days === 'number')
      ? window.__catalogTimeWindow.days
      : 30;
    for (var wi = 0; wi < windows.length; wi++) {
      (function (w) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'catalog-chart-tw-btn' + (w.days === currentDays ? ' active' : '');
        btn.textContent = w.label;
        btn.setAttribute('data-days', String(w.days));
        btn.setAttribute('aria-pressed', String(w.days === currentDays));
        btn.addEventListener('click', function () {
          if (window.__catalogTimeWindow) window.__catalogTimeWindow.days = w.days;
          var btns = twBar.querySelectorAll('.catalog-chart-tw-btn');
          for (var b = 0; b < btns.length; b++) {
            btns[b].classList.remove('active');
            btns[b].setAttribute('aria-pressed', 'false');
          }
          btn.classList.add('active');
          btn.setAttribute('aria-pressed', 'true');
        });
        twBar.appendChild(btn);
      })(windows[wi]);
    }

    // Persistent coverage note (window, downsampling, retention). Separate from
    // the readout because hovering replaces the readout.
    var coverage = document.createElement('p');
    coverage.id = COVERAGE_ID;
    coverage.className = 'catalog-chart-coverage';
    coverage.hidden = true;

    var legend = document.createElement('div');
    legend.id = LEGEND_ID;
    legend.className = 'catalog-chart-legend';

    var readout = document.createElement('div');
    readout.id = READOUT_ID;
    readout.className = 'catalog-chart-readout';
    readout.setAttribute('aria-live', 'polite');

    // Accessibility: the same numbers without relying on colour or on hover.
    var toggle = document.createElement('button');
    toggle.id = TOGGLE_ID;
    toggle.type = 'button';
    toggle.className = 'catalog-chart-table-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = 'Show data table';

    var table = document.createElement('div');
    table.id = TABLE_ID;
    table.className = 'catalog-chart-table';
    table.hidden = true;

    toggle.addEventListener('click', function () {
      var open = table.hidden;
      table.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.textContent = open ? 'Hide data table' : 'Show data table';
    });

    meta.appendChild(twBar);
    meta.appendChild(coverage);
    meta.appendChild(legend);
    meta.appendChild(readout);
    meta.appendChild(toggle);
    meta.appendChild(table);

    if (canvas.nextSibling) parent.insertBefore(meta, canvas.nextSibling);
    else parent.appendChild(meta);
    return meta;
  }

  function addLegendGroup(legend, title, series, last) {
    var group = document.createElement('span');
    group.className = 'catalog-chart-legend-group';

    var caption = document.createElement('span');
    caption.className = 'catalog-chart-legend-caption';
    caption.textContent = title;
    group.appendChild(caption);

    for (var i = 0; i < series.length; i++) {
      var s = series[i];
      var item = document.createElement('span');
      item.className = 'catalog-chart-legend-item';

      var swatch = document.createElement('span');
      swatch.className = 'catalog-chart-swatch';
      swatch.setAttribute('aria-hidden', 'true');
      swatch.style.backgroundColor = s.swatch || s.color;

      var label = document.createElement('span');
      label.textContent = s.label + ' ' + (last ? num(last[s.key]) : 0);

      item.appendChild(swatch);
      item.appendChild(label);
      group.appendChild(item);
    }
    legend.appendChild(group);
  }

  function updateLegend(meta, samples, carries) {
    if (!meta) return;
    var legend = meta.querySelector('#' + LEGEND_ID);
    if (!legend) return;
    while (legend.firstChild) legend.removeChild(legend.firstChild);
    if (!samples.length) return;

    var last = samples[samples.length - 1];
    addLegendGroup(legend, 'index ' + num(last.indexCount) + ':', COVERAGE_SERIES, last);
    addLegendGroup(legend, 'signals:', SIGNAL_SERIES, last);

    // Key for the carried spans, shown only when the chart has one. Neutral
    // ink, observed half then carried half: it keys a style shared by every
    // series, so it must not wear any one series' hue.
    if (carries && carries.length) {
      var item = document.createElement('span');
      item.className = 'catalog-chart-legend-item catalog-chart-legend-carried';
      var swatch = document.createElement('span');
      swatch.className = 'catalog-chart-swatch catalog-chart-swatch--carried';
      swatch.setAttribute('aria-hidden', 'true');
      var label = document.createElement('span');
      label.textContent = 'carried forward (not observed)';
      item.appendChild(swatch);
      item.appendChild(label);
      legend.appendChild(item);
    }
  }

  function updateTable(meta, samples, gaps, carries) {
    if (!meta) return;
    var host = meta.querySelector('#' + TABLE_ID);
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    if (!samples.length) return;

    var cols = ['when', 'index'];
    var keys = [];
    var i;
    for (i = 0; i < COVERAGE_SERIES.length; i++) { cols.push(COVERAGE_SERIES[i].label); keys.push(COVERAGE_SERIES[i].key); }
    for (i = 0; i < SIGNAL_SERIES.length; i++) { cols.push(SIGNAL_SERIES[i].label); keys.push(SIGNAL_SERIES[i].key); }

    var table = document.createElement('table');
    var thead = document.createElement('thead');
    var hrow = document.createElement('tr');
    for (i = 0; i < cols.length; i++) {
      var th = document.createElement('th');
      th.scope = 'col';
      th.textContent = cols[i];
      hrow.appendChild(th);
    }
    thead.appendChild(hrow);
    table.appendChild(thead);

    // Most recent first, capped — the table is a reading aid, not an export.
    // Missing-observation intervals get their own row in time order, so a
    // reader moving down the table meets the gap where it happened instead of
    // reading two distant rows as neighbours.
    var tbody = document.createElement('tbody');
    var rows = samples.slice(-40).reverse();
    var gapList = gaps || [];
    var gapsShown = 0;
    var carryList = carries || [];
    function noteRow(text, carried) {
      var gtr = document.createElement('tr');
      gtr.className = 'catalog-chart-gap-row' + (carried ? ' catalog-chart-carried-row' : '');
      var gtd = document.createElement('td');
      gtd.colSpan = cols.length;
      gtd.textContent = text;
      gtr.appendChild(gtd);
      tbody.appendChild(gtr);
    }
    // A carried gap says which observation it holds; the source row sits
    // directly below it (newest first), so the carried values are one row away.
    function gapRow(gap) {
      gapsShown++;
      for (var c = 0; c < carryList.length; c++) {
        if (carryList[c].gap === gap) {
          noteRow(carriedText(carryList[c], samples[carryList[c].from]), true);
          return;
        }
      }
      noteRow(gapText(gap), false);
    }
    for (var g0 = 0; g0 < gapList.length; g0++) {
      if (gapList[g0].edge === 'end') gapRow(gapList[g0]);
    }
    for (i = 0; i < rows.length; i++) {
      var pt = rows[i];
      var tr = document.createElement('tr');

      var tdWhen = document.createElement('td');
      tdWhen.textContent = formatDateTime(pt.timestamp);
      tr.appendChild(tdWhen);

      var tdIdx = document.createElement('td');
      tdIdx.textContent = String(num(pt.indexCount));
      tr.appendChild(tdIdx);

      for (var k = 0; k < keys.length; k++) {
        var td = document.createElement('td');
        td.textContent = String(num(pt[keys[k]]));
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
      // Interior or leading gap that ends at this observation: it is older,
      // so it goes below this row.
      for (var g1 = 0; g1 < gapList.length; g1++) {
        if (gapList[g1].edge !== 'end' && gapList[g1].end === pt.timestamp) gapRow(gapList[g1]);
      }
    }
    // Gaps that ended before the oldest row shown would otherwise vanish from
    // the table while the chart still shades them; say they exist.
    var omitted = gapList.length - gapsShown;
    if (omitted > 0) {
      noteRow('(' + omitted + ' older gap' + (omitted === 1 ? '' : 's') + ' omitted: before ' +
        formatDateTime(rows[rows.length - 1].timestamp) + ')', false);
    }
    table.appendChild(tbody);
    host.appendChild(table);
  }

  function updateReadout(meta, text) {
    if (!meta) return;
    var el = meta.querySelector('#' + READOUT_ID);
    if (el) el.textContent = text;
  }

  function updateCoverage(meta, notes) {
    if (!meta) return;
    var el = meta.querySelector('#' + COVERAGE_ID);
    if (!el) return;
    el.textContent = notes.join(' · ');
    el.hidden = notes.length === 0;
  }

  /** Active window button follows the rendered selection, not only clicks. */
  function syncWindowButtons(meta, range) {
    if (!meta || !range || typeof range.days !== 'number') return;
    var btns = meta.querySelectorAll('.catalog-chart-tw-btn');
    for (var b = 0; b < btns.length; b++) {
      var on = btns[b].getAttribute('data-days') === String(range.days);
      btns[b].classList.toggle('active', on);
      btns[b].setAttribute('aria-pressed', String(on));
    }
  }

  // ── Canvas ────────────────────────────────────────────────────────────────

  function sizeCanvas(canvas, ctx) {
    var dpr = window.devicePixelRatio || 1;
    var parent = canvas.parentElement;
    var cssW = (parent && parent.clientWidth) || canvas.clientWidth || FALLBACK_WIDTH;
    if (!cssW) cssW = FALLBACK_WIDTH;
    var cssH = CHART_HEIGHT;

    canvas.width = Math.max(1, Math.round(cssW * dpr));
    canvas.height = Math.max(1, Math.round(cssH * dpr));
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    var width = Math.max(1, cssW - PAD_LEFT - PAD_RIGHT);
    var p1Top = PAD_TOP;
    var p2Top = PAD_TOP + PANEL1_H + PANEL_GAP;
    return {
      cssW: cssW, cssH: cssH,
      left: PAD_LEFT, width: width,
      panels: [
        { top: p1Top, height: PANEL1_H, bottom: p1Top + PANEL1_H },
        { top: p2Top, height: PANEL2_H, bottom: p2Top + PANEL2_H }
      ]
    };
  }

  function drawBackground(ctx, geom, palette) {
    ctx.clearRect(0, 0, geom.cssW, geom.cssH);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, geom.cssW, geom.cssH);
  }

  function drawEmpty(ctx, geom, palette, text) {
    ctx.save();
    ctx.fillStyle = palette.text;
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text || EMPTY_TEXT, geom.left + geom.width / 2, geom.cssH / 2);
    ctx.restore();
  }

  /** x for a timestamp on the domain; a zero-width domain centres. */
  function xAt(geom, domain, ts) {
    var span = domain ? domain.end - domain.start : 0;
    if (!(span > 0)) return geom.left + geom.width / 2;
    return geom.left + ((ts - domain.start) / span) * geom.width;
  }

  /**
   * Draw one stacked-area panel with a real y-axis.
   *
   * Every series in a panel shares `max`, so segment heights are comparable —
   * the defect in the previous chart was scaling each series independently.
   */
  function drawPanel(ctx, samples, segments, carries, domain, geom, palette, panel, series, max, title) {
    var n = samples.length;
    var i, j;

    // Gridlines + y ticks (recessive).
    ctx.save();
    ctx.strokeStyle = palette.grid;
    ctx.fillStyle = palette.text;
    ctx.font = '9px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    for (i = 0; i <= 2; i++) {
      var frac = i / 2;
      // +0.5 keeps a 1px line on a device pixel instead of straddling two.
      var gy = Math.round(panel.bottom - frac * panel.height) + 0.5;
      ctx.beginPath();
      ctx.moveTo(geom.left, gy);
      ctx.lineTo(geom.left + geom.width, gy);
      ctx.stroke();
      ctx.fillText(String(Math.round(max * frac)), geom.left - 5, gy);
    }
    ctx.restore();

    // Panel title — ink, not a series colour.
    ctx.save();
    ctx.fillStyle = palette.text;
    ctx.font = '9px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(title, geom.left, panel.top - 8);
    ctx.restore();

    if (!n || !(max > 0)) return;

    function yFor(v) {
      return panel.bottom - (v / max) * panel.height;
    }

    // Running baseline per x, so each band stacks on the previous.
    var base = new Array(n);
    for (i = 0; i < n; i++) base[i] = 0;

    for (i = 0; i < series.length; i++) {
      var s = series[i];
      var tops = new Array(n);
      var hasArea = false;
      for (j = 0; j < n; j++) {
        var v = num(samples[j][s.key]);
        if (v > 0) hasArea = true;
        tops[j] = base[j] + v;
      }
      if (hasArea) {
        // One closed area per segment: the band stops at the last observation
        // before a gap and resumes at the first after it, never bridging the
        // interval in between (#770).
        for (var g = 0; g < segments.length; g++) {
          var from = segments[g].from;
          var to = segments[g].to;
          ctx.save();
          if (from === to) {
            // A single observation has no width, so the area path collapses to
            // a zero-width sliver and fills nothing — the panel renders as bare
            // axes while the legend shows real numbers, which reads as "no
            // data" when the data is in fact known. Every fresh deploy and
            // every restart hits this for the first sampling interval, so draw
            // the lone sample as a bar instead: wide when it is the whole
            // chart, a narrow tick when it is one island between gaps (a wide
            // bar there would claim coverage it does not have).
            var halfW = n === 1 ? Math.min(28, geom.width / 6) : 1.5;
            // Kept inside the plot when the lone sample sits at a window edge.
            var cx = Math.min(geom.left + geom.width - halfW,
              Math.max(geom.left + halfW, xAt(geom, domain, samples[from].timestamp)));
            ctx.fillStyle = s.color;
            ctx.fillRect(cx - halfW, yFor(tops[from]), halfW * 2, yFor(base[from]) - yFor(tops[from]));
            if (i < series.length - 1) {
              ctx.strokeStyle = palette.bg;
              ctx.lineWidth = SEGMENT_GAP;
              ctx.beginPath();
              ctx.moveTo(cx - halfW, yFor(tops[from]));
              ctx.lineTo(cx + halfW, yFor(tops[from]));
              ctx.stroke();
            }
          } else {
            ctx.beginPath();
            ctx.moveTo(xAt(geom, domain, samples[from].timestamp), yFor(tops[from]));
            for (j = from + 1; j <= to; j++) ctx.lineTo(xAt(geom, domain, samples[j].timestamp), yFor(tops[j]));
            for (j = to; j >= from; j--) ctx.lineTo(xAt(geom, domain, samples[j].timestamp), yFor(base[j]));
            ctx.closePath();
            ctx.fillStyle = s.color;
            ctx.fill();

            // 2px surface gap along the band's upper edge. Drawn in the surface
            // colour rather than by insetting the fill so the separation
            // survives bands that are only a pixel or two tall.
            if (i < series.length - 1) {
              ctx.beginPath();
              ctx.moveTo(xAt(geom, domain, samples[from].timestamp), yFor(tops[from]));
              for (j = from + 1; j <= to; j++) ctx.lineTo(xAt(geom, domain, samples[j].timestamp), yFor(tops[j]));
              ctx.strokeStyle = palette.bg;
              ctx.lineWidth = SEGMENT_GAP;
              ctx.lineJoin = 'round';
              ctx.stroke();
            }
          }
          ctx.restore();
        }

        // Carried spans (#849): the held observation's band, flat from that
        // observation to the next one (or now), in the series' lighter tint.
        // A step, not a slope, so no value between two observations is drawn.
        for (var c = 0; c < carries.length; c++) {
          var k = carries[c].from;
          if (!(tops[k] > base[k])) continue;
          var x0 = Math.max(geom.left, xAt(geom, domain, carries[c].start));
          var x1 = Math.min(geom.left + geom.width, xAt(geom, domain, carries[c].end));
          if (!(x1 > x0)) continue;
          ctx.save();
          ctx.fillStyle = s.carried;
          ctx.fillRect(x0, yFor(tops[k]), x1 - x0, yFor(base[k]) - yFor(tops[k]));
          if (i < series.length - 1) {
            ctx.strokeStyle = palette.bg;
            ctx.lineWidth = SEGMENT_GAP;
            ctx.beginPath();
            ctx.moveTo(x0, yFor(tops[k]));
            ctx.lineTo(x1, yFor(tops[k]));
            ctx.stroke();
          }
          ctx.restore();
        }
      }
      for (j = 0; j < n; j++) base[j] = tops[j];
    }

    // Baseline.
    ctx.save();
    ctx.strokeStyle = palette.axis;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(geom.left, Math.round(panel.bottom) + 0.5);
    ctx.lineTo(geom.left + geom.width, Math.round(panel.bottom) + 0.5);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Labels the domain ends and its time midpoint — not the middle SAMPLE,
   * which sits wherever observations happen to cluster.
   */
  function drawXAxis(ctx, domain, geom, palette) {
    if (!domain) return;
    var span = domain.end - domain.start;
    if (!(span > 0)) return;
    var bottom = geom.panels[1].bottom;
    ctx.save();
    ctx.fillStyle = palette.text;
    ctx.font = '9px system-ui, sans-serif';
    ctx.textBaseline = 'top';

    ctx.textAlign = 'left';
    ctx.fillText(formatTick(domain.start, span), geom.left, bottom + 4);

    ctx.textAlign = 'right';
    ctx.fillText(formatTick(domain.end, span), geom.left + geom.width, bottom + 4);

    if (geom.width > 200) {
      ctx.textAlign = 'center';
      ctx.fillText(formatTick(domain.start + span / 2, span), geom.left + geom.width / 2, bottom + 4);
    }
    ctx.restore();
  }

  function drawCursor(ctx, samples, domain, geom, palette, hoverIndex) {
    if (hoverIndex === null || hoverIndex === undefined) return;
    if (hoverIndex < 0 || hoverIndex >= samples.length) return;
    var hx = Math.round(xAt(geom, domain, samples[hoverIndex].timestamp)) + 0.5;
    ctx.save();
    ctx.strokeStyle = palette.ink;
    ctx.lineWidth = 1;
    // One crosshair spanning both panels: the panels share an x, so hovering
    // reads coverage and signal composition at the same instant.
    ctx.beginPath();
    ctx.moveTo(hx, geom.panels[0].top);
    ctx.lineTo(hx, geom.panels[0].bottom);
    ctx.moveTo(hx, geom.panels[1].top);
    ctx.lineTo(hx, geom.panels[1].bottom);
    ctx.stroke();
    ctx.restore();
  }

  function computeMaxes(samples) {
    var idxMax = 0;
    var sigMax = 0;
    for (var i = 0; i < samples.length; i++) {
      var pt = samples[i];
      // Panel 1's stack is the coverage split; use its true total so the top
      // band is never clipped if the buckets disagree with indexCount.
      var stack = num(pt.neverUsed) + num(pt.retrievedOnly) + num(pt.signalCount);
      var total = Math.max(num(pt.indexCount), stack);
      if (total > idxMax) idxMax = total;
      var sig = num(pt.sigApplied) + num(pt.sigHelpful) + num(pt.sigNotRelevant) + num(pt.sigOutdated);
      if (sig > sigMax) sigMax = sig;
    }
    return { index: niceMax(idxMax), signal: niceMax(sigMax) };
  }

  function paint(canvas, state, hoverIndex) {
    var ctx = null;
    try { ctx = canvas.getContext('2d'); } catch (e) { ctx = null; }
    if (!ctx) return;

    var geom = sizeCanvas(canvas, ctx);
    state.geom = geom;
    var palette = state.palette || resolvePalette();
    drawBackground(ctx, geom, palette);

    var samples = state.samples;
    var domain = state.domain;
    if (!samples.length) {
      drawEmpty(ctx, geom, palette, emptyText(state.range));
      drawXAxis(ctx, domain, geom, palette);
      return;
    }

    var maxes = computeMaxes(samples);
    var carries = state.carries || [];
    drawPanel(ctx, samples, state.segments, carries, domain, geom, palette, geom.panels[0], COVERAGE_SERIES, maxes.index, 'index composition');
    drawPanel(ctx, samples, state.segments, carries, domain, geom, palette, geom.panels[1], SIGNAL_SERIES, maxes.signal, 'signals by type');
    drawXAxis(ctx, domain, geom, palette);
    drawCursor(ctx, samples, domain, geom, palette, hoverIndex);
  }

  /**
   * What the pointer is over: `{ carry }` inside a carried span, `{ gap }`
   * inside a missing-observation interval nothing is carried across (before
   * the first observation, past now), else `{ index }` of the nearest
   * observation. Inside a gap the nearest observation can be hours away, and
   * presenting it as a reading would pass an old value off as a measurement at
   * the pointer's time (#770); a carried span names the observation it holds
   * instead (#849). Within half an expected interval of a gap's bounding
   * observation, that observation wins so the edges stay hoverable.
   */
  function hitFromEvent(canvas, state, event) {
    var at = indexFromEvent(canvas, state, event);
    if (at === null) return null;
    var ts = at.ts;
    var gaps = state.gaps || [];
    var carries = state.carries || [];
    var slack = (state.gapThreshold || GAP_MIN_MS) / (2 * GAP_CADENCE_FACTOR);
    for (var g = 0; g < gaps.length; g++) {
      // Slack keeps an observation at a gap's edge hoverable. A window edge is
      // not an observation, so a leading or trailing gap reaches it.
      var edge = gaps[g].edge;
      var afterStart = edge === 'start' || edge === 'all' ? ts >= gaps[g].start : ts > gaps[g].start + slack;
      var beforeEnd = edge === 'end' || edge === 'all' ? ts <= gaps[g].end : ts < gaps[g].end - slack;
      if (!(afterStart && beforeEnd)) continue;
      for (var c = 0; c < carries.length; c++) {
        if (carries[c].gap === gaps[g] && ts <= carries[c].end) return { carry: carries[c] };
      }
      return { gap: gaps[g] };
    }
    return { index: at.idx };
  }

  /** `{ idx, ts }`: nearest observation, and the time under the pointer. */
  function indexFromEvent(canvas, state, event) {
    var geom = state.geom;
    var samples = state.samples;
    if (!geom || !samples.length) return null;
    var rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
    var x = rect ? (event.clientX - rect.left) : 0;
    var domain = state.domain || { start: samples[0].timestamp, end: samples[samples.length - 1].timestamp };
    var tSpan = domain.end - domain.start || 1;
    var ratio = (x - geom.left) / geom.width;
    if (!isFinite(ratio)) return null;
    var targetTs = domain.start + ratio * tSpan;

    var lo = 0, hi = samples.length - 1;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (samples[mid].timestamp < targetTs) lo = mid + 1; else hi = mid;
    }
    if (lo > 0 && Math.abs(samples[lo - 1].timestamp - targetTs) < Math.abs(samples[lo].timestamp - targetTs)) lo--;
    return { idx: lo, ts: targetTs };
  }

  function readoutText(pt) {
    return formatDateTime(pt.timestamp) + ' — ' + readoutValues(pt);
  }

  /** A carried span: the held values, led by where they were observed. */
  function carriedReadout(carry, samples) {
    var source = samples[carry.from];
    return carriedText(carry, source) + ' — ' + readoutValues(source);
  }

  function readoutValues(pt) {
    return 'index ' + num(pt.indexCount) +
      ' · never used ' + num(pt.neverUsed) +
      ' · retrieved ' + num(pt.retrievedOnly) +
      ' · signalled ' + num(pt.signalCount) +
      ' (applied ' + num(pt.sigApplied) +
      ', helpful ' + num(pt.sigHelpful) +
      ', not-relevant ' + num(pt.sigNotRelevant) +
      ', outdated ' + num(pt.sigOutdated) + ')';
  }

  function emptyText(range) {
    return range && typeof range.days === 'number' ? 'No observations in the selected window' : EMPTY_TEXT;
  }

  /**
   * Summary for the readout and the canvas aria-label. With a requested
   * window the span is that window (time of day included for short ones), so
   * a screen-reader user hears the same range a sighted user sees on the axis.
   */
  function summaryText(samples, domain, range, gaps, threshold) {
    if (!samples.length) return emptyText(range);
    var last = samples[samples.length - 1];
    var span;
    if (range && domain && domain.end > domain.start) {
      var w = domain.end - domain.start;
      span = formatTick(domain.start, w) + '–' + formatTick(domain.end, w);
    } else {
      span = samples.length > 1
        ? formatDate(samples[0].timestamp) + '–' + formatDate(last.timestamp)
        : formatDate(last.timestamp);
    }
    var text = samples.length + ' samples (' + span + ') — index ' + num(last.indexCount) +
      ', signalled ' + num(last.signalCount);
    var notes = coverageNotes(samples, range, gaps, domain, threshold);
    return notes.length ? text + '. ' + notes.join('. ') : text;
  }

  /** How the plotted points relate to what was stored for the window. */
  function coverageNotes(samples, range, gaps, domain, threshold) {
    var notes = gapNotes(gaps || [], domain, threshold || GAP_MIN_MS);
    var win = range && range.window;
    if (!win) return notes;
    var observed = num(win.observedCount);
    if (num(win.bucketMs) > 0 && observed > samples.length) {
      notes.push('downsampled from ' + observed + ' observations (latest per ' + formatDuration(win.bucketMs) + ')');
    }
    if (range.days === 0) {
      var retention = num(win.retentionDays);
      notes.push(typeof win.oldestRetained === 'number'
        ? 'all retained history since ' + formatDate(win.oldestRetained) + (retention ? ' (' + retention + '-day retention)' : '')
        : 'no retained history');
    }
    if (win.source === 'memory') {
      notes.push('durable history unavailable; showing this process only');
    }
    return notes;
  }

  function ensureListeners(canvas, state) {
    if (state.listenersBound) return;
    state.listenersBound = true;
    canvas.addEventListener('mousemove', function (event) {
      var hit = hitFromEvent(canvas, state, event);
      if (hit === null) return;
      if (hit.carry) {
        updateReadout(state.meta, carriedReadout(hit.carry, state.samples));
        paint(canvas, state, null);
        return;
      }
      if (hit.gap) {
        updateReadout(state.meta, gapText(hit.gap));
        paint(canvas, state, null);
        return;
      }
      updateReadout(state.meta, readoutText(state.samples[hit.index]));
      paint(canvas, state, hit.index);
    });
    canvas.addEventListener('mouseleave', function () {
      updateReadout(state.meta, summaryText(state.samples, state.domain, state.range, state.gaps, state.gapThreshold));
      paint(canvas, state, null);
    });
  }

  function ensureResizeBinding() {
    if (window.__catalogChartResizeBound) return;
    window.__catalogChartResizeBound = true;
    window.addEventListener('resize', function () {
      var inst = window.__catalogChartInstance;
      if (!inst || !inst.canvas) return;
      var s = inst.canvas[STATE_KEY];
      if (s) paint(inst.canvas, s, null);
    });
  }

  /**
   * @param range optional { days, since, until, window } describing the
   *   requested window; without it the axis spans the samples (legacy).
   */
  window.renderCatalogChart = function renderCatalogChart(canvas, catalogHistory, range) {
    if (!canvas || typeof canvas.getContext !== 'function') return;

    var samples = normalize(Array.isArray(catalogHistory) ? catalogHistory : []);
    var state = getState(canvas);
    state.samples = samples;
    state.range = range || null;
    state.domain = resolveDomain(samples, state.range);
    state.gapThreshold = gapThreshold(state.range);
    state.gaps = findGaps(samples, state.domain, state.range, state.gapThreshold);
    state.segments = findSegments(samples, state.gapThreshold);
    state.carries = findCarries(samples, state.gaps, Date.now());
    state.palette = resolvePalette();
    state.meta = ensureMeta(canvas);

    var summary = summaryText(samples, state.domain, state.range, state.gaps, state.gapThreshold);
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', summary);
    syncWindowButtons(state.meta, state.range);
    updateCoverage(state.meta, coverageNotes(samples, state.range, state.gaps, state.domain, state.gapThreshold));
    updateLegend(state.meta, samples, state.carries);
    updateTable(state.meta, samples, state.gaps, state.carries);
    updateReadout(state.meta, summary);

    ensureListeners(canvas, state);
    ensureResizeBinding();

    window.__catalogChartInstance = {
      canvas: canvas,
      sampleCount: samples.length,
      domain: state.domain,
      gaps: state.gaps,
      segments: state.segments,
      carries: state.carries,
      destroy: function () {
        state.samples = [];
        if (window.__catalogChartInstance && window.__catalogChartInstance.canvas === canvas) {
          delete window.__catalogChartInstance;
        }
      }
    };
    paint(canvas, state, null);
  };
})(window, document);
