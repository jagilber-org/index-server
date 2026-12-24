/**
 * #794: the IndexLoader content-hash memo (INDEX_SERVER_MEMOIZE_HASH) must
 * answer for a file whose mtime/size changed while its content did not, and
 * must never serve an entry other than the one a fresh parse of the current
 * bytes would produce.
 *
 * The stored hash was sha256(JSON.stringify(normalized)) while the check hashed
 * the raw file bytes, so the path only hit for a file that was byte-identical to
 * the compact JSON of its own normalized entry.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { IndexLoader } from '../../services/indexLoader';
import { ClassificationService } from '../../services/classificationService';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { SCHEMA_VERSION } from '../../versioning/schemaVersion';
import type { InstructionEntry } from '../../models/instruction';

const MEMO_ENV = ['INDEX_SERVER_MEMOIZE', 'INDEX_SERVER_MEMOIZE_HASH'] as const;
const NOW = '2026-10-01T00:00:00.000Z';

function entry(id: string, body = `body-${id}`): Record<string, unknown> {
  return {
    id, title: `Entry ${id}`, body, priority: 50, audience: 'all', requirement: 'recommended',
    categories: ['test'], contentType: 'instruction', schemaVersion: SCHEMA_VERSION, createdAt: NOW, updatedAt: NOW,
    changeLog: [{ version: '1.0.0', changedAt: NOW, summary: 'initial' }],
  };
}

type Memo = Map<string, { buildSig: string }>;
const memo = (): Memo | undefined => (globalThis as unknown as { __MCP_INDEX_SERVER_MEMO?: Memo }).__MCP_INDEX_SERVER_MEMO;
const resetMemo = () => { delete (globalThis as Record<string, unknown>).__MCP_INDEX_SERVER_MEMO; };

/**
 * New mtime, same bytes: the mtime/size memo misses, only the content hash can answer.
 * Each call moves a further 10 s on. Two writes in one millisecond (seen on the Linux
 * runner) otherwise end on the same touched mtime, and with equal sizes the mtime/size
 * memo then answers for the previous content, which is not what these rows test.
 */
let touchCount = 0;
function touch(file: string): void {
  const st = fs.statSync(file);
  touchCount += 1;
  fs.utimesSync(file, st.atime, new Date(Math.floor(st.mtimeMs) + touchCount * 10_000));
}

function counted() {
  const classifier = new ClassificationService();
  const validate = vi.spyOn(classifier, 'validate');
  return { classifier, validate };
}

// The writing loader leaves its own _skipped.json in the dir; only the instruction file matters here.
const reasons = (r: ReturnType<IndexLoader['load']>) => r.debug?.trace?.filter(d => !d.file.startsWith('_')).map(d => d.reason);

describe('#794: IndexLoader content-hash memo', () => {
  let dir: string;
  const saved: Partial<Record<(typeof MEMO_ENV)[number], string>> = {};

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx794-'));
    for (const k of MEMO_ENV) saved[k] = process.env[k];
    process.env.INDEX_SERVER_MEMOIZE = '1';
    process.env.INDEX_SERVER_MEMOIZE_HASH = '1';
    reloadRuntimeConfig();
    resetMemo();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of MEMO_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    resetMemo();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows lock */ }
  });

  // H1: every on-disk spelling the writers and editors produce hits after a touch.
  const FORMATS: Array<[string, (o: Record<string, unknown>) => string]> = [
    ['pretty-printed (2-space)', o => JSON.stringify(o, null, 2)],
    ['compact', o => JSON.stringify(o)],
    ['pretty-printed CRLF', o => JSON.stringify(o, null, 2).replace(/\n/g, '\r\n')],
    ['UTF-8 BOM', o => '\uFEFF' + JSON.stringify(o, null, 2)],
  ];
  it.each(FORMATS)('H1 %s: unchanged content with a new mtime is a hash hit, with no revalidation', (_label, render) => {
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, render(entry('a')), 'utf8');
    const first = new IndexLoader(dir, new ClassificationService(), { fileTrace: true }).load();
    expect(first.entries.map(e => e.id), 'precondition: accepted').toEqual(['a']);

    touch(file);
    const { classifier, validate } = counted();
    const second = new IndexLoader(dir, classifier, { fileTrace: true }).load();
    expect(reasons(second)).toEqual(['hash-cache-hit']);
    expect(second.summary?.hashHits).toBe(1);
    expect(validate).not.toHaveBeenCalled();
    expect(second.entries).toEqual(first.entries);
  });

  // H1b: the check hashes the same decoded text the store hashed, so a file that is not valid UTF-8
  // (a cp1252 editor save) hits too; hashing the raw bytes on one side only would miss it forever.
  it('H1b a file with a non-UTF-8 byte is a hash hit after a touch', () => {
    const file = path.join(dir, 'latin1.json');
    fs.writeFileSync(file, Buffer.from(JSON.stringify(entry('latin1', 'caf\xe9 body'), null, 2), 'latin1'));
    const first = new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    expect(first.entries.map(e => e.id), 'precondition: accepted').toEqual(['latin1']);

    touch(file);
    const second = new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load();
    expect(reasons(second)).toEqual(['hash-cache-hit']);
    expect(second.entries).toEqual(first.entries);
  });

  // H2: a file the normalizer rewrites in memory is served exactly as a fresh parse produces it.
  it('H2 normalizer-changed file: the hit serves what a fresh parse of the same bytes produces', () => {
    const file = path.join(dir, 'Legacy.Entry.json');
    fs.writeFileSync(file, JSON.stringify({
      ...entry('Legacy.Entry'), audience: 'developers', requirement: 'MUST', categories: ['Foo Bar', 'foo-bar', 'Baz'],
    }, null, 2), 'utf8');
    const first = new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load();
    expect(first.entries[0], 'precondition: the normalizer changed it').toMatchObject({ id: 'legacy-entry', audience: 'group', requirement: 'mandatory' });

    touch(file);
    const second = new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load();
    expect(reasons(second)).toEqual(['hash-cache-hit']);

    resetMemo();
    const fresh = new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load();
    expect(reasons(fresh), 'precondition: a real parse').toEqual([undefined]);
    // The normalizer stamps review dates from the clock when the file has none; a memo hit keeps the
    // stamps of the parse that produced the entry, as an mtime hit always has. Everything else is the file's.
    const CLOCK = ['lastReviewedAt', 'nextReviewDue'] as const;
    const fromFile = (es: InstructionEntry[]) => es.map(e => { const c: Record<string, unknown> = { ...e }; for (const k of CLOCK) delete c[k]; return c; });
    expect(fromFile(second.entries)).toEqual(fromFile(fresh.entries));
    for (const k of CLOCK) expect(second.entries[0][k], k).toBe(first.entries[0][k]);
  });

  // H3: changed content never hits, whatever the size does.
  it.each([
    ['same size', 'body-b'],
    ['different size', 'body-b-longer'],
  ])('H3 changed content (%s) is reparsed and the new body served', (_label, newBody) => {
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, JSON.stringify(entry('a', 'body-a'), null, 2), 'utf8');
    new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();

    fs.writeFileSync(file, JSON.stringify(entry('a', newBody), null, 2), 'utf8');
    touch(file);
    const { classifier, validate } = counted();
    const second = new IndexLoader(dir, classifier, { noWrites: true, fileTrace: true }).load();
    expect(reasons(second)).toEqual([undefined]);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(second.entries.map(e => e.body)).toEqual([newBody]);
  });

  it('H3b content made schema-invalid is rejected, not served from the memo', () => {
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, JSON.stringify(entry('a'), null, 2), 'utf8');
    new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();

    fs.writeFileSync(file, JSON.stringify({ ...entry('a'), priority: 'high', contentType: 42 }, null, 2), 'utf8');
    touch(file);
    const second = new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load();
    expect(second.entries).toEqual([]);
    expect(second.errors.map(e => e.file)).toEqual(['a.json']);
  });

  // H4: ABA — the memo answers for the content it last parsed, not for any content it once saw.
  it('H4 content reverted to an earlier version serves the earlier version', () => {
    const file = path.join(dir, 'a.json');
    const a = JSON.stringify(entry('a', 'version-a'), null, 2);
    fs.writeFileSync(file, a, 'utf8');
    new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    fs.writeFileSync(file, JSON.stringify(entry('a', 'version-b'), null, 2), 'utf8');
    touch(file);
    expect(new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load().entries.map(e => e.body)).toEqual(['version-b']);

    fs.writeFileSync(file, a, 'utf8');
    touch(file);
    const third = new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load();
    expect(reasons(third)).toEqual([undefined]);
    expect(third.entries.map(e => e.body)).toEqual(['version-a']);
  });

  // H5: a memo entry from another build (schema version / normalizer) must miss.
  it('H5 a buildSig mismatch misses and the file is revalidated', () => {
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, JSON.stringify(entry('a'), null, 2), 'utf8');
    new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    const cached = memo()?.get(file);
    expect(cached, 'precondition: memoized').toBeDefined();
    cached!.buildSig = 'schema:0';

    touch(file);
    const { classifier, validate } = counted();
    const second = new IndexLoader(dir, classifier, { noWrites: true, fileTrace: true }).load();
    expect(reasons(second)).toEqual([undefined]);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(memo()?.get(file)?.buildSig).toBe(`schema:${SCHEMA_VERSION};body:50000;split:false`); // re-stamped (H9 adds the settings)
  });

  // H6: a hash hit refreshes the memo's stat, so the next load needs no hashing.
  it('H6 after a hash hit the next unchanged load is an mtime/size hit', () => {
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, JSON.stringify(entry('a'), null, 2), 'utf8');
    new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    touch(file);
    expect(reasons(new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load()), 'precondition').toEqual(['hash-cache-hit']);

    const third = new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load();
    expect(reasons(third)).toEqual(['cache-hit']);
  });

  // H7: a write landing after the loader read the file must not be memoized under the old entry.
  it.each([['hash memo on', '1'], ['hash memo off', '0']])('H7 (%s) a write between the parse read and the memo store is served on the next load', (_label, hashFlag) => {
    process.env.INDEX_SERVER_MEMOIZE_HASH = hashFlag;
    reloadRuntimeConfig();
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, JSON.stringify(entry('a', 'race-old-body'), null, 2), 'utf8');
    const realParse = JSON.parse.bind(JSON);
    let fired = false;
    vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      if (!fired && typeof text === 'string' && text.includes('race-old-body')) {
        fired = true;
        fs.writeFileSync(file, JSON.stringify(entry('a', 'race-new-body-longer'), null, 2), 'utf8');
      }
      return realParse(text, reviver);
    });
    const first = new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    vi.restoreAllMocks();
    expect(fired, 'precondition: the write landed mid-load').toBe(true);
    expect(first.entries.map(e => e.body), 'precondition: the first load read the old bytes').toEqual(['race-old-body']);

    const second = new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    expect(second.entries.map(e => e.body)).toEqual(['race-new-body-longer']);
  });

  // H7b: the stat a hash hit refreshes the memo to must be one taken before the hashed read.
  it('H7b a write landing after the hash read of a hit is served on the next load', () => {
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, JSON.stringify(entry('a', 'race-old-body'), null, 2), 'utf8');
    new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    touch(file);

    const realRead = fs.readFileSync.bind(fs) as (...a: unknown[]) => unknown;
    let fired = false;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
      const got = realRead(...args);
      if (!fired && args[0] === file && args[1] === 'utf8') {
        fired = true;
        fs.writeFileSync(file, JSON.stringify(entry('a', 'race-new-body-longer'), null, 2), 'utf8');
      }
      return got;
    }) as typeof fs.readFileSync);
    const second = new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load();
    vi.restoreAllMocks();
    expect(fired, 'precondition: the write landed after the hashed read').toBe(true);
    expect(reasons(second), 'precondition: a hash hit on the old bytes').toEqual(['hash-cache-hit']);
    expect(second.entries.map(e => e.body)).toEqual(['race-old-body']);

    const third = new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    expect(third.entries.map(e => e.body)).toEqual(['race-new-body-longer']);
  });

  // H8: callers mutate what load() returns (instructions.add pushes onto a copy of the live
  // entry's changeLog). That must not leak into what later memo hits serve.
  it.each([
    ['mtime hit', false],
    ['hash hit', true],
  ])('H8 (%s) in-place mutation of a returned entry does not reach later memo hits', (_label, doTouch) => {
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, JSON.stringify(entry('a'), null, 2), 'utf8');
    const first = new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    const pristine = structuredClone(first.entries);
    const mutate = (e: InstructionEntry) => {
      (e.changeLog as Array<Record<string, unknown>>).push({ version: '9.9.9', changedAt: NOW, summary: 'phantom' });
      e.categories.push('phantom');
    };
    mutate(first.entries[0]);

    if (doTouch) touch(file);
    const second = new IndexLoader(dir, new ClassificationService(), { noWrites: true, fileTrace: true }).load();
    expect(reasons(second), 'precondition: served from the memo').toEqual([doTouch ? 'hash-cache-hit' : 'cache-hit']);
    expect(second.entries).toEqual(pristine);

    // and a mutation of a memo-served entry does not reach the one after it
    mutate(second.entries[0]);
    const third = new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
    expect(third.entries).toEqual(pristine);
  });

  // H9: normalization also depends on runtime config: the body limit truncates, and auto-split
  // replaces an oversized entry with parts. An entry memoized under one setting must not be served
  // under another (in-process reloadRuntimeConfig), on either memo path.
  describe('H9: the memo is keyed by the runtime settings normalization reads', () => {
    const CFG = ['INDEX_SERVER_BODY_WARN_LENGTH', 'INDEX_SERVER_AUTO_SPLIT_OVERSIZED'] as const;
    const savedCfg: Partial<Record<(typeof CFG)[number], string>> = {};
    beforeEach(() => { for (const k of CFG) savedCfg[k] = process.env[k]; });
    afterEach(() => { for (const k of CFG) { if (savedCfg[k] === undefined) delete process.env[k]; else process.env[k] = savedCfg[k]; } });
    const setCfg = (cfg: Partial<Record<(typeof CFG)[number], string>>) => { Object.assign(process.env, cfg); reloadRuntimeConfig(); };

    it.each([
      ['mtime path', false],
      ['hash path', true],
    ])('H9 (%s) a raised INDEX_SERVER_BODY_WARN_LENGTH serves the full body, not the one truncated to the old limit', (_label, doTouch) => {
      const file = path.join(dir, 'a.json');
      fs.writeFileSync(file, JSON.stringify(entry('a', 'x'.repeat(1500)), null, 2), 'utf8');
      setCfg({ INDEX_SERVER_BODY_WARN_LENGTH: '1000' });
      const first = new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
      expect(first.entries.map(e => e.body.length), 'precondition: truncated to the 1000 limit').toEqual([1000]);

      setCfg({ INDEX_SERVER_BODY_WARN_LENGTH: '2000' });
      if (doTouch) touch(file);
      const second = new IndexLoader(dir, new ClassificationService(), { noWrites: true }).load();
      expect(second.entries.map(e => e.body.length), 'a memo hit served the body truncated to the old limit').toEqual([1500]);
    });

    it('H9b turning INDEX_SERVER_AUTO_SPLIT_OVERSIZED on splits an entry the memo holds truncated', () => {
      const file = path.join(dir, 'a.json');
      fs.writeFileSync(file, JSON.stringify(entry('a', 'para one. '.repeat(150)), null, 2), 'utf8');
      setCfg({ INDEX_SERVER_BODY_WARN_LENGTH: '1000', INDEX_SERVER_AUTO_SPLIT_OVERSIZED: '0' });
      const first = new IndexLoader(dir, new ClassificationService()).load();
      expect(first.entries.length, 'precondition: one entry, not split').toBe(1);
      expect(first.entries[0].body.length, 'precondition: truncated to the 1000 limit').toBeLessThanOrEqual(1000);

      setCfg({ INDEX_SERVER_AUTO_SPLIT_OVERSIZED: '1' });
      const second = new IndexLoader(dir, new ClassificationService()).load();
      expect(second.entries.length, `a memo hit served the truncated original: ${JSON.stringify(second.entries.map(e => e.id))}`).toBeGreaterThan(1);
    });
  });
});
