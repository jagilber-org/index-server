/**
 * Single read-only gate for `INDEX_SERVER_MUTATION=0` (constitution S-3, #580, #673).
 *
 * #580 closed the dispatcher path, but every other writer still relied on
 * whether its own handler happened to call `guard()`. Measured under
 * `INDEX_SERVER_MUTATION=0` (#673): feedback, messaging, usage, the manifest,
 * `promote_from_repo` and the dashboard CRUD routes all returned success AND
 * wrote to disk. The recurring bug shape is "a writer that forgot to opt in",
 * so enforcement no longer depends on opting in:
 *
 *  - MCP tools: `registerHandler()` wraps every handler with
 *    {@link assertMutationAllowed}, so the stdio path, `POST /mcp/rpc`, the
 *    dashboard `POST /api/tools/:name` bridge and internal `getHandler()` calls
 *    are all gated at the one place a handler is stored.
 *  - Dashboard: `readOnlyMutationGate` middleware refuses every non-GET route
 *    under `/api` except an explicit, justified allowlist.
 *  - Deferred writers with no tool boundary (usage persistence, index-loader
 *    side-effect files, seed bootstrap) check {@link isMutationEnabled} at the
 *    point of write.
 *
 * Classification is data here, not scattered env reads, so adding a tool to
 * the registry's MUTATION set is enough to gate it.
 */
import { getRuntimeConfig } from '../config/runtimeConfig';
import { MUTATION } from './toolRegistry';
import { logAudit } from './auditLog';
import { setMailboxReadOnlyProbe } from './messaging/agentMailbox';
import { catalogGateReason, type CatalogGateReason } from './catalogGateProbe';

export const MUTATION_DISABLED_REASON = 'mutation_disabled';

/**
 * True unless the runtime was started with `INDEX_SERVER_MUTATION=0`.
 *
 * Only an explicit `false` disables writes. The real config always carries
 * `mutation.enabled` (parseMutation defaults it to true); the optional chain
 * only keeps partial config stubs in unit tests from throwing here.
 */
export function isMutationEnabled(): boolean {
  return getRuntimeConfig().mutation?.enabled !== false;
}

// The mailbox cannot import runtimeConfig itself (see agentMailbox.ts), so its
// markRead and TTL-sweep writes are gated through this probe.
setMailboxReadOnlyProbe(() => !isMutationEnabled());

/**
 * Tools that route on an `action` and already gate the RESOLVED target
 * themselves, returning an actionable envelope rather than an error:
 * `index_dispatch` (#580) and `bootstrap` (#358). Gating them by name would
 * block their read actions (`get`, `list`, `status`...). The legacy
 * `bootstrap_request` (in-memory token only, nothing persisted) and
 * `bootstrap_confirmFinalize` (short-circuits before writing the confirmation
 * file) return the #358 `mutationEnabled`/`mutationHint` envelope instead of
 * an error, which is the contract that issue pinned.
 */
const SELF_GATING_TOOLS: ReadonlySet<string> = new Set(['index_dispatch', 'bootstrap', 'bootstrap_request', 'bootstrap_confirmFinalize']);

/**
 * Tools outside the registry's MUTATION tier set that nonetheless persist
 * state on every successful call. They stay in STABLE (always listed) — tier
 * is about visibility, this set is about side effects.
 *  - feedback_submit: appends to feedback-entries.json
 *  - usage_track:     writes the usage snapshot / sqlite usage table
 *  - trace_dump:      writes the trace buffer to a file
 */
const ALWAYS_WRITES: ReadonlySet<string> = new Set(['feedback_submit', 'usage_track', 'trace_dump']);

type ArgsPredicate = (args: Record<string, unknown>) => boolean;
const markRead: ArgsPredicate = a => a.markRead === true;

/**
 * Action-routed tools with both read and write actions. Only the write
 * actions are refused, so feedback and messages stay readable in read-only
 * mode. `read` with `markRead:true` persists the reader into `readBy`, so it
 * is a write.
 */
const ACTION_ROUTED: Readonly<Record<string, ArgsPredicate>> = {
  feedback_manage: a => ['submit', 'update', 'delete'].includes(String(a.action)),
  messaging_manage: a => ['send', 'ack', 'update', 'purge', 'reply'].includes(String(a.action)) || (a.action === 'read' && markRead(a)),
  messaging_read: markRead,
};

/**
 * Would this invocation persist state if it ran?
 *
 * @param tool - Registered tool name
 * @param args - Caller-supplied arguments
 */
export function isWriteInvocation(tool: string, args: unknown): boolean {
  if (SELF_GATING_TOOLS.has(tool)) return false;
  const a = (args && typeof args === 'object') ? args as Record<string, unknown> : {};
  const byAction = ACTION_ROUTED[tool];
  if (byAction) return byAction(a);
  return MUTATION.has(tool) || ALWAYS_WRITES.has(tool);
}

/** JSON-RPC shaped refusal shared by the registry gate and `guard()`. */
export function mutationDisabledError(method: string) {
  return {
    code: -32601,
    message: `Mutations are disabled: this server was started with INDEX_SERVER_MUTATION=0 (explicit read-only runtime). ${method} is refused and nothing was written. Restart the server without INDEX_SERVER_MUTATION=0 to re-enable writes.`,
    data: { method, reason: MUTATION_DISABLED_REASON },
  };
}

/**
 * Throw the read-only refusal when `tool(args)` would write under
 * `INDEX_SERVER_MUTATION=0`. The refusal is audited (A-5).
 *
 * @throws {{code:-32601, data:{reason:'mutation_disabled'}}}
 */
export function assertMutationAllowed(tool: string, args: unknown): void {
  if (isMutationEnabled() || !isWriteInvocation(tool, args)) return;
  try {
    const action = args && typeof args === 'object' ? (args as { action?: unknown }).action : undefined;
    logAudit('mutation_blocked', undefined, { tool, ...(typeof action === 'string' ? { action } : {}), reason: MUTATION_DISABLED_REASON }, 'mutation');
  } catch { /* audit must never break the refusal */ }
  throw mutationDisabledError(tool);
}

/**
 * Tools that change the instruction catalog (#867 D-B1). Reference mode and
 * first-write (bootstrap) confirmation apply to exactly these, on every route:
 * stdio, `POST /mcp/rpc`, the dashboard tool bridge and `index_dispatch`.
 *
 * Deliberately NOT here, because they do not change catalog content:
 *  - `usage_track`, `usage_flush`, `feedback_*`, `messaging_*`, `trace_dump`:
 *    agent telemetry, feedback and messages live beside the catalog, and the
 *    search -> get -> usage_track loop must keep working on a reference catalog.
 *    They are still refused under INDEX_SERVER_MUTATION=0.
 *  - `index_reload`: re-reads the catalog from disk and changes no content.
 *  - `bootstrap` (and its legacy aliases): it is how confirmation is given.
 * Dashboard edits do not pass through here; readOnlyMutationGate refuses the
 * catalog routes in reference mode (a person saving in the dashboard is
 * already a human decision, so first-write confirmation does not apply there).
 */
export const CATALOG_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'index_add', 'index_import', 'index_patch', 'index_remove', 'index_groom', 'index_repair', 'index_enrich',
  'index_governanceUpdate', 'index_normalize', 'index_archive', 'index_restore', 'index_purgeArchive',
  'index_restoreRevision', 'index_pruneRevisions', 'promote_from_repo', 'manifest_refresh', 'manifest_repair',
]);

export interface CatalogWriteRefusal {
  error: 'mutation_blocked';
  reason: CatalogGateReason;
  /** The tool that was refused. */
  tool: string;
  /** Dispatcher action when the call came through index_dispatch, else the tool name. */
  target: string;
  /** Kept from the dispatcher's original envelope. */
  bootstrap: true;
  nothingWritten: true;
  doNotRetry: boolean;
  message: string;
  nextSteps: string[];
}

/**
 * The refusal an agent gets when a catalog write is gated by reference mode or
 * by first-write confirmation, or null when the write may proceed. It names
 * the refused tool and the exact calls that unblock it, using index_dispatch
 * because that tool is listed by every client at the default tier.
 *
 * @param tool - Tool about to run
 * @param via - When the call came through index_dispatch, the dispatcher action
 */
export function catalogWriteRefusal(tool: string, via?: { action: string }): CatalogWriteRefusal | null {
  if (!CATALOG_WRITE_TOOLS.has(tool)) return null;
  const reason = catalogGateReason();
  if (!reason) return null;
  const label = via ? `index_dispatch action "${via.action}"` : tool;
  const retry = via ? `index_dispatch with action "${via.action}"` : tool;
  try { logAudit('mutation_blocked', undefined, { tool, ...(via ? { action: via.action } : {}), reason }, 'mutation'); }
  catch { /* audit must never break the refusal */ }
  if (reason === 'reference_mode_read_only') {
    return {
      error: 'mutation_blocked', reason, tool, target: via?.action ?? tool, bootstrap: true, nothingWritten: true, doNotRetry: true,
      message: `${label} was refused and nothing was written: this server runs in reference mode (INDEX_SERVER_REFERENCE_MODE=1), so its catalog is read-only for every client and every tool. Do not retry and do not try another write tool. Search, get, usage_track and feedback_submit still work.`,
      nextSteps: [
        'Tell your user the write was refused because the index server is in reference mode.',
        'Only the operator can allow writes, by restarting the server without INDEX_SERVER_REFERENCE_MODE=1.',
      ],
    };
  }
  return {
    error: 'mutation_blocked', reason, tool, target: via?.action ?? tool, bootstrap: true, nothingWritten: true, doNotRetry: false,
    message: `${label} was refused and nothing was written: this catalog still holds only its starter entries, so its first change needs a human to approve it. This happens once per catalog.`,
    nextSteps: [
      'Call index_dispatch with {"action":"bootstrapRequest","rationale":"<what you want to write and why>"}. It returns a one-time token.',
      'Show your user what you want to write and ask them to approve it. Only after they approve, call index_dispatch with {"action":"bootstrapConfirm","token":"<the token>"}. (The bootstrap tool does the same with action "request" and "confirm".)',
      `Retry ${retry} with the same arguments.`,
    ],
  };
}
