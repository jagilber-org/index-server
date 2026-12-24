/**
 * Epic #668 S11: revision capture is on by default (design §13 phase 3; plan
 * S11 and rollout criterion (c)). Written red first (TS-8): at main the
 * default is off, so every row that leaves INDEX_SERVER_REVISION_HISTORY_ENABLED
 * unset captures nothing there and fails on its first capture assertion.
 *
 * Every catalog row runs unconditionally on BOTH backends, through the REAL
 * write handlers (TS-7), and reads ground truth straight from the stores.
 * "Unset" means the variable is deleted from the environment.
 *
 *  default     the config reads enabled with the variable unset or blank; every
 *              falsy spelling turns it off; the dashboard registry and the MCP
 *              config catalog say "on"
 *  unset       a content-changing write captures the displaced revision, and
 *              the read actions report captureEnabled: true
 *  explicit 0  "0" and "false" capture nothing and report captureEnabled: false;
 *              a catalog first loaded that way writes no capture-state log
 *  off -> on   default on, a restart with "0", a restart with it unset again:
 *              the next capture declares the uncaptured number as a gap (§8.3),
 *              the capture-state log records [on, off, on], revisionStatus shows
 *              one closed window, and integrity has zero findings
 *  upgrade     a catalog built before S11 (capture off, contentRevision > 1, no
 *              history, no capture-state log) loads with the variable unset:
 *              no fabricated history, the entries are unchanged, the log starts
 *              with one {enabled: true}; the first edit captures the current
 *              revision and declares the pre-rollout gap 1..N-1 with no prevHash
 *  MUTATION=0  with capture on by default, a read-only process records no
 *              capture state, refuses the write, captures nothing and starts no
 *              retention pass; the same restart with mutation on does record
 *              (the positive control, so the read-only half cannot pass vacuously)
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { loadRuntimeConfig, reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { FLAG_REGISTRY } from '../../../services/handlers.dashboardConfig.js';
import { buildEnvCatalog, resolveDataPaths, type McpEnvCatalogVariable } from '../../../services/mcpConfig/flagCatalog.js';
import { startRevisionRetention } from '../../../services/storage/revisionRetention.js';
import { getStoreForWrite } from '../../../services/storage/storeHandles.js';
import {
  ENV_KEYS, FLAG, TMP, type BackendName, type Catalog, type Rec,
  activeEntry, call, captureStateLog, closeAll, create, dispatch, enterCatalog, overwrite, refresh, truth, verifyRevisions,
} from '../../helpers/revisionS9Harness.js';

const saved: Record<string, string | undefined> = {};

/** The variable deleted from the environment: the S11 default applies. */
function unsetFlag(): void { delete process.env[FLAG]; reloadRuntimeConfig(); }

/** An explicit value for the variable. */
function setRaw(raw: string): void { process.env[FLAG] = raw; reloadRuntimeConfig(); }

/** A process restart onto the same catalog: every handle closed, the index reloaded. */
function restart(): void { closeAll(); refresh(); }

const ENTRY = (id: string, body: string): Rec => ({ id, title: `T:${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] });

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.INDEX_SERVER_AUTO_SEED = '0';
  await import('../../../services/handlers.instructions.js');
  await import('../../../services/instructions.dispatcher.js');
  await import('../../../services/handlers.integrity.js');
  forceBootstrapConfirmForTests('s11-default-on');
});

afterAll(() => {
  closeAll();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  reloadRuntimeConfig();
});

describe('S11 #668 capture default', () => {
  let flagWas: string | undefined;
  beforeEach(() => { flagWas = process.env[FLAG]; delete process.env[FLAG]; });
  afterEach(() => { if (flagWas === undefined) delete process.env[FLAG]; else process.env[FLAG] = flagWas; reloadRuntimeConfig(); });

  it('the variable unset reads as capture on', () => {
    expect(process.env[FLAG], 'fixture: the variable is not in the environment').toBeUndefined();
    expect(loadRuntimeConfig().revision.enabled).toBe(true);
  });

  it('a blank value reads as unset, so capture on', () => {
    process.env[FLAG] = '  ';
    expect(loadRuntimeConfig().revision.enabled).toBe(true);
  });

  it.each(['0', 'false', 'no', 'off', 'FALSE', ' Off '])('an explicit %j turns capture off', raw => {
    process.env[FLAG] = raw;
    expect(loadRuntimeConfig().revision.enabled).toBe(false);
  });

  it('the dashboard registry and the MCP config catalog both describe the default as on', () => {
    const f = FLAG_REGISTRY.find(x => x.name === FLAG);
    expect(f, `${FLAG} is in FLAG_REGISTRY`).toBeDefined();
    expect(f!.default).toBe('on');
    expect(f!.description, 'the description no longer says "Off by default"').not.toMatch(/off by default/i);
    const root = path.join(TMP, 's11-catalog-root');
    const catalog = buildEnvCatalog({ profile: 'default', root, port: 8787, host: '127.0.0.1', tls: false, mutation: true, logLevel: 'info' }, resolveDataPaths(root));
    const entry = catalog.find((e): e is McpEnvCatalogVariable => 'key' in e && e.key === FLAG);
    expect(entry, `${FLAG} is in the MCP config flag catalog`).toBeDefined();
    expect(entry!.value, 'the catalog shows the default value').toBe('1');
    expect(entry!.active, 'still not written into generated configs: the default needs no line').toBe(false);
  });
});

const BACKENDS: BackendName[] = ['json', 'sqlite'];

for (const backend of BACKENDS) {
  describe(`S11 #668 capture on by default (${backend})`, () => {
    let sandbox = '';
    let cat: Catalog;

    beforeEach(() => {
      fs.mkdirSync(TMP, { recursive: true });
      sandbox = fs.mkdtempSync(path.join(TMP, `s11-default-on-${backend}-`));
      process.env.INDEX_SERVER_MUTATION = '1';
      unsetFlag();
      cat = enterCatalog(sandbox, 'cat', backend);
    });

    afterEach(() => {
      closeAll();
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ }
    });

    const historyOf = (id: string) => truth(cat, [id]).get(id)!;
    const list = async (id: string): Promise<Rec> => {
      const r = await dispatch('listRevisions', { id });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      return r;
    };

    it('with the variable unset, a content-changing write captures the displaced revision', async () => {
      expect(process.env[FLAG], 'fixture: the variable is not in the environment').toBeUndefined();
      await create('u-1', { body: 'u v0' });
      await overwrite('u-1', { body: 'u v1' });
      const h = historyOf('u-1');
      expect(h.revisions.map(r => r.revision), 'revision 1 (the displaced v0) is kept').toEqual([1]);
      expect(h.revisions[0].snapshot.body).toBe('u v0');
      expect(h.activeRevision).toBe(2);
      const l = await list('u-1');
      expect([l.total, l.captureEnabled]).toEqual([1, true]);
      expect((await dispatch('revisionStatus')).captureEnabled).toBe(true);
    });

    it.each(['0', 'false'])('an explicit %j captures nothing and reports captureEnabled: false', async raw => {
      setRaw(raw);
      await create('x-1', { body: 'x v0' });
      await overwrite('x-1', { body: 'x v1' });
      const h = historyOf('x-1');
      expect(h.revisions, 'no revision kept').toEqual([]);
      expect(h.activeRevision, 'the edit itself still happened').toBe(2);
      expect((await list('x-1')).captureEnabled).toBe(false);
      expect((await dispatch('revisionStatus')).captureEnabled).toBe(false);
      expect(captureStateLog(cat), 'a catalog first loaded with capture off records no state (R7a baseline)').toBeNull();
    });

    it('off -> on: the next capture declares the uncaptured number as a gap, and the capture-state log records the toggle', async () => {
      await create('t-1', { body: 't v0' });
      await overwrite('t-1', { body: 't v1' });                          // default on: captures 1; current 2

      setRaw('0'); restart();                                            // a restart with capture off
      await overwrite('t-1', { body: 't v2' });                          // 2 -> 3, not captured
      expect(historyOf('t-1').revisions.map(r => r.revision), 'nothing captured while off').toEqual([1]);

      unsetFlag(); restart();                                            // a restart back on the default
      await overwrite('t-1', { body: 't v3' });                          // captures 3, declares 2..2
      const h = historyOf('t-1');
      expect(h.revisions.map(r => r.revision)).toEqual([1, 3]);
      expect(h.revisions[1].gap, 'the uncaptured revision 2 is declared on revision 3').toEqual({ from: 2, to: 2 });
      expect(h.revisions[1].snapshot.body).toBe('t v2');
      expect(h.activeRevision).toBe(4);

      expect(captureStateLog(cat)?.map(s => s.enabled), 'the default-on first load, the off restart, the on restart').toEqual([true, false, true]);
      const windows = (await dispatch('revisionStatus')).captureStateWindows as Array<{ from: string; to: string | null }>;
      expect(windows).toHaveLength(1);
      expect(windows[0].to, 'the window closed when capture came back').not.toBeNull();

      const { revisions } = await verifyRevisions();
      expect(revisions.findings, 'a declared gap is information, not a finding').toEqual([]);
      expect(revisions.declaredGaps).toEqual([{ id: 't-1', from: 2, to: 2 }]);
    });

    it('a catalog built before S11 upgrades cleanly: no fabricated history; the first edit declares the pre-rollout gap', async () => {
      // The pre-S11 catalog: capture off (the old default), three edits, so contentRevision 4 and no history.
      setRaw('0'); restart();
      await create('g-1', { body: 'g v0' });
      for (let i = 1; i <= 3; i++) await overwrite('g-1', { body: `g v${i}` });
      await create('g-2', { body: 'never edited' });
      const before = activeEntry(cat, 'g-1');
      const untouched = activeEntry(cat, 'g-2');
      expect(before?.contentRevision, 'fixture: contentRevision already present and past 1').toBe(4);
      expect(historyOf('g-1').revisions, 'fixture: no history before the upgrade').toEqual([]);
      expect(captureStateLog(cat), 'fixture: no capture-state log before the upgrade').toBeNull();

      unsetFlag(); restart();                                            // the S11 binary starts with the default
      expect(activeEntry(cat, 'g-1'), 'the load rewrites nothing').toEqual(before);
      expect(activeEntry(cat, 'g-2')).toEqual(untouched);
      for (const id of ['g-1', 'g-2']) expect(historyOf(id).revisions, `${id}: no fabricated history at load`).toEqual([]);
      expect(captureStateLog(cat)?.map(s => s.enabled), 'the first default-on load starts the log').toEqual([true]);
      expect((await dispatch('revisionStatus')).captureStateWindows, 'capture was never on before, so never switched off').toEqual([]);
      const atLoad = await verifyRevisions();
      expect(atLoad.revisions.findings).toEqual([]);
      expect(atLoad.revisions.declaredGaps).toEqual([]);

      await overwrite('g-1', { body: 'g v4' });                          // the first edit after the upgrade
      const h = historyOf('g-1');
      expect(h.revisions.map(r => r.revision), 'exactly the displaced current revision').toEqual([4]);
      expect(h.revisions[0].gap, 'pre-rollout history is declared, not invented (§8.3)').toEqual({ from: 1, to: 3 });
      expect(h.revisions[0].prevHash, 'a chain that starts at the upgrade').toBeNull();
      expect(h.revisions[0].snapshot.body).toBe('g v3');
      expect(h.activeRevision).toBe(5);
      expect(historyOf('g-2').revisions, 'an entry not edited after the upgrade has no history').toEqual([]);
      const after = await verifyRevisions();
      expect(after.revisions.findings).toEqual([]);
      expect(after.revisions.declaredGaps).toEqual([{ id: 'g-1', from: 1, to: 3 }]);
    });

    it('MUTATION=0 with capture on by default records no state, refuses the write and captures nothing; mutation on then records', async () => {
      setRaw('0'); restart();                                            // a catalog with no capture-state log yet
      await create('m-1', { body: 'm v0' });
      expect(captureStateLog(cat), 'fixture: no capture-state log').toBeNull();

      process.env.INDEX_SERVER_MUTATION = '0';
      unsetFlag(); restart();
      expect(reloadRuntimeConfig().revision.enabled, 'S11: capture is on by default in this process').toBe(true);
      const refused = await dispatch('add', { entry: ENTRY('m-1', 'm v1'), overwrite: true, lax: true });
      expect(refused.error, JSON.stringify(refused)).toBe('mutation_blocked');
      refresh();
      expect(captureStateLog(cat), 'a read-only load records no capture state').toBeNull();
      expect(startRevisionRetention(() => getStoreForWrite(cat.dir)), 'no retention pass under MUTATION=0').toBeNull();
      const h = historyOf('m-1');
      expect([h.revisions.length, h.activeRevision], 'nothing captured; the entry is unchanged').toEqual([0, 1]);

      process.env.INDEX_SERVER_MUTATION = '1';
      unsetFlag(); restart();                                            // the same restart with mutation on
      expect(captureStateLog(cat)?.map(s => s.enabled), 'positive control: a writable default-on load records').toEqual([true]);
      const written = await call('index_add', { entry: ENTRY('m-1', 'm v1'), overwrite: true, lax: true });
      expect(written.error, JSON.stringify(written)).toBeUndefined();
      refresh();
      expect(historyOf('m-1').revisions.map(r => r.revision), 'positive control: the same write captures').toEqual([1]);
    });
  });
}
