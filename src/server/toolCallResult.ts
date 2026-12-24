/**
 * MCP `tools/call` result shape, shared by stdio (sdkServer.ts) and HTTP
 * `tools/call` (dashboard/server/HttpTransport.ts) so both report failures the
 * same way (#867).
 *
 * A handler that could not do what was asked says so in its payload with a
 * top-level `error` (for example `mutation_blocked`, `invalid_instruction`,
 * `write_failed`, `no_review_criteria`) or `success: false`. MCP reports
 * tool-execution failures in the result with `isError: true`, so the model sees
 * them and can correct itself; before this, every such payload went out as an
 * ordinary success. The payload itself is unchanged. `notFound` is not an
 * error: a lookup that finds nothing has done its job.
 */
export interface ToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: true;
}

/** True when a handler payload reports that the tool did not do what was asked. */
export function isFailurePayload(result: unknown): boolean {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const r = result as { error?: unknown; success?: unknown };
  return (typeof r.error === 'string' && r.error.length > 0) || (r.error !== null && typeof r.error === 'object') || r.success === false;
}

/** Wrap a handler payload as an MCP tools/call result, with isError when it reports a failure. */
export function toToolCallResult(result: unknown): ToolCallResult {
  const out: ToolCallResult = { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  if (isFailurePayload(result)) out.isError = true;
  return out;
}

/**
 * The message of a thrown value. Handlers throw JSON-RPC shaped plain objects
 * (`{ code, message, data }`), for which `String(e)` is "[object Object]".
 */
export function thrownMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string') return (e as { message: string }).message;
  return String(e);
}
