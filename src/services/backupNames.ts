/**
 * Backup names (#765): `<prefix><stamp>`, stamp `YYYY-MM-DD-HHMMSS-mmm` (UTC),
 * with `-N` appended when that name is taken.
 *
 * The stamp used to be `toISOString().replace(/[:.]/g, '').replace('T', '-')
 * .slice(0, 15)`: the date's dashes used up the slice, so it had minute
 * resolution (`2026-10-11-0200`). Two backups in a minute took `-1`, `-2`, and
 * prune, sorting names lexicographically, put `...-0200-1.zip` before
 * `...-0200.zip` (`-` sorts before `.`) and deleted the newest first. The
 * manual-backup, pre-restore and pre-reset directories had no collision check
 * at all, so a second one in the same minute was written over the first.
 *
 * Order backups with backupOrder, never by raw name: it reads the stamp (this
 * format or the legacy minute one) and the `-N` suffix.
 */
import fs from 'fs';
import path from 'path';

/** `YYYY-MM-DD-HHMMSS-mmm`, UTC. */
export function backupStamp(at: Date = new Date()): string {
  const iso = at.toISOString(); // 2026-11-20T02:00:30.123Z
  return `${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}-${iso.slice(20, 23)}`;
}

/**
 * `<root>/<prefix><stamp>[-N]<ext>`, the first whose path, and the same path
 * without `ext`, are both free (an auto-backup is a zip or a directory of the
 * same name).
 */
export function uniqueBackupPath(root: string, prefix: string, ext = ''): string {
  const stem = path.join(root, `${prefix}${backupStamp()}`);
  for (let i = 0; ; i++) {
    const candidate = i === 0 ? stem : `${stem}-${i}`;
    if (!fs.existsSync(`${candidate}${ext}`) && !fs.existsSync(candidate)) return `${candidate}${ext}`;
  }
}

const STAMP = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(?:(\d{2})-(\d{3}))?(?:-(\d+))?$/;

/**
 * Sort key for a backup named `<prefix><stamp>[-N][.zip]`: the stamp's time in
 * ms, then N. Reads the legacy minute stamp (`2026-10-11-0200[-N]`) too.
 * Null for a name that is not a backup stamp.
 */
export function backupOrder(name: string, prefix: string): { at: number; n: number } | null {
  const m = STAMP.exec(name.slice(prefix.length).replace(/\.zip$/, ''));
  if (!name.startsWith(prefix) || !m) return null;
  const [, y, mo, d, h, mi, s, ms, n] = m;
  return { at: Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s ?? 0), +(ms ?? 0)), n: +(n ?? 0) };
}
