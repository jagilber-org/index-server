#!/usr/bin/env node
/**
 * Measure what a pre-#682 build does with a schema-v4 (contentRevision) DB
 * (design_668_revision_history.md §13 and §14 S1: "the SQLite downgrade
 * measurement"). Nothing here is inferred from reading code: both SqliteStore
 * versions run against one DB file.
 *
 *   node scripts/diagnostics/measure-sqlite-downgrade.mjs [--old <git-ref>]
 *
 * --old is a commit from before S1 (default 1e76e81, main just before #795).
 * The old src/ tree is read with `git show`, and both stores are bundled
 * with esbuild into a temp dir. Prints one JSON object of facts. Writes only
 * under os.tmpdir().
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const repo = process.cwd();
const oldRef = process.argv.includes('--old') ? process.argv[process.argv.indexOf('--old') + 1] : '1e76e81';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-downgrade-'));

function bundle(srcRoot, out) {
  buildSync({
    stdin: { contents: "export { SqliteStore } from './src/services/storage/sqliteStore';\n", resolveDir: srcRoot, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: out,
    external: ['node:sqlite'], nodePaths: [path.join(repo, 'node_modules')], logLevel: 'error',
  });
  return require(out).SqliteStore;
}

try {
  const oldRoot = path.join(work, 'old');
  fs.mkdirSync(oldRoot);
  // git show per file, not tar: GNU tar on Windows reads `C:` in a path as a remote host.
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', oldRef, 'src', 'schemas', 'package.json'], { cwd: repo, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  for (const f of files) {
    const out = path.join(oldRoot, f);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, execFileSync('git', ['show', `${oldRef}:${f}`], { cwd: repo, maxBuffer: 64 * 1024 * 1024 }));
  }
  const OldStore = bundle(oldRoot, path.join(work, 'old.cjs'));
  const NewStore = bundle(repo, path.join(work, 'new.cjs'));

  const dbPath = path.join(work, 'index.db');
  const now = new Date().toISOString();
  const entry = (id, body) => ({ id, title: `T ${id}`, body, priority: 50, audience: 'all', requirement: 'optional', categories: ['general'],
    contentType: 'instruction', sourceHash: 'a'.repeat(64), schemaVersion: '10', createdAt: now, updatedAt: now });
  const peek = () => {
    const db = new DatabaseSync(dbPath);
    try {
      return {
        schemaVersion: db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get()?.value,
        x: db.prepare("SELECT content_revision AS rev, body FROM instructions WHERE id = 'x'").get(),
        hwmTable: !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'instruction_revision_hwm'").get(),
        hwmY: db.prepare("SELECT max_revision AS m FROM instruction_revision_hwm WHERE instruction_id = 'y'").get()?.m ?? null,
      };
    } finally { db.close(); }
  };

  // 1. The S1 build: x at revision 3, y purged at revision 2 (high-water 2).
  const s1 = new NewStore(dbPath);
  s1.write(entry('x', 'v1')); s1.write(entry('x', 'v2')); s1.write(entry('x', 'v3'));
  s1.write(entry('y', 'y1')); s1.write(entry('y', 'y2')); s1.remove('y');
  s1.close();
  const afterS1 = peek();

  // 2. The pre-S1 build opens it, loads it, and writes x once.
  let oldOpen = 'ok', oldLoaded = null, oldWrite = 'ok';
  let old;
  try { old = new OldStore(dbPath); } catch (e) { oldOpen = `rejected: ${e.message}`; }
  if (old) {
    try { oldLoaded = old.load().entries.map(e => ({ id: e.id, contentRevision: e.contentRevision ?? null })); } catch (e) { oldLoaded = `load failed: ${e.message}`; }
    try { old.write(entry('x', 'written by the old build')); } catch (e) { oldWrite = `failed: ${e.message}`; }
    old.close();
  }
  const afterOld = peek();

  // 3. The S1 build opens it again: does a token from before the downgrade still match?
  const s1b = new NewStore(dbPath);
  let staleTokenAfterReupgrade;
  try { s1b.write(entry('x', 'stale writer'), { expectedRevision: 3 }); staleTokenAfterReupgrade = 'accepted'; }
  catch (e) { staleTokenAfterReupgrade = `refused: ${e.code ?? e.message}`; }
  const recreatedY = s1b.write(entry('y', 're-created after downgrade')).contentRevision;
  // Two ordinary edits bring x back up to the number a pre-downgrade client holds.
  s1b.write(entry('x', 'edit a')); const xNow = s1b.write(entry('x', 'edit b')).contentRevision;
  let staleTokenAfterTwoEdits;
  try { s1b.write(entry('x', 'pre-downgrade client'), { expectedRevision: 3 }); staleTokenAfterTwoEdits = 'accepted (ABA: content it never read)'; }
  catch (e) { staleTokenAfterTwoEdits = `refused: ${e.code ?? e.message}`; }
  s1b.close();

  console.log(JSON.stringify({
    oldRef, afterS1, oldOpen, oldLoaded, oldWrite, afterOld,
    reupgrade: { schemaVersion: peek().schemaVersion, staleTokenFromBeforeDowngrade: staleTokenAfterReupgrade, recreatedYRevision: recreatedY,
      xRevisionAfterTwoEdits: xNow, staleToken3AfterTwoEdits: staleTokenAfterTwoEdits },
  }, null, 2));
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* Windows may hold the DB briefly */ }
}
