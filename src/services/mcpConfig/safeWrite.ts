/**
 * The one way index-server changes a client file (review round 2).
 *
 *   1. read the file (through a symlink to its target);
 *   2. build the new text;
 *   3. check that the new text parses (JSON, JSONC or TOML);
 *   4. check that only our entry differs: everything else in the parsed file
 *      is deep-equal before and after, and our entry is exactly the intended
 *      one (or gone, for a remove);
 *   5. check that the file has not changed since step 1;
 *   6. back it up (a workspace file's backup goes under the state root, not
 *      into the checkout: #872);
 *   7. write atomically, keeping the file's mode, and read it back.
 *
 * If any step fails nothing is written and the error says which step and why.
 * Editors (jsoncEdit, codexToml) may be clever; this check is what makes a bug
 * in one of them unable to damage the rest of a user's file.
 */
import crypto from 'crypto';
import fs from 'fs';
import { atomicWriteText, createBackup, writeTargetPath } from './backup';
import { parseTomlText as parseToml } from './toml';
import { isBareFormat, isCopilotWorkspaceTarget, parseConfigText, rootKeyForFormat } from './formats';
import { isWorkspaceTarget, type McpTargetInfo } from './paths';

export interface ClientEdit {
  target: McpTargetInfo;
  /** The server name the edit is allowed to change. */
  name: string;
  /** The new text from the current text. Throw to refuse. */
  build: (oldText: string) => string;
  /** Our entry after the edit, as the file will parse it; undefined for a remove. */
  expected: unknown;
  /** Recorded in the backup manifest. Default: "edit". */
  operation?: string;
  dryRun?: boolean;
}

export interface ClientEditResult {
  changed: boolean;
  backupPath?: string;
  text: string;
}

function sha(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function readText(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/** The parsed file; an empty file is an empty object. */
function parseAny(target: McpTargetInfo, text: string): Record<string, unknown> {
  if (text.trim().length === 0) return {};
  if (target.format === 'codex') return parseToml(text) as Record<string, unknown>;
  return parseConfigText(target.format, text);
}

/** Where entries live in this parsed file: the root key, or the top level for a bare workspace file. */
function container(target: McpTargetInfo, config: Record<string, unknown>): string | null {
  if (target.format === 'codex') return 'mcp_servers';
  if (isCopilotWorkspaceTarget(target.target) && isBareFormat(target.format, config)) return null;
  return rootKeyForFormat(target.format);
}

function split(target: McpTargetInfo, config: Record<string, unknown>, name: string): { entry: unknown; rest: Record<string, unknown> } {
  const rest: Record<string, unknown> = structuredClone(config);
  const key = container(target, config);
  if (key === null) {
    const entry = rest[name];
    delete rest[name];
    return { entry, rest };
  }
  const map = rest[key];
  if (!map || typeof map !== 'object' || Array.isArray(map)) return { entry: undefined, rest };
  const servers = map as Record<string, unknown>;
  const entry = Object.hasOwn(servers, name) ? servers[name] : undefined;
  delete servers[name];
  // An empty container and a missing one mean the same to every client.
  if (Object.keys(servers).length === 0) delete rest[key];
  return { entry, rest };
}

/** JSON with sorted keys: key order is formatting, not content. Dates compare by value. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Date) return v.toISOString();
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map(k => [k, (v as Record<string, unknown>)[k]]));
    }
    return v;
  }) ?? 'undefined';
}

/** Runs the steps above. Throws, with nothing written, when a check fails. */
export function commitClientEdit(edit: ClientEdit): ClientEditResult {
  const file = writeTargetPath(edit.target.path);
  const where = edit.target.path;
  const oldText = readText(file);
  const before = parseAny(edit.target, oldText);
  const nextText = edit.build(oldText);
  if (nextText === oldText) return { changed: false, text: oldText };

  let after: Record<string, unknown>;
  try {
    after = parseAny(edit.target, nextText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const firstLine = message.includes('\n') ? message.slice(0, message.indexOf('\n')) : message;
    throw new Error(`${where}: the result does not parse (${firstLine}); nothing was written`, { cause: error });
  }
  const a = split(edit.target, before, edit.name);
  const b = split(edit.target, after, edit.name);
  if (canonical(a.rest) !== canonical(b.rest)) {
    throw new Error(`${where}: the change would alter entries other than "${edit.name}"; nothing was written`);
  }
  if (canonical(b.entry) !== canonical(edit.expected)) {
    throw new Error(`${where}: the result does not hold the intended "${edit.name}" entry; nothing was written`);
  }
  if (edit.dryRun) return { changed: true, text: nextText };

  if (sha(readText(file)) !== sha(oldText)) {
    throw new Error(`${where}: the file changed while index-server was editing it; nothing was written. Run the command again.`);
  }
  const backup = createBackup(file, edit.operation ?? 'edit', edit.name, { outOfTree: isWorkspaceTarget(edit.target) });
  atomicWriteText(file, nextText);
  if (readText(file) !== nextText) {
    throw new Error(`${where}: the file reads back different from what was written; restore it from ${backup?.backupPath ?? 'its backup'}`);
  }
  return { changed: true, backupPath: backup?.backupPath, text: nextText };
}
