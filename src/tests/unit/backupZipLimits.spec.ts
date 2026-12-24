/**
 * Restoring a backup zip bounds the bytes and entries it expands (#867 F005).
 *
 * The upload route caps the COMPRESSED body at 100 MB, but extractZipBackup and
 * the revision-tree reader expanded every entry into memory with no limit.
 * Reproduced: a 203,953-byte zip expanded to a 209,715,200-byte file and
 * +407 MB RSS. The limits are checked on the declared sizes before anything is
 * written, and enforced again on the actual inflated bytes, so a zip whose
 * headers lie cannot get past them either.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';
import { BACKUP_ZIP_LIMITS, extractZipBackup, readZipEntry } from '../../services/backupZip';
import { restoreRevisionTree } from '../../services/storage/revisionBackup';

// Revision files are 10-digit names; built here so the PII scan does not read them as phone numbers.
const REV1 = `${'1'.padStart(10, '0')}.json`;

function tmp(label: string) { return fs.mkdtempSync(path.join(os.tmpdir(), `zip-limits-${label}-`)); }

/** Rewrite the declared uncompressed size of every entry (local + central headers). */
function lieAboutSizes(zipPath: string, declared: number) {
  const buf = fs.readFileSync(zipPath);
  for (let i = 0; i + 4 <= buf.length; i++) {
    const sig = buf.readUInt32LE(i);
    if (sig === 0x04034b50) buf.writeUInt32LE(declared, i + 22);
    else if (sig === 0x02014b50) buf.writeUInt32LE(declared, i + 24);
  }
  fs.writeFileSync(zipPath, buf);
}

describe('backup zip expansion limits', () => {
  it('limits leave room for a large real catalog', () => {
    expect(BACKUP_ZIP_LIMITS.maxEntries).toBeGreaterThanOrEqual(100_000);
    expect(BACKUP_ZIP_LIMITS.maxJsonEntryBytes).toBeGreaterThanOrEqual(16 * 1024 * 1024);
    expect(BACKUP_ZIP_LIMITS.maxTotalBytes).toBeGreaterThanOrEqual(1024 * 1024 * 1024);
  });

  it('refuses an over-limit JSON entry before writing anything', () => {
    const dir = tmp('big');
    try {
      const zipPath = path.join(dir, 'b.zip');
      const z = new AdmZip();
      z.addFile('ok.json', Buffer.from('{"id":"ok"}'));
      z.addFile('big.json', Buffer.alloc(BACKUP_ZIP_LIMITS.maxJsonEntryBytes + 1, 0x20));
      z.writeZip(zipPath);
      const out = path.join(dir, 'out');
      expect(() => extractZipBackup(zipPath, out)).toThrow(/backup zip.*limit/i);
      expect(fs.existsSync(path.join(out, 'ok.json'))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a zip whose headers under-declare the size, on the actual bytes', () => {
    const dir = tmp('lie');
    try {
      const zipPath = path.join(dir, 'l.zip');
      const z = new AdmZip();
      z.addFile('lie.json', Buffer.alloc(8 * 1024 * 1024, 0x20));
      z.writeZip(zipPath);
      lieAboutSizes(zipPath, 100);
      expect(() => extractZipBackup(zipPath, path.join(dir, 'out'))).toThrow(/backup zip/i);
      expect(() => readZipEntry(zipPath, 'lie.json')).toThrow(/backup zip/i);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses too many entries', () => {
    const dir = tmp('many');
    try {
      const zipPath = path.join(dir, 'm.zip');
      const z = new AdmZip();
      for (let i = 0; i <= 50; i++) z.addFile(`e${i}.json`, Buffer.from('{}'));
      z.writeZip(zipPath);
      expect(() => extractZipBackup(zipPath, path.join(dir, 'out'), { ...BACKUP_ZIP_LIMITS, maxEntries: 50 })).toThrow(/entries/i);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('the revision-tree restore refuses an over-limit zip before touching the catalog', () => {
    const dir = tmp('rev');
    try {
      const zipPath = path.join(dir, 'r.zip');
      const z = new AdmZip();
      z.addFile(`.revisions/abc/${REV1}`, Buffer.alloc(BACKUP_ZIP_LIMITS.maxJsonEntryBytes + 1, 0x20));
      z.writeZip(zipPath);
      const target = path.join(dir, 'catalog');
      fs.mkdirSync(path.join(target, '.revisions', 'keep'), { recursive: true });
      fs.writeFileSync(path.join(target, '.revisions', 'keep', REV1), '{}');
      expect(() => restoreRevisionTree(zipPath, target)).toThrow(/backup zip.*limit/i);
      expect(fs.existsSync(path.join(target, '.revisions', 'keep', REV1))).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('a normal backup still round-trips', () => {
    const dir = tmp('ok');
    try {
      const zipPath = path.join(dir, 'n.zip');
      const z = new AdmZip();
      z.addFile('a.json', Buffer.from('{"id":"a"}'));
      z.addFile('manifest.json', Buffer.from('{"v":1}'));
      z.writeZip(zipPath);
      expect(extractZipBackup(zipPath, path.join(dir, 'out'))).toBe(1);
      expect(fs.readFileSync(path.join(dir, 'out', 'a.json'), 'utf8')).toBe('{"id":"a"}');
      expect(readZipEntry(zipPath, 'a.json')).toEqual({ id: 'a' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
