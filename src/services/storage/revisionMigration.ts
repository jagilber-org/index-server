/**
 * Revision history in a JSON <-> SQLite migration (Epic #668 S9; design §5.1,
 * §5.2, §12, §14 S9). Called by migrationEngine.ts after the records and
 * high-water records have moved.
 *
 * Every kept revision moves as stored (number, opId, timestamps, hashes,
 * snapshot), and every event with its kind, ts, revision, opId, actor and
 * detail; the target store assigns event seq. Nothing is captured: the
 * records were already written with preserveRevision (and insertArchived,
 * #775), which never capture, and history is inserted, never derived.
 *
 * Per id, in the target's critical section (SQLite: one transaction):
 *  - a revision the target already holds with the same opId and snapshotHash
 *    is already copied, and an event it already holds is not appended again,
 *    so a rerun after an interruption converges on what one uninterrupted run
 *    gives (R11);
 *  - the same revision number with another opId or snapshotHash is
 *    `history_conflict`, never overwritten, and an opId the target already
 *    holds on another revision (or twice in this id's history) is
 *    `duplicate_op_id`. Either way the id's history is rejected whole and
 *    reported, never dropped silently, while its record has already migrated.
 *  - Ids go in byte order whatever the store's enumeration order, so of two
 *    ids that share an opId the lower id keeps its history (§12, R11).
 */
import { canonicalJson } from './contentRevision.js';
import { keptRecords } from './revisionIntegrity.js';
import type { IRevisionStore, RevisionAccess, RevisionEvent } from './revisionTypes.js';

/** An event as migration compares it: everything but the store-assigned seq. */
const eventKey = ({ seq: _seq, ...e }: RevisionEvent): string => canonicalJson(e);

/**
 * Copy one id's history; call inside the target's section for the id.
 * @param held - opId -> `<id>#<revision>` holding it in the target; updated on success.
 * @returns null when the target now holds the id's whole history, else the rejection.
 */
function copyId(id: string, source: IRevisionStore, target: RevisionAccess, held: Map<string, string>): string | null {
  const records = keptRecords(source, id);
  const local = new Map(target.history.list(id).items.map(s => [s.revision, `${s.opId}|${s.snapshotHash}`] as const));
  const clash = records.find(r => local.has(r.revision) && local.get(r.revision) !== `${r.opId}|${r.snapshotHash}`);
  if (clash) return `history_conflict: revision ${clash.revision} is already held with another opId or content; the id's history was not migrated (its record was)`;
  const fresh = records.filter(r => !local.has(r.revision));
  const seen = new Set<string>();
  for (const r of fresh) {
    const owner = held.get(r.opId);
    if ((owner !== undefined && owner !== `${id}#${r.revision}`) || seen.has(r.opId)) {
      return `duplicate_op_id: the opId of revision ${r.revision} is already held by another revision; the id's history was not migrated (its record was)`;
    }
    seen.add(r.opId);
  }
  for (const r of fresh) target.history.insert(r);
  // Events the target already holds (a rerun) are not appended again; compared as multisets.
  const have = new Map<string, number>();
  for (const e of target.history.listEvents(id)) have.set(eventKey(e), (have.get(eventKey(e)) ?? 0) + 1);
  for (const e of source.listEvents(id)) {
    const k = eventKey(e);
    const n = have.get(k) ?? 0;
    if (n > 0) { have.set(k, n - 1); continue; }
    const { seq: _seq, ...rest } = e;
    target.history.appendEvent(rest);
  }
  for (const r of fresh) held.set(r.opId, `${id}#${r.revision}`);
  return null;
}

/**
 * Copy every id's history from `source` into `target`.
 * @param source - The source catalog's revision store.
 * @param target - The target catalog's revision access (store and per-id section).
 * @param reject - Called once per id whose history is rejected: `history_conflict: ...`,
 *   `duplicate_op_id: ...` or `history_copy_failed: ...`.
 * @param tick - Called after each id, whatever its outcome, for migration progress.
 * @returns Number of ids whose history the target now holds in full.
 */
export function copyRevisionHistory(source: IRevisionStore, target: RevisionAccess, reject: (id: string, error: string) => void, tick: () => void): number {
  const held = new Map<string, string>();
  for (const id of target.history.ids()) for (const s of target.history.list(id).items) held.set(s.opId, `${id}#${s.revision}`);
  let copied = 0;
  for (const id of [...source.ids()].sort()) {
    let error: string | null;
    try {
      error = target.inIdSection(id, () => copyId(id, source, target, held));
    } catch (err) {
      // A store refusal (an id the target cannot hold, a write error) rejects this id only; SQLite rolls its section back.
      error = `history_copy_failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (error) reject(id, error); else copied++;
    tick();
  }
  return copied;
}
