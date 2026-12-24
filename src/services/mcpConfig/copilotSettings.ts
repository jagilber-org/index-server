import fs from 'fs';
import path from 'path';
import { parseJsonc, parseStrictJson } from './jsoncEdit';
import { resolveCopilotHome } from './paths';

/**
 * Copilot CLI keeps disabled state apart from server definitions:
 * `disabledMcpServers` (array of server names, default `[]`) lives in
 * user-level `$COPILOT_HOME/settings.json`, repository-level
 * `.github/copilot/settings.json` and the personal
 * `.github/copilot/settings.local.json` (#755). A disabled server stays
 * configured in `mcp-config.json` / `.mcp.json` but is not started.
 * https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
 *
 * Measured on Copilot CLI 1.0.105 (#755), where it differs from the docs:
 *   - The lists are merged as a union. The docs say later files override
 *     earlier ones, but an empty list in a later file re-enables nothing.
 *   - The two repository files are strict JSON, read at the git root only, and
 *     not at all when there is no git root. A comment, a trailing comma or a `disabledMcpServers` that is not
 *     an array of strings makes the CLI skip the whole file with a warning, so
 *     the servers it lists are started.
 *   - The user file accepts comments and trailing commas. When it cannot be
 *     parsed or its `disabledMcpServers` is malformed, the CLI applies none of
 *     its names, without a warning.
 * index-server matches that and reports each skipped file as a warning. It
 * never throws: these are files it reads but does not own.
 *
 * Read-only by design: the config adapters own server definitions only and
 * never write `settings.json`, which is the CLI's primary settings file.
 */
export interface DisabledServersSource {
  path: string;
  disabled: string[];
}

export interface DisabledServersResult {
  /** Union across sources (a later file can add names, never remove). */
  disabled: string[];
  sources: DisabledServersSource[];
  /** One line per settings file whose `disabledMcpServers` the CLI does not apply. */
  warnings: string[];
}

function readDisabled(filePath: string, strict: boolean): DisabledServersSource | string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const skipped = (reason: string) => strict
    ? `"${filePath}": Copilot CLI skips this file (${reason}); its disabledMcpServers are not applied`
    : `"${filePath}": Copilot CLI does not apply this file's disabledMcpServers (${reason})`;
  let raw: unknown;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const settings: unknown = strict ? parseStrictJson(text) : parseJsonc(text);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return skipped('Invalid JSON: expected an object');
    raw = (settings as Record<string, unknown>).disabledMcpServers;
  } catch (error) {
    // Both parsers report an offset, never the file's bytes.
    return skipped(error instanceof Error ? error.message : String(error));
  }
  if (raw === undefined) return { path: filePath, disabled: [] };
  if (!Array.isArray(raw) || raw.some(name => typeof name !== 'string')) return skipped('disabledMcpServers must be an array of strings');
  return { path: filePath, disabled: raw as string[] };
}

export function listCopilotDisabledServers(options: { home?: string; copilotHome?: string; root?: string } = {}): DisabledServersResult {
  const candidates: Array<[string, boolean]> = [[path.join(resolveCopilotHome(options), 'settings.json'), false]];
  if (options.root) {
    candidates.push([path.join(options.root, '.github', 'copilot', 'settings.json'), true]);
    candidates.push([path.join(options.root, '.github', 'copilot', 'settings.local.json'), true]);
  }
  const sources: DisabledServersSource[] = [];
  const warnings: string[] = [];
  for (const [filePath, strict] of candidates) {
    const result = readDisabled(filePath, strict);
    if (typeof result === 'string') warnings.push(result);
    else if (result) sources.push(result);
  }
  const disabled = [...new Set(sources.flatMap(source => source.disabled))];
  return { disabled, sources, warnings };
}
