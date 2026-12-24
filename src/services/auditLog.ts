import fs from 'fs';
import path from 'path';
import { AsyncLocalStorage } from 'async_hooks';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { logWarn } from './logger';
import { MUTATION } from './toolRegistry';
import { notifyLifecycleHooks } from './lifecycleHooks';
import { recordActivityFromAudit } from './activityLog';
import { rotateLogIfOversized, rotatedLogPath, RotationThrottle } from './logRotation';
import { DEFAULT_LOG_ROTATION } from '../config/serverConfig';

// Append-only JSONL audit log for all server operations.
// Each line: { ts, kind, action, ids?, meta? }
// kind: 'mutation' | 'read' | 'http' | 'feedback' — classifies the entry type.
// Path and enablement are driven by runtime configuration (instructions.auditLog).

// AsyncLocalStorage carries the correlation ID from registry wrapper into handler scope.
// This lets logAudit() calls inside handlers automatically include correlationId
// without changing handler signatures or passing context explicitly.
const auditContext = new AsyncLocalStorage<{ correlationId: string }>();

/** Run a function with a correlation ID accessible to all logAudit() calls within. */
export function runWithCorrelation<T>(correlationId: string, fn: () => T): T {
  return auditContext.run({ correlationId }, fn);
}

/** Get the current correlation ID from the async context (if any). */
export function getCurrentCorrelationId(): string | undefined {
  return auditContext.getStore()?.correlationId;
}

let cachedKey: string | undefined;
let cachedPath: string | null | undefined;

interface AuditLogState {
  writeFailures: number;
  readFailures: number;
  parseErrors: number;
  lastWriteError?: string;
  lastReadError?: string;
  writeWarningActive: boolean;
}

const auditLogState: AuditLogState = {
  writeFailures: 0,
  readFailures: 0,
  parseErrors: 0,
  writeWarningActive: false,
};

function formatAuditError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function markAuditWriteFailure(file: string, error: unknown): void {
  auditLogState.writeFailures += 1;
  auditLogState.lastWriteError = formatAuditError(error);
  if (!auditLogState.writeWarningActive) {
    auditLogState.writeWarningActive = true;
    logWarn('[audit] Failed to persist audit log; entries may be dropped until persistence recovers', {
      file,
      error: auditLogState.lastWriteError,
      writeFailures: auditLogState.writeFailures,
    });
  }
}

function markAuditWriteSuccess(): void {
  auditLogState.lastWriteError = undefined;
  auditLogState.writeWarningActive = false;
}

function markAuditReadFailure(error: unknown): void {
  auditLogState.readFailures += 1;
  auditLogState.lastReadError = formatAuditError(error);
}

function resolveLogPath() {
  const { auditLog } = getRuntimeConfig().instructions;
  const key = auditLog.enabled && auditLog.file ? `on:${auditLog.file}` : 'off';
  if (cachedKey === key && cachedPath !== undefined) {
    return cachedPath;
  }

  cachedKey = key;
  if (!auditLog.enabled || !auditLog.file) {
    cachedPath = null;
    return cachedPath;
  }

  const file = auditLog.file;
  try {
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(file, '');
    cachedPath = file;
  } catch (error) {
    cachedPath = undefined;
    markAuditWriteFailure(file, error);
    return null;
  }

  return cachedPath;
}

const auditRotationThrottle = new RotationThrottle();

/** Reset the cached audit log path, forcing re-resolution on next write. */
export function resetAuditLogCache(): void {
  cachedKey = undefined;
  cachedPath = undefined;
  auditLogState.writeFailures = 0;
  auditLogState.readFailures = 0;
  auditLogState.parseErrors = 0;
  auditLogState.lastWriteError = undefined;
  auditLogState.lastReadError = undefined;
  auditLogState.writeWarningActive = false;
}

export type AuditKind = 'mutation' | 'read' | 'http' | 'feedback';

export interface AuditEntry {
  ts: string; // ISO timestamp
  kind: AuditKind; // entry classification
  action: string; // tool/operation name
  ids?: string[]; // impacted instruction ids (if any)
  meta?: Record<string, unknown>; // lightweight result summary (counts, flags, clientIp, etc.)
}

export interface AuditReadResult {
  entries: AuditEntry[];
  parseErrors: number;
}

export interface AuditLogHealth {
  enabled: boolean;
  file: string | null;
  writeFailures: number;
  readFailures: number;
  parseErrors: number;
  degraded: boolean;
  lastWriteError?: string;
  lastReadError?: string;
}

export function getAuditLogHealth(): AuditLogHealth {
  const { auditLog } = getRuntimeConfig().instructions;
  return {
    enabled: Boolean(auditLog.enabled && auditLog.file),
    file: auditLog.file ?? null,
    writeFailures: auditLogState.writeFailures,
    readFailures: auditLogState.readFailures,
    parseErrors: auditLogState.parseErrors,
    degraded: auditLogState.writeFailures > 0 || auditLogState.readFailures > 0 || auditLogState.parseErrors > 0,
    lastWriteError: auditLogState.lastWriteError,
    lastReadError: auditLogState.lastReadError,
  };
}

/**
 * Append an entry to the audit log file. Silent no-op when logging is disabled.
 * @param action - Tool or operation name being recorded
 * @param ids - Instruction IDs affected by this operation (if any)
 * @param meta - Lightweight result summary (counts, flags, etc.)
 * @param kind - Entry classification; defaults to `'mutation'`
 */
export function logAudit(action: string, ids?: string[] | string, meta?: Record<string, unknown>, kind?: AuditKind) {
  const entryKind: AuditKind = kind ?? 'mutation';
  const idArr = ids ? (Array.isArray(ids) ? ids : [ids]) : undefined;

  // Lifecycle hooks (#447): fire for committed instruction-CRUD mutations,
  // independent of whether the audit *file* is enabled. Never throws — a hook
  // failure must not corrupt index state or the mutation result.
  if (entryKind === 'mutation') {
    try { void notifyLifecycleHooks(action, idArr, meta, getCurrentCorrelationId()); }
    catch { /* lifecycle hooks must never break the mutation */ }

    // Activity telemetry (#525 follow-up): record semantic catalog changes to
    // the persistent activity store. Independent of whether the audit *file*
    // is enabled, and — like lifecycle hooks — never allowed to throw.
    try { recordActivityFromAudit(action, idArr, meta, getCurrentCorrelationId()); }
    catch { /* activity telemetry must never break the mutation */ }
  }

  const file = resolveLogPath();
  if (!file) return; // silent no-op when logging is disabled

  const entry: AuditEntry = { ts: new Date().toISOString(), kind: entryKind, action };
  if (idArr) entry.ids = idArr;

  // Auto-inject correlationId from async context if not already present in meta
  const ctxCorr = getCurrentCorrelationId();
  if (ctxCorr || meta) {
    const m = meta ? { ...meta } : {};
    if (ctxCorr && !m.correlationId) m.correlationId = ctxCorr;
    entry.meta = m;
  }

  try {
    const line = JSON.stringify(entry) + '\n';
    // #689: rotate under the same policy as the server log. appendFileSync
    // reopens the path on every call, so no handle needs refreshing.
    const policy = getRuntimeConfig().logging.rotation ?? DEFAULT_LOG_ROTATION;
    if (auditRotationThrottle.due(Buffer.byteLength(line), policy.maxBytes)) rotateLogIfOversized(file, policy);
    fs.appendFileSync(file, line, 'utf8'); // lgtm[js/http-to-file-access] — audit log path from config
    markAuditWriteSuccess();
  } catch (error) {
    cachedPath = undefined;
    markAuditWriteFailure(file, error);
  }
}

/**
 * Log a tool invocation to the audit trail. Called from the registry wrapper
 * so ALL tool calls (reads + mutations) are captured automatically.
 */
export function logToolAudit(toolName: string, success: boolean, durationMs: number, correlationId?: string, errorType?: string): void {
  const kind: AuditKind = MUTATION.has(toolName) ? 'mutation' : 'read';
  const meta: Record<string, unknown> = { success, durationMs: Math.round(durationMs * 100) / 100 };
  if (correlationId) meta.correlationId = correlationId;
  if (!success && errorType) meta.errorType = errorType;
  logAudit(toolName, undefined, meta, kind);
}

/**
 * Log an HTTP request to the audit trail. Called from dashboard middleware
 * so all API requests are captured with client IP and user-agent.
 */
export function logHttpAudit(method: string, route: string, statusCode: number, durationMs: number, clientIp?: string, userAgent?: string): void {
  const meta: Record<string, unknown> = { statusCode, durationMs: Math.round(durationMs * 100) / 100 };
  if (clientIp) meta.clientIp = clientIp;
  if (userAgent) meta.userAgent = userAgent;
  logAudit(`${method} ${route}`, undefined, meta, 'http');
}

/**
 * Read the most recent audit log entries from disk.
 * @param limit - Maximum number of lines to return from the tail of the file (default 1000)
 * @returns Parsed audit entries plus parse-error count, or an empty result if logging is disabled or the file is missing
 */
export function readAuditEntries(limit = 1000): AuditReadResult {
  const file = resolveLogPath();
  if (!file) return { entries: [], parseErrors: 0 };

  try {
    // #689: after a rotation the active file may hold fewer than `limit`
    // lines; fill from the rotated files, newest first, oldest lines first.
    const policy = getRuntimeConfig().logging.rotation ?? DEFAULT_LOG_ROTATION;
    const sources = [file, ...Array.from({ length: policy.maxFiles }, (_, i) => rotatedLogPath(file, i + 1))];
    let lines: string[] = [];
    for (const src of sources) {
      if (lines.length >= limit) break;
      if (!fs.existsSync(src)) {
        if (src === file) continue;
        break;
      }
      lines = fs.readFileSync(src, 'utf8').split(/\r?\n/).filter(l => l.trim()).concat(lines);
    }
    const recent = lines.slice(-limit);
    const parsed: AuditEntry[] = [];
    let parseErrors = 0;

    for (const line of recent) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        parseErrors += 1;
      }
    }

    auditLogState.parseErrors += parseErrors;
    auditLogState.lastReadError = undefined;
    return { entries: parsed, parseErrors };
  } catch (error) {
    markAuditReadFailure(error);
    return { entries: [], parseErrors: 0 };
  }
}
