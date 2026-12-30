#!/usr/bin/env node
/**
 * `npm run audit`: audit production dependencies in package-lock.json, and fail
 * on any high or critical advisory.
 *
 * Uses the registry npm is configured with. A feed proxy may rate-limit the
 * advisory endpoint (429). npm does not retry that: it falls back to an older
 * endpoint and reports its unrelated "400 Invalid package tree". So an endpoint
 * error is retried here. If it persists the audit fails; it never passes unread.
 *
 * The proxy asks for about 15 minutes (`Retry-After: 903`), which npm does not
 * show, so the delays add up to just over that. There are few attempts because
 * each one counts against the same limit.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RETRY_DELAYS_MS = [30_000, 120_000, 240_000, 540_000];

function npmAudit(args, cwd) {
  const r = spawnSync('npm', ['audit', '--omit=dev', ...args], { encoding: 'utf8', shell: process.platform === 'win32', cwd });
  return { status: r.status, stdout: r.stdout || '', out: `${r.stdout || ''}${r.stderr || ''}` };
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Run `npm audit`, retrying only while the audit endpoint itself fails. */
export function auditWithRetry(args, { cwd, run = npmAudit, sleep = sleepSync, delays = RETRY_DELAYS_MS } = {}) {
  for (let attempt = 0; ; attempt++) {
    const result = run(args, cwd);
    const endpointError = result.status !== 0 && /audit endpoint returned an error/i.test(result.out);
    if (!endpointError || attempt >= delays.length) return { ...result, endpointError };
    console.error(`[audit] the audit endpoint returned an error; retry ${attempt + 1} of ${delays.length} in ${delays[attempt] / 1000}s`);
    sleep(delays[attempt]);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = auditWithRetry(['--audit-level=high']);
  process.stdout.write(r.out);
  if (r.endpointError) console.error('[audit] FAIL: the audit endpoint kept returning an error, so nothing was audited');
  process.exitCode = r.status ?? 2;
}
