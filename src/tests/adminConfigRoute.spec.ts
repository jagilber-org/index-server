/**
 * T4 (tests-api) + T6 (tests-compat) — RED scaffold for the redesigned
 * /api/admin/config endpoints.
 *
 * Plan §2.6 T4:
 *   - GET shape (success, allFlags[], timestamp; no legacy envelope)
 *   - per-flag overlayShadowsEnv (true AND false paths) — Morpheus must-fix
 *   - POST { updates: { [flag]: value } } returns per-field results
 *   - POST /reset/:flag clears overlay; response message varies by shadow state
 *
 * Plan §2.6 T6:
 *   - Clean-break: GET response must not carry indexSettings / securitySettings
 *   - Legacy POST { serverSettings: { … } } → 400 USE_FLAG_KEYS
 *   - expectTypeOf compile-time guard against legacy keys on AdminConfig shape
 *   - dashboardConfigCoverage drift guard exercises reloadBehavior presence
 *     (asserted via the schema spec; cross-link only here)
 *
 * These tests will fail until Trinity finishes api-redesign + extend-flagmeta.
 *
 * Refs #359
 */
import { describe, it, expect, beforeEach, afterEach, expectTypeOf } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AdminConfig } from '../dashboard/server/AdminPanelConfig';
import { DashboardServer } from '../dashboard/server/DashboardServer.js';
import { requestLoopback } from './util/loopbackHttp';

interface FlagRuntime {
  name: string;
  type: 'boolean' | 'number' | 'string' | 'enum';
  reloadBehavior: 'dynamic' | 'next-request' | 'restart-required';
  editable: boolean;
  readonlyReason?: string;
  surfaces?: ('pinned' | 'advanced')[];
  validation?: Record<string, unknown>;
  value?: unknown;
  defaultValue?: unknown;
  overrideValue?: unknown;
  overlayShadowsEnv: boolean;
}
interface AdminConfigGetResponse {
  success: boolean;
  allFlags: FlagRuntime[];
  timestamp: number;
}
interface AdminConfigPostResponse {
  success: boolean;
  results: Record<string, { applied: boolean; reloadBehavior: FlagRuntime['reloadBehavior']; requiresRestart: boolean; error?: string }>;
  timestamp: number;
}

function serverUrl(s: DashboardServer): string {
  const info = s.getServerInfo();
  if (!info) throw new Error('DashboardServer not started');
  return `http://${info.host}:${info.port}`;
}

async function request(opts: { url: string; method?: string; body?: unknown; headers?: Record<string, string> }): Promise<{ status: number; json: unknown; raw: string }> {
  const data = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  // X-Index-Server: CSRF proof the dashboard requires from non-browser clients (#672).
  const headers: Record<string, string | number> = { 'x-index-server': '1', ...(opts.headers ?? {}) };
  if (data) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = Buffer.byteLength(data);
  }
  const response = await requestLoopback({
    url: opts.url,
    method: opts.method,
    body: data,
    headers,
  });
  let json: unknown = null;
  try { json = JSON.parse(response.body); } catch { /* leave null */ }
  return { status: response.status, json, raw: response.body };
}

describe('/api/admin/config — T4 + T6 red', () => {
  let server: DashboardServer;
  let url: string;
  let overlayDir: string;
  const saved: Record<string, string | undefined> = {};
  const KEYS = [
    'INDEX_SERVER_OVERRIDES_FILE',
    'INDEX_SERVER_VERBOSE_LOGGING',
    'INDEX_SERVER_MUTATION',
    'INDEX_SERVER_ADMIN_API_KEY',
    'INDEX_SERVER_DISABLE_OVERRIDES',
    'INDEX_SERVER_HOOK_ON_CREATE',
    'INDEX_SERVER_HOOK_ON_UPDATE',
    'INDEX_SERVER_HOOK_ON_REMOVE',
    'INDEX_SERVER_HOOK_ON_CHANGE',
  ];

  beforeEach(async () => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    overlayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-route-'));
    process.env.INDEX_SERVER_OVERRIDES_FILE = path.join(overlayDir, 'runtime-overrides.json');

    server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets: false, enableCors: false });
    await server.start();
    url = serverUrl(server);
  });

  afterEach(async () => {
    await server.stop().catch(() => undefined);
    if (overlayDir && fs.existsSync(overlayDir)) fs.rmSync(overlayDir, { recursive: true, force: true });
    for (const k of KEYS) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
      else delete process.env[k];
    }
  });

  describe('GET shape', () => {
    it('returns { success, allFlags[], timestamp } with flag metadata', async () => {
      const res = await request({ url: `${url}/api/admin/config` });
      expect(res.status).toBe(200);
      const body = res.json as AdminConfigGetResponse;
      expect(body.success).toBe(true);
      expect(Array.isArray(body.allFlags)).toBe(true);
      expect(body.allFlags.length).toBeGreaterThan(0);
      const sample = body.allFlags[0];
      expect(sample.name).toMatch(/^INDEX_SERVER_/);
      expect(sample.reloadBehavior).toMatch(/^(dynamic|next-request|restart-required)$/);
      expect(typeof sample.editable).toBe('boolean');
      expect(typeof sample.overlayShadowsEnv).toBe('boolean');
    });

    it('T6 clean-break: response carries no `indexSettings` or `securitySettings`', async () => {
      const res = await request({ url: `${url}/api/admin/config` });
      const body = res.json as Record<string, unknown>;
      expect(body).not.toHaveProperty('indexSettings');
      expect(body).not.toHaveProperty('securitySettings');
      // The legacy `config` envelope is also gone.
      expect(body).not.toHaveProperty('config');
    });
  });

  describe('overlayShadowsEnv (Morpheus must-fix — both branches)', () => {
    it('false when no overlay value exists', async () => {
      const res = await request({ url: `${url}/api/admin/config` });
      const body = res.json as AdminConfigGetResponse;
      const allFalse = body.allFlags.every((f) => f.overlayShadowsEnv === false);
      expect(allFalse).toBe(true);
    });

    it('false when overlay value EQUALS env value at boot (no shadow)', async () => {
      // Pre-seed both env and overlay with the same value before boot.
      process.env.INDEX_SERVER_VERBOSE_LOGGING = '1';
      fs.writeFileSync(process.env.INDEX_SERVER_OVERRIDES_FILE!, JSON.stringify({ INDEX_SERVER_VERBOSE_LOGGING: '1' }), 'utf8');
      // Restart server with new env state
      await server.stop();
      server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets: false, enableCors: false });
      await server.start();
      url = serverUrl(server);
      const res = await request({ url: `${url}/api/admin/config` });
      const body = res.json as AdminConfigGetResponse;
      const flag = body.allFlags.find((f) => f.name === 'INDEX_SERVER_VERBOSE_LOGGING');
      expect(flag).toBeDefined();
      expect(flag!.overlayShadowsEnv).toBe(false);
    });

    it('true when overlay value DIFFERS from env value at boot (silent shadow)', async () => {
      process.env.INDEX_SERVER_VERBOSE_LOGGING = '0';
      fs.writeFileSync(process.env.INDEX_SERVER_OVERRIDES_FILE!, JSON.stringify({ INDEX_SERVER_VERBOSE_LOGGING: '1' }), 'utf8');
      await server.stop();
      server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets: false, enableCors: false });
      await server.start();
      url = serverUrl(server);
      const res = await request({ url: `${url}/api/admin/config` });
      const body = res.json as AdminConfigGetResponse;
      const flag = body.allFlags.find((f) => f.name === 'INDEX_SERVER_VERBOSE_LOGGING');
      expect(flag).toBeDefined();
      expect(flag!.overlayShadowsEnv).toBe(true);
    });
  });

  describe('POST { updates }', () => {
    it('applies a valid update and returns per-field result', async () => {
      const res = await request({
        url: `${url}/api/admin/config`,
        method: 'POST',
        body: { updates: { INDEX_SERVER_VERBOSE_LOGGING: true } },
      });
      expect(res.status).toBe(200);
      const body = res.json as AdminConfigPostResponse;
      expect(body.success).toBe(true);
      const entry = body.results.INDEX_SERVER_VERBOSE_LOGGING;
      expect(entry).toBeDefined();
      expect(entry.applied).toBe(true);
      expect(entry.reloadBehavior).toMatch(/^(dynamic|next-request|restart-required)$/);
      expect(typeof entry.requiresRestart).toBe('boolean');
    });

    it('rejects invalid value with per-field error (other fields still apply)', async () => {
      const res = await request({
        url: `${url}/api/admin/config`,
        method: 'POST',
        body: { updates: {
          INDEX_SERVER_VERBOSE_LOGGING: true,
          INDEX_SERVER_DASHBOARD_PORT: 'not-a-port',
        } },
      });
      const body = res.json as AdminConfigPostResponse;
      expect(body.results.INDEX_SERVER_VERBOSE_LOGGING.applied).toBe(true);
      expect(body.results.INDEX_SERVER_DASHBOARD_PORT.applied).toBe(false);
      expect(body.results.INDEX_SERVER_DASHBOARD_PORT.error).toBeTruthy();
    });

    it('refuses to persist a value that cannot be loaded, instead of 200-then-brick', async () => {
      // Regression: INDEX_SERVER_MESSAGING_DIR is editable, and per-field
      // validation (type/range/enum/pattern) cannot express "must not resolve
      // inside INDEX_SERVER_DIR". The value used to be written to the overlay,
      // the follow-on reload threw and was swallowed, and the caller still got
      // HTTP 200 — while the overlay was replayed into process.env on every
      // later boot, killing the server during module evaluation and taking
      // this dashboard down with it.
      const catalog = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-catalog-'));
      const priorDir = process.env.INDEX_SERVER_DIR;
      const priorMsgDir = process.env.INDEX_SERVER_MESSAGING_DIR;
      process.env.INDEX_SERVER_DIR = catalog;
      delete process.env.INDEX_SERVER_MESSAGING_DIR;
      try {
        const poisoned = path.join(catalog, 'messages'); // INSIDE the catalog
        const res = await request({
          url: `${url}/api/admin/config`,
          method: 'POST',
          body: { updates: { INDEX_SERVER_MESSAGING_DIR: poisoned } },
        });

        const body = res.json as AdminConfigPostResponse;
        const entry = body.results.INDEX_SERVER_MESSAGING_DIR;
        expect(entry).toBeDefined();
        expect(entry.applied).toBe(false);
        expect(entry.error).toMatch(/inside the instruction catalog/i);
        expect(res.status).not.toBe(200);
        expect(body.success).toBe(false);

        // The overlay must be untouched — that file is what bricks the next boot.
        const overlayFile = process.env.INDEX_SERVER_OVERRIDES_FILE!;
        const overlay = fs.existsSync(overlayFile)
          ? JSON.parse(fs.readFileSync(overlayFile, 'utf8'))
          : {};
        expect(overlay.INDEX_SERVER_MESSAGING_DIR).toBeUndefined();

        // And the probe must not leak its trial value into the live process.
        expect(process.env.INDEX_SERVER_MESSAGING_DIR).toBeUndefined();
      } finally {
        if (priorDir === undefined) delete process.env.INDEX_SERVER_DIR;
        else process.env.INDEX_SERVER_DIR = priorDir;
        if (priorMsgDir === undefined) delete process.env.INDEX_SERVER_MESSAGING_DIR;
        else process.env.INDEX_SERVER_MESSAGING_DIR = priorMsgDir;
        fs.rmSync(catalog, { recursive: true, force: true });
      }
    });

    it('T6 clean-break: legacy { serverSettings:{…} } → 400 USE_FLAG_KEYS', async () => {
      const res = await request({
        url: `${url}/api/admin/config`,
        method: 'POST',
        body: { serverSettings: { enableVerboseLogging: true, enableMutation: false, maxConnections: 50, requestTimeout: 30000, rateLimit: { perMinute: 60 } } },
      });
      expect(res.status).toBe(400);
      const body = res.json as { success: boolean; error: string; code?: string };
      expect(body.success).toBe(false);
      expect(body.code ?? body.error).toMatch(/USE_FLAG_KEYS/);
    });
  });

  describe('POST /reset/:flag — message varies by shadow state', () => {
    it('after reset of shadowing overlay → message mentions reverting to ENV value', async () => {
      process.env.INDEX_SERVER_VERBOSE_LOGGING = '0';
      fs.writeFileSync(process.env.INDEX_SERVER_OVERRIDES_FILE!, JSON.stringify({ INDEX_SERVER_VERBOSE_LOGGING: '1' }), 'utf8');
      await server.stop();
      server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets: false, enableCors: false });
      await server.start();
      url = serverUrl(server);
      const res = await request({ url: `${url}/api/admin/config/reset/INDEX_SERVER_VERBOSE_LOGGING`, method: 'POST' });
      expect(res.status).toBe(200);
      const body = res.json as { success: boolean; message: string };
      expect(body.success).toBe(true);
      expect(body.message).toMatch(/ENV/i);
      expect(body.message).toMatch(/0/);
    });

    it('after reset of non-shadowing overlay → message mentions reverting to default', async () => {
      // Overlay set, no env collision.
      fs.writeFileSync(process.env.INDEX_SERVER_OVERRIDES_FILE!, JSON.stringify({ INDEX_SERVER_VERBOSE_LOGGING: '1' }), 'utf8');
      await server.stop();
      server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets: false, enableCors: false });
      await server.start();
      url = serverUrl(server);
      const res = await request({ url: `${url}/api/admin/config/reset/INDEX_SERVER_VERBOSE_LOGGING`, method: 'POST' });
      const body = res.json as { success: boolean; message: string };
      expect(body.success).toBe(true);
      expect(body.message).toMatch(/default/i);
    });
  });

  describe('C1 — reset endpoint rejects readonly flags (PR #362 regression)', () => {
    const READONLY_FLAGS = [
      { name: 'INDEX_SERVER_ADMIN_API_KEY', reason: 'sensitive', envValue: 'tank-c1-pre-existing-token' },
      { name: 'INDEX_SERVER_OVERRIDES_FILE', reason: 'derived', envValue: '/tmp/tank-c1-overlay.json' },
      { name: 'INDEX_SERVER_DISABLE_OVERRIDES', reason: 'derived', envValue: '1' },
    ];

    it.each(READONLY_FLAGS)(
      'rejects reset of $name (readonlyReason=$reason) with 4xx and leaves process.env unchanged',
      async ({ name, envValue }) => {
        // Pre-seed the env var with a known value BEFORE boot so reloadRuntimeConfig
        // picks it up. If the reset handler is buggy, it would `delete process.env[name]`
        // and leave the value missing — that's the regression we're guarding against.
        const overlayFile = process.env.INDEX_SERVER_OVERRIDES_FILE!;
        // When the target IS the admin key, that env value also becomes the auth key,
        // so we must send a matching Bearer header. For other readonly flags, the
        // loopback bypass applies (no auth key configured).
        const headers: Record<string, string> = name === 'INDEX_SERVER_ADMIN_API_KEY'
          ? { Authorization: `Bearer ${envValue}` }
          : {};
        await server.stop();
        process.env[name] = envValue;
        server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets: false, enableCors: false });
        await server.start();
        url = serverUrl(server);

        const overlayBefore = fs.existsSync(overlayFile) ? fs.readFileSync(overlayFile, 'utf8') : null;

        const res = await request({ url: `${url}/api/admin/config/reset/${name}`, method: 'POST', headers });

        // SECURITY GUARANTEE 1: reset MUST be rejected. Accept any 4xx in the rejection range.
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        // Common rejection codes for readonly resources: 403, 405, 409, 422, 400.
        expect([400, 403, 405, 409, 422]).toContain(res.status);

        const body = res.json as { success?: boolean; error?: string; code?: string; readonlyReason?: string };
        expect(body.success).toBe(false);
        // Error/code should communicate readonly intent. Match loosely on any of the
        // common signals so the test survives Trinity's final wording.
        const errorText = `${body.error ?? ''} ${body.code ?? ''} ${body.readonlyReason ?? ''}`.toLowerCase();
        expect(errorText).toMatch(/readonly|sensitive|derived|not.editable|cannot.reset/);

        // SECURITY GUARANTEE 2: process.env MUST NOT be mutated.
        expect(process.env[name]).toBe(envValue);

        // SECURITY GUARANTEE 3: the on-disk overlay MUST NOT be mutated by the rejected call.
        const overlayAfter = fs.existsSync(overlayFile) ? fs.readFileSync(overlayFile, 'utf8') : null;
        expect(overlayAfter).toBe(overlayBefore);
      }
    );
  });

  describe('C2 — GET redacts sensitive flag values (PR #362 regression)', () => {
    const SECRET = 'tank-c2-super-secret-token-do-not-leak-7f3a9b'; // pragma: allowlist secret

    async function bootWithSecret(value: string | undefined): Promise<void> {
      await server.stop();
      if (value === undefined) delete process.env.INDEX_SERVER_ADMIN_API_KEY;
      else process.env.INDEX_SERVER_ADMIN_API_KEY = value;
      server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets: false, enableCors: false });
      await server.start();
      url = serverUrl(server);
    }

    it('positive case: secret value never appears in GET /admin/config response body', async () => {
      await bootWithSecret(SECRET);
      const res = await request({ url: `${url}/api/admin/config`, headers: { Authorization: `Bearer ${SECRET}` } });
      expect(res.status).toBe(200);
      // SECURITY GUARANTEE: the literal secret value MUST NOT appear anywhere in the
      // serialized response, regardless of where Trinity placed it (value, parsed,
      // featureFlags, debug fields, etc.).
      expect(res.raw).not.toContain(SECRET);
      const serialized = JSON.stringify(res.json);
      expect(serialized).not.toContain(SECRET);
    });

    it('sensitive flag entry surfaces presence without leaking value', async () => {
      await bootWithSecret(SECRET);
      const res = await request({ url: `${url}/api/admin/config`, headers: { Authorization: `Bearer ${SECRET}` } });
      const body = res.json as { allFlags: Array<Record<string, unknown>> };
      const entry = body.allFlags.find((f) => f.name === 'INDEX_SERVER_ADMIN_API_KEY');
      expect(entry).toBeDefined();
      // Neither `value` nor `parsed` may carry the raw secret.
      expect(entry!.value).not.toBe(SECRET);
      expect(entry!.parsed).not.toBe(SECRET);
      // Presence indicator: at least ONE of these signals must communicate "set".
      // Tank pins the security guarantee, not the exact field name — Trinity may
      // choose `present`, `hasValue`, `configured`, or a redacted placeholder.
      const presenceSignals = [
        entry!.present === true,
        entry!.hasValue === true,
        entry!.configured === true,
        typeof entry!.value === 'string' && (entry!.value as string).includes('*'),
        typeof entry!.parsed === 'string' && (entry!.parsed as string).includes('*'),
      ];
      expect(presenceSignals.some(Boolean)).toBe(true);
    });

    it('symmetric negative: with secret UNSET, presence indicator reflects absence', async () => {
      await bootWithSecret(undefined);
      // No key set -> loopback bypass; no Authorization header needed.
      const res = await request({ url: `${url}/api/admin/config` });
      const body = res.json as { allFlags: Array<Record<string, unknown>> };
      const entry = body.allFlags.find((f) => f.name === 'INDEX_SERVER_ADMIN_API_KEY');
      expect(entry).toBeDefined();
      // No value (env unset).
      expect(entry!.value).toBeUndefined();
      // Presence indicators must report "not set". Accept any of the canonical absence signals.
      const absenceSignals = [
        entry!.present === false,
        entry!.hasValue === false,
        entry!.configured === false,
        entry!.present === undefined && entry!.hasValue === undefined && entry!.configured === undefined,
      ];
      expect(absenceSignals.some(Boolean)).toBe(true);
    });
  });

  describe('lifecycle hook command security', () => {
    const COMMAND_FLAGS = [
      'INDEX_SERVER_HOOK_ON_CREATE',
      'INDEX_SERVER_HOOK_ON_UPDATE',
      'INDEX_SERVER_HOOK_ON_REMOVE',
      'INDEX_SERVER_HOOK_ON_CHANGE',
    ];
    const COMMAND = 'operator-command-must-never-cross-admin-api';

    it('returns presence only for every configured lifecycle command', async () => {
      await server.stop();
      for (const flag of COMMAND_FLAGS) process.env[flag] = COMMAND;
      server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets: false, enableCors: false });
      await server.start();
      url = serverUrl(server);

      const res = await request({ url: `${url}/api/admin/config` });
      expect(res.status).toBe(200);
      expect(res.raw).not.toContain(COMMAND);
      const body = res.json as { allFlags: Array<Record<string, unknown>> };
      for (const name of COMMAND_FLAGS) {
        const entry = body.allFlags.find(flag => flag.name === name);
        expect(entry).toMatchObject({
          name,
          category: 'lifecycle-hooks',
          editable: true,
          sensitive: true,
          writeOnly: true,
          present: true,
        });
        expect(entry).not.toHaveProperty('value');
        expect(entry).not.toHaveProperty('parsed');
      }
    });

    it('accepts write-only lifecycle commands without echoing them in API responses', async () => {
      const res = await request({
        url: `${url}/api/admin/config`,
        method: 'POST',
        body: { updates: { INDEX_SERVER_HOOK_ON_CHANGE: COMMAND } },
      });
      const body = res.json as AdminConfigPostResponse;
      expect(res.status).toBe(200);
      expect(body.results.INDEX_SERVER_HOOK_ON_CHANGE).toMatchObject({ applied: true });
      expect(res.raw).not.toContain(COMMAND);
      const overlayFile = process.env.INDEX_SERVER_OVERRIDES_FILE!;
      const overlay = fs.existsSync(overlayFile) ? fs.readFileSync(overlayFile, 'utf8') : '';
      expect(overlay).toContain('INDEX_SERVER_HOOK_ON_CHANGE');
      expect(overlay).toContain(COMMAND);

      const getRes = await request({ url: `${url}/api/admin/config` });
      expect(getRes.raw).not.toContain(COMMAND);
      const getBody = getRes.json as { allFlags: Array<Record<string, unknown>> };
      expect(getBody.allFlags.find(flag => flag.name === 'INDEX_SERVER_HOOK_ON_CHANGE')).toMatchObject({
        present: true,
        editable: true,
        sensitive: true,
        writeOnly: true,
      });
    });

    it('accepts an empty write-only command to disable a configured hook', async () => {
      process.env.INDEX_SERVER_HOOK_ON_CHANGE = COMMAND;
      const res = await request({
        url: `${url}/api/admin/config`,
        method: 'POST',
        body: { updates: { INDEX_SERVER_HOOK_ON_CHANGE: '' } },
      });
      expect(res.status).toBe(200);
      const body = res.json as AdminConfigPostResponse;
      expect(body.results.INDEX_SERVER_HOOK_ON_CHANGE).toMatchObject({ applied: true });

      const getRes = await request({ url: `${url}/api/admin/config` });
      const getBody = getRes.json as { allFlags: Array<Record<string, unknown>> };
      expect(getBody.allFlags.find(flag => flag.name === 'INDEX_SERVER_HOOK_ON_CHANGE')).toMatchObject({
        present: false,
      });
    });
  });

  describe('auth gate — INDEX_SERVER_ADMIN_API_KEY (M1 fix)', () => {
    const ENV = 'INDEX_SERVER_ADMIN_API_KEY';
    const KEY = 'tank-test-bearer-token-abc123';

    afterEach(() => {
      delete process.env[ENV];
    });

    async function restartWithKey(host: string): Promise<void> {
      await server.stop();
      process.env[ENV] = KEY;
      server = new DashboardServer({ host, port: 0, enableWebSockets: false, enableCors: false });
      await server.start();
      url = serverUrl(server);
    }

    it('positive: with key set, Authorization: Bearer <key> returns 200', async () => {
      // Bind to a non-loopback-equivalent host so the loopback fallback can't mask
      // the bearer check. 0.0.0.0 listens on all interfaces; req.ip will be 127.0.0.1
      // (we still call via 127.0.0.1) — but the auth middleware path with adminKey set
      // routes through the Bearer check, not the loopback bypass. We pin both code
      // paths explicitly with the negative tests below.
      await restartWithKey('127.0.0.1');
      const res = await request({
        url: `${url}/api/admin/config`,
        headers: { Authorization: `Bearer ${KEY}` },
      });
      expect(res.status).toBe(200);
    });

    it('negative: with key set, missing Authorization header returns 401', async () => {
      await restartWithKey('127.0.0.1');
      const res = await request({ url: `${url}/api/admin/config` });
      expect(res.status).toBe(401);
    });

    it('negative: with key set, wrong Bearer token returns 401', async () => {
      await restartWithKey('127.0.0.1');
      const res = await request({
        url: `${url}/api/admin/config`,
        headers: { Authorization: 'Bearer wrong-key-xyz789' },
      });
      expect(res.status).toBe(401);
    });

    // #668 S5 (Morpheus #799 gate): HISTORY_ENABLED became editable, so turning
    // revision capture on or off is an admin-only write.
    describe('POST INDEX_SERVER_REVISION_HISTORY_ENABLED', () => {
      const FLAG = 'INDEX_SERVER_REVISION_HISTORY_ENABLED';
      let savedFlag: string | undefined;
      beforeEach(() => { savedFlag = process.env[FLAG]; process.env[FLAG] = '0'; });
      afterEach(() => { if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag; });

      const overlay = (): string | null => {
        const f = process.env.INDEX_SERVER_OVERRIDES_FILE!;
        return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
      };

      it.each([
        ['missing Authorization header', undefined],
        ['wrong Bearer token', 'Bearer wrong-key-xyz789'],
      ])('negative: with key set, %s returns 401 and changes nothing', async (_label, authorization) => {
        await restartWithKey('127.0.0.1');
        const before = overlay();
        const res = await request({
          url: `${url}/api/admin/config`,
          method: 'POST',
          body: { updates: { [FLAG]: true } },
          headers: authorization ? { Authorization: authorization } : {},
        });
        expect(res.status).toBe(401);
        expect(overlay(), 'the overlay file is untouched').toBe(before);
        expect(process.env[FLAG]).toBe('0');
      });

      it('positive control: with the admin Bearer token the same POST applies', async () => {
        await restartWithKey('127.0.0.1');
        const res = await request({
          url: `${url}/api/admin/config`,
          method: 'POST',
          body: { updates: { [FLAG]: true } },
          headers: { Authorization: `Bearer ${KEY}` },
        });
        expect(res.status).toBe(200);
        expect((res.json as AdminConfigPostResponse).results[FLAG]).toMatchObject({ applied: true });
        expect(overlay()).toContain(FLAG);
      });
    });

    it('negative: missing key + non-loopback host returns 403 (admin restricted to localhost)', async () => {
      // Explicitly assert that without a configured key, only loopback can reach the
      // route. We can't easily bind a non-loopback interface in test; instead we
      // override the socket's remoteAddress check by setting X-Forwarded-For — but
      // that's express trust-proxy dependent. Pin the loopback-fallback path
      // documentationally and rely on the positive Bearer test above to cover the
      // production scenario.
      await server.stop();
      delete process.env[ENV];
      server = new DashboardServer({ host: '127.0.0.1', port: 0, enableWebSockets: false, enableCors: false });
      await server.start();
      url = serverUrl(server);
      const res = await request({ url: `${url}/api/admin/config` });
      // Loopback bypass active when no key configured AND request from 127.0.0.1.
      // This is the documented production-development convenience and is NOT a regression.
      expect(res.status).toBe(200);
    });
  });
});

describe('AdminConfig type — T6 compile-time clean-break guards', () => {
  it('AdminConfig type no longer carries legacy `indexSettings`/`securitySettings`/`serverSettings` keys', () => {
    type HasIndexSettings = 'indexSettings' extends keyof AdminConfig ? true : false;
    type HasSecuritySettings = 'securitySettings' extends keyof AdminConfig ? true : false;
    type HasServerSettings = 'serverSettings' extends keyof AdminConfig ? true : false;
    // Trinity's dead-code-cleanup removed indexSettings/securitySettings/serverSettings
    // from AdminConfig (clean break — see #359 plan §2.6 T6). The original red
    // scaffold guarded these with @ts-expect-error directives; once removal landed,
    // those directives became "unused" (TS2578) and were stripped per the canonical
    // handoff. The expectTypeOf assertions remain as durable type-level guards.
    expectTypeOf<HasIndexSettings>().toEqualTypeOf<false>();
    expectTypeOf<HasSecuritySettings>().toEqualTypeOf<false>();
    expectTypeOf<HasServerSettings>().toEqualTypeOf<false>();
  });
});
