/**
 * JsonEmbeddingStore.save() publishes by temp file + rename (Morpheus owner
 * call on #853). It used to write embeddings.json in place, so a reader in
 * another process could open the file between the truncate and the last byte
 * and read half a payload. load() turned that into null (no wrong vector), but
 * a MUTATION=1 reader then took the store as stale and rewrote it.
 *
 * Rows:
 *  r1  A reader racing a writer in another process never parses a partial
 *      file. The writer (dist/, so `npm run build` first) saves a ~2 MB payload
 *      repeatedly; this process reads and parses in a loop until it exits.
 *      On Windows a reader holding the file open can refuse the rename past
 *      atomicFs's retries (EPERM). save() then throws, getInstructionEmbeddings
 *      logs a WARN and saves again on the next search, and the file on disk is
 *      the last whole payload. The writer counts those refusals.
 *  r2  Deterministic: every save gives the file a new inode, so the
 *      generation() token moves even when the size and content do not. The
 *      in-place write kept the inode.
 *  r3  A refused rename (injected EPERM, so Linux CI runs the Windows path;
 *      Morpheus F1 on #857) leaves the last whole payload byte for byte, no
 *      temp file, a WARN, and the current vectors in memory; the next search
 *      saves again.
 *
 * Mutants (recorded in the PR): put back fs.writeFileSync(this.filePath, ...)
 * in save() and r1, r2 go red; fall back to it when the rename fails, skip the
 * temp unlink in atomicFs, or count a failed save as persisted in
 * getInstructionEmbeddings, and r3 goes red.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { JsonEmbeddingStore } from '../../services/storage/jsonEmbeddingStore';
import type { EmbeddingCacheData } from '../../services/storage/types';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import * as logger from '../../services/logger';
import * as svc from '../../services/embeddingService';
import type { InstructionEntry } from '../../models/instruction';

const ROOT = path.join(process.cwd(), 'tmp', `json-emb-atomic-${process.pid}-${Date.now()}`);
const DIST_STORE = path.join(__dirname, '../../../dist/services/storage/jsonEmbeddingStore.js');
const ENTRIES = 300;
const DIMS = 384;
const SAVES = 40;

beforeAll(() => fs.mkdirSync(ROOT, { recursive: true }));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function payload(n: number, fill: number): EmbeddingCacheData {
  const vec = Array.from({ length: DIMS }, (_, i) => fill + i / 1e6);
  return {
    indexHash: `h${fill}`, modelName: 'm',
    entryHashes: Object.fromEntries(Array.from({ length: n }, (_, i) => [`e${i}`, `k${i}`])),
    embeddings: Object.fromEntries(Array.from({ length: n }, (_, i) => [`e${i}`, vec])),
  };
}

describe('JsonEmbeddingStore.save() publishes atomically (#853 owner call)', () => {
  it('r1: a reader racing a writer in another process never parses a partial file', async () => {
    expect(fs.existsSync(DIST_STORE), 'the writer runs dist/: run `npm run build` first').toBe(true);
    const p = path.join(ROOT, 'r1', 'embeddings.json');
    new JsonEmbeddingStore(p).save(payload(ENTRIES, 0.1));

    // Alternate two entry counts so consecutive saves differ in size and content.
    const script = `
      const { JsonEmbeddingStore } = require(${JSON.stringify(DIST_STORE)});
      const store = new JsonEmbeddingStore(${JSON.stringify(p)});
      const vec = (fill) => Array.from({ length: ${DIMS} }, (_, i) => fill + i / 1e6);
      let refused = 0;
      for (let s = 0; s < ${SAVES}; s++) {
        const n = s % 2 ? ${ENTRIES} : ${ENTRIES - 1};
        const fill = 0.2 + s / 1000;
        const ids = Array.from({ length: n }, (_, i) => 'e' + i);
        try {
          store.save({
            indexHash: 'h' + s, modelName: 'm',
            entryHashes: Object.fromEntries(ids.map((id, i) => [id, 'k' + i])),
            embeddings: Object.fromEntries(ids.map((id) => [id, vec(fill)])),
          });
        } catch (err) {
          if (err.code !== 'EPERM' && err.code !== 'EBUSY' && err.code !== 'EACCES') throw err;
          refused++;
        }
      }
      process.stdout.write(JSON.stringify({ refused }));
    `;
    const child = spawn(process.execPath, ['-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, INDEX_SERVER_STATE_ROOT: path.join(ROOT, 'r1', 'state'), INDEX_SERVER_LOG_FILE: path.join(ROOT, 'r1', 'w.log') },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    let exitCode: number | null | undefined;
    const exited = new Promise<void>((resolve) => child.on('exit', (code) => { exitCode = code; resolve(); }));

    let reads = 0;
    let parseFailures = 0;
    let wrongShape = 0;
    const readErrors: Record<string, number> = {};
    while (exitCode === undefined) {
      for (let i = 0; i < 20; i++) {
        let raw: string;
        try { raw = fs.readFileSync(p, 'utf8'); } catch (err) {
          const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
          readErrors[code] = (readErrors[code] ?? 0) + 1;
          continue;
        }
        reads++;
        try {
          const data = JSON.parse(raw) as EmbeddingCacheData;
          const n = Object.keys(data.embeddings).length;
          if (n !== ENTRIES && n !== ENTRIES - 1) wrongShape++;
        } catch { parseFailures++; }
      }
      await new Promise((r) => setImmediate(r));
    }
    await exited;
    expect(exitCode, `writer failed: ${stderr}`).toBe(0);
    const { refused } = JSON.parse(stdout) as { refused: number };
    const counts = JSON.stringify({ reads, parseFailures, wrongShape, readErrors, refused, saves: SAVES });
    expect(reads, `fixture: the reader overlapped the writer ${counts}`).toBeGreaterThanOrEqual(20);
    expect(refused, `fixture: most saves published ${counts}`).toBeLessThanOrEqual(SAVES / 2);
    expect(parseFailures, `no read saw a partial file ${counts}`).toBe(0);
    expect(wrongShape, `every parsed read is a whole payload ${counts}`).toBe(0);
    expect(new JsonEmbeddingStore(p).load(), 'the file left behind is a whole payload').not.toBeNull();
  }, 60_000);

  it('r2: a save gives the file a new inode, so the token moves even for identical content', () => {
    const p = path.join(ROOT, 'r2', 'embeddings.json');
    const store = new JsonEmbeddingStore(p);
    const data = payload(3, 0.5);
    store.save(data);
    const ino1 = fs.statSync(p, { bigint: true }).ino;
    const tok1 = store.generation();
    store.save(data);
    const ino2 = fs.statSync(p, { bigint: true }).ino;
    expect(fs.statSync(p).size, 'fixture: same size').toBe(Number(tok1.split(':')[1]));
    expect(ino1, 'fixture: this filesystem reports file ids').not.toBe(0n);
    expect(ino2, 'the save published a new file, not a rewrite of the old one').not.toBe(ino1);
    expect(store.generation(), 'the token moved').not.toBe(tok1);
  });

  it('r3: a refused rename keeps the last whole payload and no temp file, and the next search saves again', async () => {
    const saved = { m: process.env.INDEX_SERVER_MUTATION, r: process.env.INDEX_SERVER_ATOMIC_WRITE_RETRIES };
    process.env.INDEX_SERVER_MUTATION = '1';
    process.env.INDEX_SERVER_ATOMIC_WRITE_RETRIES = '1'; // one attempt: the refusal is final at once
    reloadRuntimeConfig();
    const dir = path.join(ROOT, 'r3');
    const p = path.join(dir, 'embeddings.json');
    const store = new JsonEmbeddingStore(p);
    const list = (v: string): InstructionEntry[] => Array.from({ length: 5 }, (_, i) =>
      ({ id: `e${i}`, title: `t${i}`, semanticSummary: i === 0 ? `s0 ${v}` : `s${i}`, body: `body e${i}` } as InstructionEntry));
    let calls = 0;
    const embedFn: svc.EmbedFn = async (text) => { calls++; return new Float32Array(4).fill(text.includes('v2') ? 0.5 : 0.25); };
    const embed = (v: string) => svc.getInstructionEmbeddings(list(v), 'h', p, 'm', 'c', 'cpu', true, embedFn, store);
    const warn = vi.spyOn(logger, 'logWarn');
    try {
      await embed('v1');
      const p0 = fs.readFileSync(p);
      expect(calls, 'fixture: P0 holds 5 vectors').toBe(5);

      const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      });
      calls = 0;
      const second = await embed('v2');
      expect(rename, 'fixture: the save tried to rename').toHaveBeenCalled();
      rename.mockRestore();
      expect(calls, 'only the changed entry was embedded').toBe(1);
      expect(Object.keys(second), 'every current vector is served').toHaveLength(5);
      expect(second.e0[0], "e0 is the new text's vector").toBeCloseTo(0.5);
      expect(fs.readFileSync(p).equals(p0), 'the file is still P0, byte for byte').toBe(true);
      expect(warn.mock.calls.some(([msg]) => String(msg).includes('Failed to cache embeddings')), 'the refusal is logged as a WARN').toBe(true);
      expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), 'no temp file is left behind').toEqual([]);

      calls = 0;
      await embed('v2');
      expect(calls, 'the next search embeds nothing').toBe(0);
      const after = store.load();
      expect(after?.embeddings.e0[0], 'and saves the current payload').toBeCloseTo(0.5);
    } finally {
      warn.mockRestore();
      vi.restoreAllMocks();
      for (const [k, v] of [['INDEX_SERVER_MUTATION', saved.m], ['INDEX_SERVER_ATOMIC_WRITE_RETRIES', saved.r]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      reloadRuntimeConfig();
    }
  });
});
