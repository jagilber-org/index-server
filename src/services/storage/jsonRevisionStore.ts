/**
 * JSON-backend revision store (Epic #668 S4; design §6.1).
 *
 * One immutable file per revision, `.revisions/<id>/<revision>.json`, written
 * create-only (atomicCreateJson) so an existing revision is never replaced, and an
 * append-only `events.jsonl` beside it. Every path goes through
 * revisionPaths.ts, which refuses an id that fails the id regex or escapes the
 * revisions root.
 *
 * Concurrency (IRevisionStore contract): the caller holds the id's catalog
 * lock (jsonCasWrite.withCatalogLock) around every write; this class takes
 * none. Multi-file operations go through jsonRevisionJournal.ts.
 *
 * Nothing here is visible to a catalog scanner: they all read top-level
 * `*.json` names only (design §6.1, jsonRevisionScannerInvisibility.spec.ts).
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { atomicCreateJson } from '../atomicFs.js';
import { recordHighWater } from './jsonCasWrite.js';
import { nestedTooDeep, REVISION_MAX_DEPTH } from './revisionRecord.js';
import { eventsFile, isRevisionId, parseRevisionFileName, revisionFile, revisionIdDir, revisionsRoot } from './revisionPaths.js';
import type {
  IRevisionStore, RevisionEvent, RevisionEventKind, RevisionListQuery, RevisionPage, RevisionPurgeResult,
  RevisionRecord, RevisionStats, RevisionSummary,
} from './revisionTypes.js';

/**
 * Replace an id's `events.jsonl` with `events` (tmp + rename).
 * @param file - The events file.
 * @param events - Events to keep, in seq order.
 */
export function atomicWriteJsonl(file: string, events: RevisionEvent[]): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, events.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

const NL = 0x0a;
/** Bytes {@link JsonRevisionStore.newestEvent} reads per step back from the end of `events.jsonl`. */
const EVENTS_TAIL_CHUNK = 64 * 1024;

/** One `events.jsonl` line as an event, or null when it is blank or torn. */
function parseEvent(line: Buffer): RevisionEvent | null {
  const text = line.toString('utf8');
  if (!text.trim()) return null;
  try {
    const e = JSON.parse(text) as RevisionEvent;
    return e && typeof e.seq === 'number' ? e : null;
  } catch { return null; } // torn line from a crashed append
}

/** The last byte of `file`; undefined when it is missing or empty. */
function lastByte(file: string): number | undefined {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return undefined; } // first event
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return undefined;
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    return b[0];
  } finally { fs.closeSync(fd); }
}

/** Drop the snapshot: a summary is everything else. */
function summaryOf(record: RevisionRecord): RevisionSummary {
  const { snapshot: _snapshot, ...summary } = record;
  return summary;
}

export class JsonRevisionStore implements IRevisionStore {
  /** @param dir - Instructions directory (INDEX_SERVER_DIR); history is bound to it, never to the state root. */
  constructor(private readonly dir: string) {}

  /** Kept revision numbers of `id`, ascending. Names only: no file is read. */
  revisionNumbers(id: string): number[] {
    let names: string[];
    try { names = fs.readdirSync(revisionIdDir(this.dir, id)); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; // no history for this id
      throw err;
    }
    return names.map(parseRevisionFileName).filter((n): n is number => n !== null).sort((a, b) => a - b);
  }

  insert(record: RevisionRecord): void {
    const file = revisionFile(this.dir, record.id, record.revision);
    if (fs.existsSync(file)) throw new Error(`revision ${record.revision} of "${record.id}" already exists`);
    // No per-id opId scan (S12 R-A(4) ruling 1): it read every kept snapshot on every capture. A
    // capture's opId is a fresh randomUUID per (id, write) and its journal intent is create-only;
    // import and migration, which bring opIds in, check them first (revisionExchange.ts,
    // revisionMigration.ts); integrity_verify reports duplicate_op_id.
    atomicCreateJson(file, record); // EEXIST if it exists; the id's catalog lock serializes inserts
  }

  latest(id: string): RevisionSummary | null {
    const nums = this.revisionNumbers(id);
    for (let i = nums.length - 1; i >= 0; i--) {
      const rec = this.get(id, nums[i]);
      if (rec) return summaryOf(rec);
    }
    return null;
  }

  list(id: string, query: RevisionListQuery = {}): RevisionPage {
    const all = this.revisionNumbers(id).reverse()
      .map(n => this.readable(id, n))
      .filter((r): r is RevisionRecord => r !== null)
      .filter(r => (!query.since || r.capturedAt >= query.since) && (!query.until || r.capturedAt <= query.until));
    const offset = Math.max(0, query.offset ?? 0);
    const items = all.slice(offset, query.limit !== undefined ? offset + Math.max(0, query.limit) : undefined).map(summaryOf);
    return { total: all.length, items };
  }

  get(id: string, revision: number): RevisionRecord | null {
    let raw: string;
    try { raw = fs.readFileSync(revisionFile(this.dir, id, revision), 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null; // not kept
      throw err;
    }
    const rec = JSON.parse(raw) as RevisionRecord;
    if (nestedTooDeep(rec)) throw new Error(`revision ${revision} of "${id}" nests deeper than ${REVISION_MAX_DEPTH} levels`); // S12 B2
    // A file whose content names another id or revision is not this revision.
    return rec && rec.id === id && rec.revision === revision ? rec : null;
  }

  /**
   * {@link get} for listings and totals: one unreadable revision (torn, not JSON, a
   * directory, too deep) is left out instead of failing the whole read (S12 B3).
   * integrity_verify reports it as unreadable_revision; writes still use get and refuse.
   */
  private readable(id: string, revision: number): RevisionRecord | null {
    try { return this.get(id, revision); } catch { return null; }
  }

  appendEvent(event: Omit<RevisionEvent, 'seq'>): RevisionEvent {
    const file = eventsFile(this.dir, event.id);
    const prior = this.newestEvent(event.id); // the tail, not the whole log (S12 R-A(4) ruling 3)
    const stored: RevisionEvent = { ...event, seq: prior ? prior.seq + 1 : 1 };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // A crash mid-append can leave a torn last line; start on a fresh one.
    const last = lastByte(file);
    const lead = last === undefined || last === NL ? '' : '\n';
    fs.appendFileSync(file, `${lead}${JSON.stringify(stored)}\n`, 'utf8');
    return stored;
  }

  newestEvent(id: string, kind?: RevisionEventKind): RevisionEvent | null {
    let fd: number;
    try { fd = fs.openSync(eventsFile(this.dir, id), 'r'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null; // no events
      throw err;
    }
    try {
      // Backward a chunk at a time. Every writer keeps the file in seq order (append max + 1;
      // deleteEvents and purge rewrite it sorted), so the last whole event is the newest. A
      // torn line is skipped, as in listEvents.
      let end = fs.fstatSync(fd).size;
      let rest = Buffer.alloc(0); // the head of the previous chunk: a line that may start earlier
      while (end > 0) {
        const start = Math.max(0, end - EVENTS_TAIL_CHUNK);
        const chunk = Buffer.alloc(end - start);
        fs.readSync(fd, chunk, 0, chunk.length, start);
        const data = Buffer.concat([chunk, rest]);
        let lineEnd = data.length;
        for (let i = data.length - 1; i >= -1; i--) {
          if (i >= 0 && data[i] !== NL) continue;
          if (i < 0 && start > 0) break; // the first line here may begin in the chunk before
          const e = parseEvent(data.subarray(i + 1, lineEnd));
          if (e && (kind === undefined || e.kind === kind)) return e;
          lineEnd = i;
        }
        if (start === 0) return null;
        rest = data.subarray(0, lineEnd);
        end = start;
      }
      return null;
    } finally { fs.closeSync(fd); }
  }

  listEvents(id: string): RevisionEvent[] {
    let raw: string;
    try { raw = fs.readFileSync(eventsFile(this.dir, id), 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; // no events
      throw err;
    }
    const out: RevisionEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line) as RevisionEvent); } catch { /* torn line from a crashed append: skipped */ }
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  pruneThrough(id: string, throughRevision: number): number {
    const doomed = this.revisionNumbers(id).filter(rev => rev <= throughRevision);
    // design §5.1: raise the high-water record before deleting (parity with SQLite's pruneThrough).
    if (doomed.length) recordHighWater(this.dir, id, doomed[doomed.length - 1]);
    for (const rev of doomed) fs.unlinkSync(revisionFile(this.dir, id, rev)); // oldest first: a crash leaves a suffix
    return doomed.length;
  }

  deleteEvents(id: string, seqs: readonly number[]): number {
    const drop = new Set(seqs);
    const all = this.listEvents(id);
    const keep = all.filter(e => !drop.has(e.seq));
    const deleted = all.length - keep.length;
    if (!deleted) return 0;
    const file = eventsFile(this.dir, id);
    if (keep.length) { atomicWriteJsonl(file, keep); return deleted; }
    fs.unlinkSync(file);
    if (!this.revisionNumbers(id).length) { try { fs.rmdirSync(path.dirname(file)); } catch { /* not empty or gone */ } }
    return deleted;
  }

  purge(id: string): RevisionPurgeResult {
    const result = { revisions: this.revisionNumbers(id).length, events: this.listEvents(id).length };
    fs.rmSync(revisionIdDir(this.dir, id), { recursive: true, force: true });
    return result;
  }

  ids(): string[] {
    let names: string[];
    try { names = fs.readdirSync(revisionsRoot(this.dir)); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; // no history yet
      throw err;
    }
    return names.filter(isRevisionId)
      .filter(id => this.revisionNumbers(id).length > 0 || fs.existsSync(eventsFile(this.dir, id)))
      .sort();
  }

  stats(id?: string): RevisionStats {
    const ids = id !== undefined ? [id] : this.ids();
    let revisions = 0, bytes = 0, withHistory = 0;
    for (const one of ids) {
      const nums = this.revisionNumbers(one);
      if (nums.length) withHistory++;
      revisions += nums.length;
      for (const n of nums) bytes += this.readable(one, n)?.snapshotBytes ?? 0;
    }
    return { ids: withHistory, revisions, bytes };
  }
}
