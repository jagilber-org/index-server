import fs from 'fs';
import path from 'path';
import Ajv, { type AnySchema, type ErrorObject, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { DOCUMENTED_INDEX_SERVER_FLAGS } from './flagCatalog';
import {
  BARE_FORMAT_NOTE,
  BARE_USER_FILE_ERROR,
  bareInvalidEntryWarning,
  EMPTY_USER_FILE_ERROR,
  getBareInvalidKeys,
  getBareServerMap,
  getMixedTopLevelServers,
  getServerMap,
  isBareFormat,
  isCopilotWorkspaceTarget,
  isEmptyConfigObject,
  mixedTopLevelMessage,
  rootKeyForFormat,
  wrongRootKeyForFormat,
} from './formats';
import type { McpClientTarget, McpConfigFormat } from './paths';

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  /** Problems the client tolerates: a bare file's non-server keys, which Copilot CLI skips (#754). */
  warnings?: string[];
  /** Set for a Copilot CLI bare-format workspace file, which index-server edits in its own form (#754). */
  bareFormat?: true;
  note?: string;
}

function schemaRoot(): string {
  return path.resolve(__dirname, '..', '..', '..', 'schemas');
}

function schemaPathForFormat(format: McpConfigFormat): string {
  if (format === 'vscode' || format === 'vscode-global') return path.join(schemaRoot(), 'mcp.vscode.schema.json');
  if (format === 'copilot-cli') return path.join(schemaRoot(), 'mcp.copilot-cli.schema.json');
  return path.join(schemaRoot(), 'mcp.claude.schema.json');
}

function loadJson(filePath: string): AnySchema {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as AnySchema;
}

function createAjv(): Ajv {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  ajv.addSchema(loadJson(path.join(schemaRoot(), 'mcp.indexServerEnv.schema.json')), 'mcp.indexServerEnv.schema.json');
  return ajv;
}

function collectAjvErrors(validate: ValidateFunction): string[] {
  return (validate.errors ?? []).map((error: ErrorObject) => `${error.instancePath || '/'} ${error.message ?? 'failed validation'}`);
}

/**
 * A bare Copilot CLI workspace file (#754). The missing `mcpServers` is not an
 * error: Copilot CLI reads every top-level key as a server. Each server entry
 * gets the full schema check, by validating the entries wrapped. Every other
 * top-level key is a warning, not an error, because the CLI skips it with a
 * warning and still loads the valid servers. Zero servers is valid here, so a
 * remove may empty the file.
 */
export function validateBareConfigObject(format: McpConfigFormat, config: Record<string, unknown>): ValidationResult {
  const { errors } = validateConfigObject(format, { mcpServers: getBareServerMap(config) });
  const bareErrors = errors.map(e => (e.startsWith('/mcpServers/') ? e.slice('/mcpServers'.length) : e));
  const warnings = getBareInvalidKeys(config).map(bareInvalidEntryWarning);
  return { ok: bareErrors.length === 0, errors: bareErrors, warnings, bareFormat: true, note: BARE_FORMAT_NOTE };
}

/**
 * `target` tells the Copilot CLI user file apart from the workspace files: only
 * the workspace files may be bare. Without a target a bare layout is validated
 * as a workspace file.
 */
export function validateConfigObject(format: McpConfigFormat, config: Record<string, unknown>, target?: McpClientTarget): ValidationResult {
  if (isBareFormat(format, config)) {
    if (target !== undefined && !isCopilotWorkspaceTarget(target)) return { ok: false, errors: [BARE_USER_FILE_ERROR] };
    return validateBareConfigObject(format, config);
  }
  // `{}`: an empty workspace file is read as empty by the CLI; an empty user
  // file fails `copilot mcp list`, so it is reported (#754).
  if (format === 'copilot-cli' && isEmptyConfigObject(config)) {
    if (target !== undefined && !isCopilotWorkspaceTarget(target)) return { ok: false, errors: [EMPTY_USER_FILE_ERROR] };
    return { ok: true, errors: [] };
  }
  const ajv = createAjv();
  const schema = loadJson(schemaPathForFormat(format));
  const validate = ajv.compile(schema);
  const valid = validate(config);
  const errors = valid ? [] : collectAjvErrors(validate);
  // The schema also forbids it (`not.required`), but Ajv reports that as an
  // opaque "must NOT be valid"; say which key is wrong and what to use instead.
  const wrongKey = wrongRootKeyForFormat(format);
  if (Object.prototype.hasOwnProperty.call(config, wrongKey)) {
    errors.push(`top-level key "${wrongKey}" is not read by the ${format} client; use "${rootKeyForFormat(format)}"`);
  }
  for (const name of getMixedTopLevelServers(format, config)) errors.push(mixedTopLevelMessage(name));
  try {
    for (const entry of Object.values(getServerMap(config, format))) {
      if (!entry.env) continue;
      for (const key of Object.keys(entry.env)) {
        if (key.startsWith('INDEX_SERVER_') && !DOCUMENTED_INDEX_SERVER_FLAGS.includes(key as typeof DOCUMENTED_INDEX_SERVER_FLAGS[number])) {
          errors.push(`env contains unsupported INDEX_SERVER key: ${key}`);
        }
      }
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { ok: errors.length === 0, errors };
}

export function assertValidConfigObject(format: McpConfigFormat, config: Record<string, unknown>, phase: string, target?: McpClientTarget): void {
  const result = validateConfigObject(format, config, target);
  if (!result.ok) throw new Error(`MCP config validation failed during ${phase}: ${result.errors.join('; ')}`);
}

/**
 * The check for an EDIT (upsert, remove, restore, migration, uninstall): the
 * file's structure plus index-server's own entry, never other people's
 * entries. A neighbour with no `args` or an unknown shape is not ours to
 * judge, and must not stop index-server from adding or removing its own entry
 * (review round 2). Structure means: a bare user file and a mixed file are
 * refused, the other client's root key is refused, and the root key, when
 * present, is an object. `--mcp-validate` still reports every entry.
 */
export function validateForEdit(format: McpConfigFormat, config: Record<string, unknown>, target: McpClientTarget | undefined, name: string): ValidationResult {
  const ownEntry = (map: Record<string, unknown>) => (Object.hasOwn(map, name) ? map[name] : undefined);
  const checkOurs = (entry: unknown, errors: string[]) => {
    if (entry === undefined) return;
    const rootKey = rootKeyForFormat(format);
    const single = validateConfigObject(format, { [rootKey]: { [name]: entry } });
    errors.push(...single.errors);
  };
  if (isBareFormat(format, config)) {
    if (target !== undefined && !isCopilotWorkspaceTarget(target)) return { ok: false, errors: [BARE_USER_FILE_ERROR] };
    const errors: string[] = [];
    checkOurs(ownEntry(getBareServerMap(config) as Record<string, unknown>), errors);
    return { ok: errors.length === 0, errors: errors.map(e => e.replace(`/${rootKeyForFormat(format)}`, '')) };
  }
  if (format === 'copilot-cli' && isEmptyConfigObject(config)) {
    if (target !== undefined && !isCopilotWorkspaceTarget(target)) return { ok: false, errors: [EMPTY_USER_FILE_ERROR] };
    return { ok: true, errors: [] };
  }
  const errors: string[] = [];
  const rootKey = rootKeyForFormat(format);
  const wrongKey = wrongRootKeyForFormat(format);
  if (Object.prototype.hasOwnProperty.call(config, wrongKey)) {
    errors.push(`top-level key "${wrongKey}" is not read by the ${format} client; use "${rootKey}"`);
  }
  for (const mixed of getMixedTopLevelServers(format, config)) errors.push(mixedTopLevelMessage(mixed));
  const map = config[rootKey];
  if (map !== undefined && (!map || typeof map !== 'object' || Array.isArray(map))) {
    errors.push(`"${rootKey}" must be an object`);
  } else if (map) {
    checkOurs(ownEntry(map as Record<string, unknown>), errors);
  }
  return { ok: errors.length === 0, errors };
}

export function assertEditable(format: McpConfigFormat, config: Record<string, unknown>, phase: string, target: McpClientTarget | undefined, name: string): void {
  const result = validateForEdit(format, config, target, name);
  if (!result.ok) throw new Error(`MCP config validation failed during ${phase}: ${result.errors.join('; ')}`);
}
