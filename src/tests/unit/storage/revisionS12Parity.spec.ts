/**
 * Epic #668 S12 (plan S12 "a backend parity suite: the same operations give
 * the same history, digest and responses"; S11 gate "the JSON/SQLite parity
 * suite is green").
 *
 * One scripted session of every revision-touching surface (add, add-overwrite,
 * body and metadata patch, governanceUpdate, archive, archived restore in
 * both modes, default remove and re-add, purge remove, restoreRevision,
 * pruneRevisions keepLatest and purgeAll, a flag-off window that declares a
 * gap) runs through the server's own handlers (Q-8) on a JSON catalog and
 * then on a SQLite catalog, with the clock frozen and stepped per call and
 * randomUUID made deterministic. Each backend's transcript holds every
 * response, then every read action on every id, the stored history (ground
 * truth from the stores), and integrity_verify's revision section. The two
 * transcripts must be identical; a difference is listed by path.
 *
 * The control row changes one body on one backend and must make the
 * comparison fail, so the comparison can fail.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

let uuidSeq = 0;
let journalSeq = 0;
vi.mock('crypto', async importOriginal => {
  const real = await importOriginal<typeof import('crypto')>();
  // JSON names a purge's write-ahead intent `purge-<uuid>` (jsonCasWrite, jsonFileStore). The intent
  // is deleted at commit and never stored, but drawing it from the shared sequence would shift every
  // later opId on JSON only, so it has its own counter.
  const directCaller = (): string => (new Error().stack ?? '').split('\n')[3] ?? '';
  const randomUUID = (): string => (/jsonCasWrite|jsonFileStore/.test(directCaller())
    ? `ffffffff-0000-4000-8000-${String(++journalSeq).padStart(12, '0')}`
    : `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, '0')}`);
  return { ...real, default: { ...real, randomUUID }, randomUUID };
});

import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import {
  ENV_KEYS, TMP, type BackendName, type Catalog, type Rec,
  asObject, call, closeAll, create, dispatch, enterCatalog, mut, overwrite, refresh, setFlag, truth, verifyRevisions,
} from '../../helpers/revisionS9Harness.js';

const saved: Record<string, string | undefined> = {};
let sandbox = '';
const T0 = Date.parse('2026-11-20T00:00:00.000Z');

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('s12-revision-parity');
  fs.mkdirSync(TMP, { recursive: true });
  sandbox = fs.mkdtempSync(path.join(TMP, 's12-parity-'));
});

afterAll(() => {
  vi.useRealTimers();
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
});

const IDS = ['pa', 'pb', 'pc', 'pd', 'pe', 'pf'];

/** Every path at which `a` and `b` differ, depth-first. */
function diffPaths(a: unknown, b: unknown, at = '$', out: string[] = []): string[] {
  if (out.length >= 40) return out;
  if (a === b) return out;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    for (const k of keys) diffPaths((a as Rec)[k], (b as Rec)[k], `${at}.${k}`, out);
    return out;
  }
  out.push(`${at}: json=${JSON.stringify(a)?.slice(0, 160)} sqlite=${JSON.stringify(b)?.slice(0, 160)}`);
  return out;
}

/** The scripted session. `step` freezes the clock one second further on before every call. */
async function session(backend: BackendName, tweak = false): Promise<Rec> {
  uuidSeq = 0; journalSeq = 0;
  vi.setSystemTime(T0);
  let tick = 0;
  const step = (): void => { vi.setSystemTime(T0 + (++tick) * 1000); };
  process.env.INDEX_SERVER_MUTATION = '1';
  setFlag(true);
  const cat: Catalog = enterCatalog(sandbox, `cat-${backend}${tweak ? '-tweak' : ''}`, backend);
  const responses: Array<[string, unknown]> = [];
  const rec = async (label: string, fn: () => Promise<unknown>): Promise<Rec> => { step(); const r = await fn() as Rec; responses.push([label, r]); return r; };

  // pa: overwrite, body patch, metadata patch, governance, restoreRevision; a flag-off window declares a gap.
  step(); await create('pa', { body: 'pa v0' });
  step(); await overwrite('pa', { body: tweak ? 'pa v1 TWEAKED' : 'pa v1' });
  await rec('patch-append pa', () => call('index_patch', { id: 'pa', op: 'append', text: ' appended' })); refresh();
  await rec('patch-metadata pa', () => call('index_patch', { id: 'pa', op: 'metadata', title: 'pa renamed' })); refresh();
  await rec('governance pa', () => call('index_governanceUpdate', { id: 'pa', owner: 'parity-owner' })); refresh();
  await rec('patch-noop pa', () => call('index_patch', { id: 'pa', op: 'metadata', title: 'pa renamed' })); refresh();
  await rec('restoreRevision pa r2', () => mut('restoreRevision', { id: 'pa', revision: 2, expectedRevision: 5, reason: 'parity roll back' }));
  await rec('restoreRevision pa stale', () => mut('restoreRevision', { id: 'pa', revision: 1, expectedRevision: 5, reason: 'stale token' }));
  setFlag(false); refresh();
  step(); await overwrite('pa', { body: 'pa while capture is off' });
  setFlag(true); refresh();
  step(); await overwrite('pa', { body: 'pa after capture returns' });

  // pb: archive, archived restore (reject), edit, archive again, restore overwrite onto a fresh active.
  step(); await create('pb', { body: 'pb v0' });
  step(); await overwrite('pb', { body: 'pb v1' });
  await rec('archive pb', () => mut('archive', { ids: ['pb'] }));
  await rec('restore pb reject', () => mut('restore', { ids: ['pb'], restoreMode: 'reject' }));
  step(); await overwrite('pb', { body: 'pb v2' });
  await rec('archive pb again', () => mut('archive', { ids: ['pb'] }));
  step(); await create('pb', { body: 'pb fresh active' });
  await rec('restore pb overwrite', () => mut('restore', { ids: ['pb'], restoreMode: 'overwrite' }));

  // pc: default remove keeps history (a tombstone), then re-add continues the sequence.
  step(); await create('pc', { body: 'pc v0' });
  step(); await overwrite('pc', { body: 'pc v1' });
  await rec('remove pc', () => mut('remove', { ids: ['pc'] }));
  step(); await create('pc', { body: 'pc re-added' });

  // pd: explicit prune keepLatest, dry run then real.
  step(); await create('pd', { body: 'pd v0' });
  for (let i = 1; i <= 5; i++) { step(); await overwrite('pd', { body: `pd v${i}` }); }
  await rec('prune pd dry', () => mut('pruneRevisions', { id: 'pd', keepLatest: 2, dryRun: true }));
  await rec('prune pd', () => mut('pruneRevisions', { id: 'pd', keepLatest: 2, dryRun: false }));

  // pe: purgeAll on a live id erases history and keeps the record.
  step(); await create('pe', { body: 'pe v0' });
  step(); await overwrite('pe', { body: 'pe v1' });
  await rec('purgeAll pe dry', () => mut('pruneRevisions', { id: 'pe', purgeAll: true, confirm: true, dryRun: true }));
  await rec('purgeAll pe', () => mut('pruneRevisions', { id: 'pe', purgeAll: true, confirm: true, dryRun: false }));
  step(); await overwrite('pe', { body: 'pe after purge' });

  // pf: explicit purge remove erases the record and history.
  step(); await create('pf', { body: 'pf v0' });
  step(); await overwrite('pf', { body: 'pf v1' });
  await rec('remove pf purge', () => mut('remove', { ids: ['pf'], mode: 'purge' }));

  // Reads, on every id, through the agent's surface.
  const reads: Array<[string, unknown]> = [];
  for (const id of IDS) {
    step();
    const list = await dispatch('listRevisions', { id, limit: 200, includeArchived: true });
    reads.push([`listRevisions ${id}`, list]);
    for (const item of (list.items as Array<{ revision: number }> | undefined) ?? []) {
      reads.push([`getRevision ${id} r${item.revision}`, await dispatch('getRevision', { id, revision: item.revision, includeArchived: true })]);
      reads.push([`diffRevisions ${id} r${item.revision}`, await dispatch('diffRevisions', { id, from: item.revision, includeArchived: true })]);
    }
    reads.push([`revisionStatus ${id}`, await dispatch('revisionStatus', { id })]);
  }
  step();
  const { revisions: integrity } = await verifyRevisions();
  const history = asObject(truth(cat, IDS));
  closeAll();
  return { responses, reads, history, integrity };
}

describe('S12 backend parity: the same session on JSON and SQLite', () => {
  let json: Rec;
  let sqlite: Rec;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    json = await session('json');
    sqlite = await session('sqlite');
  }, 120_000);

  it('the fixture exercised what it claims: history, a declared gap, a prune anchor, a tombstone and an erased id', () => {
    const h = json.history as Record<string, { revisions: Array<{ revision: number; gap: unknown }>; events: Array<{ kind: string }>; activeRevision: number | null }>;
    expect(h.pa.revisions.some(r => r.gap), 'pa declares a gap').toBe(true);
    expect(h.pd.events.map(e => e.kind)).toContain('pruned');
    expect(h.pc.revisions.length, 'pc keeps its history across remove + re-add').toBeGreaterThan(0);
    expect(h.pe.revisions.map(r => r.revision), 'pe: purgeAll erased history; the next edit captured one revision').toHaveLength(1);
    expect(h.pf.activeRevision, 'pf is gone').toBeNull();
    expect(json.responses).toHaveLength((sqlite.responses as unknown[]).length);
  });

  it.each(['responses', 'reads', 'history', 'integrity'])('%s are identical on both backends', key => {
    const diffs = diffPaths(json[key], sqlite[key]);
    expect(diffs, `${key} differ:\n${diffs.join('\n')}`).toEqual([]);
  });

  it('control: one changed body on one backend is caught (the comparison can fail)', async () => {
    const tweaked = await session('json', true);
    expect(diffPaths(json.history, tweaked.history).length).toBeGreaterThan(0);
    expect(diffPaths((json.integrity as Rec).digest, (tweaked.integrity as Rec).digest).length).toBeGreaterThan(0);
  }, 60_000);
});
