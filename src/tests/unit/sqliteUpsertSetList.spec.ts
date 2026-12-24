/**
 * #791 B2 (Trinity co-review): the active-row writers upsert with
 * ON CONFLICT(id) DO UPDATE SET <every column>. A column missing from that SET
 * list keeps its OLD value on every edit, silently: before this row only
 * content_revision was pinned (S1 rows), and dropping semantic_summary, links
 * or last_applied_at from the list left every storage and search spec green.
 *
 * The column list comes from the live schema (PRAGMA table_info), not from the
 * SQL text, so a column added later is covered too: an edit that changes every
 * field must leave the row exactly as a fresh insert of the edited entry does.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type { InstructionEntry } from '../../models/instruction';
import { SqliteStore } from '../../services/storage/sqliteStore';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows may hold briefly */ } } });
function dbPath(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'upsert791-')); dirs.push(d); return path.join(d, 'index.db'); }

/** An entry with every persisted field set; `v` (1 or 2) makes every value differ between the two versions. */
function full(v: 1 | 2): InstructionEntry {
  const ts = (d: number) => `2026-0${v}-0${d}T00:00:00.000Z`;
  return {
    id: 'upsert-target', title: `Title v${v}`, body: `Body text version ${v}.`, rationale: `Rationale v${v}`,
    priority: 10 * v, audience: v === 1 ? 'all' : 'group', requirement: v === 1 ? 'recommended' : 'mandatory',
    categories: [`cat-v${v}`], contentType: v === 1 ? 'instruction' : 'knowledge', primaryCategory: `cat-v${v}`,
    sourceHash: String(v).repeat(64), schemaVersion: String(v + 3), deprecatedBy: `old-v${v}`, createdAt: ts(1), updatedAt: ts(2),
    version: `${v}.0.0`, status: v === 1 ? 'draft' : 'approved', owner: `owner-v${v}`, priorityTier: v === 1 ? 'P1' : 'P2',
    classification: v === 1 ? 'public' : 'internal', lastReviewedAt: ts(3), nextReviewDue: ts(4), reviewIntervalDays: 30 * v,
    changeLog: Array.from({ length: v }, (_, i) => ({ version: `${i + 1}.0.0`, changedAt: ts(5), summary: `change ${i}` })),
    supersedes: `prev-v${v}`, archivedAt: ts(6), workspaceId: `ws-v${v}`, userId: `user-v${v}`, teamIds: [`team-v${v}`],
    semanticSummary: `Summary v${v}`, createdByAgent: `agent-v${v}`, sourceWorkspace: `src-v${v}`, extensions: { v },
    links: [{ target: `link-v${v}` }], riskScore: v, usageCount: v, firstSeenTs: ts(7), lastUsedAt: ts(8),
    retrievedCount: v, appliedCount: v, lastRetrievedAt: ts(9), lastAppliedAt: `2026-0${v}-10T00:00:00.000Z`, contentRevision: v + 5,
  } as InstructionEntry;
}

function row(p: string, id: string): Record<string, unknown> {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return db.prepare('SELECT * FROM instructions WHERE id = ?').get(id) as Record<string, unknown>; } finally { db.close(); }
}
function columns(p: string): string[] {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return (db.prepare("SELECT name FROM pragma_table_info('instructions')").all() as Array<{ name: string }>).map(c => c.name); } finally { db.close(); }
}
function written(p: string, ...entries: InstructionEntry[]): Record<string, unknown> {
  const s = new SqliteStore(p);
  try { for (const e of entries) s.write(e, { preserveRevision: true }); } finally { s.close(); }
  return row(p, 'upsert-target');
}

describe('#791 B2: an edit updates every column of the active row', () => {
  it('upsert(v1 -> v2) leaves the row identical to a fresh insert of v2, for every non-id column of the live schema', () => {
    const before = written(dbPath(), full(1));
    const freshPath = dbPath();
    const fresh = written(freshPath, full(2));
    const edited = written(dbPath(), full(1), full(2));
    const cols = columns(freshPath).filter(c => c !== 'id');
    expect(cols.length, 'precondition: the schema has its 42 non-id columns').toBeGreaterThanOrEqual(42);
    // Precondition: v1 and v2 differ in every column, else a dropped SET entry could not show.
    expect(cols.filter(c => before[c] === fresh[c]), 'columns the fixture does not change (extend full())').toEqual([]);
    expect(cols.filter(c => edited[c] !== fresh[c]), 'columns an edit did not update (missing from the ON CONFLICT SET list)').toEqual([]);
  });
});
