/**
 * Request-origin guard for the dashboard HTTP + WebSocket surface (#672).
 *
 * The dashboard listens on loopback and, with no INDEX_SERVER_ADMIN_API_KEY
 * (the default), `dashboardAdminAuth` trusts any loopback socket. A browser is
 * a loopback socket too: any web page the operator visits can make requests to
 * 127.0.0.1. Two browser-borne attacks follow, and socket address cannot tell
 * either apart from the real dashboard UI:
 *
 *   - CSRF. A "simple" cross-origin request (`Content-Type: text/plain`, no
 *     custom headers) is sent without a CORS preflight, so it executes even
 *     though the page cannot read the response.
 *   - DNS rebinding. The attacker's hostname is re-pointed at 127.0.0.1, so
 *     the page is same-origin with itself and can read AND write every route.
 *     The only trace is the `Host` header, which carries the attacker's name.
 *
 * This guard runs ahead of every dashboard route and the WebSocket upgrade:
 *
 *   1. Host check, ALL methods: the Host hostname must be a loopback name, an
 *      IP literal (rebinding needs a DNS name, so a literal cannot be rebound),
 *      the configured bind host, or an operator-listed name in
 *      INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS.
 *   2. Origin check, state-changing methods (anything but GET/HEAD/OPTIONS):
 *      - `Origin` present  -> must be same-origin with the request's Host.
 *        `Origin: null` (sandboxed frame, data: URL) is refused.
 *      - else `Referer`    -> must be same-origin with the request's Host.
 *      - else              -> must carry `X-Index-Server` or `Authorization`.
 *        Neither can be set cross-origin without a CORS preflight, and the
 *        dashboard never grants one to a foreign origin, so a browser cannot
 *        forge this branch. Non-browser clients (scripts, curl, tests) that
 *        send no Origin simply add the header.
 *
 * It sits in front of authentication, not instead of it: a request that passes
 * here still meets `dashboardAdminAuth` / the admin key where those apply.
 */
import net from 'net';
import type { IncomingHttpHeaders } from 'http';
import type { NextFunction, Request, Response } from 'express';
import { getRuntimeConfig } from '../../../config/runtimeConfig.js';
import { logInfo } from '../../../services/logger.js';

/** Header a non-browser client sends to prove it is not a cross-site form. */
export const CSRF_HEADER = 'x-index-server';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOOPBACK_NAMES = new Set(['localhost']);
const WILDCARD_BIND = new Set(['', '0.0.0.0', '::', '[::]']);

export type OriginGuardReason =
  | 'missing-host'
  | 'host-not-allowed'
  | 'origin-null'
  | 'origin-malformed'
  | 'cross-origin'
  | 'referer-cross-origin'
  | 'missing-csrf-header';

export type OriginGuardResult = { ok: true } | { ok: false; reason: OriginGuardReason; message: string };

export interface OriginGuardInput {
  method: string;
  headers: IncomingHttpHeaders;
}

export interface OriginGuardOptions {
  /** Bind host of this listener; added to the allowed set unless it is a wildcard. */
  bindHost?: string;
}

/** Split a Host header value into a lower-cased hostname (IPv6 brackets stripped). */
export function hostnameOf(hostHeader: string): string | null {
  const value = hostHeader.trim().toLowerCase();
  if (!value) return null;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end <= 1) return null;
    const rest = value.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    return value.slice(1, end);
  }
  const parts = value.split(':');
  if (parts.length > 2) return null; // bare IPv6 is not a valid Host header
  if (parts.length === 2 && !/^\d{1,5}$/.test(parts[1])) return null;
  return parts[0] || null;
}

function normalizeBindHost(bindHost: string | undefined): string | null {
  if (bindHost === undefined) return null;
  const trimmed = bindHost.trim().toLowerCase();
  if (WILDCARD_BIND.has(trimmed)) return null;
  return trimmed.replace(/^\[|\]$/g, '');
}

/** Is this Host header one the dashboard is legitimately addressed by? */
export function isAllowedHost(hostHeader: string | undefined, options: OriginGuardOptions = {}): boolean {
  if (!hostHeader) return false;
  const hostname = hostnameOf(hostHeader);
  if (!hostname) return false;
  if (LOOPBACK_NAMES.has(hostname)) return true;
  if (net.isIP(hostname) !== 0) return true;
  const bind = normalizeBindHost(options.bindHost ?? getRuntimeConfig().dashboard.http.host);
  if (bind && bind === hostname) return true;
  return getRuntimeConfig().dashboard.http.allowedHosts.includes(hostname);
}

/**
 * Same-origin test: the URL's host (hostname + non-default port) must equal
 * the request's Host. Parsing both through URL normalises case, IPv6 brackets
 * and default ports, so `http://127.0.0.1` matches `Host: 127.0.0.1:80`.
 */
function sameOrigin(candidate: string, hostHeader: string): boolean | 'malformed' {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return 'malformed';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  let self: URL;
  try {
    self = new URL(`${parsed.protocol}//${hostHeader}`);
  } catch {
    return false;
  }
  return parsed.host === self.host;
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name];
  if (Array.isArray(v)) return v[0];
  return v;
}

export function evaluateRequestOrigin(input: OriginGuardInput, options: OriginGuardOptions = {}): OriginGuardResult {
  const host = headerValue(input.headers, 'host');
  if (!host) {
    return { ok: false, reason: 'missing-host', message: 'Request has no Host header' };
  }
  if (!isAllowedHost(host, options)) {
    return {
      ok: false,
      reason: 'host-not-allowed',
      message: 'Host header is not an allowed dashboard host (possible DNS rebinding). Address the dashboard by 127.0.0.1/localhost, or list the hostname in INDEX_SERVER_DASHBOARD_ALLOWED_HOSTS.',
    };
  }

  if (SAFE_METHODS.has(input.method.toUpperCase())) return { ok: true };

  const origin = headerValue(input.headers, 'origin');
  if (origin !== undefined) {
    if (origin.trim().toLowerCase() === 'null') {
      return { ok: false, reason: 'origin-null', message: 'Opaque (null) Origin is not allowed on state-changing requests' };
    }
    const same = sameOrigin(origin, host);
    if (same === 'malformed') return { ok: false, reason: 'origin-malformed', message: 'Malformed Origin header' };
    if (!same) return { ok: false, reason: 'cross-origin', message: 'Cross-origin state-changing request refused' };
    return { ok: true };
  }

  const referer = headerValue(input.headers, 'referer');
  if (referer !== undefined && referer !== '') {
    if (sameOrigin(referer, host) !== true) {
      return { ok: false, reason: 'referer-cross-origin', message: 'Cross-origin Referer on state-changing request refused' };
    }
    return { ok: true };
  }

  if (headerValue(input.headers, CSRF_HEADER) || headerValue(input.headers, 'authorization')) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: 'missing-csrf-header',
    message: `State-changing request without Origin must send the ${CSRF_HEADER} header (or Authorization)`,
  };
}

/**
 * WebSocket upgrade form. Browsers do not apply CORS to WebSockets, so any page
 * can open one (cross-site WebSocket hijacking): a browser-sent Origin must be
 * same-origin. Non-browser clients send no Origin and only meet the Host check.
 */
export function evaluateWebSocketOrigin(headers: IncomingHttpHeaders, options: OriginGuardOptions = {}): OriginGuardResult {
  const hostVerdict = evaluateRequestOrigin({ method: 'GET', headers }, options);
  if (!hostVerdict.ok) return hostVerdict;
  const origin = headerValue(headers, 'origin');
  if (origin === undefined) return { ok: true };
  if (origin.trim().toLowerCase() === 'null') {
    return { ok: false, reason: 'origin-null', message: 'Opaque (null) Origin is not allowed' };
  }
  const same = sameOrigin(origin, headerValue(headers, 'host') as string);
  if (same === true) return { ok: true };
  if (same === 'malformed') return { ok: false, reason: 'origin-malformed', message: 'Malformed Origin header' };
  return { ok: false, reason: 'cross-origin', message: 'Cross-origin WebSocket refused' };
}

/** Express middleware form. Mount it before every route and body parser. */
export function createRequestOriginGuard(options: OriginGuardOptions = {}) {
  return function requestOriginGuard(req: Request, res: Response, next: NextFunction): void {
    const verdict = evaluateRequestOrigin({ method: req.method, headers: req.headers }, options);
    if (verdict.ok) {
      next();
      return;
    }
    // Runs ahead of the request logger, so record refusals here; otherwise a
    // misconfigured client's 403 leaves no trace in the server log.
    logInfo('[dashboard] request refused by origin guard', {
      reason: verdict.reason,
      method: req.method,
      path: req.path,
      host: req.headers.host ?? null,
      origin: req.headers.origin ?? null,
    });
    res.status(403).json({ error: verdict.message, reason: verdict.reason });
  };
}
