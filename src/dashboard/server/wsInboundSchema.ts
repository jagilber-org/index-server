/**
 * Runtime schema for messages a dashboard WebSocket client sends to the server
 * (#867 F013).
 *
 * Before this module the socket handler JSON-parsed every frame and passed the
 * result to `handleClientMessage` behind a TypeScript annotation only. The
 * message *type* was allowlisted by a `switch`, but nothing bounded the
 * payload: `subscribe.data.events` was echoed back whatever it was (a string,
 * or an array of any length), `ping.data` was echoed back at any size or
 * nesting depth, an unknown `type` was reflected into the error reply in full,
 * and the `ws` default frame ceiling of 100 MiB applied.
 *
 * The browser dashboard sends nothing on this socket today (admin.html only
 * listens), so these limits are set well above anything a legitimate script
 * would need and well below anything that costs the server real work.
 *
 * Everything here is pure and never throws: callers get `{ ok: false, error }`
 * and answer with the existing `error` reply.
 */
import { z } from 'zod';

/** Largest inbound frame accepted, in bytes. `ws` closes the socket with 1009 above it. */
export const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
/** Longest accepted `type` string. Longer ones are malformed, not merely unknown. */
export const WS_MAX_TYPE_LENGTH = 64;
/** Most entries accepted in `subscribe.data.events`. */
export const WS_MAX_SUBSCRIBE_EVENTS = 32;
/** Longest accepted event name in `subscribe.data.events`. */
export const WS_MAX_EVENT_NAME_LENGTH = 64;
/** Largest `ping.data`, measured as serialized JSON, that is echoed back in `pong`. */
export const WS_MAX_PING_DATA_BYTES = 1024;
/** Deepest object/array nesting accepted in `ping.data`. */
export const WS_MAX_PING_DATA_DEPTH = 8;

/** Message types a client may send. Anything else gets "Unknown message type". */
export const WS_CLIENT_MESSAGE_TYPES = ['ping', 'subscribe', 'get_metrics'] as const;
export type WsClientMessageType = typeof WS_CLIENT_MESSAGE_TYPES[number];

/** The reply text for a frame that is not a well-formed client message. */
export const WS_INVALID_MESSAGE = 'Invalid message format';

/**
 * Nesting depth of a JSON value, computed iteratively so a hostile value
 * cannot exhaust the stack here. Stops early once `limit` is exceeded.
 */
function exceedsDepth(value: unknown, limit: number): boolean {
  const stack: Array<{ v: unknown; d: number }> = [{ v: value, d: 0 }];
  while (stack.length > 0) {
    const { v, d } = stack.pop()!;
    if (v === null || typeof v !== 'object') continue;
    const depth = d + 1;
    if (depth > limit) return true;
    const children = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
    for (const child of children) stack.push({ v: child, d: depth });
  }
  return false;
}

const PingData = z.unknown().superRefine((value, ctx) => {
  if (value === undefined) return;
  if (exceedsDepth(value, WS_MAX_PING_DATA_DEPTH)) {
    ctx.addIssue({ code: 'custom', message: `ping data nests deeper than ${WS_MAX_PING_DATA_DEPTH}` });
    return;
  }
  // Depth is bounded above and the frame is bounded by maxPayload, so this
  // stringify cannot recurse deeply or allocate without limit.
  const serialized = JSON.stringify(value);
  if (serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > WS_MAX_PING_DATA_BYTES) {
    ctx.addIssue({ code: 'custom', message: `ping data exceeds ${WS_MAX_PING_DATA_BYTES} bytes` });
  }
});

const PingMessage = z.object({
  type: z.literal('ping'),
  data: PingData.optional(),
});

const SubscribeMessage = z.object({
  type: z.literal('subscribe'),
  data: z.object({
    events: z.array(z.string().min(1).max(WS_MAX_EVENT_NAME_LENGTH)).max(WS_MAX_SUBSCRIBE_EVENTS).optional(),
  }).nullish(),
});

const GetMetricsMessage = z.object({
  type: z.literal('get_metrics'),
  // Ignored by the handler; the frame ceiling bounds it.
  data: z.unknown().optional(),
});

export const WsClientMessageSchema = z.discriminatedUnion('type', [
  PingMessage,
  SubscribeMessage,
  GetMetricsMessage,
]);

export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

export type WsParseResult =
  | { ok: true; message: WsClientMessage }
  | { ok: false; error: string };

/**
 * Validate one already-JSON-parsed inbound frame.
 *
 * - not a plain object, or `type` not a string of 1..WS_MAX_TYPE_LENGTH chars
 *   -> WS_INVALID_MESSAGE
 * - a bounded string `type` outside the allowlist -> "Unknown message type: <type>"
 *   (the reply clients already received for unknown types)
 * - an allowlisted type whose payload fails its schema -> WS_INVALID_MESSAGE
 */
export function parseWsClientMessage(raw: unknown): WsParseResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: WS_INVALID_MESSAGE };
  }
  const type = (raw as { type?: unknown }).type;
  if (typeof type !== 'string' || type.length === 0 || type.length > WS_MAX_TYPE_LENGTH) {
    return { ok: false, error: WS_INVALID_MESSAGE };
  }
  if (!(WS_CLIENT_MESSAGE_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: `Unknown message type: ${type}` };
  }
  const parsed = WsClientMessageSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: WS_INVALID_MESSAGE };
  return { ok: true, message: parsed.data };
}
