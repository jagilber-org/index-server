/**
 * #867 storage round 3: catalog preparation with two or three real server
 * processes on one catalog (dist/), each paused, killed or stopped at each
 * step of the first one's preparation: before, during and after the snapshot,
 * the seeding, the import or the record upgrade, and the marking as done.
 *
 * A preload (fixtures/preparation/prepStepHook.cjs) pauses the first process's
 * preparing thread at the chosen point. While it is paused the others are
 * asked to read, write and remove; then the first is killed, stopped or let
 * go. Every case then checks the rules on what is left:
 *  R1 no write acknowledged before the preparation was complete;
 *  R2 no partial or empty catalog served as if complete;
 *  R3 a usable pre-upgrade snapshot exists if the older catalog was changed;
 *  R5 tools/list answers within 2.5 s in every process, the paused one too;
 *  R6 the others recover by themselves, and the next start serves the catalog;
 *  L/B no acknowledged entry lost, no acknowledged removal undone.
 *
 * The catalogs are in the 1.42.4 format (schema 9, no contentRevision). The
 * standalone run of the same harness with catalogs written by 1.42.4 itself,
 * including 1.42.4 SQLite databases, is described in the round-3 notes.
 * By default each point runs once (the action rotates); INDEX_SERVER_HARNESS_FULL=1
 * runs every point with every action.
 */
import { describe, it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

const SERVER = path.join(process.cwd(), 'dist', 'server', 'index-server.js');
const HOOK = path.join(process.cwd(), 'src', 'tests', 'fixtures', 'preparation', 'prepStepHook.cjs');
const FULL = process.env.INDEX_SERVER_HARNESS_FULL === '1';
const IDS = ['rec-00000', 'rec-00002', 'rec-00003', 'rec-00004'];

type Kind = 'json' | 'sqlite';
interface Proc { proc: ChildProcess; pid: number; call: (method: string, params?: unknown, ms?: number) => Promise<Reply>; tool: (name: string, args: unknown, ms?: number) => Promise<Reply>; kill: () => Promise<void>; stop: () => Promise<void> }
interface Reply { ms: number; text: string; ok: boolean; error?: { code?: number; message?: string }; timeout?: boolean; json?: { items?: Array<{ id: string }>; count?: number } }

function legacy(id: string): Record<string, unknown> {
  return { id, title: `T ${id}`, body: `body ${id} `.repeat(10), priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'], contentType: 'instruction', schemaVersion: '9', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', sourceHash: '' };
}
function makeCatalog(root: string): void {
  const dir = path.join(root, 'instructions');
  fs.mkdirSync(path.join(dir, '.archive'), { recursive: true });
  for (const id of IDS) fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(legacy(id), null, 2));
  fs.writeFileSync(path.join(dir, '.archive', 'rec-00001.json'), JSON.stringify({ ...legacy('rec-00001'), archivedAt: '2026-09-02T00:00:00.000Z' }, null, 2));
}

function start(root: string, kind: Kind, hook?: { point: string; ctl: string }): Proc {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    INDEX_SERVER_DIR: path.join(root, 'instructions'), INDEX_SERVER_STATE_ROOT: path.join(root, 'state'), INDEX_SERVER_STATE_DIR: path.join(root, 'state'),
    LOCALAPPDATA: path.join(root, 'lad'), XDG_STATE_HOME: path.join(root, 'xdg'), INDEX_SERVER_BACKUPS_DIR: path.join(root, 'backups'),
    INDEX_SERVER_STORAGE_BACKEND: kind, INDEX_SERVER_SQLITE_PATH: path.join(root, 'state', 'data', 'index.db'),
    INDEX_SERVER_MUTATION: '1', INDEX_SERVER_DASHBOARD: '0', INDEX_SERVER_SEMANTIC_ENABLED: '0', INDEX_SERVER_AUTO_BACKUP: '0',
    INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM: '1', INDEX_SERVER_USAGE_SNAPSHOT_PATH: path.join(root, 'data', 'usage-snapshot.json'),
    INDEX_SERVER_LOG_FILE: path.join(root, 'server.log'), INDEX_SERVER_AUDIT_LOG: path.join(root, 'audit.log'),
    INDEX_SERVER_FEEDBACK_DIR: path.join(root, 'feedback'), INDEX_SERVER_MESSAGING_DIR: path.join(root, 'messaging'), INDEX_SERVER_METRICS_DIR: path.join(root, 'metrics'),
    VITEST: '', INDEX_SERVER_TEST_MODE: '',
    ...(hook ? { NODE_OPTIONS: `--require ${HOOK}`, HARNESS_POINT: hook.point, HARNESS_CTL: hook.ctl } : { NODE_OPTIONS: '' }),
  };
  const proc = spawn(process.execPath, [SERVER], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let nextId = 1;
  const waiting = new Map<number, (m: Record<string, unknown>) => void>();
  let dead = false;
  const exited = new Promise<void>(r => proc.once('exit', () => { dead = true; r(); }));
  proc.stdout!.on('data', d => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('{')) continue;
      try { const m = JSON.parse(line) as { id?: number }; if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m as Record<string, unknown>); waiting.delete(m.id); } } catch { /* not ours */ }
    }
  });
  proc.stderr!.on('data', () => { /* drain */ });
  const call = (method: string, params: unknown = {}, ms = 60_000): Promise<Reply> => new Promise(resolve => {
    const t0 = Date.now();
    if (dead) return resolve({ ms: 0, text: 'dead', ok: false });
    const id = nextId++;
    const timer = setTimeout(() => { waiting.delete(id); resolve({ ms: Date.now() - t0, text: 'timeout', ok: false, timeout: true }); }, ms);
    void exited.then(() => { if (waiting.has(id)) { waiting.delete(id); clearTimeout(timer); resolve({ ms: Date.now() - t0, text: 'dead', ok: false }); } });
    waiting.set(id, m => {
      clearTimeout(timer);
      const result = m.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
      const error = m.error as Reply['error'];
      const text = result?.content?.[0]?.text ?? (error ? JSON.stringify(error) : JSON.stringify(result ?? {}));
      let json: Reply['json'];
      try { json = JSON.parse(text) as Reply['json']; } catch { /* text */ }
      resolve({ ms: Date.now() - t0, text, ok: !error && !result?.isError, ...(error ? { error } : {}), ...(json ? { json } : {}) });
    });
    try { proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); } catch { /* dead */ }
  });
  const tool = (name: string, args: unknown, ms?: number) => call('tools/call', { name, arguments: args }, ms);
  const kill = async () => { if (!dead) { proc.kill('SIGKILL'); await exited; } };
  const stop = async () => {
    if (dead) return;
    try { proc.stdin!.end(); } catch { /* gone */ }
    await Promise.race([exited, new Promise(r => setTimeout(r, 6_000))]);
    await kill();
  };
  return { proc, pid: proc.pid!, call, tool, kill, stop };
}
const init = (p: Proc) => p.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'harness', version: '0' } }, 30_000);
const add = (p: Proc, id: string) => p.tool('index_add', { entry: { id, title: id, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['harness'], owner: 'harness' }, overwrite: true, lax: true });
const accepted = (r: Reply) => r.ok && !/"success":\s*false/.test(r.text) && !/catalog_preparing|still being prepared/.test(r.text);
const listIds = (r: Reply) => (r.json?.items ?? []).map(x => x.id).filter(x => /^(rec|h)-/.test(x));
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await new Promise(r => setTimeout(r, 50)); }
  return cond();
}

function dbMigrated(root: string): boolean {
  const db = path.join(root, 'state', 'data', 'index.db');
  if (!fs.existsSync(db)) return false;
  let c: DatabaseSync | undefined;
  try {
    c = new DatabaseSync(db, { readOnly: true, timeout: 2_000 } as Record<string, unknown>);
    const v = (c.prepare("SELECT value FROM metadata WHERE key = 'migrated_at'").get() as { value?: string } | undefined)?.value;
    return !!v && !v.startsWith('pending:');
  } catch { return false; } finally { try { c?.close(); } catch { /* closed */ } }
}
const snapshotDirs = (root: string) => { const b = path.join(root, 'backups'); return fs.existsSync(b) ? fs.readdirSync(b).filter(n => n.startsWith('pre-upgrade-') && !n.endsWith('.partial') && fs.statSync(path.join(b, n)).isDirectory()).map(n => path.join(b, n)) : []; };
function prepComplete(root: string, kind: Kind): boolean {
  if (!snapshotDirs(root).length) return false;
  return kind === 'json' || dbMigrated(root);
}
function usableSnapshot(root: string, pristine: string): boolean {
  return snapshotDirs(root).some(s => [...IDS.map(i => `${i}.json`), '.archive/rec-00001.json'].every(f => {
    try { return fs.readFileSync(path.join(s, f)).equals(fs.readFileSync(path.join(pristine, 'instructions', f))); } catch { return false; }
  }));
}
function catalogChanged(root: string, pristine: string, kind: Kind): boolean {
  if (kind === 'sqlite') return dbMigrated(root) || fs.existsSync(path.join(root, 'state', 'data', 'index.db'));
  return IDS.some(i => { try { return !fs.readFileSync(path.join(root, 'instructions', `${i}.json`)).equals(fs.readFileSync(path.join(pristine, 'instructions', `${i}.json`))); } catch { return true; } });
}

async function runCase(kind: Kind, point: string, action: 'kill' | 'stop' | 'delay'): Promise<string[]> {
  const pristine = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-pristine-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `r3-${kind}-`));
  const v: string[] = [];
  const acked = { adds: [] as string[], removes: [] as string[] };
  makeCatalog(pristine);
  fs.cpSync(pristine, root, { recursive: true });
  const ctl = path.join(root, 'ctl'); fs.mkdirSync(ctl);
  const procs: Proc[] = [];
  try {
    const p1 = start(root, kind, { point, ctl }); procs.push(p1);
    await init(p1);
    const atFile = path.join(ctl, `${p1.pid}.at`);
    if (!(await waitFor(() => fs.existsSync(atFile), 20_000))) return [`point ${point} was not reached`];
    const others = action === 'delay' ? [start(root, kind), start(root, kind)] : [start(root, kind)];
    procs.push(...others);
    for (const [n, p] of others.entries()) {
      const tag = `p${n + 2}`;
      await init(p);
      const tl = await p.call('tools/list', {}, 10_000);
      if (tl.ms > 2_500 || !tl.ok) v.push(`R5 ${tag} tools/list ${tl.ms} ms`);
      const hc = await p.tool('health_check', {}, 10_000);
      if (hc.ms > 2_500 || !hc.ok) v.push(`R5 ${tag} health_check ${hc.ms} ms`);
      const l = await p.tool('index_dispatch', { action: 'list' });
      if (accepted(l) && listIds(l).filter(i => i.startsWith('rec-')).length < IDS.length) v.push(`R2 ${tag} list served ${listIds(l).length} of ${IDS.length}`);
      if (!accepted(l) && !/still being prepared|preparing/.test(l.text)) v.push(`R2 ${tag} list answer is not actionable: ${l.text.slice(0, 160)}`);
      const a = await add(p, `h-${tag}-during`);
      if (accepted(a)) { acked.adds.push(`h-${tag}-during`); if (!prepComplete(root, kind)) v.push(`R1 ${tag} add acknowledged before preparation completed`); }
      const rm = await p.tool('index_remove', { ids: ['rec-00004'], force: true });
      if (accepted(rm) && /"removed":\s*[1-9]/.test(rm.text)) { acked.removes.push('rec-00004'); if (!prepComplete(root, kind)) v.push(`R1 ${tag} remove acknowledged before preparation completed`); }
    }
    const tl1 = await p1.call('tools/list', {}, 3_000);
    if (!tl1.ok || tl1.ms > 2_500) v.push(`R5 the preparing process answered tools/list in ${tl1.ms} ms${tl1.ok ? '' : ' (no answer)'}`);
    if (action === 'kill') await p1.kill();
    else if (action === 'stop') await p1.stop();
    else fs.writeFileSync(path.join(ctl, `${p1.pid}.go`), '1');
    for (const [n, p] of others.entries()) {
      const id = `h-p${n + 2}-after`;
      let ok = false;
      for (const end = Date.now() + 45_000; Date.now() < end && !ok;) { const r = await add(p, id); ok = accepted(r); if (!ok) await new Promise(res => setTimeout(res, 300)); }
      if (ok) acked.adds.push(id); else v.push(`R6 p${n + 2} never accepted a write after p1 was ${action}`);
    }
    for (const p of procs) await p.stop();
    const next = start(root, kind); procs.push(next);
    const ni = await init(next);
    if (ni.ms > 5_000) v.push(`R6 next start initialize ${ni.ms} ms`);
    let list: Reply | undefined;
    for (const end = Date.now() + 30_000; Date.now() < end;) { list = await next.tool('index_dispatch', { action: 'list' }); if (accepted(list)) break; await new Promise(r => setTimeout(r, 300)); }
    if (!list || !accepted(list)) v.push(`R6 next start never served the catalog: ${list?.text.slice(0, 160)}`);
    else {
      const got = new Set(listIds(list));
      const lost = [...IDS, ...acked.adds].filter(i => !acked.removes.includes(i) && !got.has(i));
      if (lost.length) v.push(`L lost ${lost.join(',')}`);
      const back = acked.removes.filter(i => got.has(i));
      if (back.length) v.push(`B removed entry back: ${back.join(',')}`);
      if (got.has('rec-00001')) v.push('B the archived entry is active again');
    }
    await next.stop();
    if (catalogChanged(root, pristine, kind) && !usableSnapshot(root, pristine)) v.push('R3 the catalog was changed with no usable snapshot');
    return v;
  } finally {
    for (const p of procs) await p.kill();
    for (const d of [root, pristine]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows */ } }
  }
}

const POINTS: Record<Kind, string[]> = {
  json: ['snapshot:before', 'snapshot:during', 'snapshot:after', 'snapshot-mark:after', 'seed:before', 'seed:after', 'rewrite:during'],
  sqlite: ['snapshot:before', 'snapshot:during', 'snapshot:after', 'snapshot-mark:after', 'seed:before', 'seed:after', 'import:before', 'import:during', 'import-mark:before', 'import-mark:after'],
};
const ACTIONS = ['kill', 'stop', 'delay'] as const;

describe('#867 round 3: preparation with several real processes on one catalog', () => {
  for (const kind of ['json', 'sqlite'] as const) {
    POINTS[kind].forEach((point, i) => {
      const actions = FULL ? ACTIONS : [ACTIONS[i % ACTIONS.length]];
      for (const action of actions) {
        it(`${kind}: the first process ${action === 'delay' ? 'is slow' : action === 'kill' ? 'is killed' : 'is stopped'} at ${point}`, async () => {
          expect(await runCase(kind, point, action)).toEqual([]);
        }, 180_000);
      }
    });
  }
});
