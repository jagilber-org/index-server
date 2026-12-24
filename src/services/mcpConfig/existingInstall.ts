/**
 * Which storage backend an existing install uses (#872).
 *
 * 1.50.0 makes SQLite the default for a NEW install. An existing install keeps
 * its backend: switching a JSON catalog to SQLite is a migration the user
 * chooses, never a side effect of re-running setup. This reads, in order:
 *   1. an index-server entry in any client file index-server writes or once
 *      wrote: INDEX_SERVER_STORAGE_BACKEND, else the old 'experimental'
 *      profile (which meant sqlite), else json (the old default);
 *   2. the data root: `data/index.db` means sqlite, instruction JSON files mean json.
 * Read-only.
 */
import fs from 'fs';
import path from 'path';
import { readCodexServer } from './codexToml';
import { getServerMap, readConfigFile } from './formats';
import { resolveConfigTargets, type McpClientTarget } from './paths';
import { locateCatalog } from './catalogLocation';

export interface ExistingStorage {
  backend: 'json' | 'sqlite';
  /** The file the answer came from. */
  source: string;
}

export interface ExistingStorageOptions {
  /** Data root (`--root`). */
  dataRoot?: string;
  /** Workspace folder for `.mcp.json` / `.vscode/mcp.json`. */
  root?: string;
  home?: string;
  appData?: string;
  copilotHome?: string;
  claudeConfigDir?: string;
  codexHome?: string;
  name?: string;
}

const CLIENT_FILES: Array<{ target: McpClientTarget; scope?: 'repo' | 'global' }> = [
  { target: 'copilot-cli' },
  { target: 'copilot-cli-workspace' },
  { target: 'claude-code' },
  { target: 'claude' },
  { target: 'codex' },
  { target: 'vscode', scope: 'global' },
  { target: 'vscode', scope: 'repo' },
];

function backendFromEnv(env: Record<string, unknown> | undefined): 'json' | 'sqlite' {
  const explicit = String(env?.INDEX_SERVER_STORAGE_BACKEND ?? '').toLowerCase();
  if (explicit === 'sqlite' || explicit === 'json') return explicit;
  return String(env?.INDEX_SERVER_PROFILE ?? '').toLowerCase() === 'experimental' ? 'sqlite' : 'json';
}

function entryEnv(format: string, filePath: string, name: string): Record<string, unknown> | null {
  if (format === 'codex') {
    const server = readCodexServer(fs.readFileSync(filePath, 'utf8'), name);
    return server ? (server.env ?? {}) : null;
  }
  const servers = getServerMap(readConfigFile(format as Parameters<typeof readConfigFile>[0], filePath), format as Parameters<typeof getServerMap>[1]);
  if (!Object.hasOwn(servers, name)) return null;
  return (servers[name].env ?? {}) as Record<string, unknown>;
}

/** The first client file (in CLIENT_FILES order) that holds the entry, with its env. Unreadable files are skipped. */
export function findExistingEntry(options: ExistingStorageOptions = {}): { env: Record<string, unknown>; source: string } | null {
  const name = options.name ?? 'index-server';
  for (const { target, scope } of CLIENT_FILES) {
    for (const info of resolveConfigTargets({ ...options, target, scope })) {
      if (!fs.existsSync(info.path)) continue;
      let env: Record<string, unknown> | null;
      try {
        env = entryEnv(info.format, info.path, name);
      } catch {
        // A file index-server cannot parse says nothing about the install;
        // the wizard reports malformed files when it plans the write.
        continue;
      }
      if (env) return { env, source: info.path };
    }
  }
  return null;
}

/**
 * The existing install's backend, or null for a new install. Unreadable files
 * are skipped. For an entry, the server's own decision code answers (R2-B1): an
 * entry without INDEX_SERVER_STORAGE_BACKEND may be on SQLite (a 1.50 database
 * per catalog, or the shared pre-1.50 database), which its env alone does not say.
 */
export function detectExistingStorage(options: ExistingStorageOptions = {}): ExistingStorage | null {
  const found = findExistingEntry(options);
  if (found) {
    let backend = backendFromEnv(found.env);
    try {
      // Only for a catalog that exists: with nothing on disk the entry's own env is the best answer.
      const located = locateCatalog(found.env, { cwd: options.root });
      if (located.exists) backend = located.backend;
    } catch { /* the env answer stands */ }
    return { backend, source: found.source };
  }
  if (options.dataRoot) {
    const db = path.join(options.dataRoot, 'data', 'index.db');
    if (fs.existsSync(db)) return { backend: 'sqlite', source: db };
    const instructions = path.join(options.dataRoot, 'instructions');
    if (fs.existsSync(instructions) && fs.readdirSync(instructions).some(file => file.endsWith('.json'))) {
      return { backend: 'json', source: instructions };
    }
  }
  return null;
}
