#!/usr/bin/env node
/**
 * #689/#637/#714 proof: a test run leaves ZERO files in the state root.
 *
 * Points LOCALAPPDATA (Windows) and XDG_STATE_HOME (POSIX) at a fresh scratch
 * folder, so the "production" state root for this run is
 * <scratch>/localappdata/index-server (or <scratch>/xdg-state/index-server).
 * Then runs the tests and lists every file that appeared under those two roots.
 * Exits 1 if there is even one. The test exit code is reported separately: this
 * script proves isolation, not that every test passed.
 *
 * Usage:
 *   node scripts/testing/verify-state-root-isolation.mjs            # full suite: npx vitest run
 *   node scripts/testing/verify-state-root-isolation.mjs -- <args>  # npx vitest run <args>
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sep = process.argv.indexOf('--');
const vitestArgs = sep >= 0 ? process.argv.slice(sep + 1) : [];

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'state-root-proof-'));
const localAppData = path.join(scratch, 'localappdata');
const xdgState = path.join(scratch, 'xdg-state');
fs.mkdirSync(localAppData, { recursive: true });
fs.mkdirSync(xdgState, { recursive: true });
const roots = [path.join(localAppData, 'index-server'), path.join(xdgState, 'index-server')];

const env = { ...process.env, LOCALAPPDATA: localAppData, XDG_STATE_HOME: xdgState };
delete env.INDEX_SERVER_STATE_ROOT;
for (const k of Object.keys(env)) if (k.startsWith('INDEX_SERVER_TEST_')) delete env[k];

const log = path.join(scratch, 'vitest.log');
console.log(`[state-root-proof] scratch: ${scratch}`);
console.log(`[state-root-proof] watched roots:\n  ${roots.join('\n  ')}`);
console.log(`[state-root-proof] running: npx vitest run ${vitestArgs.join(' ')} (output: ${log})`);
const started = Date.now();
const r = spawnSync('npx', ['vitest', 'run', ...vitestArgs], {
  env, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 1024 * 1024 * 1024,
});
fs.writeFileSync(log, `${r.stdout ?? ''}\n${r.stderr ?? ''}`);
// eslint-disable-next-line no-control-regex -- strips ANSI colour codes from vitest's output
const summary = `${r.stdout ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter(l => /^\s*(Test Files|Tests)\s/.test(l));
console.log(`[state-root-proof] tests exited ${r.status} after ${Math.round((Date.now() - started) / 1000)} s`);
for (const l of summary) console.log(`  ${l.trim()}`);

function walk(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
const found = roots.flatMap(root => walk(root));
const dirsCreated = roots.filter(root => fs.existsSync(root));
console.log(`[state-root-proof] files under the watched roots: ${found.length}${dirsCreated.length ? ` (root dirs created: ${dirsCreated.length})` : ''}`);
for (const f of found.slice(0, 25)) console.log(`  ${path.relative(scratch, f)}`);
if (found.length > 25) console.log(`  ... and ${found.length - 25} more`);
process.exit(found.length === 0 && dirsCreated.length === 0 ? 0 : 1);
