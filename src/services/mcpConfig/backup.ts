import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { mcpBackupRetention } from '../../config/serviceEnv';
import { currentStateRoot } from '../../config/configUtils';

export interface BackupManifestEntry {
  originalPath: string;
  backupPath: string;
  sha256: string;
  timestamp: string;
  operation: string;
  serverName?: string;
}

export interface BackupManifest {
  version: 1;
  entries: BackupManifestEntry[];
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function timestampForFile(): string {
  return `${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}.${crypto.randomBytes(4).toString('hex')}`;
}

/** Where backups of a client file go, and whether the in-place copies are made. */
export interface BackupOptions {
  /**
   * Keep every backup outside the file's own folder (#872). Set for workspace
   * files (`.mcp.json`, `.github/mcp.json`, `.codex/config.toml`,
   * `.vscode/mcp.json`): they live in a checkout, and a backup beside them is
   * an unignored copy, secrets included, that `git add .` picks up.
   */
  outOfTree?: boolean;
}

/** The in-place folder: `.mcp-backups` beside the file (user files, and workspace backups made before #872). */
function inTreeBackupDir(filePath: string): string {
  return path.join(path.dirname(filePath), '.mcp-backups');
}

/**
 * The out-of-tree folder for one file: `<state root>/backups/mcp-config/<label>-<hash>`.
 * The label (parent folder and file name) is for a person browsing; the hash of
 * the full path keeps two checkouts' `.mcp.json` apart.
 */
export function outOfTreeBackupDir(filePath: string): string {
  const resolved = path.resolve(filePath);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const label = `${path.basename(path.dirname(resolved))}-${path.basename(resolved)}`.replace(LABEL_UNSAFE, '_');
  return path.join(currentStateRoot(), 'backups', 'mcp-config', `${label}-${sha256(key).slice(0, 12)}`);
}

/** Characters kept in a backup folder's readable label; the rest become `_`. */
const LABEL_UNSAFE = /[^A-Za-z0-9._-]/g;

function backupDirFor(filePath: string, options: BackupOptions = {}): string {
  return options.outOfTree ? outOfTreeBackupDir(filePath) : inTreeBackupDir(filePath);
}

function manifestPathIn(dir: string): string {
  return path.join(dir, 'manifest.json');
}

/**
 * A backup's file name keeps the real extension, so `config.toml` is backed up
 * as `config.toml.<ts>.toml` (it was `config.toml.<ts>.json` before #872; those
 * names stay restorable: restore goes by the manifest, not the name).
 */
export function backupFileName(filePath: string, timestamp: string): string {
  const base = path.basename(filePath);
  return `${base}.${timestamp}${path.extname(base) || '.bak'}`;
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function retentionLimit(): number {
  // Resolved by `config/serviceEnv` (#611), per call: `backup.spec.ts` changes
  // INDEX_SERVER_MCP_BACKUP_RETAIN between cases to exercise pruning.
  return mcpBackupRetention();
}

/**
 * The file a write should land in: a symlink is followed to its target, so a
 * dotfile managed with stow or chezmoi stays a link and the real file gets the
 * change (review S10). A missing file is returned as given.
 */
export function writeTargetPath(filePath: string): string {
  try {
    return fs.lstatSync(filePath).isSymbolicLink() ? fs.realpathSync(filePath) : filePath;
  } catch {
    return filePath;
  }
}

/**
 * Write via a temp file and rename. The new file keeps the old one's mode, so
 * a 0600 `~/.claude.json` stays 0600 (review S8); `mode` overrides that, and a
 * new file gets the process default. A failed rename removes the temp file.
 */
export function atomicWriteText(filePath: string, text: string, mode?: number): void {
  const target = writeTargetPath(filePath);
  ensureDir(path.dirname(target));
  let keepMode = mode;
  if (keepMode === undefined) {
    try { keepMode = fs.statSync(target).mode & 0o777; } catch { keepMode = undefined; }
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, text, keepMode === undefined ? { encoding: 'utf8' } : { encoding: 'utf8', mode: keepMode });
  if (keepMode !== undefined) fs.chmodSync(tmp, keepMode);
  try {
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function readManifestIn(dir: string): BackupManifest {
  const manifestPath = manifestPathIn(dir);
  if (!fs.existsSync(manifestPath)) return { version: 1, entries: [] };
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BackupManifest;
  if (!Array.isArray(parsed.entries)) throw new Error(`Invalid MCP backup manifest: ${manifestPath}`);
  return { version: 1, entries: parsed.entries };
}

/**
 * Every backup recorded for a file, oldest first: the in-place manifest
 * (`.mcp-backups` beside the file) and the out-of-tree one under the state
 * root, so a backup made before #872 moved workspace backups stays restorable.
 * The in-place folder also holds other files' entries; callers filter by path.
 */
export function readManifest(filePath: string): BackupManifest {
  const inTree = readManifestIn(inTreeBackupDir(filePath)).entries;
  const outDir = outOfTreeBackupDir(filePath);
  const outOfTree = path.resolve(outDir) === path.resolve(inTreeBackupDir(filePath)) ? [] : readManifestIn(outDir).entries;
  const entries = [...inTree, ...outOfTree].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  return { version: 1, entries };
}

function writeManifestIn(dir: string, manifest: BackupManifest): void {
  atomicWriteText(manifestPathIn(dir), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
}

function rotateBackups(filePath: string, manifest: BackupManifest, retain: number): BackupManifest {
  const targetKey = path.resolve(filePath);
  const matching = manifest.entries.filter(entry => path.resolve(entry.originalPath) === targetKey);
  const removable = matching.slice(0, Math.max(0, matching.length - retain));
  const removableSet = new Set<BackupManifestEntry>(removable);
  for (const entry of removable) {
    try {
      if (fs.existsSync(entry.backupPath)) fs.unlinkSync(entry.backupPath);
    } catch {
      throw new Error(`Failed to remove rotated MCP backup: ${entry.backupPath}`);
    }
  }
  return {
    version: 1,
    entries: manifest.entries.filter(entry => !removableSet.has(entry)),
  };
}

export function createBackup(filePath: string, operation: string, serverName?: string, options: BackupOptions = {}): BackupManifestEntry | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const content = fs.readFileSync(filePath, 'utf8');
  const timestamp = timestampForFile();
  const backupDir = backupDirFor(filePath, options);
  ensureDir(backupDir);
  const backupPath = path.join(backupDir, backupFileName(filePath, timestamp));
  // Backups hold other servers' env secrets: owner-only (review S8).
  atomicWriteText(backupPath, content, 0o600);
  if (!options.outOfTree) {
    // The copy beside a user file; never beside a workspace file (#872).
    atomicWriteText(path.join(path.dirname(filePath), `${path.basename(filePath)}.backup.${timestamp}`), content, 0o600);
    rotateSiblingBackups(filePath);
  }
  const manifest = readManifestIn(backupDir);
  manifest.entries.push({
    originalPath: filePath,
    backupPath,
    sha256: sha256(content),
    timestamp: new Date().toISOString(),
    operation,
    serverName,
  });
  const rotated = rotateBackups(filePath, manifest, retentionLimit());
  writeManifestIn(backupDir, rotated);
  return rotated.entries.find(entry => entry.backupPath === backupPath);
}

/** Copies kept beside the file (`<file>.backup.<ts>`); the managed ones in .mcp-backups follow the retention setting. */
export const SIBLING_BACKUPS_KEPT = 3;

/** Keep only the newest SIBLING_BACKUPS_KEPT `<file>.backup.<ts>` copies (review S9). Timestamps sort lexically. */
function rotateSiblingBackups(filePath: string): void {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.backup.`;
  const copies = fs.readdirSync(dir).filter(name => name.startsWith(prefix)).sort();
  for (const name of copies.slice(0, Math.max(0, copies.length - SIBLING_BACKUPS_KEPT))) {
    fs.rmSync(path.join(dir, name), { force: true });
  }
}

/**
 * Restores the newest backup of `filePath` (or `backupPath`), from either
 * folder (see readManifest). The current file is backed up first, where
 * `options` says.
 */
export function restoreBackup(filePath: string, backupPath?: string, options: BackupOptions = {}): BackupManifestEntry {
  const manifest = readManifest(filePath);
  const resolvedBackup = backupPath
    ? path.resolve(backupPath)
    : [...manifest.entries].reverse().find(entry => path.resolve(entry.originalPath) === path.resolve(filePath))?.backupPath;
  if (!resolvedBackup) throw new Error(`No MCP backup available for ${filePath}`);
  const entry = manifest.entries.find(item => path.resolve(item.backupPath) === path.resolve(resolvedBackup));
  if (!entry) throw new Error(`MCP backup is not present in manifest: ${resolvedBackup}`);
  if (!fs.existsSync(entry.backupPath)) throw new Error(`MCP backup file not found: ${entry.backupPath}`);
  const content = fs.readFileSync(entry.backupPath, 'utf8');
  if (sha256(content) !== entry.sha256) throw new Error(`MCP backup checksum mismatch: ${entry.backupPath}`);
  createBackup(filePath, 'restore-preimage', undefined, options);
  atomicWriteText(filePath, content);
  return entry;
}
