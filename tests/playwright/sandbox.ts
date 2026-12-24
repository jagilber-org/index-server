/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

/**
 * A seeded sandbox server for one spec file, through the same helpers the
 * screenshot script uses (scripts/testing/capture-screenshots.mjs): built dist/,
 * every data path in a temp dir, a dashboard port in 4000-4999 (pick one outside
 * any range Windows reserves; see `netsh int ipv4 show excludedportrange`).
 */
export interface Sandbox { base: string; api: (method: string, p: string, body?: object) => Promise<any>; stop: () => Promise<void> }

export async function startSandbox(backend: 'sqlite' | 'json', port: number, opts: { seed?: boolean } = {}): Promise<Sandbox> {
  const cap: any = await import(pathToFileURL(path.join(process.cwd(), 'scripts', 'testing', 'capture-screenshots.mjs')).href);
  const o = cap.parseArgs(['--backend', backend, '--port', String(port)]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pw-sandbox-${backend}-`));
  o.sandbox = path.join(root, 'sandbox');
  cap.prepareSandbox(o.sandbox);
  let srv: any;
  try {
    srv = await cap.startServer(o, o.sandbox);
    if (opts.seed !== false) await cap.seed(srv.base, backend);
  } catch (err) {
    if (srv) await cap.stopServer(srv);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    throw err;
  }
  return {
    base: srv.base,
    api: (method, p, body) => cap.api(srv.base, method, p, body),
    stop: async () => {
      await cap.stopServer(srv);
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
    },
  };
}
