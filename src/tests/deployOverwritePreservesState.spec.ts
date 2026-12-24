/**
 * deploy-local.ps1 -Overwrite keeps server state (#867, SR-10).
 *
 * -Overwrite used to delete every top-level item in the destination except
 * instructions/, backups/, .certs/ and node_modules/. An install whose state
 * lives in the destination lost data/ (the SQLite catalog index.db and its
 * -wal/-shm), .env, logs/, metrics/, feedback/ and snapshots/. It now removes
 * only what a deploy itself writes. This spec runs the real cleanup function
 * against a throwaway folder holding a real SQLite catalog.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const helper = path.join(repoRoot, 'scripts', 'deploy', 'Clear-DeployDestination.ps1');

let hasPwsh = false;
try { execFileSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }); hasPwsh = true; } catch { /* pwsh not available */ }
const itPwsh = hasPwsh ? it : it.skip;

function seed(dest: string) {
  const w = (rel: string, body = 'x') => { const p = path.join(dest, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
  fs.mkdirSync(path.join(dest, 'data'), { recursive: true });
  const db = new DatabaseSync(path.join(dest, 'data', 'index.db'));
  db.exec('CREATE TABLE instructions (id TEXT PRIMARY KEY, body TEXT)');
  const ins = db.prepare('INSERT INTO instructions VALUES (?, ?)');
  for (let i = 0; i < 25; i++) ins.run(`entry-${i}`, `body ${i}`);
  db.close();
  // deploy-owned
  w('dist/server/index-server.js'); w('schemas/instruction.schema.json'); w('scripts/client/x.ps1');
  w('docs/panels/a.md'); w('docs/screenshots/a.png'); w('package.json', '{}'); w('package-lock.json', '{}');
  w('LICENSE'); w('start.ps1'); w('start.cmd'); w('deployment-manifest.json', '{}');
  // state and operator files
  w('.env', 'INDEX_SERVER_ADMIN_API_KEY=keep'); w('data/embeddings.json', '{}'); w('data/state/s.json', '{}');
  w('data/messaging/m.jsonl'); w('logs/mcp-server.log'); w('metrics/m.json'); w('feedback/f.json');
  w('snapshots/s.json'); w('state/x.json'); w('index-messaging/c.json'); w('instructions/a.json', '{}');
  w('backups/b.zip'); w('.certs/server.crt'); w('node_modules/p/index.js'); w('operator-notes.txt');
  w('docs/operator-runbook.md');
}

describe('deploy-local -Overwrite cleanup', () => {
  itPwsh('removes only deploy-owned content and keeps the SQLite catalog and all state', () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-overwrite-'));
    try {
      seed(dest);
      const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
        `. '${helper.replace(/'/g, "''")}'; Clear-DeployDestination -Destination '${dest.replace(/'/g, "''")}' | Out-Null`], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);

      for (const gone of ['dist', 'schemas', 'scripts', 'docs/panels', 'docs/screenshots', 'package.json', 'package-lock.json', 'LICENSE', 'start.ps1', 'start.cmd', 'deployment-manifest.json']) {
        expect(fs.existsSync(path.join(dest, gone)), `${gone} should be removed`).toBe(false);
      }
      for (const kept of ['.env', 'data/embeddings.json', 'data/state/s.json', 'data/messaging/m.jsonl', 'logs/mcp-server.log', 'metrics/m.json', 'feedback/f.json', 'snapshots/s.json', 'state/x.json', 'index-messaging/c.json', 'instructions/a.json', 'backups/b.zip', '.certs/server.crt', 'node_modules/p/index.js', 'operator-notes.txt', 'docs/operator-runbook.md']) {
        expect(fs.existsSync(path.join(dest, kept)), `${kept} should be kept`).toBe(true);
      }
      const db = new DatabaseSync(path.join(dest, 'data', 'index.db'), { readOnly: true });
      const row = db.prepare('SELECT COUNT(*) AS n FROM instructions').get() as { n: number };
      db.close();
      expect(row.n).toBe(25);
    } finally {
      fs.rmSync(dest, { recursive: true, force: true });
    }
  });

  it('deploy-local.ps1 uses the helper and no longer removes everything outside a short keep-list', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'scripts', 'deploy', 'deploy-local.ps1'), 'utf8');
    expect(src).toMatch(/Clear-DeployDestination\.ps1/);
    expect(src).toMatch(/Clear-DeployDestination -Destination \$Destination/);
    expect(src).not.toMatch(/Get-ChildItem -Force -LiteralPath \$Destination[^\n]*\|\s*ForEach-Object/);
  });
});
