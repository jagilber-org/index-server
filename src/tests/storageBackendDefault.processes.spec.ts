/**
 * Real processes: several servers' startup decisions for the SAME catalog,
 * released at the same instant, each writing a user file into the catalog right
 * after deciding. Every process must report the same backend and database, and
 * it must be the recorded one. Two catalogs on one state root must get
 * different databases.
 *
 * Review round 2 (F7): the children run the SOURCE (src/config/
 * storageBackendChoice.ts bundled with esbuild into a temp file), not dist/, so
 * a source regression is caught without a rebuild.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { build } from 'esbuild';

let bundleDir: string;
let mod: string;

beforeAll(async () => {
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-race-bundle-'));
  mod = path.join(bundleDir, 'storageBackendChoice.cjs');
  await build({ entryPoints: [path.join(process.cwd(), 'src', 'config', 'storageBackendChoice.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: mod, logLevel: 'silent' });
});
afterAll(() => { fs.rmSync(bundleDir, { recursive: true, force: true }); });

const child = (m: string) => `
const fs = require('fs'), path = require('path');
const m = require(${JSON.stringify(m.replace(/\\/g, '/'))});
const [stateRoot, catalog, go] = process.argv.slice(1);
while (!fs.existsSync(go)) { /* spin until released together */ }
const o = m.persistStorageBackendChoice({ env: undefined, sqlitePathEnv: undefined, catalogDir: catalog, stateRoot }, { mutationEnabled: true });
fs.mkdirSync(catalog, { recursive: true });
fs.writeFileSync(path.join(catalog, 'user-' + process.pid + '.json'), JSON.stringify({ id: 'user-' + process.pid, title: 't', body: 'b' }));
process.stdout.write(JSON.stringify({ backend: o.choice.backend, db: o.choice.sqlitePath }));
`;

describe('first start of several processes at once', () => {
  it('all agree with each other and with the record; two catalogs get two databases', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-race-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const a = path.join(tmp, 'a'), b = path.join(tmp, 'b');
      const go = path.join(tmp, 'go');
      const runs = [a, a, a, a, b, b, b, b].map(cat => new Promise<{ cat: string; out: string }>((resolve, reject) => {
        const p = spawn(process.execPath, ['-e', child(mod), stateRoot, cat, go], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        p.stdout.on('data', d => { out += d; });
        p.stderr.on('data', d => { err += d; });
        p.on('exit', code => (code === 0 ? resolve({ cat, out }) : reject(new Error(`child exit ${code}: ${err}`))));
      }));
      await new Promise(r => setTimeout(r, 1500));
      fs.writeFileSync(go, '');
      const results = await Promise.all(runs);
      const { catalogRecordFile } = await import('../config/storageBackendChoice.js');
      const per = (cat: string) => [...new Set(results.filter(r => r.cat === cat).map(r => r.out))];
      const rec = (cat: string) => JSON.parse(fs.readFileSync(catalogRecordFile(stateRoot, cat), 'utf8')) as { backend: string; sqlitePath?: string };
      for (const cat of [a, b]) {
        expect(per(cat), `processes disagreed: ${per(cat).join(' | ')}`).toHaveLength(1);
        expect(JSON.parse(per(cat)[0])).toEqual({ backend: rec(cat).backend, db: rec(cat).sqlitePath });
        expect(rec(cat).backend).toBe('sqlite');
      }
      expect(rec(a).sqlitePath).not.toBe(rec(b).sqlitePath);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
