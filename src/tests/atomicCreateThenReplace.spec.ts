/**
 * A file created through atomicCreateJson must be replaceable by atomicWriteJson
 * right away. That is the create-then-update sequence of every content path:
 * index_add (createOnly, jsonCasWrite.ts:172), then patch/import/groom/repair.
 *
 * Measured on Windows 11 (main f97037f, raw fs, no product code):
 *  - publish by writeFileSync, then tmp+rename over it: 0/500 EPERM
 *  - publish by tmp+rename, then tmp+rename over it:   0/500 EPERM
 *  - publish by tmp+link+unlink (atomicCreateJson):     9/500 and 9/500 EPERM,
 *    held 542-1357 ms in one run, past 2 s in the next, and >10 s once.
 * revisionCaptureRouting.spec.ts failed 7 of 12 solo runs. Each failure was
 * `EPERM ... rename` at atomicFs.ts:55 on an id that create() had just
 * published through index_add.
 *
 * The fault is modelled as the OS shows it: a rename over a link-published
 * destination fails EPERM for the rest of the test (the hold is longer than any
 * retry budget), and a rename over any other destination succeeds. The sync
 * retry loop (atomicFs.ts:66-68) also retries with no wait between attempts.
 * The second row pins that separately, using a short hold in time.
 *
 * Create stays create-if-absent without the link, under the caller's lock: rows
 * pin that an existing file is refused, and that creators racing in separate
 * processes under the id's catalog lock leave exactly one winner whose content
 * is never overwritten. That guarantee is the caller's, not atomicFs's: one row
 * shows two unserialized creators both succeed, and the last row lists every
 * production call site with the lock it runs under.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { buildSync } from 'esbuild';
import ts from 'typescript';
import { atomicCreateJson, atomicWriteJson } from '../services/atomicFs.js';
import { reloadRuntimeConfig } from '../config/runtimeConfig.js';

const DIR = path.join(process.cwd(), 'tmp', 'atomic-create-replace');
const TARGET = path.join(DIR, 'entry.json');
const KEYS = ['INDEX_SERVER_ATOMIC_WRITE_RETRIES', 'INDEX_SERVER_ATOMIC_WRITE_BACKOFF_MS'] as const;
const saved: Record<string, string | undefined> = {};
const eperm = (from: fs.PathLike, to: fs.PathLike): Error =>
  Object.assign(new Error(`EPERM: operation not permitted, rename '${String(from)}' -> '${String(to)}'`), { code: 'EPERM' });

describe('atomicCreateJson then atomicWriteJson on Windows-style destination holds', () => {
  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    // The shipped defaults, pinned: 5 attempts, 10 ms base backoff.
    process.env.INDEX_SERVER_ATOMIC_WRITE_RETRIES = '5';
    process.env.INDEX_SERVER_ATOMIC_WRITE_BACKOFF_MS = '10';
    reloadRuntimeConfig();
    fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(DIR, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    reloadRuntimeConfig();
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  it('a created entry can be replaced at once when the OS holds link-published files', () => {
    const realLink = fs.linkSync;
    const realRename = fs.renameSync;
    const linkPublished = new Set<string>();
    vi.spyOn(fs, 'linkSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      realLink(from, to);
      linkPublished.add(path.resolve(String(to)));
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      if (linkPublished.has(path.resolve(String(to)))) throw eperm(from, to);
      return realRename(from, to);
    });

    atomicCreateJson(TARGET, { v: 1 });
    expect(JSON.parse(fs.readFileSync(TARGET, 'utf8')), 'the create landed').toEqual({ v: 1 });

    expect(() => atomicWriteJson(TARGET, { v: 2 }), 'update right after create').not.toThrow();
    expect(JSON.parse(fs.readFileSync(TARGET, 'utf8'))).toEqual({ v: 2 });
    expect(fs.readdirSync(DIR).filter(n => n.endsWith('.tmp')), 'no temp file left behind').toEqual([]);
  });

  it('the sync retry waits between attempts, so a 40 ms hold clears within the default budget', () => {
    fs.writeFileSync(TARGET, JSON.stringify({ v: 1 }));
    const realRename = fs.renameSync;
    let first = 0; let attempts = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      if (path.resolve(String(to)) !== path.resolve(TARGET)) return realRename(from, to);
      attempts++;
      if (!first) first = Date.now();
      if (Date.now() - first < 40) throw eperm(from, to);
      return realRename(from, to);
    });

    expect(() => atomicWriteJson(TARGET, { v: 2 })).not.toThrow();
    expect(JSON.parse(fs.readFileSync(TARGET, 'utf8'))).toEqual({ v: 2 });
    expect(attempts, 'it retried').toBeGreaterThan(1);
    expect(fs.readdirSync(DIR).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });

  it('still gives up (EPERM, original intact, no temp left, bounded) when a hold outlasts the budget', () => {
    fs.writeFileSync(TARGET, JSON.stringify({ v: 1 }));
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      if (path.resolve(String(to)) === path.resolve(TARGET)) throw eperm(from, to);
      return realRename(from, to);
    });
    const t0 = Date.now();
    expect(() => atomicWriteJson(TARGET, { v: 2 })).toThrow(/EPERM/);
    expect(Date.now() - t0, 'bounded: does not wait out the hold').toBeLessThan(2_000);
    expect(JSON.parse(fs.readFileSync(TARGET, 'utf8'))).toEqual({ v: 1 });
    expect(fs.readdirSync(DIR).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });

  it('create refuses an existing file: EEXIST at once, the existing content intact, no temp left', () => {
    fs.writeFileSync(TARGET, JSON.stringify({ v: 1 }));
    const rename = vi.spyOn(fs, 'renameSync');
    let err: NodeJS.ErrnoException | undefined;
    try { atomicCreateJson(TARGET, { v: 2 }); } catch (e) { err = e as NodeJS.ErrnoException; }
    expect(err?.code).toBe('EEXIST');
    expect(rename, 'nothing published over it').not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(TARGET, 'utf8'))).toEqual({ v: 1 });
    expect(fs.readdirSync(DIR).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });

  it('create never publishes over a destination it cannot stat (EPERM, as a delete-pending file shows on Windows)', () => {
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === path.resolve(TARGET)) throw Object.assign(new Error(`EPERM: operation not permitted, lstat '${String(p)}'`), { code: 'EPERM' });
      return (realLstat as (...a: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.lstatSync);
    const rename = vi.spyOn(fs, 'renameSync');
    expect(() => atomicCreateJson(TARGET, { v: 2 })).toThrow(/EPERM/);
    expect(rename, 'nothing published while the destination could not be seen').not.toHaveBeenCalled();
    expect(fs.existsSync(TARGET)).toBe(false);
    expect(fs.readdirSync(DIR).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });

  it('create is not exclusive without the caller\'s lock: a creator interleaved between check and rename is replaced, no EEXIST', () => {
    // The documented precondition, shown: B runs between A's existence check and
    // A's rename. Both pass the check, both "succeed", and A replaces B. If create
    // ever becomes exclusive by itself (link, O_EXCL), A gets EEXIST here and the
    // precondition in atomicFs.ts should be revisited along with this row.
    const realRename = fs.renameSync;
    let interleaved = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      if (!interleaved && path.resolve(String(to)) === path.resolve(TARGET)) {
        interleaved = true;
        atomicCreateJson(TARGET, { by: 'B' });
        expect(JSON.parse(fs.readFileSync(TARGET, 'utf8')), 'B published first').toEqual({ by: 'B' });
      }
      return realRename(from, to);
    });
    expect(() => atomicCreateJson(TARGET, { by: 'A' }), 'A is not refused').not.toThrow();
    expect(interleaved).toBe(true);
    expect(JSON.parse(fs.readFileSync(TARGET, 'utf8')), 'B was replaced').toEqual({ by: 'A' });
    expect(fs.readdirSync(DIR).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });
});

/**
 * The precondition, per caller: every production call of atomicCreateJson /
 * atomicCreateJsonAsync, keyed by file and enclosing named function, with how
 * that site serializes creators. `lexical` sites must sit inside a
 * withCatalogLock(...) callback in the same function; `caller` sites are
 * reached only from code that holds the id's catalog lock (named in the
 * reason). A new call site fails until it is added here, with its lock.
 */
const CREATE_SITES: Record<string, { lock: 'lexical' | 'caller'; reason: string }> = {
  'src/services/storage/jsonCasWrite.ts#jsonCasWrite': { lock: 'lexical', reason: 'createOnly write inside withCatalogLock(dir, entry.id)' },
  'src/services/storage/jsonRevisionStore.ts#insert': { lock: 'caller', reason: 'called by journaledReplace and autoSplitStore, both under the id\'s catalog lock' },
  'src/services/storage/jsonRevisionJournal.ts#journaledReplace': { lock: 'caller', reason: 'called under the id\'s catalog lock (jsonCasWrite, JsonFileStore restore and updateArchived); intent named by a unique opId' },
  'src/services/storage/jsonRevisionJournal.ts#journaledPurge': { lock: 'caller', reason: 'called under the id\'s catalog lock (JsonFileStore purge and remove, jsonRevisionAccess purgeHistory); intent named by a unique opId' },
  'src/services/storage/jsonRevisionJournal.ts#journaledRemove': { lock: 'caller', reason: 'called under the id\'s catalog lock (JsonFileStore remove, Epic #668 S7); intent named by a unique opId' },
  'src/services/storage/jsonRevisionJournal.ts#journaledMove': { lock: 'caller', reason: 'called under the id\'s catalog lock (JsonFileStore archive and restore, S12 B4/B5); intent named by a unique opId' },
  'src/services/storage/jsonRevisionJournal.ts#journaledPrune': { lock: 'caller', reason: 'called in the id\'s section (jsonRevisionAccess prunePrefix: the retention pass and the capture-time cap, S12 B6/R-A); intent named by a unique opId' },
};
const CREATE_FNS = new Set(['atomicCreateJson', 'atomicCreateJsonAsync']);

/** Calls of the create helpers in `text`, as `<rel>#<enclosing function>` plus whether a withCatalogLock callback encloses them. */
function createSites(rel: string, text: string): Array<{ site: string; lexicalLock: boolean }> {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const out: Array<{ site: string; lexicalLock: boolean }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && CREATE_FNS.has(node.expression.text)) {
      let fn = '<module>'; let lexicalLock = false;
      for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
        if (ts.isCallExpression(p) && p.expression.getText(sf) === 'withCatalogLock') lexicalLock = true;
        if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) { fn = p.name.getText(sf); break; }
      }
      out.push({ site: `${rel}#${fn}`, lexicalLock });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function prodSources(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { if (ent.name !== 'tests' && ent.name !== 'tests._park') out.push(...prodSources(full)); }
    else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts') && !ent.name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

describe('atomicCreateJson: every caller serializes creators', () => {
  it('each production call site is listed with the catalog lock it runs under', () => {
    const found = prodSources(path.join(process.cwd(), 'src'))
      .map(f => ({ f, rel: path.relative(process.cwd(), f).split(path.sep).join('/') }))
      .filter(({ rel }) => rel !== 'src/services/atomicFs.ts')
      .flatMap(({ f, rel }) => createSites(rel, fs.readFileSync(f, 'utf8')));
    expect(found.length, 'the scan found the known call sites (not vacuous)').toBeGreaterThanOrEqual(Object.keys(CREATE_SITES).length);
    const unlisted = found.filter(s => !CREATE_SITES[s.site]).map(s => s.site);
    expect(unlisted, 'new atomicCreateJson call site: it is only create-if-absent under the caller\'s lock (atomicFs.ts); list it in CREATE_SITES with that lock').toEqual([]);
    const stale = Object.keys(CREATE_SITES).filter(k => !found.some(s => s.site === k));
    expect(stale, 'listed call site no longer exists').toEqual([]);
    const unlocked = found.filter(s => CREATE_SITES[s.site]?.lock === 'lexical' && !s.lexicalLock).map(s => s.site);
    expect(unlocked, 'listed as inside withCatalogLock, but no withCatalogLock callback encloses the call').toEqual([]);
  });

  it('the scan reports a new caller and an unlocked call (shown red on a synthetic source)', () => {
    const src = [
      'function newCaller(f: string) { atomicCreateJson(f, {}); }',
      'function locked(dir: string, f: string) { return withCatalogLock(dir, "x", () => atomicCreateJsonAsync(f, {})); }',
    ].join('\n');
    expect(createSites('src/x.ts', src)).toEqual([
      { site: 'src/x.ts#newCaller', lexicalLock: false },
      { site: 'src/x.ts#locked', lexicalLock: true },
    ]);
  });
});

/**
 * Creators racing in separate processes. Each child runs the real
 * atomicCreateJson under the real catalog lock (TS-10), bundled once with
 * esbuild so a plain `node -e` child can load the TypeScript sources.
 */
describe('atomicCreateJson: creators racing across processes', () => {
  const CREATORS = 6;
  let work: string;
  let bundle: string;

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-create-race-'));
    bundle = path.join(work, 'create.cjs');
    buildSync({
      stdin: {
        contents: "export { atomicCreateJson } from './src/services/atomicFs';\nexport { withCatalogLock } from './src/services/storage/jsonCasWrite';\n",
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: bundle,
      external: ['node:sqlite'], logLevel: 'error',
    });
  }, 60_000);

  afterAll(() => { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });

  const CHILD = `
    const m = require(process.argv[1]);
    const [dir, id, tag] = process.argv.slice(2);
    const file = require('path').join(dir, id + '.json');
    process.stdout.write('ready\\n');
    process.stdin.once('data', () => {
      let res;
      try { m.withCatalogLock(dir, id, () => m.atomicCreateJson(file, { by: tag })); res = { tag, ok: true }; }
      catch (e) { res = { tag, ok: false, code: e.code, msg: String(e && e.message) }; }
      process.stdout.write('result ' + JSON.stringify(res) + '\\n');
      process.exit(0);
    });`;

  type Result = { tag: string; ok: boolean; code?: string; msg?: string };

  async function race(dir: string, id: string): Promise<Result[]> {
    const kids: ChildProcessWithoutNullStreams[] = [];
    const ready: Promise<void>[] = [];
    const results: Promise<Result>[] = [];
    for (let i = 0; i < CREATORS; i++) {
      const child = spawn(process.execPath, ['-e', CHILD, bundle, dir, id, `c${i}`], { stdio: ['pipe', 'pipe', 'pipe'] });
      kids.push(child);
      let out = ''; let err = '';
      child.stderr.on('data', d => { err += String(d); });
      ready.push(new Promise((resolve, reject) => {
        child.stdout.on('data', d => { out += String(d); if (out.includes('ready')) resolve(); });
        child.on('exit', c => reject(new Error(`creator c${i} exited ${c} before ready: ${err}`)));
      }));
      results.push(new Promise((resolve, reject) => {
        // 'close', not 'exit': the result line can still be unread when 'exit' fires (see contentRevisionRace.spec.ts).
        child.on('close', c => {
          const m = /result (.*)/.exec(out);
          if (m) resolve(JSON.parse(m[1]) as Result); else reject(new Error(`creator c${i} exited ${c} with no result: ${err}`));
        });
      }));
    }
    await Promise.all(ready);
    for (const k of kids) k.stdin.write('go\n');
    return Promise.all(results);
  }

  it(`${CREATORS} processes create one id under its catalog lock: exactly one wins, the rest get EEXIST, nothing is overwritten`, async () => {
    const dir = fs.mkdtempSync(path.join(work, 'catalog-'));
    const results = await race(dir, 'contested');
    const winners = results.filter(r => r.ok);
    const losers = results.filter(r => !r.ok);
    expect(winners.length, `results: ${JSON.stringify(results)}`).toBe(1);
    expect(losers.map(r => r.code), `results: ${JSON.stringify(results)}`).toEqual(Array(CREATORS - 1).fill('EEXIST'));
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'contested.json'), 'utf8')), 'the winner\'s content survives').toEqual({ by: winners[0].tag });
    expect(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), 'no temp file left behind').toEqual([]);
  }, 60_000);
});
