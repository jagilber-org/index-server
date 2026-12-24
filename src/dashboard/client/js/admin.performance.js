/* eslint-disable */
// Extracted from admin.html: Resource Trend (CPU/Mem) helpers
(function(){
    (function initResourceTrendMerge(){
        // Time window selector state — default 30 days
        var TIME_WINDOWS = [
            { label: '1d',  days: 1 },
            { label: '7d',  days: 7 },
            { label: '30d', days: 30 },
            { label: '90d', days: 90 },
            { label: 'All', days: 0 }
        ];
        var selectedDays = 30;
        // Point budget each catalog window is downsampled to server-side. It is
        // NOT the resource `limit`: a shared limit kept only the newest rows, so
        // every window from 7d to All showed the same range (#771).
        var CATALOG_MAX_POINTS = 1000;
        // Monotonic request id. A slow 90d response arriving after a quick 1d
        // click (or after the 10s poll) must not overwrite the newer selection.
        var requestSeq = 0;

        window.__catalogTimeWindow = {
            get days() { return selectedDays; },
            set days(v) { selectedDays = v; fetchResourceTrends(); }
        };

        async function fetchResourceTrends(){
            var seq = ++requestSeq;
            var days = selectedDays;
            var until = Date.now();
            var since = days > 0 ? until - days * 86400000 : null;
            try {
                var url = '/api/system/resources?limit=2000&catalogMaxPoints=' + CATALOG_MAX_POINTS;
                if(since !== null) url += '&since=' + since;
                const res = await adminAuth.adminFetch(url);
                if(!res.ok) throw new Error('http '+res.status);
                const json = await res.json();
                if(seq !== requestSeq) return; // superseded by a newer request
                const samples = json?.data?.samples || [];
                const trend = json?.data?.trend || { cpuSlope:0, memSlope:0 };
                var win = json?.catalogWindow || null;
                updateCatalogChart(json?.catalogHistory, {
                    days: days,
                    since: since,
                    until: (win && typeof win.until === 'number') ? win.until : until,
                    window: win
                });
                if(samples.length === 0){
                    window.__resourceTrendCache = { windowSec:0, sampleCount:0, latestCpu:0, latestHeap:0, minCpu:0, maxCpu:0, minHeap:0, maxHeap:0, cpuSlope:0, memSlope:0, samples:[] };
                    return;
                }
                const latest = samples[samples.length-1];
                const first = samples[0];
                const durationSec = ((latest.timestamp - first.timestamp)/1000).toFixed(0);
                const tail = samples.slice(-40);
                const minCpu = tail.reduce((m,s)=> s.cpuPercent<m? s.cpuPercent:m, tail[0].cpuPercent);
                const maxCpu = tail.reduce((m,s)=> s.cpuPercent>m? s.cpuPercent:m, tail[0].cpuPercent);
                const maxHeap = tail.reduce((m,s)=> s.heapUsed>m?s.heapUsed:m,0) || 1;
                const minHeap = tail.reduce((m,s)=> s.heapUsed<m?s.heapUsed:m, tail[0].heapUsed);
                window.__resourceTrendCache = {
                    windowSec: durationSec,
                    sampleCount: samples.length,
                    latestCpu: latest.cpuPercent,
                    latestHeap: latest.heapUsed,
                    minCpu,
                    maxCpu,
                    minHeap,
                    maxHeap,
                    cpuSlope: trend.cpuSlope || 0,
                    memSlope: trend.memSlope || 0,
                    samples: tail
                };
                try {
                    if(typeof window.lastSystemStats === 'object') displaySystemStats(window.lastSystemStats);
                    if(typeof window.lastSystemHealth === 'object') displaySystemHealth(window.lastSystemHealth);
                } catch(e){/*ignore*/}
            } catch(e){
                // ignore failures
            }
        }
        function updateCatalogChart(catalogHistory, range){
            const host = document.getElementById('catalog-history');
            const canvas = document.getElementById('catalog-history-chart');
            if(!host || !canvas) return;
            if(!Array.isArray(catalogHistory)){ host.hidden = true; return; }
            host.hidden = false;
            if(typeof window.renderCatalogChart === 'function'){
                window.renderCatalogChart(canvas, catalogHistory, range);
            }
        }

        // Expose time window options for the chart module to build the selector
        window.__catalogTimeWindows = TIME_WINDOWS;

        fetchResourceTrends();
        setInterval(fetchResourceTrends, 10000);
    })();
})();
