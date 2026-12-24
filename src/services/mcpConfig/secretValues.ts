/**
 * What counts as a secret in a client entry, and how it is kept out of
 * terminals, logs and committed workspace files. The display masking (the
 * `<set>` text) and the workspace-file check below use the same rules, so a
 * value the plan hides is the value a workspace write refuses (#872).
 */
import { isWorkspaceTarget, type McpTargetInfo } from './paths';

/** An env or header name that looks like it holds a key, token, secret or password. */
export const SECRET_NAME = /key|token|secret|password|passwd|pwd|auth|credential/i;

/** Short flags that take a key, password or user:password (`-k KEY`, `-p PASS`, `-u user:pass`). */
const SECRET_SHORT_FLAG = /^-[kKpPuU]$/;
/** An HTTP authorization scheme followed by its credential. */
const AUTH_SCHEME = /\b(Bearer|Basic|Token|Digest)(\s+)[^\s"',;]+/gi;

/** Free text with any `Bearer <credential>` (and Basic/Token/Digest) masked. */
export function maskSecretText(text: string): string {
  return text.replace(AUTH_SCHEME, '$1$2<set>');
}

/**
 * `--api-key=VALUE` and `--password:VALUE` keep the flag and mask the value; a
 * secret-named flag, or `-k`/`-p`/`-u`, also masks the argument after it; a
 * `Bearer <credential>` is masked inside an argument, or across two (L1).
 */
export function maskArgs(args: unknown[]): unknown[] {
  const out: unknown[] = [];
  let maskNext = false;
  for (const arg of args) {
    if (maskNext && typeof arg === 'string' && !arg.startsWith('-')) {
      out.push('<set>');
      maskNext = false;
      continue;
    }
    maskNext = false;
    if (typeof arg !== 'string') { out.push(arg); continue; }
    if (/^(Bearer|Basic|Token|Digest)$/i.test(arg)) { out.push(arg); maskNext = true; continue; }
    if (arg.startsWith('-')) {
      const sep = arg.search(/[=:]/);
      const flag = sep >= 0 ? arg.slice(0, sep) : arg;
      if (SECRET_NAME.test(flag) || SECRET_SHORT_FLAG.test(flag)) {
        if (sep >= 0) { out.push(`${flag}${arg[sep]}<set>`); continue; }
        maskNext = true;
      }
    }
    out.push(maskSecretText(arg));
  }
  return out;
}

/** `${NAME}` or `${NAME:-default}`: a reference the client resolves from its environment. */
const ENV_REFERENCE = /\$\{[^}]*\}/g;
/** An authorization scheme word on its own: `Bearer ${TOKEN}` is a reference, not a literal. */
const SCHEME_WORD = /\b(Bearer|Basic|Token|Digest)\b/gi;

/**
 * index-server's own settings whose names match SECRET_NAME but whose values
 * are not secrets. The TLS key setting holds the key file's PATH; without this
 * a TLS setup could not be written to a workspace file. The others of that
 * kind (a TTL, a token count, a switch) hold numbers or switches, which
 * SETTING_VALUE below already passes. INDEX_SERVER_ADMIN_API_KEY and
 * INDEX_SERVER_AUTH_KEY are secrets and are not listed.
 */
const NOT_SECRET_ENV = new Set(['INDEX_SERVER_DASHBOARD_TLS_KEY']);

/** A number or a switch value is a setting, whatever the name says. */
const SETTING_VALUE = /^\s*(-?\d+(\.\d+)?|true|false|on|off|yes|no)\s*$/i;

/**
 * True when a value holds literal text beyond environment references and an
 * authorization scheme word: `SuperSecret` and `Bearer abc` are literal;
 * `${API_KEY}`, `Bearer ${TOKEN}` and the empty string are not.
 */
function isLiteral(value: unknown): boolean {
  if (typeof value !== 'string') return value !== undefined && value !== null;
  return value.replace(ENV_REFERENCE, '').replace(SCHEME_WORD, '').trim().length > 0;
}

/**
 * The fields of an entry that would store a literal secret, by name only
 * (`env.INDEX_SERVER_ADMIN_API_KEY`, `headers.Authorization`, `args[3]`); the
 * values are never returned. The same rules as the display masking: an env or
 * header whose name matches SECRET_NAME, or an argument maskArgs would hide.
 */
export function literalSecretFields(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object') return [];
  const e = entry as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['env', 'headers']) {
    const map = e[key];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [name, value] of Object.entries(map as Record<string, unknown>)) {
      if (key === 'env' && NOT_SECRET_ENV.has(name)) continue;
      if (typeof value === 'string' && SETTING_VALUE.test(value)) continue;
      if (SECRET_NAME.test(name) && isLiteral(value)) out.push(`${key}.${name}`);
    }
  }
  if (Array.isArray(e.args)) {
    const masked = maskArgs(e.args);
    e.args.forEach((arg, i) => {
      if (masked[i] !== arg && typeof arg === 'string' && !arg.includes('${')) out.push(`args[${i}]`);
    });
  }
  return out;
}

/** How a client file can reference an environment variable instead of a value, from each client's own docs. */
export function envReferenceHint(target: Pick<McpTargetInfo, 'target' | 'format'>): string | undefined {
  if (target.format === 'codex') {
    // Codex config reference: `env_vars` lists variables forwarded from the environment to a stdio server.
    return 'leave the key out of "env" and list its name in env_vars, so Codex forwards it from your environment';
  }
  if (target.format === 'copilot-cli' || target.format === 'claude') {
    // Documented for the mcpServers format by the VS Code MCP configuration reference, Claude Code and Copilot CLI.
    return 'set the variable in your environment and write the value as ${NAME}, which Copilot, VS Code and Claude Code expand';
  }
  return undefined;
}

/** The flag that writes a literal secret into a workspace file anyway. */
export const ALLOW_WORKSPACE_SECRETS_FLAG = '--allow-workspace-secrets';

/**
 * A write that would put a literal secret into a workspace file. The message
 * names the file and the fields, never a value, and lists the ways forward.
 */
export class WorkspaceSecretError extends Error {
  readonly fields: string[];
  constructor(target: McpTargetInfo, fields: string[], options: { userScopeHint?: string } = {}) {
    super(describeWorkspaceSecrets(target, fields, options).join(' '));
    this.name = 'WorkspaceSecretError';
    this.fields = fields;
  }
}

/** The lines the plan and the refusal print: what, why, and the options. */
export function describeWorkspaceSecrets(target: Pick<McpTargetInfo, 'target' | 'format' | 'path'>, fields: string[], options: { userScopeHint?: string } = {}): string[] {
  const reference = envReferenceHint(target);
  return [
    `${target.path} is a workspace file, which teams commonly commit, and the entry would store a literal secret in ${fields.join(', ')}.`,
    'Nothing is written there by default. Options:',
    `(1) use the user scope instead${options.userScopeHint ? ` (${options.userScopeHint})` : ''}, which keeps the value in your profile, outside the checkout;`,
    ...(reference ? [`(2) ${reference};`] : []),
    `(${reference ? 3 : 2}) add ${ALLOW_WORKSPACE_SECRETS_FLAG} to write the value anyway, and keep the file out of source control.`,
  ];
}

/** The secret fields a write of `entry` into `target` must refuse: none for a user file. */
export function workspaceSecretFields(target: Pick<McpTargetInfo, 'target' | 'format'>, entry: unknown): string[] {
  return isWorkspaceTarget(target) ? literalSecretFields(entry) : [];
}
