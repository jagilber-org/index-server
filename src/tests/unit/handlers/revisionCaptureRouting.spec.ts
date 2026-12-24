/**
 * Epic #668 S5: every content write path routes through the store write
 * primitive with capture metadata (design §5.3, §14 S5), through the REAL
 * registered handlers and a REAL on-disk JSON catalog (TS-7, TS-10).
 *
 * One table row per §5.3 path. For each:
 *  - a material change captures exactly one revision: the displaced
 *    pre-image, tagged with the path's own mutationType, a fresh opId and no
 *    actor (§11.4: never OS user, hostname or IP);
 *  - a no-op write (the store sees the same content projection) captures none;
 *  - with INDEX_SERVER_REVISION_HISTORY_ENABLED off, the same change captures
 *    none (§8.3) and still bumps contentRevision (CAS stays on).
 *
 * Server-driven transforms skip and report a conflicting id, with no retry,
 * and continue the batch (§5.2, Morpheus T2).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import Ajv from 'ajv';
import { getHandler } from '../../../server/registry.js';
import { getToolRegistry } from '../../../services/toolRegistry.js';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig.js';
import { forceBootstrapConfirmForTests } from '../../../services/bootstrapGating.js';
import { JsonFileStore } from '../../../services/storage/jsonFileStore.js';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore.js';
import { invalidate, ensureLoaded, touchIndexVersion } from '../../../services/indexContext.js';
import { autoSeedBootstrap, _getCanonicalSeeds } from '../../../services/seedBootstrap.js';
import { computeBodyIntegrityHash } from '../../../services/bodyHash.js';
import type { InstructionEntry } from '../../../models/instruction.js';
import type { MutationType, RevisionSummary } from '../../../services/storage/revisionTypes.js';

type Rec = Record<string, unknown>;

// Under the repo's tmp/ (as S1's expectedRevision spec): fewer Windows EPERM renames than %TEMP%.
const DIR = path.join(process.cwd(), 'tmp', 's5-routing');
const REPO = path.join(process.cwd(), 'tmp', 's5-promote-repo');
const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENV_KEYS = [FLAG, 'INDEX_SERVER_DIR', 'INDEX_SERVER_MUTATION', 'INDEX_SERVER_AUTO_SPLIT_OVERSIZED', 'INDEX_SERVER_BODY_WARN_LENGTH', 'INDEX_SERVER_AUTO_SEED'];
const savedEnv: Record<string, string | undefined> = {};

function setFlag(on: boolean): void {
  process.env[FLAG] = on ? '1' : '0';
  reloadRuntimeConfig();
}

async function call(tool: string, params: Rec): Promise<Rec> {
  const h = getHandler(tool);
  if (!h) throw new Error(`${tool} handler is not registered`);
  return await h(params) as Rec;
}

function refresh(): void { touchIndexVersion(); invalidate(); ensureLoaded(); }

const file = (id: string): string => path.join(DIR, `${id}.json`);
const disk = (id: string): Rec => JSON.parse(fs.readFileSync(file(id), 'utf8')) as Rec;
const history = (id: string): RevisionSummary[] => new JsonRevisionStore(DIR).list(id).items;
const archivedFile = (id: string): string => path.join(DIR, '.archive', `${id}.json`);

/** A normalized entry at contentRevision 1, created through index_add. */
async function create(id: string, extra: Rec = {}): Promise<void> {
  const res = await call('index_add', { entry: { id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'], ...extra }, lax: true });
  expect(res.error, JSON.stringify(res)).toBeUndefined();
  expect(disk(id).contentRevision).toBe(1);
}

/** Edit the stored file as another process would: no version signal, so this process keeps its in-memory copy. */
function editOnDisk(id: string, patch: Rec): void {
  fs.writeFileSync(file(id), JSON.stringify({ ...disk(id), ...patch }, null, 2));
}

/** Another process writes the entry through its own store, behind this process's index. */
function writeBehindTheIndex(id: string, patch: Partial<InstructionEntry>): number {
  const other = new JsonFileStore(DIR);
  const cur = other.get(id)!;
  const out = other.write({ ...cur, ...patch, updatedAt: new Date().toISOString() } as InstructionEntry);
  other.close();
  return out.contentRevision;
}

function expectOneCapture(id: string, type: MutationType, displaced = 1): RevisionSummary {
  const items = history(id);
  expect(items.map(i => i.mutationType), `history of ${id}`).toEqual([type]);
  expect(items[0].revision, 'the captured revision is the displaced pre-image').toBe(displaced);
  expect(items[0].actor, '§11.4: S5 never sets an actor').toBeNull();
  expect(items[0].opId).toMatch(UUID);
  return items[0];
}

// ── promote_from_repo fixture ──────────────────────────────────────────────
function writePromoteRepo(body: string): void {
  fs.mkdirSync(path.join(REPO, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(REPO, 'docs', 'rule.md'), body);
  fs.mkdirSync(path.join(REPO, '.specify', 'config'), { recursive: true });
  fs.writeFileSync(path.join(REPO, '.specify', 'config', 'promotion-map.json'), JSON.stringify({
    sources: [{ path: 'docs/rule.md', instructionId: 'promoted-rule', title: 'Promoted rule', category: 'governance', priority: 5, requirement: 'mandatory', contentType: 'instruction', classification: 'internal' }],
  }));
}

// ── index_normalize / index_groom fixtures ────────────────────────────────
function seedRaw(id: string, extra: Rec = {}): void {
  const now = new Date().toISOString();
  fs.writeFileSync(file(id), JSON.stringify({
    id, title: `T:${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['general'], schemaVersion: '9', version: '1.0.0', contentType: 'instruction',
    sourceHash: computeBodyIntegrityHash(`body of ${id}`), createdAt: now, updatedAt: now, owner: 'tester', ...extra,
  }, null, 2));
}

interface PathRow {
  /** The §5.3 mutationType the capture must carry. */
  type: MutationType;
  /** The id whose history is checked. */
  id: string;
  /** Revision of the displaced pre-image. */
  displaced?: number;
  /** Build the starting state (flag on). */
  setup: () => Promise<void>;
  /** Make a material change through the path. */
  change: () => Promise<void>;
  /** Run the path with no material change. Omitted where the path itself skips unchanged ids. */
  noop?: () => Promise<void>;
  /** Starting state for the no-op row, when it differs from setup. */
  noopSetup?: () => Promise<void>;
  /** The path allocates a new number even without a content change (a restore, §5.1). */
  renumbers?: boolean;
}

/** A normalized entry whose only drift is its stored sourceHash, a snapshot-class field. */
async function hashOnlyDrift(id: string): Promise<void> {
  await create(id);
  editOnDisk(id, { sourceHash: 'b'.repeat(64) });
  refresh();
}

/** Drop sourceHash from the loaded (in-memory) copy only: the state index_enrich repairs. */
function blankLoadedHash(id: string): void {
  const e = ensureLoaded().byId.get(id);
  if (!e) throw new Error(`${id} is not loaded`);
  e.sourceHash = '';
}

const AUTHOR = (id: string, body = `body of ${id}`): Rec => ({ id, title: `T:${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] });

const ROWS: PathRow[] = [
  {
    type: 'add-overwrite', id: 'a1',
    setup: () => create('a1'),
    change: async () => { const r = await call('index_add', { entry: { id: 'a1', title: 'T:a1', body: 'replaced body', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, overwrite: true, lax: true }); expect(r.error, JSON.stringify(r)).toBeUndefined(); },
    noop: async () => { const r = await call('index_add', { entry: AUTHOR('a1'), overwrite: true, lax: true }); expect(r.error, JSON.stringify(r)).toBeUndefined(); },
  },
  {
    type: 'patch', id: 'p1',
    setup: () => create('p1'),
    change: async () => { const r = await call('index_patch', { id: 'p1', op: 'append', text: ' more' }); expect(r.changed, JSON.stringify(r)).toBe(true); },
    noop: async () => { await call('index_patch', { id: 'p1', op: 'metadata', title: 'T:p1' }); },
  },
  {
    type: 'patch', id: 'm1',
    setup: () => create('m1'),
    change: async () => { const r = await call('index_patch', { id: 'm1', op: 'metadata', title: 'renamed' }); expect(r.changed, JSON.stringify(r)).toBe(true); },
  },
  {
    type: 'governance', id: 'g1',
    setup: () => create('g1', { owner: 'first-owner' }),
    change: async () => { const r = await call('index_governanceUpdate', { id: 'g1', owner: 'second-owner' }); expect(r.error, JSON.stringify(r)).toBeUndefined(); },
    noop: async () => { await call('index_governanceUpdate', { id: 'g1', owner: 'first-owner' }); },
  },
  {
    type: 'import', id: 'i1',
    setup: () => create('i1'),
    change: async () => { const r = await call('index_import', { mode: 'overwrite', entries: [{ id: 'i1', title: 'T:i1', body: 'imported body', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }] }); expect(r.errors, JSON.stringify(r)).toEqual([]); },
    noop: async () => { const r = await call('index_import', { mode: 'overwrite', entries: [{ ...disk('i1') }] }); expect(r.errors, JSON.stringify(r)).toEqual([]); },
  },
  {
    type: 'enrich', id: 'e1',
    // enrich works from the loaded copy, which the loader has already filled; the
    // state it repairs is an in-memory record with no sourceHash. The file is raw,
    // so the enriched (normalized) write is material.
    setup: async () => { seedRaw('e1'); refresh(); blankLoadedHash('e1'); },
    change: async () => { const r = await call('index_enrich', {}); expect(r.updated, JSON.stringify(r)).toContain('e1'); },
    noopSetup: async () => { await create('e1'); refresh(); blankLoadedHash('e1'); },
    noop: async () => { const r = await call('index_enrich', {}); expect(r.updated, JSON.stringify(r)).toContain('e1'); },
  },
  {
    type: 'repair', id: 'r1',
    // A stale stored sourceHash plus a legacy shape: repair rewrites it, and the
    // first normalized write of a raw file is material (§4.1).
    setup: async () => { seedRaw('r1', { sourceHash: 'a'.repeat(64) }); refresh(); },
    change: async () => { const r = await call('index_repair', {}); expect(r.updated, JSON.stringify(r)).toContain('r1'); },
    // sourceHash is snapshot-class: fixing only the hash is not a content change.
    noopSetup: () => hashOnlyDrift('r1'),
    noop: async () => { const r = await call('index_repair', {}); expect(r.updated, JSON.stringify(r)).toContain('r1'); },
  },
  {
    type: 'groom', id: 'gr1',
    setup: async () => { await create('gr1'); editOnDisk('gr1', { links: [{ target: 'no-such-entry', rel: 'related' }] }); refresh(); },
    change: async () => { const r = await call('index_groom', {}); expect(r.danglingLinksRemoved, JSON.stringify(r)).toBe(1); },
    noopSetup: () => hashOnlyDrift('gr1'),
    noop: async () => { const r = await call('index_groom', {}); expect(r.repairedHashes, JSON.stringify(r)).toBe(1); },
  },
  {
    type: 'normalize', id: 'n1',
    // A lower-case tier: the loader drops it in memory, index_normalize upper-cases it on disk.
    setup: async () => { await create('n1'); editOnDisk('n1', { priorityTier: 'p3' }); refresh(); },
    change: async () => { const r = await call('index_normalize', {}); expect(r.updated, JSON.stringify(r)).toContain('n1'); },
    noopSetup: () => hashOnlyDrift('n1'),
    noop: async () => { const r = await call('index_normalize', {}); expect(r.updated, JSON.stringify(r)).toContain('n1'); },
  },
  {
    type: 'promote', id: 'promoted-rule',
    setup: async () => { writePromoteRepo('# Rule\nfirst body'); const r = await call('promote_from_repo', { repoPath: REPO }); expect(r.promoted, JSON.stringify(r)).toContain('promoted-rule'); },
    change: async () => { writePromoteRepo('# Rule\nsecond body'); const r = await call('promote_from_repo', { repoPath: REPO }); expect(r.promoted, JSON.stringify(r)).toContain('promoted-rule'); },
    noop: async () => { const r = await call('promote_from_repo', { repoPath: REPO, force: true }); expect(r.promoted, JSON.stringify(r)).toContain('promoted-rule'); },
  },
  {
    type: 'restore-overwrite', id: 'ro1', displaced: 2,
    // Archived at 1; a re-add takes 2 (1 + high-water); restore-overwrite displaces the active 2.
    setup: async () => {
      await create('ro1');
      expect((await call('index_archive', { ids: ['ro1'] })).archivedIds).toEqual(['ro1']);
      const r = await call('index_add', { entry: { id: 'ro1', title: 'T:ro1', body: 'the re-added body', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }, lax: true });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(disk('ro1').contentRevision).toBe(2);
    },
    change: async () => { const r = await call('index_restore', { ids: ['ro1'], restoreMode: 'overwrite' }); expect(r.restoredIds, JSON.stringify(r)).toEqual(['ro1']); },
  },
  {
    type: 'restore-overwrite', id: 'ro2', displaced: 2, renumbers: true,
    // The archived payload equals the active one: the overwrite changes no content, so no capture.
    // (A re-add through index_add would stamp a fresh lastReviewedAt, a content field.)
    setup: async () => {
      await create('ro2');
      expect((await call('index_archive', { ids: ['ro2'] })).archivedIds).toEqual(['ro2']);
      const twin = JSON.parse(fs.readFileSync(archivedFile('ro2'), 'utf8')) as Rec;
      for (const k of ['archivedAt', 'archivedBy', 'archiveReason', 'archiveSource', 'restoreEligible']) delete twin[k];
      const other = new JsonFileStore(DIR);
      expect(other.write(twin as unknown as InstructionEntry).contentRevision).toBe(2);
      other.close();
      refresh();
    },
    change: async () => { /* covered by ro1; this row exists for its no-op */ },
    noop: async () => { const r = await call('index_restore', { ids: ['ro2'], restoreMode: 'overwrite' }); expect(r.restoredIds, JSON.stringify(r)).toEqual(['ro2']); },
  },
];

describe('S5 #668: each §5.3 write path captures through the store primitive', () => {
  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_DIR = DIR;
    process.env.INDEX_SERVER_AUTO_SEED = '0';
    setFlag(true);
    await import('../../../services/handlers.instructions.js');
    await import('../../../services/instructions.dispatcher.js');
    await import('../../../services/handlers.promote.js');
    forceBootstrapConfirmForTests('s5-routing');
  });

  afterAll(() => {
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    reloadRuntimeConfig();
    invalidate();
    for (const d of [DIR, REPO]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
  });

  beforeEach(() => {
    setFlag(true);
    for (const d of [DIR, REPO]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
    refresh();
  });

  afterEach(() => { setFlag(true); });

  for (const row of ROWS.filter(r => r.id !== 'ro2')) {
    it(`${row.type} (${row.id}): a material change captures exactly one revision`, async () => {
      await row.setup();
      expect(history(row.id), 'setup captured nothing').toEqual([]);
      await row.change();
      expectOneCapture(row.id, row.type, row.displaced ?? 1);
    });

    it(`${row.type} (${row.id}): flag off captures nothing and still bumps contentRevision`, async () => {
      await row.setup();
      const before = Number(disk(row.id).contentRevision ?? 1);
      // S7 (#811): setup's index_archive, with the flag on, appends an `archived` event, so the id's directory may
      // exist. The flag-off change must leave it exactly as setup did: no revision, no event, no file of any name.
      const revDir = path.join(DIR, '.revisions', row.id);
      const revTree = (): Record<string, string> | null => fs.existsSync(revDir)
        ? Object.fromEntries(fs.readdirSync(revDir).sort().map(n => [n, fs.statSync(path.join(revDir, n)).isFile() ? fs.readFileSync(path.join(revDir, n), 'utf8') : '<dir>']))
        : null;
      const treeBefore = revTree();
      setFlag(false);
      await row.change();
      expect(history(row.id)).toEqual([]);
      expect(revTree(), 'the flag-off change wrote under .revisions/<id>').toEqual(treeBefore);
      expect(Number(disk(row.id).contentRevision)).toBeGreaterThan(before);
    });
  }

  for (const row of ROWS.filter(r => r.noop)) {
    it(`${row.type} (${row.id}): a no-op write captures nothing and keeps the revision`, async () => {
      await (row.noopSetup ?? row.setup)();
      const before = disk(row.id).contentRevision;
      await row.noop!();
      expect(history(row.id)).toEqual([]);
      if (!row.renumbers) expect(disk(row.id).contentRevision).toBe(before);
    });
  }

  // ── dashboard PUT and archived edit go through the routes, in their own spec
  // (dashboardRevisionCapture.spec.ts). Seed upgrade and auto-split below, each with a flag-off row.

  it('seed-upgrade: a stale seed upgraded on startup captures its pre-image', () => {
    const seed = _getCanonicalSeeds()[0];
    process.env.INDEX_SERVER_AUTO_SEED = '1'; reloadRuntimeConfig();
    try {
      autoSeedBootstrap();
      const target = path.join(DIR, seed.file);
      const fresh = JSON.parse(fs.readFileSync(target, 'utf8')) as Rec;
      fs.writeFileSync(target, JSON.stringify({ ...fresh, body: 'an old canonical body', sourceHash: computeBodyIntegrityHash('an old canonical body') }, null, 2));
      const summary = autoSeedBootstrap();
      expect(summary.upgraded, JSON.stringify(summary)).toContain(seed.file);
      const item = expectOneCapture(seed.id, 'seed-upgrade');
      expect(new JsonRevisionStore(DIR).get(seed.id, item.revision)?.snapshot.body).toBe('an old canonical body');
      // No-op: a stale seed whose only drift is a missing sourceHash rewrites identical content.
      const now = JSON.parse(fs.readFileSync(target, 'utf8')) as Rec;
      delete now.sourceHash;
      fs.writeFileSync(target, JSON.stringify(now, null, 2));
      expect(autoSeedBootstrap().upgraded).toContain(seed.file);
      expect(history(seed.id), 'a no-op seed upgrade captured').toHaveLength(1);
    } finally { process.env.INDEX_SERVER_AUTO_SEED = '0'; reloadRuntimeConfig(); }
  });

  it('seed-upgrade with the flag off: the upgrade still happens and writes nothing under .revisions/ but the S1 lock directory and the S9 capture-state log', () => {
    const seed = _getCanonicalSeeds()[0];
    process.env.INDEX_SERVER_AUTO_SEED = '1';
    setFlag(false);
    try {
      autoSeedBootstrap();
      const target = path.join(DIR, seed.file);
      const fresh = JSON.parse(fs.readFileSync(target, 'utf8')) as Rec;
      fs.writeFileSync(target, JSON.stringify({ ...fresh, body: 'an old canonical body', sourceHash: computeBodyIntegrityHash('an old canonical body'), contentRevision: 4 }, null, 2));
      const summary = autoSeedBootstrap();
      expect(summary.upgraded, JSON.stringify(summary)).toContain(seed.file);
      const upgraded = JSON.parse(fs.readFileSync(target, 'utf8')) as Rec;
      expect(upgraded.body, 'the upgrade itself was skipped').toBe(fresh.body);
      expect(upgraded.contentRevision, 'the upgrade did not continue from the stale revision').toBe(5);
      expect(history(seed.id)).toEqual([]);
      // As at startup, the catalog load follows the seed pass, here with the flag off.
      refresh();
      expect(history(seed.id)).toEqual([]);
      // CAS stays on with the flag off (§8.3), so S1's lock directory may exist, and it holds no file.
      // S9 (R7) adds exactly one more file: the capture-state log. beforeEach's flag-on load of the fresh catalog
      // wrote the {enabled: true} baseline, and the flag-off load above wrote {enabled: false}, opening a window.
      // Nothing else may exist: no revision, event, high-water or journal file.
      const revisions = path.join(DIR, '.revisions');
      const STATE = '_capture-state.jsonl';
      const top = fs.existsSync(revisions) ? fs.readdirSync(revisions) : [];
      expect(top.filter(n => n !== '_locks' && n !== STATE), `.revisions/ holds ${JSON.stringify(top)}`).toEqual([]);
      const states = fs.readFileSync(path.join(revisions, STATE), 'utf8').split('\n').filter(Boolean).map(l => (JSON.parse(l) as Rec).enabled);
      expect(states, 'R7: the baseline line, then the flag-off line').toEqual([true, false]);
      const files: string[] = [];
      const walk = (d: string): void => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          if (ent.isDirectory()) walk(path.join(d, ent.name)); else files.push(path.join(d, ent.name));
        }
      };
      if (top.length) walk(revisions);
      expect(files.filter(f => f !== path.join(revisions, STATE)), 'a file was written under .revisions/').toEqual([]);
    } finally { process.env.INDEX_SERVER_AUTO_SEED = '0'; reloadRuntimeConfig(); }
  });

  it('auto-split: the original\'s pre-image is captured with a removed event naming the parts; the parts are creates', () => {
    process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED = '1';
    process.env.INDEX_SERVER_BODY_WARN_LENGTH = '1000';
    reloadRuntimeConfig();
    try {
      const big = Array.from({ length: 40 }, (_, i) => `## Section ${i}\n${'word '.repeat(20)}`).join('\n\n');
      seedRaw('big1', { body: big, sourceHash: computeBodyIntegrityHash(big), contentRevision: 3 });
      refresh();
      expect(fs.existsSync(file('big1') + '.archived'), 'the original was split').toBe(true);
      const item = expectOneCapture('big1', 'auto-split', 3);
      expect(new JsonRevisionStore(DIR).get('big1', item.revision)?.snapshot.body).toBe(big);
      const events = new JsonRevisionStore(DIR).listEvents('big1');
      expect(events.map(e => e.kind)).toEqual(['removed']);
      const parts = (events[0].detail as { splitInto?: string[] } | null)?.splitInto ?? [];
      expect(parts.length).toBeGreaterThan(1);
      for (const p of parts) {
        expect(disk(p).contentRevision, `part ${p} is a create`).toBe(1);
        expect(history(p)).toEqual([]);
      }
    } finally {
      delete process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED; delete process.env.INDEX_SERVER_BODY_WARN_LENGTH; reloadRuntimeConfig();
    }
  });

  it('auto-split re-run on the same original (a crash before the rename) neither fails nor captures twice', () => {
    process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED = '1';
    process.env.INDEX_SERVER_BODY_WARN_LENGTH = '1000';
    reloadRuntimeConfig();
    try {
      const big = Array.from({ length: 40 }, (_, i) => `## Section ${i}\n${'word '.repeat(20)}`).join('\n\n');
      seedRaw('big3', { body: big, sourceHash: computeBodyIntegrityHash(big), contentRevision: 2 });
      refresh();
      // Put the original back as if the process died after capturing it, before the rename.
      fs.renameSync(file('big3') + '.archived', file('big3'));
      refresh();
      expect(fs.existsSync(file('big3') + '.archived'), 'the second split committed').toBe(true);
      expect(history('big3').map(i => i.revision)).toEqual([2]);
      expect(new JsonRevisionStore(DIR).listEvents('big3').map(e => e.kind)).toEqual(['removed']);
    } finally {
      delete process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED; delete process.env.INDEX_SERVER_BODY_WARN_LENGTH; reloadRuntimeConfig();
    }
  });

  it('index_patch records its summary on the revision, cut to 500 characters', async () => {
    await create('s1');
    await call('index_patch', { id: 's1', op: 'append', text: ' one', summary: '  why this changed  ' });
    await call('index_patch', { id: 's1', op: 'append', text: ' two', summary: 'x'.repeat(600) });
    const [second, first] = history('s1');
    expect(first.summary).toBe('why this changed');
    expect(second.summary).toBe('x'.repeat(500));
  });

  it('auto-split with the flag off: no capture and no event; the split itself still happens', () => {
    process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED = '1';
    process.env.INDEX_SERVER_BODY_WARN_LENGTH = '1000';
    setFlag(false);
    try {
      const big = Array.from({ length: 40 }, (_, i) => `## Section ${i}\n${'word '.repeat(20)}`).join('\n\n');
      seedRaw('big2', { body: big, sourceHash: computeBodyIntegrityHash(big) });
      refresh();
      expect(fs.existsSync(file('big2') + '.archived')).toBe(true);
      expect(history('big2')).toEqual([]);
      expect(new JsonRevisionStore(DIR).listEvents('big2')).toEqual([]);
    } finally {
      delete process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED; delete process.env.INDEX_SERVER_BODY_WARN_LENGTH; reloadRuntimeConfig();
    }
  });

  // ── one opId per (id, write), never per batch (Morpheus #798 ruling 3) ──
  it('a batch mints one fresh opId per id: groom over two entries captures two revisions with distinct opIds', async () => {
    for (const id of ['b1', 'b2']) { await create(id); editOnDisk(id, { links: [{ target: 'gone', rel: 'related' }] }); }
    refresh();
    const r = await call('index_groom', {});
    expect({ errors: r.errors, conflicts: r.conflicts, filesRewritten: r.filesRewritten }).toEqual({ errors: undefined, conflicts: undefined, filesRewritten: 2 });
    const a = expectOneCapture('b1', 'groom');
    const b = expectOneCapture('b2', 'groom');
    expect(a.opId).not.toBe(b.opId);
  });

  it('two writes to one id in one call never share an opId (import overwrite, then patch)', async () => {
    await create('o1');
    await call('index_import', { mode: 'overwrite', entries: [{ id: 'o1', title: 'T:o1', body: 'second', priority: 50, audience: 'all', requirement: 'optional', categories: ['general'] }] });
    await call('index_patch', { id: 'o1', op: 'append', text: ' third' });
    const items = history('o1');
    expect(items.map(i => i.mutationType)).toEqual(['patch', 'import']);
    expect(new Set(items.map(i => i.opId)).size).toBe(2);
  });

  // ── server-driven transforms: skip and report, no retry (§5.2) ──────────
  describe('server-driven transforms skip a conflicting id, report it, and continue', () => {
    async function twoDirty(mark: (id: string) => void): Promise<void> {
      for (const id of ['c1', 'c2']) { await create(id); mark(id); }
      refresh();
    }

    function expectConflictReported(res: Rec, otherRev: number): void {
      const conflicts = res.conflicts as Array<Rec> | undefined;
      expect(conflicts, JSON.stringify(res)).toEqual([{ id: 'c1', error: 'precondition_failed', expectedRevision: 1, actualRevision: otherRev }]);
      expect(disk('c1').title, 'the other process\'s write was overwritten (retry or no CAS)').toBe('changed elsewhere');
      expect(disk('c1').contentRevision).toBe(otherRev);
      expect(history('c1'), 'a skipped id captures nothing').toEqual([]);
      expect(disk('c2').contentRevision, 'the batch continued past the conflict').toBe(2);
    }

    it('index_groom', async () => {
      await twoDirty(id => editOnDisk(id, { links: [{ target: 'gone', rel: 'related' }] }));
      const otherRev = writeBehindTheIndex('c1', { title: 'changed elsewhere' });
      expectConflictReported(await call('index_groom', {}), otherRev);
    });

    it('index_repair', async () => {
      await twoDirty(id => editOnDisk(id, { version: '1.0.0', sourceHash: 'a'.repeat(64), categories: ['general', 'extra'] }));
      // repair writes from its in-memory copy: make c2's write material too.
      const otherRev = writeBehindTheIndex('c1', { title: 'changed elsewhere' });
      const res = await call('index_repair', {});
      const conflicts = res.conflicts as Array<Rec> | undefined;
      expect(conflicts, JSON.stringify(res)).toEqual([{ id: 'c1', error: 'precondition_failed', expectedRevision: 1, actualRevision: otherRev }]);
      expect(disk('c1').title).toBe('changed elsewhere');
      expect(res.updated, 'the batch continued past the conflict').toContain('c2');
      expect(res.updated).not.toContain('c1');
    });

    it('index_enrich', async () => {
      for (const id of ['c1', 'c2']) seedRaw(id);
      refresh();
      const otherRev = writeBehindTheIndex('c1', { title: 'changed elsewhere' });
      for (const id of ['c1', 'c2']) blankLoadedHash(id);
      const res = await call('index_enrich', {});
      expect(res.conflicts, JSON.stringify(res)).toEqual([{ id: 'c1', error: 'precondition_failed', expectedRevision: 1, actualRevision: otherRev }]);
      expect(disk('c1').title).toBe('changed elsewhere');
      expect(history('c1')).toEqual([]);
      expect(res.updated).toEqual(['c2']);
    });

    it('promote_from_repo', async () => {
      writePromoteRepo('# Rule\nfirst body');
      await call('promote_from_repo', { repoPath: REPO });
      refresh();
      const otherRev = writeBehindTheIndex('promoted-rule', { title: 'changed elsewhere' });
      writePromoteRepo('# Rule\nsecond body');
      const res = await call('promote_from_repo', { repoPath: REPO });
      expect(res.conflicts, JSON.stringify(res)).toEqual([{ id: 'promoted-rule', error: 'precondition_failed', expectedRevision: 1, actualRevision: otherRev }]);
      expect(res.promoted).toEqual([]);
      expect(disk('promoted-rule').title).toBe('changed elsewhere');
      expect(history('promoted-rule')).toEqual([]);
    });
  });

  // #746: these outputSchemas are additionalProperties:false and published in
  // the tool registry, so a conflict-bearing response must still satisfy them.
  describe('a conflict-bearing response satisfies the tool\'s published outputSchema', () => {
    function expectPublishedContract(tool: string, res: Rec): void {
      expect(res.conflicts, `no conflict was produced: ${JSON.stringify(res)}`).toHaveLength(1);
      const outputSchema = getToolRegistry({ tier: 'admin' }).find(t => t.name === tool)?.outputSchema;
      expect(outputSchema, `${tool} publishes no outputSchema`).toBeDefined();
      const validate = new Ajv({ strict: false }).compile(outputSchema as object);
      expect(validate(res), `${tool} broke its published outputSchema: ${JSON.stringify(validate.errors)}`).toBe(true);
    }

    it('index_repair', async () => {
      for (const id of ['c1', 'c2']) { await create(id); editOnDisk(id, { version: '1.0.0', sourceHash: 'a'.repeat(64), categories: ['general', 'extra'] }); }
      refresh();
      writeBehindTheIndex('c1', { title: 'changed elsewhere' });
      expectPublishedContract('index_repair', await call('index_repair', {}));
    });

    it('index_enrich', async () => {
      for (const id of ['c1', 'c2']) seedRaw(id);
      refresh();
      writeBehindTheIndex('c1', { title: 'changed elsewhere' });
      for (const id of ['c1', 'c2']) blankLoadedHash(id);
      expectPublishedContract('index_enrich', await call('index_enrich', {}));
    });

    it('index_groom', async () => {
      for (const id of ['c1', 'c2']) { await create(id); editOnDisk(id, { links: [{ target: 'gone', rel: 'related' }] }); }
      refresh();
      writeBehindTheIndex('c1', { title: 'changed elsewhere' });
      expectPublishedContract('index_groom', await call('index_groom', {}));
    });
  });

  it('index_normalize skips a file another writer changed between its read and its write', async () => {
    await create('nz1'); await create('nz2');
    for (const id of ['nz1', 'nz2']) editOnDisk(id, { priorityTier: 'p3' });
    refresh();
    // Interpose on the read: right after normalize reads nz1, another process bumps it.
    const realRead = fs.readFileSync;
    let fired = false;
    const spy = (p: fs.PathOrFileDescriptor, ...rest: unknown[]): unknown => {
      const out = (realRead as (...a: unknown[]) => unknown)(p, ...rest);
      if (!fired && typeof p === 'string' && p === file('nz1')) { fired = true; fs.readFileSync = realRead; writeBehindTheIndex('nz1', { title: 'changed elsewhere' }); fs.readFileSync = spy as typeof fs.readFileSync; }
      return out;
    };
    fs.readFileSync = spy as typeof fs.readFileSync;
    let res: Rec;
    try { res = await call('index_normalize', {}); } finally { fs.readFileSync = realRead; }
    expect(fired).toBe(true);
    expect(res.conflicts, JSON.stringify(res)).toEqual([{ id: 'nz1', error: 'precondition_failed', expectedRevision: 1, actualRevision: 2 }]);
    expect(disk('nz1').title).toBe('changed elsewhere');
    expect(res.updated).toContain('nz2');
    expect(res.updated).not.toContain('nz1');
  });

  it('restore-overwrite with the flag off still consumes the archive copy and captures nothing', async () => {
    await ROWS.find(r => r.id === 'ro1')!.setup();
    setFlag(false);
    await call('index_restore', { ids: ['ro1'], restoreMode: 'overwrite' });
    expect(fs.existsSync(archivedFile('ro1'))).toBe(false);
    expect(disk('ro1').body).toBe('body of ro1');
    expect(history('ro1')).toEqual([]);
  });
});
