/**
 * One setup or uninstall wizard at a time per user (review round 2, L2).
 *
 * Two wizards applying at once could each read a client file, and the later
 * write won; the backup manifest's read-modify-write lost rows. The lock is a
 * file created exclusively (`wx`) in the temp folder, named per home folder, holding
 * the owner's pid and start time. A lock whose process is gone, or that is
 * older than STALE_MS, is taken over. Only apply takes the lock; a plan
 * writes nothing and needs none.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** One lock per home folder, in the temp folder: never inside a data folder the uninstaller may empty. */
export function lockFileFor(home: string = os.homedir()): string {
  return `index-server-wizard-${crypto.createHash('sha256').update(path.resolve(home).toLowerCase()).digest('hex').slice(0, 12)}.lock`;
}
const STALE_MS = 30 * 60 * 1000;

export interface WizardLock {
  release(): void;
}

function alive(pid: number): boolean {
  try {
    process['kill'](pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Takes the lock, or returns why it is held. Never throws for a held lock. */
export function acquireWizardLock(what: string, options: { dir?: string; home?: string } = {}): WizardLock | { heldBy: string } {
  const dir = options.dir ?? os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, lockFileFor(options.home));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, what, startedAt: new Date().toISOString() }) + '\n', { flag: 'wx' });
      return {
        release: () => {
          try {
            const held = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: number };
            if (held.pid === process.pid) fs.unlinkSync(file);
          } catch { /* already gone */ }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let held: { pid?: number; what?: string; startedAt?: string } = {};
      try { held = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* torn or unreadable: treat as stale below */ }
      const age = Date.now() - Date.parse(held.startedAt ?? '');
      const stale = !held.pid || !alive(held.pid) || !(age < STALE_MS);
      if (!stale) return { heldBy: `${held.what ?? 'another wizard'} (process ${held.pid}, started ${held.startedAt})` };
      try { fs.unlinkSync(file); } catch { /* another process took it over first */ }
    }
  }
  return { heldBy: 'another wizard (the lock could not be taken over)' };
}
