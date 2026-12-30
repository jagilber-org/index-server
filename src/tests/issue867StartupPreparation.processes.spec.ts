/**
 * #867 review round 2, real server processes (dist/): the startup wiring (S6
 * survivor M14), a server killed in the middle of its pre-upgrade snapshot
 * (B1), and `initialize` answered before catalog preparation (S7).
 *
 * Each case starts `dist/server/index-server.js` over stdio with every data
 * path in a temp folder, speaks newline-delimited JSON-RPC to it, and times
 * the `initialize` reply.
 */
import { describe, it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SERVER = path.join(process.cwd(), 'dist', 'server', 'index-server.js');

function legacy(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id} `.repeat(20), priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}

function makeCatalog(root: string, n: number): string {
  const dir = path.join(root, 'instructions');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `rec-${i}.json`), JSON.stringify(legacy(`rec-${i}`), null, 2));
  return dir;
}

interface Server { proc: ChildProcess; request: (method: string, params?: unknown) => Promise<{ ms: number; result: unknown }>; stop: () => Promise<void> }

function startServer(root: string, backend: 'json' | 'sqlite'): Server {
  const env = {
    ...process.env,
    INDEX_SERVER_DIR: path.join(root, 'instructions'), INDEX_SERVER_STATE_ROOT: path.join(root, 'state'),
    LOCALAPPDATA: path.join(root, 'lad'), XDG_STATE_HOME: path.join(root, 'xdg'), INDEX_SERVER_BACKUPS_DIR: path.join(root, 'backups'),
    INDEX_SERVER_STORAGE_BACKEND: backend, INDEX_SERVER_SQLITE_PATH: path.join(root, 'state', 'data', 'index.db'),
    INDEX_SERVER_MUTATION: '1', INDEX_SERVER_DASHBOARD: '0', INDEX_SERVER_SEMANTIC_ENABLED: '0',
    INDEX_SERVER_USAGE_SNAPSHOT_PATH: path.join(root, 'data', 'usage-snapshot.json'),
    INDEX_SERVER_AUTO_BACKUP: '0', VITEST: '', INDEX_SERVER_TEST_MODE: '',
  };
  const proc = spawn(process.execPath, [SERVER], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let nextId = 1;
  const waiting = new Map<number, (r: unknown) => void>();
  proc.stdout!.on('data', d => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('{')) continue;
      try { const m = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown }; if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m.result ?? m.error); waiting.delete(m.id); } } catch { /* not ours */ }
    }
  });
  proc.stderr!.on('data', () => { /* drain */ });
  const t0 = Date.now();
  const request = (method: string, params: unknown = {}) => new Promise<{ ms: number; result: unknown }>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 60_000);
    waiting.set(id, r => { clearTimeout(timer); resolve({ ms: Date.now() - t0, result: r }); });
    proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const stop = async () => {
    if (proc.exitCode !== null) return;
    const exited = new Promise(r => proc.once('exit', r));
    proc.kill();
    await exited;
  };
  return { proc, request, stop };
}

const init = (s: Server) => s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'spec', version: '0' } });
const snapshots = (root: string) => fs.existsSync(path.join(root, 'backups')) ? fs.readdirSync(path.join(root, 'backups')).filter(n => n.startsWith('pre-upgrade-') && !/\.(claim|done|partial)$/.test(n)) : [];
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await new Promise(r => setTimeout(r, 50)); }
  return cond();
}

describe('#867 startup preparation, real processes', () => {
  it('a 1.42.4-format catalog gets its snapshot from a real start (M14), and the catalog is served', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-proc-'));
    makeCatalog(root, 5);
    const s = startServer(root, 'sqlite');
    try {
      await init(s);
      expect(await waitFor(() => snapshots(root).length === 1, 20_000), 'no pre-upgrade snapshot from a real start').toBe(true);
      const list = await s.request('tools/call', { name: 'index_dispatch', arguments: { action: 'list' } });
      const text = (list.result as { content: Array<{ text: string }> }).content[0].text;
      const ids = (JSON.parse(text) as { items: Array<{ id: string }> }).items.map(i => i.id);
      for (let i = 0; i < 5; i++) expect(ids, 'the imported catalog is not served').toContain(`rec-${i}`);
    } finally { await s.stop(); fs.rmSync(root, { recursive: true, force: true }); }
  }, 90_000);

  it('a server killed during its snapshot does not slow the next start, which takes the snapshot (B1)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue867-proc-kill-'));
    makeCatalog(root, 3000);
    const s1 = startServer(root, 'json');
    try {
      await init(s1);
      // kill it as soon as the snapshot is under way (its .partial copy exists); round 3: no claim file any more,
      // the preparation lock it holds is released by the OS when it dies
      const started = await waitFor(() => fs.existsSync(path.join(root, 'backups')) && fs.readdirSync(path.join(root, 'backups')).some(n => n.endsWith('.partial')), 45_000);
      expect(started, 'snapshot did not start before the interruption deadline').toBe(true);
    } finally { await s1.stop(); }
    const left = fs.existsSync(path.join(root, 'backups')) ? fs.readdirSync(path.join(root, 'backups')) : [];
    expect(left.some(n => n.endsWith('.partial')), `the kill did not land mid-snapshot (left: ${left.join(', ')})`).toBe(true);
    const s2 = startServer(root, 'json');
    try {
      const { ms } = await init(s2);
      expect(ms, 'initialize was delayed by what the killed process left').toBeLessThan(10_000);
      expect(await waitFor(() => snapshots(root).length === 1, 30_000), `no snapshot after the kill (left behind: ${left.join(', ')})`).toBe(true);
      expect(fs.readdirSync(path.join(root, 'backups')).filter(n => n.endsWith('.partial') || n.endsWith('.claim'))).toEqual([]);
    } finally { await s2.stop(); fs.rmSync(root, { recursive: true, force: true }); }
  }, 120_000);
});
