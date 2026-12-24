/**
 * The data folder guard shared by the setup and uninstall wizards (#872,
 * review round 2: B1, S7, R2-S1, R2-S3, R2-S5).
 *
 * A data folder ("base directory", `--root`) is where setup writes `.env`,
 * deploys the runtime and keeps the catalog, and what the uninstaller cleans.
 * Neither wizard may use a folder that is not safe to own:
 *   - a drive or filesystem root, the home folder or any folder containing it,
 *     a repository root, a system folder (both wizards);
 *   - the current folder or any folder containing it (uninstall only);
 *   - an existing folder that holds other things and no proof that it is
 *     index-server's (setup: refused; uninstall: nothing in it is removed).
 *
 * Proof is something only index-server creates (`indexServerProof`). A bare
 * `instructions/` folder is not proof: many tools use that name. Installs made
 * before 1.50 have no marker file; they are recognised by the `.env` the 1.42
 * wizard wrote, its runtime `package.json`, the server's seed or state files
 * in `instructions/`, or an index-server SQLite database.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { CANONICAL_SEED_IDS, CATALOG_STATE_FILES } from '../../config/catalogEvidence';
import { CATALOG_MARKER } from '../../config/storageBackendChoice';

/** First line of the .env the setup wizard writes (1.42 and later). */
export const WIZARD_ENV_HEADER = '# Index Server Configuration';
/** package.json name of the runtime the setup wizard deploys into a data folder. */
export const RUNTIME_PACKAGE_NAME = 'index-server-runtime';
/** Marker the setup wizard writes into a data folder it owns (1.50 and later). */
export const ROOT_MARKER = '.index-server-root.json';

export function firstLine(file: string): string {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const nl = text.indexOf('\n');
    return (nl < 0 ? text : text.slice(0, nl)).trim();
  } catch {
    return '';
  }
}

export function isRuntimePackage(file: string): boolean {
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { name?: unknown }).name === RUNTIME_PACKAGE_NAME;
  } catch {
    return false;
  }
}

export function realOrResolved(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

export function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** `child` is `parent` or inside it (lexically, after both are resolved). */
export function isInsideOrSame(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** A path with a `node_modules` folder in it: npm replaces or deletes it on update and uninstall (R2-S5). */
export function isInsideNodeModules(p: string): boolean {
  return path.resolve(p).split(path.sep).some(seg => seg.toLowerCase() === 'node_modules');
}

function systemFolders(): Array<{ dir: string; inside: boolean }> {
  if (process.platform === 'win32') {
    const env = (k: string) => process.env[k];
    const list = [
      { dir: env('SystemRoot') ?? env('windir') ?? 'C:\\Windows', inside: true },
      { dir: env('ProgramFiles') ?? 'C:\\Program Files', inside: true },
      { dir: env('ProgramFiles(x86)') ?? 'C:\\Program Files (x86)', inside: true },
      { dir: env('ProgramData') ?? 'C:\\ProgramData', inside: false },
      { dir: path.join(path.parse(env('SystemRoot') ?? 'C:\\Windows').root, 'Users'), inside: false },
    ];
    return list.map(s => ({ dir: realOrResolved(s.dir), inside: s.inside }));
  }
  const inside = ['/bin', '/sbin', '/etc', '/usr', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/System'];
  const exact = ['/var', '/opt', '/home', '/Users', '/Library', '/Applications', '/tmp', '/private'];
  return [...inside.map(dir => ({ dir, inside: true })), ...exact.map(dir => ({ dir, inside: false }))];
}

/** True when the file is a SQLite database with index-server's `instructions` table. Read-only. */
function isIndexServerDb(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  try {
    type Db = { prepare(sql: string): { all(): unknown[] }; close(): void };
    const { DatabaseSync } = createRequire(__filename)('node:sqlite') as { DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => Db };
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='instructions'").all()).length > 0;
    } finally { db.close(); }
  } catch {
    return false;
  }
}

/** Files only the index-server server writes into a catalog folder. */
// CATALOG_MARKER (1.50): names the catalog's own database, so a moved folder finds it again.
const CATALOG_PROOF = [...CANONICAL_SEED_IDS.map(id => `${id}.json`), ...CATALOG_STATE_FILES, '_manifest.json', '.index-version', '.revisions', CATALOG_MARKER];

/**
 * What in `root` proves it is an index-server data folder, or null. Only
 * things index-server alone creates count; a bare `instructions/` does not.
 */
export function indexServerProof(root: string): string | null {
  const at = (...s: string[]) => path.join(root, ...s);
  if (fs.existsSync(at(ROOT_MARKER))) return ROOT_MARKER;
  for (const env of ['.env', '.env.generated']) if (firstLine(at(env)) === WIZARD_ENV_HEADER) return `${env} written by the setup wizard`;
  if (isRuntimePackage(at('package.json'))) return 'the deployed runtime package.json';
  if (fs.existsSync(at('dist', 'server', 'index-server.js'))) return 'an index-server runtime (dist/server/index-server.js)';
  const seen = CATALOG_PROOF.find(name => fs.existsSync(at('instructions', name)));
  if (seen) return `instructions/${seen}`;
  if (isIndexServerDb(at('data', 'index.db'))) return 'data/index.db (an index-server database)';
  return null;
}

export interface DataRootCheck {
  ok: boolean;
  /** The root with links and junctions resolved. */
  real: string;
  reason?: string;
  /** Set when the folder is allowed but the user should know something (R2-S5). */
  warning?: string;
}

export interface RootContext {
  home?: string;
  /** Uninstall: the current folder, which may not be deleted. */
  cwd?: string;
}

/** The refusals both wizards share: drive root, home, repository, system folder. */
function unsafeReason(real: string, context: RootContext): string | undefined {
  if (samePath(path.parse(real).root, real)) return 'it is a drive or filesystem root';
  const home = realOrResolved(context.home ?? os.homedir());
  if (isInsideOrSame(home, real)) return 'it is your home folder or contains it';
  if (context.cwd !== undefined && isInsideOrSame(realOrResolved(context.cwd), real)) return 'it is the current folder or contains it; run the uninstaller from another folder';
  if (fs.existsSync(path.join(real, '.git'))) return 'it is a repository root';
  for (const sys of systemFolders()) {
    if (samePath(sys.dir, real) || (sys.inside && isInsideOrSame(real, sys.dir))) return 'it is a system folder';
  }
  return undefined;
}

/**
 * Whether the uninstaller may delete index-server data in `root`. Refused as
 * above, and any existing folder without proof that it is index-server's.
 */
export function checkDataRoot(root: string, context: RootContext = {}): DataRootCheck {
  const real = realOrResolved(root);
  const unsafe = unsafeReason(real, { home: context.home, cwd: context.cwd ?? process.cwd() });
  if (unsafe) return { ok: false, real, reason: unsafe };
  if (!fs.existsSync(real)) return { ok: true, real };
  if (!indexServerProof(real)) {
    return { ok: false, real, reason: `it does not look like an index-server data folder (none of: ${ROOT_MARKER}, the setup wizard's .env, the runtime package.json, the server's own files in instructions/ such as 000-bootstrapper.json or .revisions/, an index-server data/index.db)` };
  }
  return { ok: true, real };
}

/**
 * Whether setup may use `root` as the data folder: deploy the runtime, write
 * `.env` and keep the catalog there. Refused: the shared refusals, and an
 * existing folder that holds anything without proof that it is index-server's.
 * `packageRoot`: the running package; when it is the root (a source checkout
 * outside node_modules) nothing is deployed and it is allowed.
 * `existingCatalog`: the folder is the parent of an existing install's
 * `instructions/`, which then does not count as other files.
 */
export function checkSetupRoot(root: string, context: { home?: string; packageRoot?: string; existingCatalog?: boolean } = {}): DataRootCheck {
  const real = realOrResolved(root);
  const warning = isInsideNodeModules(real)
    ? `${real} is inside an npm package folder (node_modules): \`npm update -g\` or \`npm uninstall -g\` deletes it, with your catalog. Copy the folder somewhere else and run setup with --root <that folder>.`
    : undefined;
  const withWarning = (c: DataRootCheck): DataRootCheck => (warning ? { ...c, warning } : c);
  if (context.packageRoot && samePath(realOrResolved(context.packageRoot), real) && !isInsideNodeModules(real)) return withWarning({ ok: true, real });
  const unsafe = unsafeReason(real, { home: context.home });
  if (unsafe) return { ok: false, real, reason: unsafe };
  if (!fs.existsSync(real)) return withWarning({ ok: true, real });
  if (!fs.statSync(real).isDirectory()) return { ok: false, real, reason: 'it is a file, not a folder' };
  const names = fs.readdirSync(real);
  // An existing install's own catalog folder is not "other files": the entry already keeps its catalog there.
  const onlyCatalog = context.existingCatalog === true && names.every(n => n === 'instructions');
  if (names.length === 0 || onlyCatalog || indexServerProof(real)) return withWarning({ ok: true, real });
  return { ok: false, real, reason: 'it already holds other files and is not an index-server data folder; choose an empty or new folder' };
}

/**
 * Which names index-server writes inside each folder it creates in a data
 * folder. A folder that holds anything else is not deleted (R2-S3): the
 * uninstaller keeps it and names the files, so the user can decide.
 */
const OWNED: Record<string, (rel: string[]) => boolean> = {
  certs: ([n, ...rest]) => rest.length === 0 && ['ca.key', 'ca.crt', 'ca.srl', 'server.key', 'server.csr', 'server.crt', 'server.ext', 'openssl.cnf'].includes(n),
  logs: ([n, ...rest]) => (n === 'trace' ? rest.length === 1 && /\.(log|jsonl)(\.\d+)?$/.test(rest[0])
    : rest.length === 0 && /^(mcp-server\.log|instruction-transactions\.log\.jsonl|index-normalization\.log)(\.\d+)?$/.test(n)),
  metrics: ([n, ...rest]) => rest.length === 0 && /^metrics-[\w.-]+\.json$|^metrics-buffer\.json$/.test(n),
  feedback: ([n, ...rest]) => rest.length === 0 && /^feedback-entries(\.[\w-]+\.backup)?\.json$/.test(n),
  // A backup is `<prefix><YYYY-MM-DD-HHMM...>[-N][.zip]` (backupNames.ts), a file or folder; its contents are ours.
  backups: ([n]) => /^[a-z][a-z-]*-?\d{4}-\d{2}-\d{2}-\d{4}/i.test(n) || /^\.?auto-backup[\w.-]*$/i.test(n),
  data: ([n]) => /^(index|embeddings)\.db(-wal|-shm|-journal)?$/.test(n) || ['embeddings.json', 'models', 'state', 'messaging', 'sessions', 'catalogs', 'storage-backend'].includes(n),
  instructions: ([n, ...rest]) => (rest.length === 0 ? n.endsWith('.json') || n === '.index-version' || n === CATALOG_MARKER : ['.revisions', '.archive', '.backups', '.trash'].includes(n)),
};

/** Files in `dir` (relative, up to `limit`) that index-server does not write there. Empty when all are ours or the folder is not one we know. */
export function foreignFiles(dir: string, kind: string, limit = 5): string[] {
  const owned = OWNED[kind];
  if (!owned) return [];
  const out: string[] = [];
  const walk = (abs: string, rel: string[]): void => {
    if (out.length >= limit) return;
    let names: string[];
    try { names = fs.readdirSync(abs); } catch { return; }
    for (const name of names) {
      const r = [...rel, name];
      if (owned(r)) continue;
      let isDir = false;
      try { isDir = fs.lstatSync(path.join(abs, name)).isDirectory(); } catch { /* gone */ }
      // An unknown folder whose first segment is ours (backups/<stamp>/...) was accepted above; any other folder is walked.
      if (isDir && r.length < 3) walk(path.join(abs, name), r);
      else out.push(r.join('/'));
      if (out.length >= limit) return;
    }
  };
  walk(dir, []);
  return out;
}

/**
 * R2-S3: proof for the uninstaller that setup created this data folder. Never
 * written into the running package itself (a source checkout used as its own
 * data folder). Best effort.
 */
export function writeRootMarker(root: string, packageRoot: string): void {
  if (samePath(realOrResolved(root), realOrResolved(packageRoot))) return;
  const marker = path.join(root, ROOT_MARKER);
  if (fs.existsSync(marker)) return;
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ createdBy: '@jagilber-org/index-server setup', note: 'Marks an index-server data folder; the uninstaller uses it.' }, null, 2) + '\n', { flag: 'wx' });
  } catch { /* informational only */ }
}
