import { z } from 'zod';
import { getToolRegistry, ToolRegistryEntry } from './toolRegistry';
import { getRuntimeConfig } from '../config/runtimeConfig';
import {
  INPUT_KEYS,
  REQUIRED_INPUT_KEYS,
  SERVER_MANAGED_KEYS,
} from '../schemas/instructionSchema';
import { CONTENT_TYPES, AUDIENCES, REQUIREMENTS, STATUSES, PRIORITY_TIERS, CLASSIFICATIONS } from '../models/instruction';
import { FEEDBACK_TYPES, FEEDBACK_SEVERITIES, FEEDBACK_STATUSES } from './feedbackStorage';
import { USAGE_ACTIONS, USAGE_SIGNALS, SEARCH_MODES } from './protocolEnums';

/**
 * Complete Zod schema registry for all MCP index tools.
 * Zod schemas provide runtime validation with richer type inference.
 * JSON Schemas in the base registry remain the external protocol contract.
 */

// ── Reusable primitives ──────────────────────────────────────────────────────
const zEmpty = z.object({}).passthrough();
const zStringId = z.object({ id: z.string().min(1) }).strict();
const zExtensionValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.array(zExtensionValue),
    z.record(z.string(), zExtensionValue),
  ]),
);
// ── Index dispatcher ───────────────────────────────────────────────────────
const zDispatch = z.object({
  action: z.enum([
    'list', 'listScoped', 'get', 'getEnhanced', 'search', 'query', 'categories', 'diff', 'export',
    'add', 'import', 'patch', 'remove', 'reload', 'groom', 'repair', 'enrich',
    // Archive lifecycle (spec 006 Phase D); kept in step with the JSON schema
    'archive', 'restore', 'listArchived', 'getArchived', 'purgeArchive',
    'governanceHash', 'governanceUpdate',
    'health', 'inspect', 'dir', 'capabilities', 'batch',
    'manifestStatus', 'manifestRefresh', 'manifestRepair',
    // First-write confirmation (#867)
    'bootstrapRequest', 'bootstrapConfirm',
    // Revision history reads (Epic #668 S6)
    'listRevisions', 'getRevision', 'diffRevisions', 'revisionStatus',
    // Revision history mutations (Epic #668 S7); their params are validated by the handlers
    'restoreRevision', 'pruneRevisions'
  ]),
  id: z.string().optional(),
  q: z.string().optional(),
  keywords: z.array(z.string()).optional(),
  searchString: z.string().optional(),
  // #687: `fields` is no longer declared on index_dispatch (kept in step with
  // its JSON schema); .passthrough() still admits it and the dispatcher
  // forwards it to the same filter as index_search.
  ids: z.array(z.string()).optional(),
  category: z.string().optional(),
  contentType: z.enum(CONTENT_TYPES).optional(),
  text: z.string().optional(),
  includeCategories: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
  categoriesAny: z.array(z.string()).optional(),
  categoriesAll: z.array(z.string()).optional(),
  clientHash: z.string().optional(),
  metaOnly: z.boolean().optional(),
  includeHistory: z.boolean().optional(),
  includeBody: z.boolean().optional(),
  bodyOffset: z.number().optional(),
  bodyLimit: z.number().optional(),
  limit: z.number().optional(),
  offset: z.number().optional(),
  entry: z.object({}).passthrough().optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  rationale: z.string().optional(),
  priority: z.number().optional(),
  audience: z.enum(AUDIENCES).optional(),
  requirement: z.enum(REQUIREMENTS).optional(),
  categories: z.array(z.string()).optional(),
  deprecatedBy: z.string().optional(),
  riskScore: z.number().optional(),
  priorityTier: z.enum(PRIORITY_TIERS).optional(),
  classification: z.enum(CLASSIFICATIONS).optional(),
  semanticSummary: z.string().optional(),
  changeLog: z.array(z.object({}).passthrough()).optional(),
  overwrite: z.boolean().optional(),
  lax: z.boolean().optional(),
  expectedRevision: z.number().int().min(0).optional(),
  entries: z.union([z.array(z.object({}).passthrough()), z.string()]).optional(),
  source: z.string().optional(),
  mode: z.unknown().optional(),
  owner: z.string().optional(),
  status: z.enum(STATUSES).optional(),
  bump: z.enum(['patch','minor','major','none']).optional(),
  lastReviewedAt: z.string().optional(),
  nextReviewDue: z.string().optional(),
  missingOk: z.boolean().optional(),
  force: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  // Revision history read params (Epic #668 S6); kept in step with the JSON schema
  revision: z.number().int().min(1).optional(),
  from: z.number().int().min(1).optional(),
  to: z.union([z.number().int().min(1), z.literal('current')]).optional(),
  maxBodyLines: z.number().int().min(1).optional(),
  since: z.string().optional(),
  until: z.string().optional()
}).passthrough();

// ── Index CRUD ─────────────────────────────────────────────────────────────
function zInstructionBody() {
  return z.string().min(1).max(getRuntimeConfig().index.bodyWarnLength);
}

/**
 * Per-field Zod refinements for the canonical INPUT_KEYS surface.
 *
 * The canonical schema (schemas/instruction.schema.json) is the single
 * source of truth for which fields callers may submit on `index_add` /
 * `index_import`. The Ajv `validateInput` validator (compiled from that
 * canonical schema) is the authoritative type/format/length gate and runs
 * inside the handler.
 *
 * This Zod schema sits in front of the handler in the default validation
 * mode (transport.validateParams). Its job is therefore narrow:
 *
 *  1. Accept EVERY canonical input field — never reject a field the
 *     canonical INPUT_SCHEMA accepts.
 *  2. Reject truly unknown top-level entry keys (`.strict()`).
 *  3. Provide light, fast checks (string length on body, enum on
 *     audience/etc.) so obvious garbage fails before the handler runs.
 *
 * Anything missing from this map is still accepted (as `unknown`) — the
 * canonical Ajv validator will reject malformed payloads with the precise
 * JSON-Schema error.
 */
function buildEntryShape(): z.ZodRawShape {
  const refinements: Partial<Record<string, z.ZodTypeAny>> = {
    id: z.string().min(1),
    title: z.string().min(1),
    body: zInstructionBody(),
    rationale: z.string(),
    priority: z.number().int().min(1).max(100),
    audience: z.enum(AUDIENCES),
    requirement: z.enum(REQUIREMENTS),
    categories: z.array(z.string()).max(50),
    deprecatedBy: z.string(),
    riskScore: z.number(),
    version: z.string(),
    owner: z.string(),
    status: z.enum(STATUSES),
    priorityTier: z.enum(PRIORITY_TIERS),
    classification: z.enum(CLASSIFICATIONS),
    lastReviewedAt: z.string(),
    nextReviewDue: z.string(),
    semanticSummary: z.string(),
    changeLog: z.array(z.object({}).passthrough()),
    contentType: z.enum(CONTENT_TYPES),
    extensions: z.record(z.string(), zExtensionValue),
  };
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const key of INPUT_KEYS) {
    // Server-managed keys must never appear in the input shape.
    if (SERVER_MANAGED_KEYS.has(key)) continue;
    const refined = refinements[key] ?? z.unknown();
    shape[key] = REQUIRED_INPUT_KEYS.has(key) ? refined : refined.optional();
  }
  return shape;
}

function buildZAdd() {
  // index_add allows the handler to default required fields (e.g. priority,
  // audience), so the entry contract here mirrors the canonical surface but
  // does NOT enforce REQUIRED_INPUT_KEYS at the Zod layer. The handler /
  // canonical Ajv `validateInput` apply the per-tool required[] minimum.
  const entry = z.object(
    Object.fromEntries(
      Object.entries(buildEntryShape()).map(([k, v]) => {
        const t = v as z.ZodTypeAny;
        return [k, t.isOptional() ? t : t.optional()];
      }),
    ) as z.ZodRawShape,
  ).strict();
  return z.object({
    entry,
    overwrite: z.boolean().optional(),
    lax: z.boolean().optional(),
    expectedRevision: z.number().int().min(0).optional()
  }).strict();
}

function buildZImport() {
  const entryShape = Object.fromEntries(
    Array.from(INPUT_KEYS)
      .filter((key) => !SERVER_MANAGED_KEYS.has(key))
      .map((key) => [key, z.unknown().optional()]),
  ) as z.ZodRawShape;
  const entryItem = z.object({
    ...entryShape,
    id: z.string().min(1),
    title: z.string().min(1),
    body: z.string().min(1),
  }).strict();
  return z.object({
    entries: z.union([
      z.array(entryItem).min(1),
      z.string(),
      z.object({}).passthrough() // Epic #668 S9: the history export document, with history: true
    ]).optional(),
    source: z.string().optional(),
    mode: z.enum(['skip','overwrite']).optional(),
    history: z.boolean().optional()
  }).strict();
}

// #867: `mode` and `purge` were published in tools/list but missing here, so a
// direct index_remove {mode:"purge"} failed -32602 "Unrecognized key" while the
// same call through index_dispatch (which skips generic validation) worked.
// The handler applies the bulk limit, force, pre-delete backup and audit on
// every route, so accepting them here adds no new path around those checks.
const zRemove = z.object({
  ids: z.array(z.string()).min(1),
  missingOk: z.boolean().optional(),
  force: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  mode: z.enum(['archive', 'purge']).optional(),
  purge: z.boolean().optional()
}).strict();

// #867: mode.purgeArchive, ids and force were published but rejected here (see
// zRemove). The handler keeps its own checks: purgeArchive cannot combine with
// retirement flags, ids are validated, the bulk limit needs force, a backup is
// taken first, and every purge is audited.
const zGroom = z.object({
  mode: z.object({
    dryRun: z.boolean().optional(),
    removeDeprecated: z.boolean().optional(),
    mergeDuplicates: z.boolean().optional(),
    purgeLegacyScopes: z.boolean().optional(),
    remapCategories: z.boolean().optional(),
    purgeArchive: z.boolean().optional()
  }).strict().optional(),
  ids: z.array(z.string()).optional(),
  force: z.boolean().optional()
}).strict();

const zNormalize = z.object({
  dryRun: z.boolean().optional(),
  forceCanonical: z.boolean().optional()
}).strict();

// #642: index_repair was mapped to the bare `zEmpty` passthrough, which let
// `dryRun` reach the handler unvalidated and undocumented -- where it was then
// discarded. Declare it explicitly. Kept passthrough (not strict) because the
// dispatcher forwards its own envelope keys alongside the handler params.
const zRepair = z.object({
  dryRun: z.boolean().optional()
}).passthrough();

const zInspect = zStringId;

// ── Governance ───────────────────────────────────────────────────────────────
const zGovernanceUpdate = z.object({
  id: z.string().min(1),
  owner: z.string().min(1).optional(),
  status: z.enum(['approved','draft','deprecated']).optional(),
  lastReviewedAt: z.string().optional(),
  nextReviewDue: z.string().optional(),
  riskScore: z.number().optional(),
  priority: z.number().int().min(1).max(100).optional(),
  priorityTier: z.enum(PRIORITY_TIERS).optional(),
  requirement: z.enum(REQUIREMENTS).optional(),
  categories: z.array(z.string()).optional(),
  bump: z.enum(['patch','minor','major','none']).optional(),
  expectedRevision: z.number().int().min(0).optional()
}).strict();

// ── Body patch ───────────────────────────────────────────────────────────────
// Mirrors the Ajv INPUT_SCHEMA for index_patch. Operand pairing (append needs
// text, replace needs find, ...) is enforced by the handler rather than here so
// that the failure carries the handler's actionable hint instead of a bare
// union error.
const zIndexPatch = z.object({
  id: z.string().min(1),
  op: z.enum(['splice','append','prepend','replace','metadata']),
  text: z.string().optional(),
  bodyOffset: z.number().optional(),
  bodyLength: z.number().optional(),
  find: z.string().optional(),
  replaceWith: z.string().optional(),
  replaceAll: z.boolean().optional(),
  expectedSourceHash: z.string().optional(),
  expectedRevision: z.number().int().min(0).optional(),
  bump: z.enum(['patch','minor','major','none']).optional(),
  summary: z.string().optional(),
  dryRun: z.boolean().optional(),
  title: z.string().optional(),
  semanticSummary: z.string().optional(),
  categories: z.array(z.string()).optional(),
  primaryCategory: z.string().optional(),
  contentType: z.string().optional()
}).strict();

// ── Search ───────────────────────────────────────────────────────────────────
const zSearchFields = z.record(z.string(), z.unknown()).refine((fields) => Object.keys(fields).length > 0, {
  message: 'fields must contain at least one predicate',
});

const zSearch = z.object({
  keywords: z.union([
    z.array(z.string().min(1).max(100)).min(1).max(10),
    z.string().min(1).max(500)
  ], { error: 'keywords must be a string of 1 to 500 characters or 1 to 10 strings of 1 to 100 characters each' }).optional(),
  searchString: z.string().min(1).max(500).optional(),
  q: z.string().min(1).max(500).optional(),
  query: z.string().min(1).max(500).optional(),
  mode: z.enum(SEARCH_MODES).optional(),
  limit: z.number().int().min(1).max(100).default(50).optional(),
  includeCategories: z.boolean().default(false).optional(),
  caseSensitive: z.boolean().default(false).optional(),
  contentType: z.enum(CONTENT_TYPES).optional(),
  fields: zSearchFields.optional()
}).strict().superRefine((value, ctx) => {
  const hasSearchInput = value.keywords || value.searchString || value.fields || value.q || value.query;
  if (!hasSearchInput) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide keywords, searchString, q, query, or fields' });
  }
  if (value.keywords && value.searchString) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'keywords and searchString are mutually exclusive' });
  }
});

// ── Diagnostics ──────────────────────────────────────────────────────────────
const zDiagnostics = z.object({
  includeTrace: z.boolean().optional()
}).strict();

// ── Feedback ─────────────────────────────────────────────────────────────────
// The published context keys (#867 parity); other keys still pass through.
const zFeedbackContext = z.object({
  clientInfo: z.object({ name: z.string().optional(), version: z.string().optional() }).passthrough().optional(),
  serverVersion: z.string().optional(),
  environment: z.object({}).passthrough().optional(),
  sessionId: z.string().optional(),
  toolName: z.string().optional(),
  requestId: z.string().optional()
}).passthrough();

const zFeedbackSubmit = z.object({
  type: z.enum(FEEDBACK_TYPES),
  severity: z.enum(FEEDBACK_SEVERITIES),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(10000),
  context: zFeedbackContext.optional(),
  metadata: z.object({}).passthrough().optional(),
  tags: z.array(z.string()).max(10).optional()
}).strict();

const zFeedbackManage = z.object({
  action: z.enum(['submit', 'list', 'get', 'update', 'delete', 'stats']),
  id: z.string().min(1).optional(),
  type: z.enum(FEEDBACK_TYPES).optional(),
  severity: z.enum(FEEDBACK_SEVERITIES).optional(),
  status: z.enum(FEEDBACK_STATUSES).optional(),
  title: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(10000).optional(),
  context: zFeedbackContext.optional(),
  metadata: z.object({}).passthrough().optional(),
  tags: z.array(z.string()).max(10).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
  since: z.string().optional()
}).strict();

// ── Messaging dispatcher (#373) ──────────────────────────────────────────────
// Mirrors the 10 messaging_<action> tools 1:1. Field validation is intentionally
// permissive at the dispatcher boundary; the underlying handlers (already in
// handlers.messaging.ts) perform action-specific validation via their existing
// Zod schemas (SendMessageOptionsSchema, ReadMessagesOptionsSchema, etc.).
const zMessagingManage = z.object({
  action: z.enum(['send','read','list_channels','ack','stats','get','update','purge','reply','thread']),
  channel: z.string().optional(),
  sender: z.string().optional(),
  recipients: z.array(z.string()).optional(),
  body: z.string().optional(),
  ttlSeconds: z.number().optional(),
  persistent: z.boolean().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  priority: z.string().optional(),
  parentId: z.string().optional(),
  requiresAck: z.boolean().optional(),
  ackBySeconds: z.number().optional(),
  tags: z.array(z.string()).optional(),
  reader: z.string().optional(),
  unreadOnly: z.boolean().optional(),
  limit: z.number().optional(),
  markRead: z.boolean().optional(),
  unacked: z.boolean().optional(),
  messageIds: z.array(z.string()).optional(),
  messageId: z.string().optional(),
  all: z.boolean().optional(),
  replyAll: z.boolean().optional(),
}).strict();

// ── Usage ────────────────────────────────────────────────────────────────────
const zUsageTrack = z.object({
  id: z.string().min(1).optional(),
  instructionId: z.string().min(1).optional(),
  action: z.enum(USAGE_ACTIONS).optional(),
  signal: z.enum(USAGE_SIGNALS).optional(),
  comment: z.string().max(256).optional()
}).strict().superRefine((value, ctx) => {
  if (!value.id && !value.instructionId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide id (or instructionId)' });
  }
});

const zHotset = z.object({
  limit: z.number().int().min(1).max(100).optional()
}).strict();

const zUsageFlush = z.object({
  id: z.string().optional(),
  before: z.string().optional()
}).strict();

// ── Graph ────────────────────────────────────────────────────────────────────
const zGraphExport = z.object({
  includeEdgeTypes: z.array(z.enum(['primary','category','belongs','link'])).max(4).optional(),
  maxEdges: z.number().int().min(0).optional(),
  format: z.enum(['json','dot','mermaid']).optional(),
  enrich: z.boolean().optional(),
  includeCategoryNodes: z.boolean().optional(),
  includeUsage: z.boolean().optional()
}).strict();

// ── Prompt review ────────────────────────────────────────────────────────────
const zPromptReview = z.object({
  prompt: z.string().min(1)
}).strict();

// ── Promote from repo ────────────────────────────────────────────────────────
const zPromoteFromRepo = z.object({
  repoPath: z.string().min(1),
  scope: z.enum(['all', 'governance', 'specs', 'docs', 'instructions']).default('all').optional(),
  force: z.boolean().default(false).optional(),
  dryRun: z.boolean().default(false).optional(),
  repoId: z.string().optional()
}).strict();

// ── Bootstrap ────────────────────────────────────────────────────────────────
const zBootstrapRequest = z.object({
  rationale: z.string().optional()
}).strict();

const zBootstrapConfirm = z.object({
  token: z.string().min(1)
}).strict();

const zBootstrap = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }).strict(),
  z.object({
    action: z.literal('request'),
    rationale: z.string().optional(),
  }).strict(),
  z.object({
    action: z.literal('confirm'),
    token: z.string().min(1),
  }).strict(),
]);

// ── Integrity ────────────────────────────────────────────────────────────────
const zGatesEvaluate = zEmpty;
const zIntegrityVerify = zEmpty;
const zIntegrityManifest = zEmpty;

// ── Meta / Activation ────────────────────────────────────────────────────────
const zMetaCheckActivation = z.object({
  toolName: z.string().optional()
}).strict();

// ── Diagnostics stress tools ─────────────────────────────────────────────────
const zDiagnosticsBlock = z.object({
  ms: z.number().min(0).max(10000)
}).strict();

const zDiagnosticsMicrotaskFlood = z.object({
  count: z.number().min(0).max(200000).optional()
}).strict();

const zDiagnosticsMemoryPressure = z.object({
  mb: z.number().min(1).max(512).optional()
}).strict();

// ── Revision history mutations (Epic #668 S7); kept in step with the JSON schemas ──
const zRestoreRevision = z.object({
  id: z.string().min(1),
  revision: z.number().int().min(1),
  expectedRevision: z.number().int().min(0).optional(),
  expectedCurrentHash: z.string().optional(),
  reason: z.string().min(1).max(500),
  bump: z.enum(['patch', 'minor', 'major']).optional(),
}).strict();

const zPruneRevisions = z.object({
  id: z.string().optional(),
  dryRun: z.boolean(),
  before: z.string().optional(),
  keepLatest: z.number().int().min(1).optional(),
  purgeAll: z.boolean().optional(),
  confirm: z.boolean().optional(),
  backupHistory: z.boolean().optional(),
}).strict();

// ── Manifest ─────────────────────────────────────────────────────────────────
const zManifestStatus = zEmpty;
const zManifestRefresh = zEmpty;
const zManifestRepair = zEmpty;

// ═══════════════════════════════════════════════════════════════════════════════
// Complete tool -> Zod schema mapping for all registered tools
// ═══════════════════════════════════════════════════════════════════════════════
const zodMap: Record<string, z.ZodTypeAny> = {
  // Core tools
  'health_check': zEmpty,
  'index_dispatch': zDispatch,
  'index_search': zSearch,
  'prompt_review': zPromptReview,
  'help_overview': zEmpty,
  'bootstrap': zBootstrap,

  // Extended tools
  'graph_export': zGraphExport,
  'usage_track': zUsageTrack,
  'usage_hotset': zHotset,
  'index_remove': zRemove,
  'index_patch': zIndexPatch,
  'index_reload': zEmpty,
  'index_governanceHash': zEmpty,
  'index_governanceUpdate': zGovernanceUpdate,
  'gates_evaluate': zGatesEvaluate,
  'integrity_verify': zIntegrityVerify,
  'metrics_snapshot': zEmpty,
  'promote_from_repo': zPromoteFromRepo,
  'index_schema': zEmpty,

  // Admin tools
  'feedback_submit': zFeedbackSubmit,
  'feedback_manage': zFeedbackManage,
  'messaging_manage': zMessagingManage,
  'meta_tools': zEmpty,
  'meta_activation_guide': zEmpty,
  'meta_check_activation': zMetaCheckActivation,
  'feature_status': zEmpty,
  'index_health': zEmpty,
  'index_diagnostics': zDiagnostics,
  'index_repair': zRepair,
  'index_groom': zGroom,
  'index_enrich': zEmpty,
  'index_normalize': zNormalize,
  'usage_flush': zUsageFlush,
  'manifest_status': zManifestStatus,
  'manifest_refresh': zManifestRefresh,
  'manifest_repair': zManifestRepair,
  'bootstrap_request': zBootstrapRequest,
  'bootstrap_confirmFinalize': zBootstrapConfirm,
  'bootstrap_status': zEmpty,
  'index_inspect': zInspect,
  'index_debug': zEmpty,
  'integrity_manifest': zIntegrityManifest,
  'diagnostics_block': zDiagnosticsBlock,
  'diagnostics_microtaskFlood': zDiagnosticsMicrotaskFlood,
  'diagnostics_memoryPressure': zDiagnosticsMemoryPressure,
  'index_restoreRevision': zRestoreRevision,
  'index_pruneRevisions': zPruneRevisions,
};

function getZodSchemaForTool(toolName: string): z.ZodTypeAny | undefined {
  if (toolName === 'index_add') return buildZAdd();
  if (toolName === 'index_import') return buildZImport();
  return zodMap[toolName];
}

export function getZodEnhancedRegistry(): ToolRegistryEntry[] {
  const base = getToolRegistry({ tier: 'admin' });
  for(const e of base){
    const zSchema = getZodSchemaForTool(e.name);
    if(zSchema){
      e.zodSchema = zSchema;
    }
  }
  return base;
}

/** Get the Zod schema for a specific tool by name */
export function getZodSchema(toolName: string): z.ZodTypeAny | undefined {
  return getZodSchemaForTool(toolName);
}

/** Check if a tool has a Zod schema registered */
export function hasZodSchema(toolName: string): boolean {
  return toolName === 'index_add' || toolName === 'index_import' || toolName in zodMap;
}

export type ExtractParams<T extends string> = T extends keyof typeof zodMap ? z.infer<(typeof zodMap)[T]> : unknown;
