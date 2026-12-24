/**
 * Epic #668 S5 guard (design §5.3 last paragraph, §14 S5): every persisted
 * content write goes through the store write primitive, and every routed write
 * says what kind of mutation it is, so capture (S3/S4) sees it.
 *
 * Reads src/ (tests excluded) with the TypeScript parser, so a call split over
 * several lines is still one call. Three rules:
 *
 *  R1 Every writeEntry / writeEntryAsync call outside indexContext.ts (which
 *     defines them) passes an object literal with a `mutation` property.
 *     writeEntry mints the opId per call from it.
 *  R2 Outside src/services/storage/ and indexContext.ts, a direct store write
 *     (`<store>.write(`, `jsonCasWrite(`) passes an object literal with
 *     `capture` or `preserveRevision` (migration copies only).
 *  R3 Raw file writes (writeFileSync, renameSync, copyFileSync, appendFileSync,
 *     writeFile, atomicWriteJson, atomicCreateJson, atomicWriteString) outside
 *     src/services/storage/ are a ratchet: each file that has them is listed
 *     below with its count and the reason none of them writes instruction
 *     content. A new file, or a higher count, fails until it is routed through
 *     the store or justified here.
 *
 * Each rule is shown red on a synthetic source at the bottom.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.join(process.cwd(), 'src');
const STORAGE = 'src/services/storage/';
const INDEX_CONTEXT = 'src/services/indexContext.ts';

const RAW_WRITERS = new Set(['writeFileSync', 'renameSync', 'copyFileSync', 'appendFileSync', 'writeFile', 'atomicWriteJson', 'atomicCreateJson', 'atomicWriteString']);

/**
 * R3 allowlist: files outside the store that write files, with the number of
 * raw write calls and why none of them is a persisted instruction write.
 */
const RAW_WRITE_ALLOWLIST: Record<string, { count: number; reason: string }> = {
  'src/config/runtimeOverrides.ts': { count: 4, reason: 'dashboard config overlay file under the state root' },
  'src/config/storageBackendChoice.ts': { count: 4, reason: 'the per-catalog backend record under <STATE_ROOT>/data/storage-backend/ (atomic temp + link/rename, an unreadable one renamed aside), the catalog.json sidecar beside a per-catalog database, and the .index-server-catalog marker in the catalog folder naming that database (no .json extension, so no loader reads it; #867 round 3) (1.50.0); never an instruction file' },
  'src/services/instructionsBackup.ts': { count: 1, reason: 'renames a finished bulk-delete backup folder from .partial into place under the backups folder (#867 review L1); never an instruction file' },
  'src/dashboard/export/exporters/csvExporter.ts': { count: 2, reason: 'metrics export to a caller-chosen file' },
  'src/dashboard/export/exporters/jsonExporter.ts': { count: 1, reason: 'metrics export to a caller-chosen file' },
  'src/dashboard/export/exporters/xmlExporter.ts': { count: 2, reason: 'metrics export to a caller-chosen file' },
  'src/dashboard/server/AdminPanel.ts': { count: 2, reason: 'admin backup zip, and backup restore: a whole-catalog replace like a migration, not a per-entry mutation (§5.3 lists no row for it; S9 owns backup round trips)' },
  'src/dashboard/server/adminSqliteCatalog.ts': { count: 1, reason: 'extracts the index.db of a backup zip to a temp file for the whole-DB sqlite restore (#759); the catalog write itself is the page-level publish in storage/sqliteRestore.ts' },
  'src/dashboard/server/FileMetricsStorage.ts': { count: 1, reason: 'metrics snapshots' },
  'src/dashboard/server/InstanceManager.ts': { count: 1, reason: 'instance registry under the state root' },
  'src/dashboard/server/KnowledgeStore.ts': { count: 1, reason: 'knowledge store file, not the instruction catalog' },
  'src/dashboard/server/LeaderElection.ts': { count: 2, reason: 'leader lock file' },
  'src/dashboard/server/MetricsCollector.ts': { count: 1, reason: 'metrics file' },
  'src/dashboard/server/SessionPersistenceManager.ts': { count: 4, reason: 'dashboard session files' },
  'src/services/atomicFs.ts': { count: 2, reason: 'the atomic write helpers themselves (one temp write + one rename, shared by all four; #804); the store calls them' },
  'src/services/auditLog.ts': { count: 2, reason: 'audit log' },
  'src/services/backupZip.ts': { count: 1, reason: 'backup zip of the catalog (read side of the catalog)' },
  'src/services/bootstrapGating.ts': { count: 3, reason: 'bootstrap.pending/confirmed state files, which every scanner skips' },
  'src/services/embeddingService.ts': { count: 1, reason: 'embedding cache' },
  'src/services/featureFlags.ts': { count: 1, reason: 'feature flag file' },
  'src/services/feedbackStorage.ts': { count: 2, reason: 'feedback store' },
  'src/services/fileLock.ts': { count: 1, reason: 'lock holder line' },
  'src/services/handlers/instructions.revisionMutations.ts': { count: 1, reason: 'pruneRevisions backupHistory: the opt-in history backup file in the backups dir (design_668 §9, T7), not a catalog write' },
  'src/services/indexContext.ts': { count: 1, reason: 'diagnoseInstructionsDir writability probe (written and unlinked)' },
  'src/services/indexLoader.ts': { count: 4, reason: 'the loader manifest and the skipped-files report (the migration rewrite goes through storage/migrationRewrite.ts)' },
  'src/services/indexVersionSignal.ts': { count: 1, reason: '.index-version signal file' },
  'src/services/logRotation.ts': { count: 4, reason: 'server and audit log rotation (#689): the .rotate.lock file and the <log>.N rename chain' },
  'src/services/manifestManager.ts': { count: 2, reason: 'catalog manifest' },
  'src/services/mcpConfig/backup.ts': { count: 2, reason: 'MCP config backups' },
  'src/services/mcpConfig/dataRoot.ts': { count: 1, reason: 'the .index-server-root.json marker that setup writes into its own data folder, so the uninstaller can recognise it (#872); not an instruction write' },
  'src/services/mcpConfig/wizardLock.ts': { count: 1, reason: 'the setup/uninstall wizard lock in the temp folder, created exclusively so two wizards cannot apply at once (#872); not an instruction write' },
  'src/services/messaging/messagingPersistence.ts': { count: 5, reason: 'agent mailbox' },
  'src/services/performanceBaseline.ts': { count: 1, reason: 'perf baseline report' },
  'src/services/tracing.ts': { count: 1, reason: 'trace file' },
  'src/services/usageBuckets.ts': { count: 3, reason: 'usage telemetry (telemetry class, never captured)' },
  'src/utils/BufferRing.ts': { count: 3, reason: 'ring buffer persistence' },
};

interface Finding { file: string; line: number; rule: 'R1' | 'R2'; text: string }

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { if (ent.name !== 'tests' && ent.name !== 'tests._park') out.push(...srcFiles(full)); }
    else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts') && !ent.name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

function calleeName(call: ts.CallExpression): string {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return '';
}

function optsHas(call: ts.CallExpression, index: number, names: string[]): boolean {
  const arg = call.arguments[index];
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  return arg.properties.some(p => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name) && names.includes(p.name.text));
}

/** True for `x.write(...)` where x reads as an instruction store. */
function isStoreWrite(call: ts.CallExpression, sf: ts.SourceFile): boolean {
  const e = call.expression;
  if (!ts.isPropertyAccessExpression(e) || e.name.text !== 'write') return false;
  const recv = e.expression.getText(sf);
  return /store/i.test(recv) || /getStoreFor(Write|Dir)\(/.test(recv);
}

/**
 * Scan one source text.
 * @returns R1/R2 findings and the R3 raw-write count.
 */
export function scanSource(relPath: string, text: string): { findings: Finding[]; rawWrites: number } {
  const rel = relPath.replace(/\\/g, '/');
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const findings: Finding[] = [];
  let rawWrites = 0;
  const inStorage = rel.startsWith(STORAGE);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const at = (rule: Finding['rule']) => findings.push({ file: rel, line, rule, text: node.getText(sf).slice(0, 120) });
      // calleeName covers both `writeEntry(e)` and `ctx.writeEntry(e)` (#799 gate, S6).
      if ((name === 'writeEntry' || name === 'writeEntryAsync') && rel !== INDEX_CONTEXT && !optsHas(node, 1, ['mutation'])) at('R1');
      if (!inStorage && rel !== INDEX_CONTEXT) {
        if (name === 'jsonCasWrite' && !optsHas(node, 2, ['capture', 'preserveRevision'])) at('R2');
        if (isStoreWrite(node, sf) && !optsHas(node, 1, ['capture', 'preserveRevision'])) at('R2');
      }
      if (!inStorage && RAW_WRITERS.has(name)) rawWrites++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { findings, rawWrites };
}

function scanRepo(): { findings: Finding[]; raw: Map<string, number> } {
  const findings: Finding[] = [];
  const raw = new Map<string, number>();
  for (const full of srcFiles(SRC)) {
    const rel = path.relative(process.cwd(), full);
    const r = scanSource(rel, fs.readFileSync(full, 'utf8'));
    findings.push(...r.findings);
    if (r.rawWrites) raw.set(rel.replace(/\\/g, '/'), r.rawWrites);
  }
  return { findings, raw };
}

describe('S5 #668 write-path guard', () => {
  const { findings, raw } = scanRepo();

  it('R1: every writeEntry/writeEntryAsync call declares its mutation type', () => {
    expect(findings.filter(f => f.rule === 'R1'), 'pass { mutation: <MutationType> } so the write is captured (design §5.3)').toEqual([]);
  });

  it('R2: no store write outside the store skips capture metadata', () => {
    expect(findings.filter(f => f.rule === 'R2'), 'route through writeEntry, or pass capture (or preserveRevision for a migration copy)').toEqual([]);
  });

  it('R3: no new raw file writer outside the store, and no file gained a raw write', () => {
    const problems: string[] = [];
    for (const [file, count] of raw) {
      const allowed = RAW_WRITE_ALLOWLIST[file];
      if (!allowed) problems.push(`${file}: ${count} raw write(s) and no allowlist entry`);
      else if (count > allowed.count) problems.push(`${file}: ${count} raw writes, allowlist says ${allowed.count}`);
    }
    expect(problems, 'route instruction writes through the store; justify anything else in RAW_WRITE_ALLOWLIST').toEqual([]);
  });

  it('R3: the allowlist is not stale (a removed writer must leave the list)', () => {
    const stale = Object.entries(RAW_WRITE_ALLOWLIST).filter(([f, a]) => (raw.get(f) ?? 0) < a.count).map(([f, a]) => `${f}: allowlist ${a.count}, found ${raw.get(f) ?? 0}`);
    expect(stale).toEqual([]);
  });

  it('FileIndexRepository is gone (CQ-5: no caller; it wrote around the store)', () => {
    expect(fs.existsSync(path.join(SRC, 'services', 'indexRepository.ts'))).toBe(false);
  });

  describe('each rule goes red on a violating source', () => {
    it('R1 flags a writeEntry with no mutation, across lines', () => {
      const bad = scanSource('src/services/handlers/x.ts', 'writeEntry(\n  e,\n  { expectedRevision: 1 },\n);\nwriteEntryAsync(e);');
      expect(bad.findings.map(f => [f.rule, f.line])).toEqual([['R1', 1], ['R1', 5]]);
      expect(scanSource('src/services/handlers/x.ts', "writeEntry(e, { mutation: 'groom' });").findings).toEqual([]);
    });

    // #799 gate (Morpheus): R1 keys on a bare identifier, so `ctx.writeEntry(e)` passes unchecked. Assigned to S6.
    it('R1 flags a property-access writeEntry (ctx.writeEntry) with no mutation', () => {
      const bad = scanSource('src/services/handlers/x.ts', 'ctx.writeEntry(e);\nindexContext.writeEntryAsync(\n  e,\n  { expectedRevision: 1 },\n);');
      expect(bad.findings.map(f => [f.rule, f.line])).toEqual([['R1', 1], ['R1', 2]]);
      expect(scanSource('src/services/handlers/x.ts', "ctx.writeEntry(e, { mutation: 'patch' });").findings, 'control: with a mutation it passes').toEqual([]);
      expect(scanSource('src/services/indexContext.ts', 'this.writeEntry(e);').findings, 'indexContext.ts defines them and stays exempt').toEqual([]);
    });

    it('R1 does not accept an opts variable it cannot see into', () => {
      expect(scanSource('src/services/handlers/x.ts', 'const o = { mutation: "patch" }; writeEntry(e, o);').findings.map(f => f.rule)).toEqual(['R1']);
    });

    it('R2 flags a direct store write and jsonCasWrite outside the store', () => {
      const src = 'getStoreForWrite(dir).write(e);\nstore.write(e, { expectedRevision: 2 });\njsonCasWrite(dir, e, { expectedRevision: 0 });';
      expect(scanSource('src/services/seedBootstrap.ts', src).findings.map(f => f.rule)).toEqual(['R2', 'R2', 'R2']);
      expect(scanSource('src/services/storage/jsonFileStore.ts', src).findings, 'the store itself is exempt').toEqual([]);
      expect(scanSource('src/services/x.ts', 'store.write(e, { preserveRevision: true }); jsonCasWrite(d, e, { capture });').findings).toEqual([]);
    });

    it('R3 counts raw writers outside the store only', () => {
      expect(scanSource('src/services/x.ts', 'fs.writeFileSync(a, b); fs.renameSync(a, b); atomicWriteJson(a, b); fs.readFileSync(a);').rawWrites).toBe(3);
      expect(scanSource('src/services/storage/x.ts', 'fs.writeFileSync(a, b);').rawWrites).toBe(0);
    });
  });
});
