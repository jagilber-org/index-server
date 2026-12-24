/**
 * #682 acceptance: concurrent writers in SEPARATE PROCESSES on one catalog.
 * Every writer reads revision 1, then all write at once with that
 * expectedRevision. Exactly one may win; every other one must get
 * precondition_failed, and the stored row must be the winner's.
 *
 * The children run the real JsonFileStore / SqliteStore (TS-10), bundled once
 * with esbuild so a plain `node -e` child can load the TypeScript sources.
 *
 * The control row drops expectedRevision: then every writer "succeeds" and
 * all but the last update are silently lost, which is the #682 bug. It proves
 * the race really overlaps, so the CAS rows cannot pass vacuously.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { buildSync } from 'esbuild';
import { JsonFileStore } from '../../../services/storage/jsonFileStore';
import { SqliteStore } from '../../../services/storage/sqliteStore';
import type { IInstructionStore } from '../../../services/storage/types';
import type { InstructionEntry } from '../../../models/instruction';

const WRITERS = 6;
let work: string;
let bundle: string;

beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'cas682-race-'));
  bundle = path.join(work, 'stores.cjs');
  buildSync({
    stdin: {
      contents: "export { JsonFileStore } from './src/services/storage/jsonFileStore';\nexport { SqliteStore } from './src/services/storage/sqliteStore';\n",
      resolveDir: process.cwd(), loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: bundle,
    external: ['node:sqlite'], logLevel: 'error',
  });
}, 60_000);

afterAll(() => { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } });

const CHILD = `
  const m = require(process.argv[1]);
  const [backend, target, id, tag, cas] = process.argv.slice(2);
  const store = backend === 'sqlite' ? new m.SqliteStore(target) : new m.JsonFileStore(target);
  const cur = store.get(id);
  process.stdout.write('ready ' + cur.contentRevision + '\\n');
  process.stdin.once('data', () => {
    let res;
    try {
      const out = store.write({ ...cur, body: 'written by ' + tag }, cas === 'cas' ? { expectedRevision: cur.contentRevision } : undefined);
      res = { tag, ok: true, rev: out.contentRevision };
    } catch (e) { res = { tag, ok: false, code: e.code, actual: e.actualRevision, msg: String(e && e.message) }; }
    store.close();
    process.stdout.write('result ' + JSON.stringify(res) + '\\n');
    process.exit(0);
  });`;

type Result = { tag: string; ok: boolean; rev?: number; code?: string; actual?: number; msg?: string };

function seed(make: () => IInstructionStore, id: string): void {
  const s = make();
  const now = new Date().toISOString();
  s.write({ id, title: 'race', body: 'seed', priority: 50, audience: 'all', requirement: 'optional', categories: ['race'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now } as InstructionEntry);
  s.close();
}

async function race(backend: 'json' | 'sqlite', target: string, id: string, cas: boolean): Promise<Result[]> {
  const kids: ChildProcessWithoutNullStreams[] = [];
  const results: Promise<Result>[] = [];
  const ready: Promise<string>[] = [];
  for (let i = 0; i < WRITERS; i++) {
    const child = spawn(process.execPath, ['-e', CHILD, bundle, backend, target, id, `w${i}`, cas ? 'cas' : 'none'], { stdio: ['pipe', 'pipe', 'pipe'] });
    kids.push(child);
    let out = ''; let err = '';
    child.stderr.on('data', d => { err += String(d); });
    ready.push(new Promise((resolve, reject) => {
      child.stdout.on('data', d => { out += String(d); const m = /ready (\S+)/.exec(out); if (m) resolve(m[1]); });
      child.on('exit', c => reject(new Error(`writer w${i} exited ${c} before ready: ${err}`)));
    }));
    results.push(new Promise((resolve, reject) => {
      // 'close', not 'exit': 'exit' can fire before the last stdout chunk is read, and the
      // result line is the last thing a writer prints. On a loaded Linux runner one of six
      // writers "exited 0 with no result" for that reason.
      child.on('close', c => {
        const m = /result (.*)/.exec(out);
        if (m) resolve(JSON.parse(m[1]) as Result); else reject(new Error(`writer w${i} exited ${c} with no result: ${err}`));
      });
    }));
  }
  const revs = await Promise.all(ready);
  expect(revs, 'every writer must read the same starting revision').toEqual(Array(WRITERS).fill('1'));
  for (const k of kids) k.stdin.write('go\n');
  return Promise.all(results);
}

const BACKENDS = [
  { backend: 'json' as const, setup: (d: string) => ({ target: d, make: () => new JsonFileStore(d) as IInstructionStore }) },
  { backend: 'sqlite' as const, setup: (d: string) => { const p = path.join(d, 'index.db'); return { target: p, make: () => new SqliteStore(p) as IInstructionStore }; } },
];

describe.each(BACKENDS)('#682 two-process race — $backend backend', ({ backend, setup }) => {
  it(`${WRITERS} processes, one expectedRevision: exactly one wins, the rest get precondition_failed`, async () => {
    const dir = fs.mkdtempSync(path.join(work, `${backend}-cas-`));
    const { target, make } = setup(dir);
    seed(make, 'contested');
    const results = await race(backend, target, 'contested', true);
    const winners = results.filter(r => r.ok);
    const losers = results.filter(r => !r.ok);
    expect(winners.length, `results: ${JSON.stringify(results)}`).toBe(1);
    expect(losers.map(r => r.code), `results: ${JSON.stringify(results)}`).toEqual(Array(WRITERS - 1).fill('precondition_failed'));
    expect(losers.every(r => r.actual === 2), 'each loser must see the winner\'s revision').toBe(true);
    const finalRow = make().get('contested');
    expect(finalRow?.body).toBe(`written by ${winners[0].tag}`);
    expect(finalRow?.contentRevision).toBe(2);
  }, 60_000);

  it('control: without expectedRevision every writer "wins" and updates are silently lost (the #682 bug)', async () => {
    const dir = fs.mkdtempSync(path.join(work, `${backend}-nocas-`));
    const { target, make } = setup(dir);
    seed(make, 'contested');
    const results = await race(backend, target, 'contested', false);
    expect(results.every(r => r.ok), `results: ${JSON.stringify(results)}`).toBe(true);
    // Each blind write still bumps the revision under the store lock, so the
    // final number counts every overwrite even though only one body survived.
    expect(make().get('contested')?.contentRevision).toBe(WRITERS + 1);
  }, 60_000);
});
