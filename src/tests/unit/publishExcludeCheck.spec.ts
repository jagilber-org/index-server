/**
 * .publish-exclude entries must match something (#867, docs-user B8).
 *
 * 28 script entries named paths that had moved into subfolders (17) or been
 * deleted (11), so 17 scripts meant to stay internal were published while
 * the exclude file looked right. check-publish-exclude.mjs fails on any entry
 * that matches no committed path and does not name a gitignored path.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
/**
 * True only in the published mirror: New-CleanRoomCopy.ps1 writes
 * .publish-manifest.json there and strips .publish-exclude itself (it lists
 * itself). The two rows that read this repository's .publish-exclude have no
 * subject in the mirror, and release.yml runs this suite there: they failed the
 * release's unit test gate with ENOENT. Same sentinel as
 * scripts/lib/published-mirror.mjs (not importable from src/: rootDir).
 */
const HAS_PUBLISH_MANIFEST = fs.existsSync(path.join(repoRoot, '.publish-manifest.json'));
type Row = { pattern: string; hits: number; status: string };
type Mod = { checkExclude: (o: { cwd?: string; ref?: string }) => { rows: Row[]; stale: Row[] }; isExcluded: (p: string[], rel: string) => boolean };
const load = async () => (await import(pathToFileURL(path.join(repoRoot, 'scripts', 'governance', 'check-publish-exclude.mjs')).href)) as Mod;

describe('publish-exclude check', () => {
  it('flags a moved-file entry as stale and accepts matching and gitignored entries', async () => {
    const { checkExclude } = await load();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-exclude-'));
    try {
      const w = (rel: string, body = 'x\n') => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
      execFileSync('git', ['init', '--quiet'], { cwd: dir });
      w('scripts/deploy/tool.ps1'); w('internal/a.md'); w('.gitignore', 'logs/\n');
      w('.publish-exclude', 'internal/\nlogs/\nscripts/tool.ps1\n');
      execFileSync('git', ['add', '.'], { cwd: dir });
      const { rows, stale } = checkExclude({ cwd: dir });
      expect(Object.fromEntries(rows.map((r) => [r.pattern, r.status]))).toEqual({ 'internal/': 'matches', 'logs/': 'defensive', 'scripts/tool.ps1': 'stale' });
      expect(stale.map((r) => r.pattern)).toEqual(['scripts/tool.ps1']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(HAS_PUBLISH_MANIFEST)('this repository has no stale entries', async () => { // SKIP_OK: environment-gated: .publish-exclude is publish-excluded, so the subject is absent in the mirror only
    const { checkExclude } = await load();
    expect(checkExclude({ cwd: repoRoot }).stale.map((r) => r.pattern)).toEqual([]);
  });

  it.skipIf(HAS_PUBLISH_MANIFEST)('keeps the internal design history and one-off production migrations out', async () => { // SKIP_OK: environment-gated: .publish-exclude is publish-excluded, so the subject is absent in the mirror only
    const { isExcluded } = await load();
    const patterns = fs.readFileSync(path.join(repoRoot, '.publish-exclude'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    for (const rel of ['specs/internal/design_668_revision_history.md', 'specs/internal/design_676_body_vectors.md', 'specs/internal/design_687_tools_list_budget.md', 'specs/internal/design_review_action_plan_2026-09.md', 'specs/internal/project_prd.md', 'specs/internal/triage/issue-352-security-alerts.md',
      'scripts/migration/purge-instructions.ps1', 'scripts/migration/add-contenttype-prod.ps1', 'scripts/migration/test-contenttype-migration.ps1']) {
      expect(isExcluded(patterns, rel), rel).toBe(true);
    }
    for (const rel of ['docs/architecture.md', 'docs/tools.md', 'scripts/deploy/deploy-local.ps1', 'scripts/deploy/prod-health.ps1', 'scripts/client/powershell-mcp-server.ps1', 'scripts/governance/purge-extra-decls.mjs']) {
      expect(isExcluded(patterns, rel), rel).toBe(false);
    }
  });

  it('runs in guard:all and in the clean-room build', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['guard:publish-exclude']).toMatch(/check-publish-exclude\.mjs/);
    expect(pkg.scripts['guard:all']).toMatch(/guard:publish-exclude/);
    const cr = fs.readFileSync(path.join(repoRoot, 'scripts', 'deploy', 'New-CleanRoomCopy.ps1'), 'utf8');
    expect(cr).toMatch(/check-publish-exclude\.mjs/);
  });
});
