/**
 * Epic #668 S12 (plan S12 "interruption at every commit stage on both
 * backends"; design §6.2, §6.3, §7; S11 gate "every interruption-stage test
 * green").
 *
 * S0's reproducer (scripts/diagnostics/repro-json-revision-crash.mjs) stops a
 * child after every filesystem step of a hand-written protocol, and S4
 * (jsonRevisionCrashRecovery.spec.ts) ports it to the real JSON store at the
 * granularity of the journal's named steps. This suite extends both, and does
 * not repeat them:
 *
 *   - the granularity is every MUTATING CALL the real store makes: on JSON
 *     every write/rename/unlink/mkdir/open-for-write (so a crash between an
 *     atomic write's tmp file and its rename, or inside the lock, is covered);
 *     on SQLite every `exec` and `run` (BEGIN, each INSERT/UPDATE/DELETE,
 *     COMMIT);
 *   - every store operation that touches history, not only update / restore /
 *     purge / remove: also explicit-purge remove, archive, reject-mode
 *     restore, archived edit and prune;
 *   - both backends;
 *   - the child dies by SIGKILL, not process.exit (no exit handlers, no
 *     node:sqlite finalization).
 *
 * After each crash, recovery runs twice, each in a fresh process (JSON:
 * recoverRevisionJournal then a store load; SQLite: a store open). A crash
 * point passes only when the catalog after the first recovery is the
 * pre-state (JSON may add exactly one recovered-aborted event, and a
 * high-water record no higher than the mark the pre-state already implies) or
 * the post-state (prune on JSON: or a pending prune the next pass finishes to exactly the post-state),
 * the second recovery changes nothing, PRAGMA integrity_check is ok (SQLite), and
 * verifyRevisionIntegrity reports no finding after each.
 *
 * Archive and reject-mode restore are a write then an unlink with no journal (design §6.3 found the
 * same shape for restore-overwrite and journaled it): a crash between them leaves the id both active
 * and archived. Nothing on disk says which half to finish, so these rows hold them to pre or post.
 * Timestamps, hashes and random opIds are normalized out of the comparison;
 * the integrity check is what holds the hashes and the chain to account.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { buildS12Bundle, childEnv, CRASH_HOOK, mkWork, OPEN_STORE, rmWork, runChild } from '../../helpers/revisionS12Children';

let work: string;
let bundle: string;
beforeAll(() => { work = mkWork('crash'); bundle = buildS12Bundle(work); }, 60_000);
afterAll(() => rmWork(work));

const T0 = '2026-11-19T00:00:00.000Z';
const CHILD = `
  const m = require(process.argv[1]);
  ${OPEN_STORE}
  ${CRASH_HOOK}
  const [backend, target, mode, op, kStr] = process.argv.slice(2);
  const k = Number(kStr);
  const cap = opId => ({ opId, mutationType: 'patch' });
  const entry = (id, body) => ({ id, title: 'crash ' + id, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['crash'],
    contentType: 'instruction', sourceHash: require('crypto').createHash('sha256').update(body).digest('hex'), schemaVersion: '10', createdAt: '${T0}', updatedAt: '${T0}' });
  const edit = (s, id, body, opId) => { const cur = s.get(id); s.write({ ...cur, body, sourceHash: require('crypto').createHash('sha256').update(body).digest('hex') }, { expectedRevision: cur.contentRevision, capture: cap(opId) }); };
  const dirOf = () => backend === 'sqlite' ? require('path').dirname(target) : target;

  if (mode === 'seed') {
    const s = openStore(m, backend, target);
    s.write(entry('x', 'x v0'), { createOnly: true });
    s.write(entry('y', 'y v0'), { createOnly: true });
    const edits = op === 'prune' ? 5 : 2;
    for (let i = 1; i <= edits; i++) edit(s, 'x', 'x v' + i, 'seed-x' + i);
    edit(s, 'y', 'y v1', 'seed-y1');
    if (['restore-overwrite', 'restore-reject', 'purge-archived', 'archived-edit'].includes(op)) s.archive('x', { archivedBy: 's12', archiveReason: 'manual', archiveSource: 'archive' });
    if (op === 'restore-overwrite') s.write(entry('x', 'x active again'), { createOnly: true });
    s.close();
    process.stdout.write('seeded\\n');
    process.exit(0);
  }

  if (mode === 'recover') {
    if (backend === 'json') m.recoverRevisionJournal(target, { tmpMinAgeMs: 0 });
    const s = openStore(m, backend, target);
    const report = m.verifyRevisionIntegrity(s, dirOf());
    s.close();
    process.stdout.write('findings ' + JSON.stringify(report.findings) + '\\n');
    process.exit(0);
  }

  // mode === 'op': arm the crash at the k-th mutating call (k = 0: never), run the operation.
  const s = openStore(m, backend, target);
  const OPS = {
    'update': () => { const cur = s.get('x'); const body = 'x next'; armCrash(k); s.write({ ...cur, body, sourceHash: require('crypto').createHash('sha256').update(body).digest('hex') }, { expectedRevision: cur.contentRevision, capture: cap('op-update') }); },
    'remove': () => { armCrash(k); s.remove('x', { capture: { opId: 'op-remove', mutationType: 'remove' } }); },
    'remove-purge': () => { armCrash(k); s.remove('x', { eraseHistory: true }); },
    'archive': () => { armCrash(k); s.archive('x', { archivedBy: 's12', archiveReason: 'manual', archiveSource: 'archive' }); },
    'restore-overwrite': () => { armCrash(k); s.restore('x', 'overwrite', { capture: { opId: 'op-restore', mutationType: 'restore-overwrite' } }); },
    'restore-reject': () => { armCrash(k); s.restore('x', 'reject'); },
    'purge-archived': () => { armCrash(k); s.purge('x'); },
    'archived-edit': () => { const arc = s.getArchived('x'); const body = 'x archived edit'; armCrash(k); s.updateArchived({ ...arc, body, sourceHash: require('crypto').createHash('sha256').update(body).digest('hex') }, { expectedRevision: arc.contentRevision, capture: { opId: 'op-arcedit', mutationType: 'archive-edit' } }); },
    'prune': () => { armCrash(k); m.pruneRevisions(s, { dryRun: false, id: 'x', keepLatest: 2 }); },
  };
  OPS[op]();
  process.stdout.write('done ' + crashCalls() + '\\n');
  process.exit(0);`;

type Backend = 'json' | 'sqlite';
const OPS = ['update', 'remove', 'remove-purge', 'archive', 'restore-overwrite', 'restore-reject', 'purge-archived', 'archived-edit', 'prune'] as const;
type Op = (typeof OPS)[number];

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Timestamps, store-computed hashes and random ids out; content and numbering in. */
function norm(v: unknown, key = ''): unknown {
  if (Array.isArray(v)) return v.map(x => norm(x));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) out[k] = norm((v as Record<string, unknown>)[k], k);
    return out;
  }
  if (typeof v === 'string') {
    if (ISO.test(v)) return '<ts>';
    if (/hash$/i.test(key) && !/^source_?hash$/i.test(key)) return '<hash>';
    if ((key === 'snapshot' || key === 'detail') && /^[[{]/.test(v)) { try { return norm(JSON.parse(v)); } catch { return v; } }
    return v.replace(UUID, '<uuid>');
  }
  return v;
}

function stateJson(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p).split(path.sep).join('/');
      if (rel === '.revisions/_locks' || rel === '.revisions/_capture-state.jsonl') continue;
      if (e.isDirectory()) { walk(p); continue; }
      const raw = fs.readFileSync(p, 'utf8');
      if (rel.endsWith('.jsonl')) out[rel] = raw.split('\n').filter(Boolean).map(l => { try { return JSON.stringify(norm(JSON.parse(l))); } catch { return `UNPARSEABLE ${l}`; } }).join('\n');
      else if (rel.endsWith('.json')) { try { out[rel] = JSON.stringify(norm(JSON.parse(raw))); } catch { out[rel] = `UNPARSEABLE ${raw.slice(0, 80)}`; } }
      else out[rel] = raw.trim();
    }
  };
  walk(dir);
  return out;
}

const TABLES = ['instructions', 'instructions_archive', 'instruction_revisions', 'instruction_revision_events', 'instruction_revision_hwm'];
function stateSqlite(file: string): Record<string, string> & { integrity_check?: string } {
  const db = new DatabaseSync(file);
  try {
    const out: Record<string, string> = {};
    for (const t of TABLES) {
      const rows = db.prepare(`SELECT * FROM ${t}`).all() as Array<Record<string, unknown>>;
      out[t] = JSON.stringify(rows.map(r => norm(r)).map(r => JSON.stringify(r)).sort());
    }
    out.integrity_check = String((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>).integrity_check);
    return out;
  } finally { db.close(); }
}

const target = (backend: Backend, dir: string): string => (backend === 'sqlite' ? path.join(dir, 'index.db') : dir);
const state = (backend: Backend, dir: string): Record<string, string> => (backend === 'sqlite' ? stateSqlite(target(backend, dir)) : stateJson(dir));

async function child(backend: Backend, dir: string, mode: string, op: Op, k = 0): Promise<{ stdout: string; stderr: string }> {
  const r = await runChild(CHILD, [bundle, backend, target(backend, dir), mode, op, String(k)], childEnv());
  return { stdout: r.stdout, stderr: r.stderr };
}

async function fresh(backend: Backend, op: Op, tag: string): Promise<string> {
  const dir = path.join(work, `${backend}-${op}-${tag}`);
  fs.mkdirSync(dir, { recursive: true });
  const r = await child(backend, dir, 'seed', op);
  if (!/^seeded/m.test(r.stdout)) throw new Error(`seed ${backend}/${op} failed: ${r.stderr.slice(-1500)}`);
  return dir;
}

async function recover(backend: Backend, dir: string, label: string): Promise<unknown[]> {
  const r = await child(backend, dir, 'recover', 'update');
  const m = /^findings (.*)$/m.exec(r.stdout);
  if (!m) throw new Error(`${label}: recovery crashed: ${r.stderr.slice(-1500)}`);
  return JSON.parse(m[1]) as unknown[];
}

/** JSON roll-back: the pre-state plus exactly one recovered-aborted event for x. */
function isPreWithAbortEvent(after: Record<string, string>, pre: Record<string, string>): boolean {
  const ev = '.revisions/x/events.jsonl';
  const events = (after[ev] ?? '').split('\n').filter(Boolean);
  const preEvents = (pre[ev] ?? '').split('\n').filter(Boolean);
  const added = events.filter(l => !preEvents.includes(l));
  const rest = { ...after }; delete rest[ev];
  const preRest = { ...pre }; delete preRest[ev];
  return JSON.stringify(rest) === JSON.stringify(preRest) && added.length === 1 && JSON.parse(added[0]).kind === 'recovered-aborted'
    && preEvents.every(l => events.includes(l));
}

/** The highest revision a JSON state holds for x: active, archived or kept (the derived high-water mark). */
function maxRevisionJson(st: Record<string, string>): number {
  let m = 0;
  for (const key of ['x.json', '.archive/x.json']) if (st[key]) m = Math.max(m, Number((JSON.parse(st[key]) as { contentRevision?: number }).contentRevision ?? 0));
  for (const key of Object.keys(st)) { const r = /^\.revisions\/x\/(\d{10})\.json$/.exec(key); if (r) m = Math.max(m, Number(r[1])); }
  return m;
}

/**
 * The high-water record is raised BEFORE an operation's intent (design §5.1, and S4's own seed
 * carries it): a crash there leaves a `_hwm/x` record no higher than the mark the catalog already
 * implies. Content-free and monotonic, it changes no number a re-add or a token can get, so it is
 * the pre-state. Anything higher is not.
 */
function dropBenignHwm(after: Record<string, string>, pre: Record<string, string>): Record<string, string> {
  const key = '.revisions/_hwm/x';
  if (after[key] === undefined || pre[key] !== undefined) return after;
  if (Number(after[key]) > maxRevisionJson(pre)) return after;
  const out = { ...after }; delete out[key];
  return out;
}

/**
 * JSON prune appends the `pruned` anchor, then deletes oldest first (revisionRetention.ts: "a JSON
 * crash between the two leaves an anchor the next pass reuses"). So on JSON a crash may leave an
 * anchor with some or all of its prefix still on disk: a PENDING prune. That state is legal only if
 * integrity is clean in it (the loop checks findings at every crash point) and the next pass
 * converges to exactly the post-state. Whether recovery finishes the prune or the next pass does is
 * the product's choice; this row holds either to the same end state.
 */
async function prunePendingConverges(dir: string, post: Record<string, string>): Promise<boolean> {
  await child('json', dir, 'op', 'prune');
  return JSON.stringify(state('json', dir)) === JSON.stringify(post);
}

describe.each(['json', 'sqlite'] as const)('S12 crash at every mutating call — %s', backend => {
  it.each(OPS)('%s: every crash point recovers to pre or post, recovery is idempotent, integrity is clean', async op => {
    const pre = state(backend, await fresh(backend, op, 'pre'));
    const postDir = await fresh(backend, op, 'post');
    const done = /^done (\d+)$/m.exec((await child(backend, postDir, 'op', op)).stdout);
    expect(done, `${op}: the uncrashed operation completes`).not.toBeNull();
    const calls = Number(done![1]);
    expect(calls, `${op}: the operation makes mutating calls`).toBeGreaterThan(0);
    const post = state(backend, postDir);
    expect(post, `${op}: the operation changes the catalog`).not.toEqual(pre);
    expect(await recover(backend, postDir, `${op} post`), `${op}: the clean post-state has no integrity finding`).toEqual([]);
    expect(state(backend, postDir), `${op}: recovery leaves a clean post-state alone`).toEqual(post);
    // Determinism control: a second clean run normalizes to the same post-state.
    const post2Dir = await fresh(backend, op, 'post2');
    await child(backend, post2Dir, 'op', op);
    expect(state(backend, post2Dir), `${op}: the normalized post-state is deterministic`).toEqual(post);

    const outcomes: string[] = [];
    for (let k = 1; k <= calls; k++) {
      const dir = await fresh(backend, op, `k${k}`);
      const r = await child(backend, dir, 'op', op, k);
      const crash = /^crash \d+ (.*)$/m.exec(r.stdout);
      if (!crash) { outcomes.push(`k${k}: did not crash (${r.stdout.trim()} ${r.stderr.slice(-300)})`); continue; }
      const f1 = await recover(backend, dir, `${op} k${k} #1`);
      const after1 = state(backend, dir);
      const f2 = await recover(backend, dir, `${op} k${k} #2`);
      const after2 = state(backend, dir);
      const at = `k${k} [${crash[1]}]`;
      const problems: string[] = [];
      if (f1.length) problems.push(`findings after recovery: ${JSON.stringify(f1)}`);
      if (f2.length) problems.push(`findings after second recovery: ${JSON.stringify(f2)}`);
      if (JSON.stringify(after2) !== JSON.stringify(after1)) problems.push('second recovery changed the catalog');
      if (backend === 'sqlite' && after1.integrity_check !== 'ok') problems.push(`integrity_check ${after1.integrity_check}`);
      const isPost = JSON.stringify(after1) === JSON.stringify(post);
      const asPre = backend === 'json' ? dropBenignHwm(after1, pre) : after1;
      const isPre = JSON.stringify(asPre) === JSON.stringify(pre) || (backend === 'json' && isPreWithAbortEvent(asPre, pre));
      const isPending = !isPost && !isPre && op === 'prune' && backend === 'json' && await prunePendingConverges(dir, post);
      if (!isPost && !isPre && !isPending) {
        const keys = Object.keys({ ...after1, ...pre, ...post }).sort();
        const show = (v: string | undefined): string => (v === undefined ? '(absent)' : v.slice(0, 400));
        const vsPre = keys.filter(key => after1[key] !== pre[key]).map(key => `${key}=${after1[key] === post[key] ? 'post' : show(after1[key])}`);
        const vsPost = keys.filter(key => after1[key] !== post[key]).map(key => `${key}=${after1[key] === pre[key] ? 'pre' : show(after1[key])}`);
        problems.push(`neither pre nor post: differs from pre at [${vsPre.join(' ; ')}], from post at [${vsPost.join(' ; ')}]`);
      }
      outcomes.push(problems.length ? `${at}: ${problems.join(' / ')}` : `${at}: ${isPost ? 'post' : isPre ? 'pre' : 'pending'}`);
    }
    const bad = outcomes.filter(o => !/: (pre|post|pending)$/.test(o));
    expect(bad, `${backend}/${op} crash points:\n${outcomes.join('\n')}`).toEqual([]);
    // Both outcomes occur where there is a commit point inside the call sequence; the list is the evidence.
    expect(outcomes.length).toBe(calls);
  }, 300_000);
});
