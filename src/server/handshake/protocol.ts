/**
 * Pure protocol-version negotiation utilities for the MCP handshake.
 * No I/O, no module-level mutable state.
 */
import { getRuntimeConfig } from '../../config/runtimeConfig';

/**
 * Supported protocol versions, ordered most-preferred-first.
 *
 * Must equal the installed MCP SDK's `SUPPORTED_PROTOCOL_VERSIONS`
 * (`protocolVersionNegotiation.spec.ts` pins this): the initialize handler
 * overrides the SDK's own negotiation with this list. It used to stop at
 * 2025-06-18 and skip 2025-03-26, so clients asking for 2025-03-26 or
 * 2025-11-25 were answered with a version they had not asked for.
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
];

/**
 * Negotiate a protocol version with graceful fallback.
 * Returns the requested version when supported, otherwise the most preferred
 * supported version.
 */
export function negotiateProtocolVersion(requested?: string): string {
  if (!requested) return SUPPORTED_PROTOCOL_VERSIONS[0];
  if (SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return requested;
  return SUPPORTED_PROTOCOL_VERSIONS[0];
}

/**
 * By default ALL non-primary ready fallbacks (watchdogs, safety timeouts,
 * stdin sniff synthetic initialize, unconditional init fallbacks, etc.) are
 * disabled. Enable via INDEX_SERVER_INIT_FEATURES=handshakeFallbacks to
 * re-enable the safety nets.
 */
export function isHandshakeFallbacksEnabled(): boolean {
  return getRuntimeConfig().initFeatures.has('handshakeFallbacks');
}
