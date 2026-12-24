/**
 * #682 / Epic #668 S1: contentRevision + expectedRevision compare-and-swap at
 * the store layer, on BOTH backends (TS-10: the real JsonFileStore and
 * SqliteStore, no stand-ins).
 *
 * Contract under test (docs: design_668_revision_history.md, S0):
 *  - every row carries an integer contentRevision >= 1; the store assigns it
 *  - it bumps only when the canonical content projection changes, so a no-op
 *    or telemetry-only write keeps the revision
 *  - write(entry, { expectedRevision }) refuses with PreconditionFailedError and
 *    writes nothing when the stored revision differs or the row is missing
 *  - legacy rows/files with no revision read as 1 (no fabricated history)
 *
 * The cross-process race lives in contentRevisionRace.spec.ts.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import { PreconditionFailedError, contentHash, CONTENT_FIELD_CLASS } from '../../../services/storage/contentRevision';
import type { IInstructionStore } from '../../../services/storage/types';
import type { InstructionEntry } from '../../../models/instruction';
import { migrateInstructionRecord, SCHEMA_VERSION } from '../../../versioning/schemaVersion';
import { RECORD_PROPERTY_KEYS } from '../../../schemas/instructionSchema';

const dirs: string[] = [];
const open: IInstructionStore[] = [];
afterEach(() => {
  for (const s of open.splice(0)) { try { s.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } }
});

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cas682-'));
  dirs.push(d);
  return d;
}

function entry(id: string, extra: Partial<InstructionEntry> = {}): InstructionEntry {
  const now = '2026-11-14T00:00:00.000Z';
  return {
    id, title: `T ${id}`, body: `body of ${id}`, priority: 50, audience: 'all', requirement: 'optional',
    categories: ['general'], contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: SCHEMA_VERSION,
    createdAt: now, updatedAt: now, version: '1.0.0', status: 'approved', owner: 'tester',
    ...extra,
  } as InstructionEntry;
}

type Backend = { name: string; make: () => { store: IInstructionStore; reopen: () => IInstructionStore; dir: string; dbPath?: string } };
const BACKENDS: Backend[] = [
  { name: 'json', make: () => {
    const dir = tmpDir();
    const store = new JsonFileStore(dir); open.push(store);
    return { store, dir, reopen: () => { const s = new JsonFileStore(dir); open.push(s); return s; } };
  } },
  { name: 'sqlite', make: () => {
    const dir = tmpDir(); const dbPath = path.join(dir, 'index.db');
    const store = new SqliteStore(dbPath); open.push(store);
    return { store, dir, dbPath, reopen: () => { const s = new SqliteStore(dbPath); open.push(s); return s; } };
  } },
];

describe.each(BACKENDS)('#682 contentRevision CAS — $name backend', ({ make }) => {
  it('a new row gets contentRevision 1 and write() reports it', () => {
    const { store, reopen } = make();
    const out = store.write(entry('a'));
    expect(out).toEqual({ contentRevision: 1, contentChanged: true });
    expect(store.get('a')?.contentRevision).toBe(1);
    expect(reopen().get('a')?.contentRevision, 'the revision was not persisted').toBe(1);
  });

  it('a content change bumps the revision by exactly one', () => {
    const { store, reopen } = make();
    store.write(entry('a'));
    const out = store.write(entry('a', { body: 'changed body' }));
    expect(out).toEqual({ contentRevision: 2, contentChanged: true });
    expect(reopen().get('a')?.contentRevision).toBe(2);
  });

  it('a no-op rewrite (only updatedAt moves) keeps the revision', () => {
    const { store, reopen } = make();
    store.write(entry('a'));
    const out = store.write(entry('a', { updatedAt: '2026-11-15T00:00:00.000Z' }));
    expect(out).toEqual({ contentRevision: 1, contentChanged: false });
    const back = reopen().get('a');
    expect(back?.contentRevision).toBe(1);
    expect(back?.updatedAt, 'the no-op write must still persist the row').toBe('2026-11-15T00:00:00.000Z');
  });

  it('a telemetry-only write (usage counters, signals) keeps the revision', () => {
    const { store } = make();
    store.write(entry('a'));
    const out = store.write(entry('a', {
      usageCount: 9, retrievedCount: 7, appliedCount: 2, lastUsedAt: '2026-11-14T01:00:00.000Z',
      lastRetrievedAt: '2026-11-14T01:00:00.000Z', lastAppliedAt: '2026-11-14T01:00:00.000Z', firstSeenTs: '2026-11-01T00:00:00.000Z',
    }));
    expect(out.contentChanged).toBe(false);
    expect(out.contentRevision).toBe(1);
  });

  it('a metadata/governance change bumps the revision (owner, categories, priority)', () => {
    const { store } = make();
    store.write(entry('a'));
    expect(store.write(entry('a', { owner: 'someone-else' })).contentRevision).toBe(2);
    expect(store.write(entry('a', { owner: 'someone-else', categories: ['general', 'extra'] })).contentRevision).toBe(3);
    expect(store.write(entry('a', { owner: 'someone-else', categories: ['general', 'extra'], priority: 10 })).contentRevision).toBe(4);
  });

  it('a caller-supplied contentRevision is ignored: the store is the only authority', () => {
    const { store } = make();
    store.write(entry('a', { contentRevision: 41 } as Partial<InstructionEntry>));
    expect(store.get('a')?.contentRevision).toBe(1);
    expect(store.write(entry('a', { body: 'x', contentRevision: 99 } as Partial<InstructionEntry>)).contentRevision).toBe(2);
  });

  it('expectedRevision that matches the stored revision writes and bumps', () => {
    const { store } = make();
    store.write(entry('a'));
    expect(store.write(entry('a', { body: 'v2' }), { expectedRevision: 1 }).contentRevision).toBe(2);
  });

  it('a stale expectedRevision throws precondition_failed and writes NOTHING', () => {
    const { store, reopen } = make();
    store.write(entry('a'));
    store.write(entry('a', { body: 'v2' }));
    let caught: unknown;
    try { store.write(entry('a', { body: 'lost update' }), { expectedRevision: 1 }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(PreconditionFailedError);
    const err = caught as PreconditionFailedError;
    expect(err.code).toBe('precondition_failed');
    expect(err.expectedRevision).toBe(1);
    expect(err.actualRevision).toBe(2);
    const back = reopen().get('a');
    expect(back?.body, 'a refused write must not reach the disk').toBe('v2');
    expect(back?.contentRevision).toBe(2);
  });

  it('expectedRevision against a missing row throws with actualRevision null', () => {
    const { store, reopen } = make();
    let caught: unknown;
    try { store.write(entry('ghost'), { expectedRevision: 1 }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(PreconditionFailedError);
    expect((caught as PreconditionFailedError).actualRevision).toBeNull();
    expect(reopen().get('ghost')).toBeNull();
  });

  it('CAS reads the PERSISTED revision, not this handle\'s cache (another writer moved it)', () => {
    const { store, reopen } = make();
    store.write(entry('a'));
    const other = reopen();
    other.write(entry('a', { body: 'written by another handle' }));
    // `store` still caches revision 1; the CAS must compare against the disk/DB.
    expect(() => store.write(entry('a', { body: 'stale writer' }), { expectedRevision: 1 })).toThrow(PreconditionFailedError);
  });

  it('createOnly still refuses an existing id', () => {
    const { store } = make();
    store.write(entry('a'));
    expect(() => store.write(entry('a'), { createOnly: true })).toThrow();
    expect(store.get('a')?.contentRevision).toBe(1);
  });

  it('createdAt is a snapshot field, not content: changing it does not bump (#793 T4a)', () => {
    const { store } = make();
    store.write(entry('a'));
    expect(store.write(entry('a', { createdAt: '2020-01-01T00:00:00.000Z' })).contentChanged).toBe(false);
  });

  it('expectedRevision 0 means "no active record": creates when absent, refuses when present (#793 T4f)', () => {
    const { store } = make();
    expect(store.write(entry('a'), { expectedRevision: 0 }).contentRevision).toBe(1);
    let caught: unknown;
    try { store.write(entry('a', { body: 'second create' }), { expectedRevision: 0 }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(PreconditionFailedError);
    expect((caught as PreconditionFailedError).actualRevision).toBe(1);
    expect(store.get('a')?.body).toBe('body of a');
  });

  // ── contentRevision never goes backwards (#793 Trinity B1, Morpheus T5) ──
  it('re-creating an id that is archived numbers past the archived revision', () => {
    const { store } = make();
    store.write(entry('x')); store.write(entry('x', { body: 'v2' })); store.write(entry('x', { body: 'v3' }));
    store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });
    expect(store.write(entry('x', { body: 'new life' })).contentRevision, 'a re-created id reused an archived number (ABA)').toBe(4);
  });

  it('re-creating an id after an active purge numbers past the purged revision (high-water mark)', () => {
    const { store, reopen } = make();
    store.write(entry('x')); store.write(entry('x', { body: 'v2' }));
    store.remove('x');
    expect(reopen().write(entry('x', { body: 'after purge' })).contentRevision, 'a purged id restarted at 1 (ABA)').toBe(3);
  });

  it('re-creating an id after an archive purge numbers past the purged archived revision', () => {
    const { store } = make();
    store.write(entry('x')); store.write(entry('x', { body: 'v2' }));
    store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });
    store.purge('x');
    expect(store.write(entry('x', { body: 'after purge' })).contentRevision).toBe(3);
  });

  it('restore with overwrite never reuses a number the active entry already had', () => {
    const { store } = make();
    store.write(entry('x')); store.write(entry('x', { body: 'v2' }));               // 2
    store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });       // archived @2
    store.write(entry('x', { body: 'recreated' }));                                   // 3
    store.write(entry('x', { body: 'recreated v2' }));                                // 4
    const restored = store.restore('x', 'overwrite');
    expect(restored.contentRevision, 'restore-overwrite reused a live number (ABA)').toBe(5);
    expect(store.get('x')?.contentRevision).toBe(5);
    expect(store.write(entry('x', { body: 'post-restore' }), { expectedRevision: 5 }).contentRevision).toBe(6);
  });

  it('restore in reject mode also renumbers: 1 + high-water (design §5.1)', () => {
    const { store } = make();
    store.write(entry('x')); store.write(entry('x', { body: 'v2' }));
    store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });
    expect(store.restore('x').contentRevision).toBe(3);
  });

  it('updateArchived bumps the archived revision on a material change only', () => {
    const { store } = make();
    store.write(entry('x'));
    const archived = store.archive('x', { archiveReason: 'manual', archiveSource: 'archive' });
    expect(store.updateArchived({ ...archived, updatedAt: '2030-01-01T00:00:00.000Z' }).contentRevision).toBe(1);
    expect(store.updateArchived({ ...archived, title: 'edited while archived' }).contentRevision).toBe(2);
    expect(store.getArchived('x')?.contentRevision).toBe(2);
  });

  it('preserveRevision (migration-only) keeps the source revision verbatim', () => {
    const { store, reopen } = make();
    const out = store.write(entry('m', { contentRevision: 7 } as Partial<InstructionEntry>), { preserveRevision: true });
    expect(out.contentRevision).toBe(7);
    expect(reopen().get('m')?.contentRevision).toBe(7);
  });
});

describe('#682 legacy data migrates to contentRevision 1 (no fabricated history)', () => {
  it('sqlite: a DB created before the column existed reads every row as revision 1', () => {
    const dir = tmpDir(); const dbPath = path.join(dir, 'legacy.db');
    const s = new SqliteStore(dbPath); s.write(entry('old')); s.close();
    const db = new DatabaseSync(dbPath);
    db.exec('ALTER TABLE instructions DROP COLUMN content_revision');
    db.close();
    const reopened = new SqliteStore(dbPath); open.push(reopened);
    expect(reopened.get('old')?.contentRevision).toBe(1);
    expect(reopened.write(entry('old', { body: 'first edit after upgrade' }), { expectedRevision: 1 }).contentRevision).toBe(2);
  });

  it('json: a file with no contentRevision is revision 1 for CAS', () => {
    const dir = tmpDir();
    const legacy = entry('old') as unknown as Record<string, unknown>;
    delete legacy.contentRevision; legacy.schemaVersion = '9';
    fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify(legacy, null, 2));
    const store = new JsonFileStore(dir); open.push(store);
    expect(store.write(entry('old', { body: 'first edit after upgrade' }), { expectedRevision: 1 }).contentRevision).toBe(2);
  });

  it('migrateInstructionRecord: v9 → v10 stamps contentRevision 1 and is idempotent', () => {
    const rec = { ...entry('x'), schemaVersion: '9' } as unknown as Record<string, unknown>;
    delete rec.contentRevision;
    const first = migrateInstructionRecord(rec);
    expect(SCHEMA_VERSION).toBe('10');
    expect(first.changed).toBe(true);
    expect(rec.contentRevision).toBe(1);
    expect(rec.schemaVersion).toBe('10');
    const second = migrateInstructionRecord(rec);
    expect(second.changed, 'a second migration pass must be a no-op').toBe(false);
    expect(rec.contentRevision).toBe(1);
  });

  it('migrateInstructionRecord keeps an existing valid revision and repairs an invalid one', () => {
    const keep = { ...entry('k'), contentRevision: 5 } as unknown as Record<string, unknown>;
    migrateInstructionRecord(keep);
    expect(keep.contentRevision).toBe(5);
    const bad = { ...entry('b'), contentRevision: 0 } as unknown as Record<string, unknown>;
    expect(migrateInstructionRecord(bad).changed).toBe(true);
    expect(bad.contentRevision).toBe(1);
  });

  it('migrateInstructionRecord leaves a current-version record without contentRevision unchanged (absent reads as 1)', () => {
    const rec = { ...entry('c') } as unknown as Record<string, unknown>;
    delete rec.contentRevision;
    expect(migrateInstructionRecord(rec).changed).toBe(false);
    expect('contentRevision' in rec).toBe(false);
  });
});

describe('#682 canonical content projection', () => {
  it('classifies every property of the persisted instruction schema', () => {
    const unclassified = [...RECORD_PROPERTY_KEYS].filter(k => !(k in CONTENT_FIELD_CLASS));
    expect(unclassified, 'new schema fields must be classified in CONTENT_FIELD_CLASS (contentRevision.ts; see contentFieldClassGuard.spec.ts)').toEqual([]);
    const stale = Object.keys(CONTENT_FIELD_CLASS).filter(k => !RECORD_PROPERTY_KEYS.has(k));
    expect(stale, 'classified fields that no longer exist in the schema').toEqual([]);
  });

  it('treats undefined, null and [] as absent, and ignores key order', () => {
    const a = entry('p', { teamIds: [], links: undefined, changeLog: [] });
    const b = { ...entry('p') } as InstructionEntry;
    delete (b as Partial<InstructionEntry>).teamIds;
    expect(contentHash(a)).toBe(contentHash(b));
    const reordered = Object.fromEntries(Object.entries(entry('p')).reverse()) as unknown as InstructionEntry;
    expect(contentHash(reordered)).toBe(contentHash(entry('p')));
  });

  it('excluded fields do not move the hash; content fields do', () => {
    const base = contentHash(entry('p'));
    expect(contentHash(entry('p', { updatedAt: '2030-01-01T00:00:00.000Z', usageCount: 3, sourceHash: 'b'.repeat(64) }))).toBe(base);
    expect(contentHash(entry('p', { semanticSummary: 'new' }))).not.toBe(base);
    expect(contentHash(entry('p', { extensions: { a: 1 } }))).not.toBe(base);
  });
});
