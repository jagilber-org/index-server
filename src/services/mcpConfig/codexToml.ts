/**
 * OpenAI Codex `config.toml` adapter (#869).
 *
 * Codex reads MCP servers from `[mcp_servers.<name>]` tables in
 * `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) and, for trusted
 * projects, `<root>/.codex/config.toml`. Fields used here: `command`, `args`,
 * `env` (a sub-table), `cwd`. https://learn.chatgpt.com/docs/extend/mcp?surface=cli
 *
 * This is a text-level editor, not a TOML library. It edits only the tables of
 * one server (`[mcp_servers.<name>]` and its `[mcp_servers.<name>.*]`
 * sub-tables) and leaves every other byte of the file alone: comments, other
 * servers, other tables. A server written in a form it does not own (an inline
 * table, dotted keys, an array table) is refused rather than guessed at.
 * Reading is just as narrow: string, string-array, boolean and integer values,
 * on one line. Anything else is reported as `unparsed`, never dropped.
 */
import type { McpServerEntry } from './formats';

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

export interface CodexServerRead extends Partial<McpServerEntry> {
  /** Keys whose value this reader does not parse; their text is left untouched. */
  unparsed?: string[];
  enabled?: boolean;
}

interface Header {
  line: number;
  path: string[];
  array: boolean;
}

/** `a."b.c".d` -> ['a', 'b.c', 'd']; null for a key form this reader does not handle. */
function parseKeyPath(text: string): string[] | null {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > 0) {
    let segment: string;
    if (rest.startsWith('"')) {
      const end = rest.indexOf('"', 1);
      if (end < 0) return null;
      try {
        segment = JSON.parse(rest.slice(0, end + 1)) as string;
      } catch {
        return null;
      }
      rest = rest.slice(end + 1).trim();
    } else if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      if (end < 0) return null;
      segment = rest.slice(1, end);
      rest = rest.slice(end + 1).trim();
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(rest);
      if (!match) return null;
      segment = match[0];
      rest = rest.slice(segment.length).trim();
    }
    parts.push(segment);
    if (rest.length === 0) break;
    if (!rest.startsWith('.')) return null;
    rest = rest.slice(1).trim();
  }
  return parts;
}

function formatKey(key: string): string {
  return BARE_KEY.test(key) ? key : JSON.stringify(key);
}

/** One line per element, with whether the line starts inside a multi-line string. */
function scanLines(text: string): Array<{ text: string; inString: boolean }> {
  const out: Array<{ text: string; inString: boolean }> = [];
  let open: '"""' | "'''" | null = null;
  for (const line of text.split('\n')) {
    out.push({ text: line, inString: open !== null });
    // One pass per line, in TOML's own order: a multi-line string closes, a
    // one-line string is skipped whole (so a ''' or """ inside it is text,
    // review S2), and a # outside any string starts a comment.
    let i = 0;
    while (i < line.length) {
      if (open) {
        const close = line.indexOf(open, i);
        if (close < 0) break;
        open = null;
        i = close + 3;
        continue;
      }
      const ch = line[i];
      if (ch === '#') break;
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        open = line.startsWith('"""', i) ? '"""' : "'''";
        i += 3;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < line.length && line[i] !== '"') i += line[i] === '\\' ? 2 : 1;
        i += 1;
        continue;
      }
      if (ch === "'") {
        const close = line.indexOf("'", i + 1);
        i = close < 0 ? line.length : close + 1;
        continue;
      }
      i += 1;
    }
  }
  return out;
}

function insideSingleLineString(line: string, index: number): boolean {
  let quote: string | null = null;
  for (let i = 0; i < index; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
  }
  return quote !== null;
}

function findHeaders(lines: Array<{ text: string; inString: boolean }>): Header[] {
  const headers: Header[] = [];
  lines.forEach((line, index) => {
    if (line.inString) return;
    const match = /^\s*(\[\[?)\s*(.+?)\s*(\]\]?)\s*(#.*)?$/.exec(line.text.replace(/\r$/, ''));
    if (!match) return;
    const keyPath = parseKeyPath(match[2]);
    if (keyPath) headers.push({ line: index, path: keyPath, array: match[1] === '[[' });
  });
  return headers;
}

function startsWith(pathParts: string[], prefix: string[]): boolean {
  return prefix.every((part, i) => pathParts[i] === part);
}

/** Leading key of a `key = value` line, or null. */
function lineKey(line: string): string[] | null {
  const match = /^\s*([^=#\s][^=#]*?)\s*=/.exec(line);
  return match ? parseKeyPath(match[1]) : null;
}

/** Line ranges [start, end) that make up the server's own tables. */
interface ServerRanges {
  ranges: Array<{ start: number; end: number; path: string[] }>;
}

function locate(text: string, name: string): ServerRanges {
  const lines = scanLines(text);
  const headers = findHeaders(lines);
  const prefix = ['mcp_servers', name];
  const handEdit = `server "${name}" in config.toml is written in a form index-server does not edit; edit it by hand`;
  // Keys before the first header, and under a [mcp_servers] header, that define this server inline.
  const firstHeader = headers.length > 0 ? headers[0].line : lines.length;
  for (let i = 0; i < firstHeader; i++) {
    if (lines[i].inString) continue;
    const key = lineKey(lines[i].text);
    if (key && (startsWith(key, prefix) || (key.length === 1 && key[0] === 'mcp_servers'))) throw new Error(handEdit);
  }
  const ranges: ServerRanges['ranges'] = [];
  headers.forEach((header, index) => {
    const end = index + 1 < headers.length ? headers[index + 1].line : lines.length;
    if (header.path.length === 1 && header.path[0] === 'mcp_servers') {
      for (let i = header.line + 1; i < end; i++) {
        if (lines[i].inString) continue;
        const key = lineKey(lines[i].text);
        if (key && key[0] === name) throw new Error(handEdit);
      }
      return;
    }
    if (!startsWith(header.path, prefix)) return;
    if (header.array) throw new Error(handEdit);
    // The comment lines directly above the next header describe that table,
    // not this one: they end the range (review S3).
    let rangeEnd = end;
    if (end < lines.length) {
      while (rangeEnd - 1 > header.line && !lines[rangeEnd - 1].inString && lines[rangeEnd - 1].text.trim().startsWith('#')) rangeEnd -= 1;
    }
    ranges.push({ start: header.line, end: rangeEnd, path: header.path });
  });
  return { ranges };
}

/** Server names defined by `[mcp_servers.<name>...]` headers or keys under `[mcp_servers]`, in file order. */
export function listCodexServers(text: string): string[] {
  const lines = scanLines(text);
  const headers = findHeaders(lines);
  const names: string[] = [];
  const add = (name: string | undefined) => { if (name && !names.includes(name)) names.push(name); };
  headers.forEach((header, index) => {
    if (header.path[0] !== 'mcp_servers') return;
    if (header.path.length > 1) { add(header.path[1]); return; }
    const end = index + 1 < headers.length ? headers[index + 1].line : lines.length;
    for (let i = header.line + 1; i < end; i++) {
      const key = lines[i].inString ? null : lineKey(lines[i].text);
      if (key) add(key[0]);
    }
  });
  return names;
}

function stripComment(value: string): string {
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '#' && !insideSingleLineString(value, i)) return value.slice(0, i).trim();
  }
  return value.trim();
}

function parseScalar(raw: string): { ok: true; value: unknown } | { ok: false } {
  const value = stripComment(raw);
  if (value === 'true' || value === 'false') return { ok: true, value: value === 'true' };
  if (/^[+-]?\d+$/.test(value)) return { ok: true, value: Number(value) };
  if (value.startsWith('"') && value.endsWith('"') && !value.startsWith('"""')) {
    try { return { ok: true, value: JSON.parse(value) as string }; } catch { return { ok: false }; }
  }
  if (value.startsWith("'") && value.endsWith("'") && !value.startsWith("'''") && value.length >= 2) {
    return { ok: true, value: value.slice(1, -1) };
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    try {
      const parsed = JSON.parse(value.replace(/,\s*\]$/, ']')) as unknown;
      if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) return { ok: true, value: parsed };
    } catch { /* not a JSON-compatible array: reported as unparsed */ }
  }
  return { ok: false };
}

/** The server's fields, or null when the file does not define it. */
export function readCodexServer(text: string, name: string): CodexServerRead | null {
  const { ranges } = locate(text, name);
  if (ranges.length === 0) return null;
  const lines = text.split('\n');
  const result: CodexServerRead = {};
  const unparsed: string[] = [];
  for (const range of ranges) {
    const sub = range.path.slice(2);
    for (let i = range.start + 1; i < range.end; i++) {
      const line = lines[i];
      const key = lineKey(line);
      if (!key) continue;
      const parsed = parseScalar(line.slice(line.indexOf('=') + 1));
      const fullKey = [...sub, ...key].join('.');
      if (!parsed.ok) { unparsed.push(fullKey); continue; }
      if (sub.length === 1 && sub[0] === 'env' && key.length === 1 && typeof parsed.value === 'string') {
        result.env = { ...(result.env ?? {}), [key[0]]: parsed.value };
      } else if (sub.length === 0 && key.length === 1) {
        (result as Record<string, unknown>)[key[0]] = parsed.value;
      } else {
        unparsed.push(fullKey);
      }
    }
  }
  if (unparsed.length > 0) result.unparsed = unparsed;
  return result;
}

/** The server's tables as TOML text: the main table, then `env` if any. Ends in a newline. */
/** A TOML value index-server can carry over: string, boolean, integer, or array of strings. */
function tomlValue(value: unknown): string | null {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  if (Array.isArray(value) && value.every(v => typeof v === 'string')) return `[${value.map(v => JSON.stringify(v)).join(', ')}]`;
  return null;
}

/**
 * The server's tables as TOML text: the main table (command, args, cwd, then
 * any carried-over keys such as enabled, enabled_tools or timeouts, in their
 * order), then `env` if any. Ends in a newline. Throws for a value it cannot
 * write, so nothing the user set is dropped silently.
 */
export function renderCodexServer(name: string, entry: McpServerEntry): string {
  const header = `mcp_servers.${formatKey(name)}`;
  const lines = [`[${header}]`, `command = ${JSON.stringify(entry.command)}`, `args = [${entry.args.map(a => JSON.stringify(a)).join(', ')}]`];
  if (entry.cwd) lines.push(`cwd = ${JSON.stringify(entry.cwd)}`);
  for (const [key, value] of Object.entries(entry as unknown as Record<string, unknown>)) {
    if (['command', 'args', 'cwd', 'env', 'type', 'unparsed'].includes(key) || value === undefined) continue;
    const rendered = tomlValue(value);
    if (rendered === null) throw new Error(`mcp_servers.${name}.${key}: a value index-server cannot write; edit it by hand`);
    lines.push(`${formatKey(key)} = ${rendered}`);
  }
  const env = Object.entries(entry.env ?? {});
  if (env.length > 0) {
    lines.push('', `[${header}.env]`);
    for (const [key, value] of env) lines.push(`${formatKey(key)} = ${JSON.stringify(value)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Inserts or replaces the server's tables. The first existing table keeps its
 * position; scattered sub-tables of the same server are removed. A new server
 * is appended after one blank line.
 */
export function upsertCodexText(text: string, name: string, entry: McpServerEntry): string {
  return editCodexText(text, name, renderCodexServer(name, entry));
}

/** Removes the server's tables. Removing an absent server returns the text unchanged. */
export function removeCodexText(text: string, name: string): string {
  return editCodexText(text, name, undefined);
}

function editCodexText(text: string, name: string, block: string | undefined): string {
  const { ranges } = locate(text, name);
  const lines = text.split('\n');
  if (ranges.length === 0) {
    if (!block) return text;
    if (text.length === 0) return block;
    const sep = text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
    return `${text}${sep}${block}`;
  }
  // Edit from the end so earlier indexes stay valid. The file's final newline
  // (the empty last element) never belongs to a range. A removed table that ran
  // to the end of the file takes the blank separator line before it too, so an
  // append followed by a remove gives back the original bytes.
  const first = Math.min(...ranges.map(r => r.start));
  for (const range of [...ranges].sort((a, b) => b.start - a.start)) {
    const end = range.end === lines.length && lines[lines.length - 1] === '' ? range.end - 1 : range.end;
    let start = range.start;
    if (range.start === first && block) {
      const replacement = block.replace(/\n$/, '').split('\n').concat(trailingBlank(lines, start, end));
      lines.splice(start, end - start, ...replacement);
      continue;
    }
    if (end === lines.length - 1 && start > 0 && lines[start - 1].trim() === '') start -= 1;
    lines.splice(start, end - start);
  }
  return lines.join('\n');
}

/** Keep the blank lines that separated the replaced table from what follows. */
function trailingBlank(lines: string[], start: number, end: number): string[] {
  const out: string[] = [];
  for (let i = end - 1; i > start && lines[i].trim() === ''; i--) out.push('');
  return out;
}
