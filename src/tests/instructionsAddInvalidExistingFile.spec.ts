import { describe, it, expect } from 'vitest';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { waitFor, getResponse, parseToolPayload } from './testUtils';
import { waitForDist } from './distReady';

// The invalid file must still be on disk, unmigrated, when index_add collides
// with it: any catalog load first runs the schema migration, which coerces
// classification "secret" to "internal" and rewrites the file as valid. Since
// 1.50.0 the server prepares (loads, and so migrates) the catalog at startup,
// before it answers a tool call, so a file present at startup is migrated
// before any add can collide with it. The file is therefore written once the
// catalog is prepared, which is also the case the error exists for: a file on
// disk that the loaded index does not hold. JSON is set explicitly because an
// empty folder is a new catalog, and a new catalog defaults to SQLite.
function startServer(dir: string, stateRoot: string) {
  return spawn('node', [path.join(__dirname, '../../dist/server/index-server.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, INDEX_SERVER_MUTATION: '1', INDEX_SERVER_DIR: dir, INDEX_SERVER_STATE_ROOT: stateRoot, INDEX_SERVER_STORAGE_BACKEND: 'json', INDEX_SERVER_DASHBOARD: '0' },
  });
}

function send(proc: ReturnType<typeof startServer>, msg: Record<string, unknown>) {
  proc.stdin?.write(JSON.stringify(msg) + '\n');
}

function findLine(lines: string[], id: number): string | undefined {
  return lines.find((line) => {
    try { return JSON.parse(line).id === id; } catch { return false; }
  });
}

describe('invalid existing instruction collision reporting', () => {
  it('surfaces the existing validation error instead of skipped_file_not_in_index', async () => {
    await waitForDist();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invalid-existing-instruction-'));
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'invalid-existing-state-'));
    const id = `invalid-existing-${Date.now()}`;
    const file = path.join(dir, `${id}.json`);
    const now = new Date().toISOString();

    const proc = startServer(dir, stateRoot);
    const out: string[] = [];
    proc.stdout.on('data', (d) => out.push(...d.toString().trim().split(/\n+/)));
    proc.stderr?.on('data', () => { /* drain to prevent stderr pipe backpressure stalling server */ });
    send(proc, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'invalid-existing-test', version: '0' }, capabilities: { tools: {} } } });
    await waitFor(() => !!findLine(out, 1), 8000);

    // Readiness: health_check reports catalog.reason 'catalog_preparing' until
    // the startup preparation is done, then 'ready'. Polled, not slept.
    let catalogReason: string | undefined;
    for (let probe = 100; probe < 200 && catalogReason !== 'ready'; probe++) {
      send(proc, { jsonrpc: '2.0', id: probe, method: 'tools/call', params: { name: 'health_check', arguments: {} } });
      const health = parseToolPayload<{ catalog?: { reason?: string } }>(JSON.stringify(await getResponse(out, probe, 8000)));
      catalogReason = health?.catalog?.reason;
      if (catalogReason !== 'ready') await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(catalogReason, 'the catalog never became ready').toBe('ready');

    fs.writeFileSync(file, JSON.stringify({
      id,
      title: 'Invalid on disk',
      body: 'body',
      priority: 50,
      audience: 'all',
      requirement: 'optional',
      categories: ['test'],
      contentType: 'instruction',
      sourceHash: 'a'.repeat(64),
      schemaVersion: '4',
      createdAt: now,
      updatedAt: now,
      version: '1.0.0',
      status: 'approved',
      owner: 'owner',
      priorityTier: 'P2',
      classification: 'secret',
      lastReviewedAt: now,
      nextReviewDue: now,
      changeLog: [{ version: '1.0.0', changedAt: now, summary: 'initial import' }],
      semanticSummary: 'summary',
    }, null, 2), 'utf8');
    // Precondition: the file is on disk, unmigrated, and the loaded catalog does not hold it.
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).classification).toBe('secret');

    send(proc, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'index_dispatch',
        arguments: {
          action: 'add',
          entry: {
            id,
            title: 'Attempt overwrite collision',
            body: 'new body',
            priority: 50,
            audience: 'all',
            requirement: 'optional',
            categories: ['test'],
          },
          overwrite: false,
          lax: true,
        },
      },
    });

    const env = await getResponse(out, 2, 8000);
    const payload = parseToolPayload<{ error?: string; visibilityWarning?: string; validationErrors?: string[] }>(JSON.stringify(env));
    expect(payload?.error).toBe('existing_instruction_invalid');
    expect(payload?.visibilityWarning).toBeUndefined();
    expect(payload?.validationErrors?.some((issue) => issue.includes('classification'))).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
    // The refused add left the file as it was.
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).classification).toBe('secret');
    proc.kill();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(stateRoot, { recursive: true, force: true });
  }, 30000);
});
