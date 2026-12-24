/**
 * Cross-process "the index changed" signal. Moved out of indexContext.ts,
 * which sits at its CQ-1 line cap.
 *
 * JSON backend: `<INDEX_SERVER_DIR>/.index-version`, a token file replaced by
 * temp + rename on every mutation; readers compare its mtime and token.
 *
 * SQLite backend (#683): the `index_version` row in the catalog DB's metadata
 * table. The dir used to carry this signal under sqlite too, so it was a second
 * source of truth: two processes sharing one DB but pointed at different dirs
 * never saw each other's writes. The token alone carries the signal; the mtime
 * is a constant, so an unchanged token still lets ensureLoaded() short-circuit.
 * Read-only with no DB loads the JSON files, so it uses the file signal too.
 * Reads use an already-open handle only; until ensureLoaded() opens the DB
 * they fall back to the file, which costs at most one extra reload.
 */
import fs from 'fs';
import path from 'path';
import { getCatalogSqliteStore } from './storage/storeHandles';
import { atomicWriteString } from './atomicFs';

export const INDEX_VERSION_KEY = 'index_version';
const SQLITE_SIGNAL_MTIME = 1;
// An empty signal file older than this is what a crash between truncate and
// write left behind, not a write in progress; it must not hold readers off.
const TORN_WRITE_MS = 5_000;

const versionFile = (dir: string): string => path.join(dir, '.index-version');
// Time + random, so two writes in the same millisecond still differ. Exported
// for the sqlite restore (#759), which writes the token into a staged DB.
export const mintVersionToken = (): string => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export function touchVersionSignal(dir: string): void {
  try {
    const store = getCatalogSqliteStore(dir, { open: true });
    if (store) store.setMeta(INDEX_VERSION_KEY, mintVersionToken());
    // Temp + rename: written in place, a reader between the truncate and the
    // write read '' (#829).
    else atomicWriteString(versionFile(dir), mintVersionToken());
  } catch { /* read-only handle or unwritable dir: nothing to signal */ }
}

export function readVersionMTime(dir: string): number {
  try {
    if (getCatalogSqliteStore(dir, { open: false })) return SQLITE_SIGNAL_MTIME;
  } catch { /* fall through to the file */ }
  try {
    const vf = versionFile(dir);
    if (fs.existsSync(vf)) return fs.statSync(vf).mtimeMs || 0;
  } catch { /* ignore */ }
  // Fallback: when no .index-version file exists, use the instructions
  // directory's own mtime so the ensureLoaded() cache short-circuit can still
  // recognize an unchanged source. RCA 2026-05-01 (live dev port 8787 vs an
  // operator-explored repo with no version file): readVersionMTime() returned
  // 0, the falsy short-circuit `if (currentVersionMTime && ...)` always failed,
  // every dashboard poll triggered a full disk reload + simple-reload trace,
  // saturating the event loop and breaking dashboard imports.
  try { return fs.statSync(dir).mtimeMs || 0; } catch { /* ignore */ }
  return 0;
}

/**
 * The current token; '' when there is none (no file, no row). null when the
 * file exists but did not read as a token and changed within TORN_WRITE_MS: a
 * write in progress by an in-place writer (a server from before temp + rename
 * sharing the dir), or a read refused mid-rename on Windows. A caller that
 * compares two reads must not take null as "unchanged".
 */
export function readVersionSignal(dir: string): string | null {
  try {
    const store = getCatalogSqliteStore(dir, { open: false });
    if (store) return store.getMeta(INDEX_VERSION_KEY) ?? '';
  } catch { /* fall through to the file */ }
  const vf = versionFile(dir);
  try {
    if (!fs.existsSync(vf)) return '';
    const token = fs.readFileSync(vf, 'utf8').trim();
    if (token) return token;
  } catch { /* unreadable: judged by its age below */ }
  try {
    return Math.abs(Date.now() - fs.statSync(vf).mtimeMs) < TORN_WRITE_MS ? null : '';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null;
  }
}

/** {@link readVersionSignal} with a torn read as ''. ensureLoaded() compares it to its own stamp, so '' only forces a reload. */
export function readVersionToken(dir: string): string {
  return readVersionSignal(dir) ?? '';
}
