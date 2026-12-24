/**
 * #791 B1: which catalog entries SQLite FTS5 tokenizes exactly as the keyword ranker does.
 *
 * FTS5's unicode61 tokenizer uses Unicode 6.1 tables and its own case and
 * diacritic folding; the ranker (searchAnyTerm.ts) splits normalizeSearchText
 * output on anything that is not a letter or digit in the current Unicode.
 * They disagree on about a million code points, including real text: emoji
 * newer than 6.1 are token characters to FTS and separators to the ranker
 * ("Run the 🧪harness" holds no FTS token "harness"), and so are combining
 * marks outside U+0300–U+036F, Hangul syllables (the ranker sees NFD jamo),
 * "й", "ё" and "µ". ASCII agrees throughout.
 *
 * Rather than tabulate them, each character is probed once against a real
 * FTS5 table (the catalog's tokenizer: FTS5_DDL sets none, so both use the
 * unicode61 default) and cached. An entry is exact when every character of
 * its indexed fields is; for such an entry, FTS finds every word-start match
 * the ranker finds. Other entries stay keyword candidates on every query
 * (searchFtsFilter.ts).
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { InstructionEntry } from '../models/instruction';
import { rankerWords } from './searchAnyTerm';

let probe: { insert: StatementSync; tokens: StatementSync; clear: StatementSync } | undefined;
const exactChar = new Map<number, boolean>();
const exactEntry = new WeakMap<InstructionEntry, boolean>();

/** FTS5 tokens of `text`, in order. The probe DB lives for the process (in memory, a few KB). */
function ftsTokens(text: string): string[] {
  if (!probe) {
    const db = new DatabaseSync(':memory:');
    db.exec("CREATE VIRTUAL TABLE p USING fts5(t); CREATE VIRTUAL TABLE pv USING fts5vocab(p, 'instance');");
    probe = {
      insert: db.prepare('INSERT INTO p(rowid, t) VALUES (1, ?)'),
      tokens: db.prepare('SELECT term FROM pv ORDER BY "offset"'),
      clear: db.prepare('DELETE FROM p'),
    };
  }
  probe.insert.run(text);
  try {
    return (probe.tokens.all() as Array<{ term: string }>).map(r => r.term);
  } finally {
    probe.clear.run();
  }
}

/** Whether FTS5 and the ranker split and fold `ch` (one code point) identically, inside a word. */
function isExactChar(ch: string): boolean {
  const cp = ch.codePointAt(0) as number;
  let ok = exactChar.get(cp);
  if (ok === undefined) {
    const sample = `q${ch}q`;
    ok = ftsTokens(sample).join(' ') === rankerWords(sample).join(' ');
    exactChar.set(cp, ok);
  }
  return ok;
}

/**
 * @param e - A catalog entry (the result is cached per entry object; an edit replaces the object).
 * @returns Whether FTS5 tokenizes every indexed field of `e` as the ranker does. The id is not checked: the
 *   instruction schema limits it to [a-z0-9-_]. Categories are, since a migrated file is stored as written.
 * @throws When node:sqlite has no FTS5; the caller ranks in memory.
 */
export function isFtsExactEntry(e: InstructionEntry): boolean {
  let ok = exactEntry.get(e);
  if (ok === undefined) {
    ok = true;
    const text = [e.title ?? '', e.semanticSummary ?? '', e.body ?? '', ...(e.categories ?? [])].join(' ');
    for (const ch of text) if (!isExactChar(ch)) { ok = false; break; }
    exactEntry.set(e, ok);
  }
  return ok;
}
