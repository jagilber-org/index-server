/**
 * #867 F016: when file logging cannot be initialized, the fallback record must
 * keep the error's stack (constitution OB-3), and must not repeat on every log
 * line (OB-6).
 *
 * logger.ts's fallback wrote `detail: String(error)`, which drops the stack the
 * module's own serializer keeps. And because emit() retries initialization
 * whenever no file handle exists, a log path that cannot be created produced
 * one ERROR line per log call.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reloadRuntimeConfig } from '../../config/runtimeConfig';
import { logInfo } from '../../services/logger';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-init-'));
const saved = process.env.INDEX_SERVER_LOG_FILE;
afterAll(() => {
  if (saved === undefined) delete process.env.INDEX_SERVER_LOG_FILE; else process.env.INDEX_SERVER_LOG_FILE = saved;
  reloadRuntimeConfig();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('logger file-initialization failure', () => {
  it('logs the failure once, with the stack', () => {
    // The log file's parent is a regular file, so mkdir fails with ENOTDIR.
    const blocker = path.join(base, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    process.env.INDEX_SERVER_LOG_FILE = path.join(blocker, 'sub', 'server.log');
    reloadRuntimeConfig();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let lines: string[] = [];
    try {
      logInfo('[test] first line');
      logInfo('[test] second line');
      logInfo('[test] third line');
      lines = spy.mock.calls.map(c => String(c[0])).filter(l => l.includes('Failed to initialize file logging'));
    } finally { spy.mockRestore(); }
    expect(lines).toHaveLength(1);
    const detail = String((JSON.parse(lines[0]) as { detail?: string }).detail);
    expect(detail).toMatch(/ENOTDIR|EEXIST|not a directory/i);
    expect(detail).toMatch(/\n\s+at /);
  });
});
