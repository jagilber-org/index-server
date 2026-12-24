/**
 * Review round 2, with real servers (built dist/, stdio, temp state roots, no
 * INDEX_SERVER_DIR, cwd = a temp project folder): the user's entries never
 * disappear behind an empty or different catalog.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createTestClient, type TestClient } from './helpers/mcpTestClient';

const ENTRY = path.join(process.cwd(), 'dist', 'server', 'index-server.js');

interface Health { storage: { backend: string; source: string; reason: string; sqlitePath?: string; warning?: string; catalogDir: string } }

async function server(stateRoot: string, cwd: string, extra: Record<string, string> = {}, stderr?: string[]): Promise<TestClient> {
  fs.mkdirSync(cwd, { recursive: true });
  return createTestClient({
    args: [ENTRY], cwd,
    forceMutation: extra.INDEX_SERVER_MUTATION !== '0',
    extraEnv: {
      INDEX_SERVER_STATE_ROOT: stateRoot, INDEX_SERVER_DIR: '', INDEX_SERVER_STORAGE_BACKEND: '', INDEX_SERVER_SQLITE_PATH: '',
      INDEX_SERVER_DASHBOARD: '0', INDEX_SERVER_SEMANTIC_ENABLED: '0', INDEX_SERVER_USAGE_SNAPSHOT_PATH: path.join(stateRoot, 'usage.json'),
      ...extra,
    },
    ...(stderr ? { onStderr: (c: string) => { stderr.push(c); } } : {}),
  });
}
const health = async (c: TestClient): Promise<Health> => c.callToolJSON('health_check', {});
const ids = async (c: TestClient): Promise<string[]> => (await c.list()).items.map((e: { id: string }) => e.id).sort();
const add = (c: TestClient, id: string) => c.create({ id, title: id, body: `body ${id}`, priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'] });

const withTmp = async (fn: (tmp: string) => Promise<void>) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-srv-'));
  try { await fn(tmp); } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* windows handles */ } }
};

describe('real servers: a SQLite catalog does not disappear', () => {
  it('F1: deleting the record (the documented reset) keeps the SQLite catalog and its entries', () => withTmp(async tmp => {
    const st = path.join(tmp, 'state'), proj = path.join(tmp, 'proj');
    let c = await server(st, proj);
    expect((await health(c)).storage.backend).toBe('sqlite');
    await add(c, 'keep-me');
    await c.close();
    fs.rmSync(path.join(st, 'data', 'storage-backend'), { recursive: true, force: true });
    c = await server(st, proj);
    try {
      expect((await health(c)).storage.backend).toBe('sqlite');
      expect(await ids(c)).toContain('keep-me');
    } finally { await c.close(); }
  }), 120_000);

  // Review round 4, the n6 case: the first run of a new install, folder moved before the second start.
  it('n6: a new catalog whose folder is moved before its second start keeps its entries', () => withTmp(async tmp => {
    const st = path.join(tmp, 'state'), proj = path.join(tmp, 'proj');
    const X = path.join(tmp, 'X', 'instructions'), Y = path.join(tmp, 'Y', 'instructions');
    let c = await server(st, proj, { INDEX_SERVER_DIR: X });
    expect((await health(c)).storage.backend).toBe('sqlite');
    await add(c, 'first-run-1');
    await add(c, 'first-run-2');
    await c.close();
    fs.mkdirSync(path.dirname(Y), { recursive: true });
    fs.renameSync(X, Y);
    c = await server(st, proj, { INDEX_SERVER_DIR: Y });
    try {
      expect(await ids(c)).toEqual(expect.arrayContaining(['first-run-1', 'first-run-2']));
      expect((await health(c)).storage.warning ?? '').not.toMatch(/holds no entries/);
    } finally { await c.close(); }
  }), 120_000);

  it('F1: 1.42.4-style seed-only <cwd>/instructions does not take over the state-root catalog', () => withTmp(async tmp => {
    const st = path.join(tmp, 'state'), proj = path.join(tmp, 'proj');
    let c = await server(st, proj);
    await add(c, 'mine-1');
    await c.close();
    fs.mkdirSync(path.join(proj, 'instructions'), { recursive: true });
    for (const id of ['000-bootstrapper', '001-lifecycle-bootstrap']) fs.writeFileSync(path.join(proj, 'instructions', `${id}.json`), JSON.stringify({ id, title: id, body: 'seed' }));
    c = await server(st, proj);
    try {
      const h = await health(c);
      expect(h.storage.catalogDir).toBe(path.join(st, 'instructions'));
      expect(await ids(c)).toContain('mine-1');
    } finally { await c.close(); }
  }), 120_000);

  it('F2: switching a JSON catalog to SQLite serves that catalog, not another one\'s database', () => withTmp(async tmp => {
    const st = path.join(tmp, 'state'), projA = path.join(tmp, 'A'), projB = path.join(tmp, 'B');
    fs.mkdirSync(path.join(projA, 'instructions'), { recursive: true });
    fs.writeFileSync(path.join(projA, 'instructions', 'alpha-one.json'), JSON.stringify({ id: 'alpha-one', title: 'alpha', body: 'alpha body', priority: 50, audience: 'all', requirement: 'recommended', categories: ['t'] }));
    let c = await server(st, projB);
    await add(c, 'b-entry');
    await c.close();
    c = await server(st, projA, { INDEX_SERVER_STORAGE_BACKEND: 'sqlite' });
    try {
      const got = await ids(c);
      expect(got).toContain('alpha-one');
      expect(got).not.toContain('b-entry');
    } finally { await c.close(); }
  }), 120_000);
});

describe('real servers: the conditions the reviewer could not check', () => {
  it('first start read-only: no record written, and the next writable start gives the same backend', () => withTmp(async tmp => {
    const st = path.join(tmp, 'state'), proj = path.join(tmp, 'proj');
    let c = await server(st, proj, { INDEX_SERVER_MUTATION: '0' });
    const ro = (await health(c)).storage;
    await c.close();
    expect(fs.existsSync(path.join(st, 'data', 'storage-backend'))).toBe(false);
    c = await server(st, proj);
    try { expect((await health(c)).storage.backend).toBe(ro.backend); } finally { await c.close(); }
  }), 120_000);

  it('record folder cannot be written: the server starts, says "not recorded", and serves', () => withTmp(async tmp => {
    const st = path.join(tmp, 'state'), proj = path.join(tmp, 'proj');
    fs.mkdirSync(path.join(st, 'data'), { recursive: true });
    fs.writeFileSync(path.join(st, 'data', 'storage-backend'), 'a file where the folder should be');
    const err: string[] = [];
    const c = await server(st, proj, {}, err);
    try {
      await add(c, 'still-works');
      expect(await ids(c)).toContain('still-works');
      expect(err.join('')).toMatch(/\[storage\] backend=\w+ .*not recorded/);
    } finally { await c.close(); }
  }), 120_000);

  it('corrupt catalog database: the server starts, and the startup line or health says so', () => withTmp(async tmp => {
    const st = path.join(tmp, 'state'), proj = path.join(tmp, 'proj');
    let c = await server(st, proj);
    const db = (await health(c)).storage.sqlitePath!;
    await add(c, 'x');
    await c.close();
    for (const f of [db, `${db}-wal`, `${db}-shm`]) if (fs.existsSync(f)) fs.writeFileSync(f, 'not a database');
    const err: string[] = [];
    c = await server(st, proj, {}, err);
    try {
      const h = await health(c);
      expect(h.storage.backend).toBe('sqlite');
      const loud = [h.storage.warning ?? '', ...err.join('').split('\n').filter(l => /"level":"(WARN|ERROR)"/.test(l))].join('\n');
      expect(loud).toMatch(/could not be read|not a database|malformed|quarantin|corrupt/i);
    } finally { await c.close(); }
  }), 120_000);

  it('two servers starting at the same moment on a fresh state root agree on backend and database', () => withTmp(async tmp => {
    const st = path.join(tmp, 'state'), proj = path.join(tmp, 'proj');
    const [a, b] = await Promise.all([server(st, proj), server(st, proj)]);
    try {
      const [ha, hb] = await Promise.all([health(a), health(b)]);
      expect(ha.storage.backend).toBe(hb.storage.backend);
      expect(ha.storage.sqlitePath).toBe(hb.storage.sqlitePath);
      expect(fs.readdirSync(path.join(st, 'data', 'storage-backend')).filter(f => /^catalog-[0-9a-f]+\.json$/.test(f))).toHaveLength(1);
    } finally { await Promise.all([a.close(), b.close()]); }
  }), 120_000);
});
