/**
 * @vitest-environment jsdom
 *
 * Release review (#867): Overview, SQLite and Configuration text was hard to read
 * because each container kept the class that dims its "Loading…" placeholder
 * (.metrics-list.loading = opacity .5, .config-loading = opacity .7) after the
 * real content replaced it. These rows render real content with the real modules
 * and require the placeholder classes to be gone.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve(__dirname, '..', 'dashboard', 'client');
const src = (f: string) => fs.readFileSync(path.join(CLIENT, 'js', f), 'utf8');
type W = Window & typeof globalThis & Record<string, any>;

describe('loading placeholders do not outlive the content they stand in for', () => {
  it('System Statistics and Performance drop .loading once rendered', () => {
    const w = window as unknown as W;
    document.body.innerHTML = `
      <div id="system-stats" class="loading metrics-list">Loading system statistics...</div>
      <div id="performance-stats" class="loading metrics-list">Loading performance data...</div>
      <div id="tool-metrics" class="loading"></div>`;
    w.formatUptime = () => '1m';
    w.formatBytes = () => '1 MB';
    w.eval(src('admin.overview.js'));
    w.displaySystemStats({
      uptime: 60, activeConnections: 1, adminActiveSessions: 1, totalRequests: 10, totalConnections: 2, errorRate: 0, avgResponseTime: 2,
      indexStats: { totalInstructions: 3, acceptedInstructions: 3, skippedInstructions: 0, rawFileCount: 3, version: '1.50.0', schemaVersion: 10, lastUpdated: Date.now() },
      memoryUsage: { heapUsed: 1, heapTotal: 2 }, toolMetrics: {},
    });
    expect(document.getElementById('system-stats')!.classList.contains('loading')).toBe(false);
    expect(document.getElementById('performance-stats')!.classList.contains('loading')).toBe(false);
  });

  it('the Configuration form drops .loading and .config-loading once rendered', async () => {
    const w = window as unknown as W;
    document.body.innerHTML = '<div id="config-section"><div id="config-form" class="loading config-loading">Loading configuration...</div></div>';
    w.adminAuth = { adminFetch: async () => ({ ok: true, json: async () => ({ success: true, allFlags: [
      { name: 'INDEX_SERVER_MUTATION', category: 'core', description: 'x', stability: 'stable', type: 'boolean', editable: true, value: true },
    ] }) }) };
    w.eval(src('admin.config.render.js'));
    w.eval(src('admin.config.js'));
    await w.loadConfiguration();
    const form = document.getElementById('config-form')!;
    expect(form.querySelector('.cfg-panel')).not.toBeNull();
    expect(form.classList.contains('loading')).toBe(false);
    expect(form.classList.contains('config-loading')).toBe(false);
  });

  it('SQLite Database Info drops .loading once rendered', async () => {
    const w = window as unknown as W;
    document.body.innerHTML = '<div id="sqlite-section"><div id="sqlite-info" class="loading metrics-list">Loading...</div><div id="sqlite-tables"></div><div id="sqlite-backups"></div></div>';
    w.adminAuth = { adminFetch: async () => ({ ok: true, json: async () => ({ success: true, active: true, tableStats: { instructions: 3 }, backend: 'sqlite', dbPath: '/demo/index.db', fileSize: 4096, walSize: 0, shmSize: 0, walEnabled: true, journalMode: 'wal', pageSize: 4096, pageCount: 1, freelistCount: 0, tables: {}, backups: [] }) }) };
    w.eval(src('admin.sqlite.js'));
    await w.loadSqliteInfo?.();
    await new Promise((r) => setTimeout(r, 0));
    const info = document.getElementById('sqlite-info')!;
    expect(info.textContent).not.toContain('Loading');
    expect(info.classList.contains('loading')).toBe(false);
  });
});
