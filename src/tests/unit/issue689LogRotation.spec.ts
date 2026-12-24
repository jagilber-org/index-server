/**
 * #689: logs never rotated (live: 394 MB mcp-server.log, 128 MB audit log),
 * and INFO logged every embedText call (~358 lines per semantic search before
 * #674 fixed the cache).
 *
 * Covers:
 *  - rotateLogIfOversized: size threshold, retention count, disabled policy,
 *    the cross-process lock (fresh lock skips, stale lock is reclaimed).
 *  - The audit log rotates under INDEX_SERVER_LOG_MAX_BYTES / _MAX_FILES, and
 *    readAuditEntries still returns the most recent entries across a rotation.
 *  - The server log rotates, and the writer reopens so new lines keep landing
 *    in the active path.
 *  - GET /api/logs/stream keeps tailing after the file shrinks (rotation).
 *  - Per-embed log lines are DEBUG, not INFO.
 *
 * Falsification: with rotation removed from logger.ts / auditLog.ts the size
 * assertions go red (the files grow to ~40 KB against a 4 KB limit), and with
 * the embed lines back at INFO the DEBUG test goes red.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import type { AddressInfo } from 'net';
import { spawn } from 'child_process';
import express from 'express';
import { getRuntimeConfig, reloadRuntimeConfig } from '../../config/runtimeConfig.js';
import { inodeOfPath, rotateLogIfOversized, rotatedLogPath } from '../../services/logRotation.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'issue689-rotation-'));
const MAX_BYTES = 4096;
const ENV_KEYS = ['INDEX_SERVER_LOG_FILE', 'INDEX_SERVER_AUDIT_LOG', 'INDEX_SERVER_LOG_MAX_BYTES', 'INDEX_SERVER_LOG_MAX_FILES', 'INDEX_SERVER_LOG_LEVEL'];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  reloadRuntimeConfig();
}

function size(file: string): number {
  return fs.existsSync(file) ? fs.statSync(file).size : 0;
}

function freshDir(name: string): string {
  const dir = path.join(ROOT, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

beforeAll(() => { for (const k of ENV_KEYS) savedEnv[k] = process.env[k]; });
afterAll(() => {
  setEnv(savedEnv);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('#689 rotateLogIfOversized', () => {
  it('leaves a file under the limit alone', () => {
    const f = path.join(freshDir('under'), 'a.log');
    fs.writeFileSync(f, 'x'.repeat(100));
    expect(rotateLogIfOversized(f, { maxBytes: 1000, maxFiles: 2 })).toBe(false);
    expect(size(f)).toBe(100);
    expect(fs.existsSync(rotatedLogPath(f, 1))).toBe(false);
  });

  it('moves a file at the limit to .1', () => {
    const f = path.join(freshDir('at'), 'a.log');
    fs.writeFileSync(f, 'x'.repeat(1000));
    expect(rotateLogIfOversized(f, { maxBytes: 1000, maxFiles: 2 })).toBe(true);
    expect(fs.existsSync(f)).toBe(false);
    expect(size(rotatedLogPath(f, 1))).toBe(1000);
  });

  it('keeps exactly maxFiles rotated files, newest first', () => {
    const f = path.join(freshDir('retain'), 'a.log');
    for (const gen of ['g1', 'g2', 'g3', 'g4']) {
      fs.writeFileSync(f, gen.repeat(300));
      expect(rotateLogIfOversized(f, { maxBytes: 100, maxFiles: 2 })).toBe(true);
    }
    expect(fs.readFileSync(rotatedLogPath(f, 1), 'utf8').slice(0, 2)).toBe('g4');
    expect(fs.readFileSync(rotatedLogPath(f, 2), 'utf8').slice(0, 2)).toBe('g3');
    expect(fs.existsSync(rotatedLogPath(f, 3))).toBe(false);
  });

  it('does nothing when maxBytes is 0 (rotation disabled)', () => {
    const f = path.join(freshDir('off'), 'a.log');
    fs.writeFileSync(f, 'x'.repeat(5000));
    expect(rotateLogIfOversized(f, { maxBytes: 0, maxFiles: 2 })).toBe(false);
    expect(size(f)).toBe(5000);
  });

  it('skips while another process holds a fresh lock, and reclaims a stale one', () => {
    const f = path.join(freshDir('lock'), 'a.log');
    fs.writeFileSync(f, 'x'.repeat(500));
    const lock = `${f}.rotate.lock`;
    fs.writeFileSync(lock, '12345');
    expect(rotateLogIfOversized(f, { maxBytes: 100, maxFiles: 2 })).toBe(false);
    expect(size(f)).toBe(500);
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    expect(rotateLogIfOversized(f, { maxBytes: 100, maxFiles: 2 })).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
    expect(size(rotatedLogPath(f, 1))).toBe(500);
  });

  it('does not rotate again when the writer still holds a file another process already rotated', () => {
    const f = path.join(freshDir('stale-ino'), 'a.log');
    fs.writeFileSync(f, 'x'.repeat(500));
    const staleIno = fs.statSync(f, { bigint: true }).ino;
    fs.renameSync(f, rotatedLogPath(f, 1)); // another process rotated it
    fs.writeFileSync(f, 'y'.repeat(10));
    expect(rotateLogIfOversized(f, { maxBytes: 100, maxFiles: 2 }, { size: 500, ino: staleIno })).toBe(false);
    expect(size(f)).toBe(10);
    expect(fs.existsSync(rotatedLogPath(f, 2))).toBe(false);
  });

  it('re-checks the size under the lock: a file another process rotated meanwhile is not rotated again', () => {
    const f = path.join(freshDir('relock'), 'a.log');
    fs.writeFileSync(f, 'x'.repeat(500));
    const realWrite = fs.writeFileSync;
    // Another process finishes its rotation between our size check and our lock.
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, d: string, o?: fs.WriteFileOptions) => {
      if (String(p).endsWith('.rotate.lock')) {
        spy.mockRestore();
        fs.renameSync(f, rotatedLogPath(f, 1));
        realWrite(f, 'y'.repeat(10));
      }
      return realWrite(p, d, o);
    }) as typeof fs.writeFileSync);
    try {
      expect(rotateLogIfOversized(f, { maxBytes: 100, maxFiles: 3 })).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(size(f)).toBe(10);
    expect(size(rotatedLogPath(f, 1))).toBe(500);
    expect(fs.existsSync(rotatedLogPath(f, 2))).toBe(false);
  });

  it('compares inodes exactly: NTFS file ids exceed 2^53 and the number form rounds', () => {
    const f = path.join(freshDir('ino-exact'), 'a.log');
    fs.writeFileSync(f, 'x');
    // The number form collided for 22 of 2,000 files in one NTFS directory.
    expect(inodeOfPath(f)).toBe(fs.statSync(f, { bigint: true }).ino);
    expect(inodeOfPath(path.join(path.dirname(f), 'missing.log'))).toBeUndefined();
  });
});

describe('#689 audit log rotation', () => {
  let auditFile: string;
  beforeEach(() => {
    auditFile = path.join(freshDir('audit'), 'audit.jsonl');
    setEnv({ INDEX_SERVER_AUDIT_LOG: auditFile, INDEX_SERVER_LOG_MAX_BYTES: String(MAX_BYTES), INDEX_SERVER_LOG_MAX_FILES: '2' });
  });

  it('bounds the active audit file and keeps two rotated files', async () => {
    const audit = await import('../../services/auditLog.js');
    audit.resetAuditLogCache();
    for (let i = 0; i < 400; i++) audit.logAudit('probe_689', [`id-${i}`], { i }, 'read');
    // Bound: the limit plus at most one check interval of slack.
    expect(size(auditFile)).toBeLessThanOrEqual(MAX_BYTES * 1.25);
    expect(fs.existsSync(rotatedLogPath(auditFile, 1))).toBe(true);
    expect(fs.existsSync(rotatedLogPath(auditFile, 2))).toBe(true);
    expect(fs.existsSync(rotatedLogPath(auditFile, 3))).toBe(false);
    // Nothing is lost inside the retention window: the newest entry is in the
    // active file and the retained files are contiguous up to it.
    const read = audit.readAuditEntries(60);
    expect(read.entries.length).toBe(60);
    const ids = read.entries.map(e => (e.meta as { i: number }).i);
    expect(ids[ids.length - 1]).toBe(399);
    expect(ids).toEqual(Array.from({ length: 60 }, (_, k) => 340 + k));
  });
});

describe('#689 server log rotation', () => {
  let logFile: string;
  let serverRun = 0;
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A new path per test: the logger keeps its stream while the path is unchanged.
    logFile = path.join(freshDir(`server-${++serverRun}`), 'server.log');
    setEnv({ INDEX_SERVER_LOG_FILE: logFile, INDEX_SERVER_LOG_MAX_BYTES: String(MAX_BYTES), INDEX_SERVER_LOG_MAX_FILES: '2', INDEX_SERVER_LOG_LEVEL: 'info' });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('bounds the active log file, keeps two rotated files, and keeps writing to the active path', async () => {
    const logger = await import('../../services/logger.js');
    for (let i = 0; i < 400; i++) logger.logInfo(`[issue689] line ${i} ${'p'.repeat(40)}`);
    logger.logInfo('[issue689] marker-after-rotation');
    await logger.flushLogs();
    expect(size(logFile)).toBeLessThanOrEqual(MAX_BYTES * 1.25);
    expect(fs.existsSync(rotatedLogPath(logFile, 1))).toBe(true);
    expect(fs.existsSync(rotatedLogPath(logFile, 2))).toBe(true);
    expect(fs.existsSync(rotatedLogPath(logFile, 3))).toBe(false);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('marker-after-rotation');
  });

  it('reopens the active path when another server rotated the file under it', async () => {
    const logger = await import('../../services/logger.js');
    logger.logInfo('[issue689] before external rotation');
    await logger.flushLogs();
    fs.renameSync(logFile, rotatedLogPath(logFile, 1)); // another process's rotation
    for (let i = 0; i < 20; i++) logger.logInfo(`[issue689] after external rotation ${i} ${'q'.repeat(40)}`);
    await logger.flushLogs();
    expect(fs.existsSync(logFile)).toBe(true);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('after external rotation 19');
  });

  it('a quiet writer reopens after another server rotated, even below one check interval of bytes', async () => {
    // 1 MiB limit: the byte throttle checks only every 64 KiB, which a quiet
    // server may take hours to write. The time-based recheck must catch it.
    setEnv({ INDEX_SERVER_LOG_MAX_BYTES: String(1024 * 1024) });
    const logger = await import('../../services/logger.js');
    logger.logInfo('[issue689] quiet before');
    await logger.flushLogs();
    fs.renameSync(logFile, rotatedLogPath(logFile, 1)); // another process's rotation
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11_000);
      logger.logInfo('[issue689] quiet after-11s');
      await logger.flushLogs();
    } finally {
      vi.useRealTimers();
    }
    logger.logInfo('[issue689] quiet after-reopen');
    await logger.flushLogs();
    expect(fs.existsSync(logFile)).toBe(true);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('quiet after-reopen');
  });
});

describe('#689 rotation config', () => {
  afterEach(() => setEnv({ INDEX_SERVER_LOG_MAX_BYTES: undefined, INDEX_SERVER_LOG_MAX_FILES: undefined }));

  it('only an explicit 0 disables rotation; negative and non-numeric values keep the default', () => {
    const rotation = () => getRuntimeConfig().logging.rotation;
    setEnv({ INDEX_SERVER_LOG_MAX_BYTES: '0', INDEX_SERVER_LOG_MAX_FILES: '0' });
    expect(rotation()).toEqual({ maxBytes: 0, maxFiles: 1 });
    setEnv({ INDEX_SERVER_LOG_MAX_BYTES: '-1', INDEX_SERVER_LOG_MAX_FILES: 'x' });
    expect(rotation()).toEqual({ maxBytes: 50 * 1024 * 1024, maxFiles: 5 });
    setEnv({ INDEX_SERVER_LOG_MAX_BYTES: 'many', INDEX_SERVER_LOG_MAX_FILES: '3.7' });
    expect(rotation()).toEqual({ maxBytes: 50 * 1024 * 1024, maxFiles: 3 });
  });
});

/**
 * Several servers share one state dir. Real child processes append to one
 * file through the built modules with a 4 KiB limit and enough retention that
 * nothing is deleted, so every line must survive exactly once. Each rotated
 * generation must hold at least the limit: a second rotation of an already
 * rotated (small) file means the lock or the under-lock re-check failed.
 * Generations may exceed the limit by a few check intervals per writer (a
 * writer that found the lock busy keeps appending until its next check), so
 * no upper bound is asserted here; the single-writer rows above bound it.
 */
describe('#689 rotation across processes', () => {
  const DIST = path.join(__dirname, '../../../dist/services');
  const WRITERS = 4;
  const LINES = 300;
  const KEEP = 100;

  function runWriters(dir: string, script: string, env: Record<string, string>): Promise<void[]> {
    return Promise.all(Array.from({ length: WRITERS }, (_, p) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, String(p), String(LINES)], {
        env: { ...process.env, INDEX_SERVER_STATE_ROOT: dir, INDEX_SERVER_LOG_MAX_BYTES: String(MAX_BYTES), INDEX_SERVER_LOG_MAX_FILES: String(KEEP), ...env },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      child.stderr.on('data', d => { err += String(d); });
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`writer ${p} exit ${code}: ${err}`))));
    })));
  }

  /** Active file first, then .1, .2, ... until the first gap; asserts nothing lies beyond the gap. */
  function generations(file: string): string[] {
    const rotated: string[] = [];
    for (let n = 1; fs.existsSync(rotatedLogPath(file, n)); n++) rotated.push(rotatedLogPath(file, n));
    const dir = path.dirname(file);
    const all = fs.readdirSync(dir).filter(f => f.startsWith(`${path.basename(file)}.`) && /\.\d+$/.test(f));
    expect(all.length, `rotated files are contiguous: ${all.join(',')}`).toBe(rotated.length);
    expect(fs.existsSync(`${file}.rotate.lock`)).toBe(false);
    return rotated;
  }

  function assertEveryLineOnce(files: string[], pick: (line: string) => string | undefined): void {
    const seen = new Map<string, number>();
    for (const f of files) {
      for (const line of fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)) {
        const key = pick(line);
        if (key) seen.set(key, (seen.get(key) ?? 0) + 1);
      }
    }
    const missing: string[] = [];
    for (let p = 0; p < WRITERS; p++) for (let i = 0; i < LINES; i++) if (seen.get(`${p}:${i}`) !== 1) missing.push(`${p}:${i}=${seen.get(`${p}:${i}`) ?? 0}`);
    expect(missing, missing.slice(0, 10).join(' ')).toEqual([]);
  }

  it('audit log: every entry survives exactly once and each generation reached the limit', async () => {
    const dir = freshDir('xp-audit');
    const file = path.join(dir, 'audit.jsonl');
    const script = `const a = require(${JSON.stringify(path.join(DIST, 'auditLog.js'))});
      const p = process.argv[1], n = Number(process.argv[2]);
      for (let i = 0; i < n; i++) a.logAudit('probe_689_xp', ['x'], { p, i }, 'read');`;
    await runWriters(dir, script, { INDEX_SERVER_AUDIT_LOG: file, INDEX_SERVER_LOG_FILE: path.join(dir, 'server.log') });
    const rotated = generations(file);
    expect(rotated.length, 'rotation happened').toBeGreaterThan(WRITERS);
    for (const f of rotated) expect(size(f), f).toBeGreaterThanOrEqual(MAX_BYTES);
    assertEveryLineOnce([file, ...rotated], line => {
      const e = JSON.parse(line) as { action?: string; meta?: { p: string; i: number } };
      return e.action === 'probe_689_xp' && e.meta ? `${e.meta.p}:${e.meta.i}` : undefined;
    });
  }, 60_000);

  it('server log: every line survives exactly once and each generation reached the limit', async () => {
    const dir = freshDir('xp-server');
    const file = path.join(dir, 'server.log');
    const script = `const l = require(${JSON.stringify(path.join(DIST, 'logger.js'))});
      const p = process.argv[1], n = Number(process.argv[2]);
      (async () => {
        // Yield between lines so each stream flushes, as a live server's does.
        for (let i = 0; i < n; i++) { l.logInfo('[xp689] ' + p + ':' + i + ' ' + 'p'.repeat(40)); await new Promise(r => setImmediate(r)); }
        await l.flushLogs();
        process.exit(0);
      })();`;
    await runWriters(dir, script, { INDEX_SERVER_LOG_FILE: file, INDEX_SERVER_LOG_LEVEL: 'info', INDEX_SERVER_AUDIT_LOG: path.join(dir, 'audit.jsonl') });
    const rotated = generations(file);
    expect(rotated.length, 'rotation happened').toBeGreaterThan(WRITERS);
    for (const f of rotated) expect(size(f), f).toBeGreaterThanOrEqual(MAX_BYTES);
    assertEveryLineOnce([file, ...rotated], line => /\[xp689\] (\d+:\d+) /.exec((JSON.parse(line) as { msg: string }).msg)?.[1]);
  }, 60_000);
});

describe('#689 dashboard log stream survives rotation', () => {
  it('tails new lines after the file shrinks', async () => {
    const logFile = path.join(freshDir('stream'), 'server.log');
    fs.writeFileSync(logFile, `${'{"msg":"old"}\n'.repeat(50)}`);
    setEnv({ INDEX_SERVER_LOG_FILE: logFile });
    const { createLogsRoutes } = await import('../../dashboard/server/routes/logs.routes.js');
    const app = express();
    app.use('/api', createLogsRoutes());
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(r => server.once('listening', () => r()));
    const { port } = server.address() as AddressInfo;
    let body = '';
    const req = http.get({ host: '127.0.0.1', port, path: '/api/logs/stream' }, res => {
      res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; });
    });
    try {
      await new Promise(r => setTimeout(r, 300));
      // Rotation: the active file is replaced by a much smaller one.
      fs.renameSync(logFile, rotatedLogPath(logFile, 1));
      fs.writeFileSync(logFile, '{"msg":"after-rotation-689"}\n');
      const deadline = Date.now() + 3500;
      while (!body.includes('after-rotation-689') && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
      expect(body).toContain('after-rotation-689');
    } finally {
      req.destroy();
      await new Promise<void>(r => server.close(() => r()));
    }
  }, 10000);
});

describe('#689 per-embed logging is DEBUG', () => {
  let logFile: string;
  let embedRun = 0;
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A new path per test: the logger keeps its stream while the path is unchanged.
    logFile = path.join(freshDir(`embed-${++embedRun}`), 'server.log');
  });
  afterEach(async () => {
    const svc = await import('../../services/embeddingService.js');
    svc.__setEmbeddingExtractorForTests(null);
    vi.restoreAllMocks();
  });

  async function embedTwice(level: string): Promise<Array<{ level: string; msg: string }>> {
    setEnv({ INDEX_SERVER_LOG_FILE: logFile, INDEX_SERVER_LOG_LEVEL: level, INDEX_SERVER_LOG_MAX_BYTES: undefined, INDEX_SERVER_LOG_MAX_FILES: undefined });
    const svc = await import('../../services/embeddingService.js');
    const logger = await import('../../services/logger.js');
    svc.__setEmbeddingExtractorForTests(async () => ({ data: [0.6, 0.8] }));
    await svc.embedText('alpha text', 'test-model', ROOT);
    await svc.embedText('beta text', 'test-model', ROOT);
    // Sentinel: proves the log file is live, so "no embed lines" cannot pass vacuously.
    logger.logInfo('[issue689] embed sentinel');
    await logger.flushLogs();
    const records = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as { level: string; msg: string });
    expect(records.some(r => r.msg === '[issue689] embed sentinel')).toBe(true);
    return records.filter(r => r.msg.startsWith('[embeddingService]'));
  }

  it('writes no per-embed line at the default INFO level', async () => {
    const lines = await embedTwice('info');
    expect(lines, JSON.stringify(lines)).toEqual([]);
  });

  it('writes the per-embed lines at DEBUG when debug logging is on', async () => {
    const lines = await embedTwice('debug');
    const completed = lines.filter(r => r.msg.includes('embedText completed'));
    expect(completed.length).toBe(2);
    expect(completed.every(r => r.level === 'DEBUG')).toBe(true);
    expect(lines.filter(r => r.msg.includes('already loaded')).every(r => r.level === 'DEBUG')).toBe(true);
  });
});
