/**
 * #682, Epic #668 S5 (Morpheus #799 gate, required items 1 and 2): the two
 * writes the loader makes on its own are conditioned on what it read.
 *
 *  1. Auto-split (design §5.2, server-driven row: "the revision the handler
 *     read → skip and report"). Before any part is written, and again under the
 *     original's catalog lock before it is retired, the original's revision is
 *     compared with the one the loader read. Changed → PreconditionFailedError,
 *     no parts (or, under the lock, nothing removed), and the load summary
 *     reports it. Gone → a no-op: another process already split it.
 *  2. Schema-migration rewrite (§5.1: no capture, no mutationType). Written
 *     through the store under the catalog lock, and only if the file still
 *     holds exactly the text the loader read.
 *
 * The concurrent writer is injected at each window by wrapping the module the
 * production code calls next (jsonCasWrite, splitOversizedEntry,
 * migrateInstructionRecord), so the REAL code paths run (TS-10).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { commitAutoSplit } from '../../../services/storage/autoSplitStore';
import { PreconditionFailedError } from '../../../services/storage/contentRevision';
import { JsonRevisionStore } from '../../../services/storage/jsonRevisionStore';
import { readHighWater } from '../../../services/storage/jsonCasWrite';
import { IndexLoader } from '../../../services/indexLoader';
import { ClassificationService } from '../../../services/classificationService';
import { reloadRuntimeConfig } from '../../../config/runtimeConfig';
import type { InstructionEntry } from '../../../models/instruction';

const hooks = vi.hoisted(() => ({
  afterCasWrite: null as null | ((n: number) => void),
  afterSplit: null as null | (() => void),
  afterMigrate: null as null | (() => void),
  casWrites: 0,
}));

vi.mock('../../../services/storage/jsonCasWrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/storage/jsonCasWrite')>();
  return {
    ...actual,
    jsonCasWrite: (...args: Parameters<typeof actual.jsonCasWrite>) => {
      const out = actual.jsonCasWrite(...args);
      hooks.afterCasWrite?.(++hooks.casWrites);
      return out;
    },
  };
});

vi.mock('../../../services/autoSplit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/autoSplit')>();
  return {
    ...actual,
    splitOversizedEntry: (...args: Parameters<typeof actual.splitOversizedEntry>) => {
      const out = actual.splitOversizedEntry(...args);
      hooks.afterSplit?.();
      return out;
    },
  };
});

vi.mock('../../../versioning/schemaVersion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../versioning/schemaVersion')>();
  return {
    ...actual,
    migrateInstructionRecord: (...args: Parameters<typeof actual.migrateInstructionRecord>) => {
      const out = actual.migrateInstructionRecord(...args);
      hooks.afterMigrate?.();
      return out;
    },
  };
});

const DIR = path.join(process.cwd(), 'tmp', 's5-loader-conditional');
const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
const ENV_KEYS = [FLAG, 'INDEX_SERVER_AUTO_SPLIT_OVERSIZED', 'INDEX_SERVER_BODY_WARN_LENGTH', 'INDEX_SERVER_EVENT_SILENT', 'INDEX_SERVER_MUTATION'];
const savedEnv: Record<string, string | undefined> = {};

const file = (id: string): string => path.join(DIR, `${id}.json`);
const text = (p: string): string => fs.readFileSync(p, 'utf8');
const history = (id: string) => new JsonRevisionStore(DIR).list(id).items;
const events = (id: string) => new JsonRevisionStore(DIR).listEvents(id);
const partFiles = (id: string): string[] => fs.readdirSync(DIR).filter(f => f.startsWith(`${id}-part-`));

function entry(id: string, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return {
    id, title: `T ${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['general'], schemaVersion: '10', version: '1.0.0', contentType: 'instruction',
    sourceHash: 'a'.repeat(64), createdAt: now, updatedAt: now, owner: 'tester', ...extra,
  } as InstructionEntry;
}

function writeRaw(id: string, rec: Record<string, unknown>): void {
  fs.writeFileSync(file(id), JSON.stringify(rec, null, 2));
}

const parts = (id: string): InstructionEntry[] => [1, 2].map(i => entry(`${id}-part-${i}`, { body: `part ${i}` }));

/** What another process's update of the original leaves on disk. */
function bumpOriginal(id: string, to: number): string {
  const cur = JSON.parse(text(file(id))) as Record<string, unknown>;
  writeRaw(id, { ...cur, body: `${String(cur.body)} (edited elsewhere)`, contentRevision: to });
  return text(file(id));
}

function resetHooks(): void {
  hooks.afterCasWrite = null; hooks.afterSplit = null; hooks.afterMigrate = null; hooks.casWrites = 0;
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  delete (globalThis as Record<string, unknown>).__MCP_INDEX_SERVER_MEMO;
  process.env[FLAG] = '1';
  process.env.INDEX_SERVER_EVENT_SILENT = '1';
  delete process.env.INDEX_SERVER_MUTATION;
  reloadRuntimeConfig();
  resetHooks();
});

afterEach(() => {
  resetHooks();
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  reloadRuntimeConfig();
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe('item 1: commitAutoSplit is conditioned on the revision the loader read', () => {
  it('original bumped 2→3 after the loader read: conflict thrown, no parts written, original intact', () => {
    writeRaw('orig', { ...entry('orig'), contentRevision: 2 });
    const after = bumpOriginal('orig', 3);
    let err: unknown;
    try { commitAutoSplit(DIR, file('orig'), 'orig', 2, parts('orig')); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PreconditionFailedError);
    expect((err as PreconditionFailedError).actualRevision).toBe(3);
    expect(partFiles('orig'), 'no part may be written from a stale read').toEqual([]);
    expect(text(file('orig')), 'the original is left as the other writer left it').toBe(after);
    expect(fs.existsSync(file('orig') + '.archived')).toBe(false);
    expect(history('orig')).toEqual([]);
    expect(events('orig')).toEqual([]);
  });

  it('original deleted before the split: a no-op, no parts and no capture', () => {
    expect(() => commitAutoSplit(DIR, file('gone'), 'gone', 2, parts('gone'))).not.toThrow();
    expect(partFiles('gone')).toEqual([]);
    expect(fs.existsSync(file('gone') + '.archived')).toBe(false);
    expect(history('gone')).toEqual([]);
    expect(events('gone')).toEqual([]);
  });

  it('original bumped while the parts were written: under the lock the conflict is thrown and nothing is removed', () => {
    writeRaw('mid', { ...entry('mid'), contentRevision: 2 });
    let after = '';
    hooks.afterCasWrite = (n) => { if (n === 2) after = bumpOriginal('mid', 3); };
    let err: unknown;
    try { commitAutoSplit(DIR, file('mid'), 'mid', 2, parts('mid')); } catch (e) { err = e; }
    expect(after, 'the hook ran after the second part').not.toBe('');
    expect(err).toBeInstanceOf(PreconditionFailedError);
    expect(text(file('mid')), 'the moved original is not retired').toBe(after);
    expect(fs.existsSync(file('mid') + '.archived')).toBe(false);
    expect(history('mid'), 'no capture of a revision this split never read').toEqual([]);
    expect(events('mid')).toEqual([]);
    expect(readHighWater(DIR, 'mid'), 'the high-water record is not raised for an original left in place').toBe(0);
  });

  it('original retired by another process while the parts were written: no error, no duplicate capture, theirs untouched', () => {
    writeRaw('raced', { ...entry('raced'), contentRevision: 2 });
    let theirs = '';
    hooks.afterCasWrite = (n) => {
      if (n !== 2) return;
      fs.renameSync(file('raced'), file('raced') + '.archived');
      theirs = text(file('raced') + '.archived');
    };
    expect(() => commitAutoSplit(DIR, file('raced'), 'raced', 2, parts('raced'))).not.toThrow();
    expect(theirs, 'the hook ran after the second part').not.toBe('');
    expect(text(file('raced') + '.archived')).toBe(theirs);
    expect(history('raced'), 'the other process captured it, not this one').toEqual([]);
    expect(events('raced')).toEqual([]);
  });

  it('loader: an original changed after the read is reported in the load summary and loaded truncated; no parts on disk', () => {
    process.env.INDEX_SERVER_AUTO_SPLIT_OVERSIZED = '1';
    process.env.INDEX_SERVER_BODY_WARN_LENGTH = '1000';
    reloadRuntimeConfig();
    const big = Array.from({ length: 40 }, (_, i) => `## Section ${i}\n${'word '.repeat(20)}`).join('\n\n');
    writeRaw('big', { ...entry('big', { body: big }), contentRevision: 2 });
    let after = '';
    hooks.afterSplit = () => { after = bumpOriginal('big', 3); };
    const result = new IndexLoader(DIR, new ClassificationService()).load();
    expect(result.summary?.salvage?.bodySplitConflict, JSON.stringify(result.summary)).toBe(1);
    expect(result.summary?.salvage?.bodySplit).toBeUndefined();
    expect(partFiles('big')).toEqual([]);
    expect(text(file('big'))).toBe(after);
    expect(result.entries.map(e => e.id)).toEqual(['big']);
  });
});

describe('item 2: the loader migration rewrite writes only over what it read', () => {
  function legacy(id: string): void {
    writeRaw(id, { ...entry(id), schemaVersion: '1', contentRevision: 4 });
  }

  it('unchanged since the read: the migrated record is written (current schemaVersion), with no capture', () => {
    legacy('mig');
    new IndexLoader(DIR, new ClassificationService()).load();
    const now = JSON.parse(text(file('mig'))) as Record<string, unknown>;
    expect(now.schemaVersion).toBe('10');
    expect(now.contentRevision, 'a migration is not a content revision').toBe(4);
    expect(history('mig'), '§5.1: a migration fabricates no history').toEqual([]);
  });

  it('changed between the read and the rewrite: the newer file is left untouched', () => {
    legacy('race');
    let theirs = '';
    hooks.afterMigrate = () => { if (!theirs) theirs = bumpOriginal('race', 5); };
    new IndexLoader(DIR, new ClassificationService()).load();
    expect(theirs, 'the hook ran').not.toBe('');
    expect(text(file('race')), 'the stale migrated read overwrote a newer record').toBe(theirs);
  });

  it('read-only load: no rewrite at all', () => {
    process.env.INDEX_SERVER_MUTATION = '0';
    reloadRuntimeConfig();
    legacy('ro');
    const before = text(file('ro'));
    new IndexLoader(DIR, new ClassificationService()).load();
    expect(text(file('ro'))).toBe(before);
  });
});
