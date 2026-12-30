/**
 * Dispatcher Action Enum Validation Tests
 *
 * Verifies Priority 1.1 dispatcher improvements:
 * - Action enum schema validation
 * - Enhanced error messages with capabilities hint
 * - capabilities action returns correct list
 * - validActions array in error responses
 *
 * Tests MCP protocol compliance per https://modelcontextprotocol.io/specification/2024-11-05/server/tools
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { StdioFramingParser, buildContentLengthFrame } from './util/stdioFraming.js';

const SERVER = path.resolve(__dirname, '../../dist/server/index-server.js');
const TIMEOUT = 10000;
const STARTUP_TIMEOUT = 30000;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/**
 * Extract tool result from MCP protocol response.
 * MCP wraps tool results in content array with type: text and JSON string.
 */
function extractToolResult(resp: JsonRpcResponse): unknown {
  if (resp.error) return undefined;
  const result = resp.result as { content?: Array<{ type: string; text?: string }> };
  if (!result?.content || !Array.isArray(result.content) || result.content.length === 0) {
    return result; // Fallback to raw result
  }
  const firstContent = result.content[0];
  if (firstContent.type === 'text' && firstContent.text) {
    try {
      return JSON.parse(firstContent.text);
    } catch {
      return firstContent.text; // Return as string if not JSON
    }
  }
  return result;
}

function createCleanEnv() {
  const env = { ...process.env };
  delete env.INDEX_SERVER_MUTATION;
  delete env.INDEX_SERVER_MUTATION;
  for (const k of Object.keys(env)) { if (k.startsWith('npm_package_')) delete env[k]; }
  env.FORCE_COLOR = '0';
  env.NODE_ENV = 'test';
  return env;
}

describe('Dispatcher Action Enum Validation', () => {
  let proc: ChildProcess;
  let parser: StdioFramingParser;

  function send(msg: JsonRpcRequest) {
    if (!proc.stdin) throw new Error('stdin not available');
    proc.stdin.write(buildContentLengthFrame(msg));
  }

  function waitForResponse(id: number | string, timeoutMs = 5000): Promise<JsonRpcResponse> {
    return parser.waitForId(Number(id), timeoutMs, 50).then(frame => JSON.parse(frame.raw) as JsonRpcResponse);
  }

  beforeEach(async () => {
    parser = new StdioFramingParser();

    const tmpDir = path.join(__dirname, '../../tmp/dispatcher-enum-test');
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    // Create minimal test instruction to enable index operations
    const testInstruction = {
      id: 'test-dispatcher-instruction',
      title: 'Test Instruction for Dispatcher Tests',
      body: 'Minimal instruction to enable index initialization',
      category: ['test'],
      audience: 'ai-agent',
      requirement: 'optional',
      validationCriteria: 'Test passes',
      riskScore: 0.1,
      schemaVersion: '2.0.0'
    };
    fs.writeFileSync(
      path.join(tmpDir, 'test-instruction.json'),
      JSON.stringify(testInstruction, null, 2)
    );

    const env = createCleanEnv();
    env.INDEX_SERVER_DIR = tmpDir;
    env.INDEX_SERVER_MUTATION = '1'; // Enable mutations for testing

    proc = spawn(process.execPath, [SERVER], { env });

    proc.stdout?.setEncoding('utf8');
    proc.stderr?.resume();

    proc.stdout?.on('data', (chunk: string) => parser.push(chunk));

    // Wait for initialization
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } });
    expect((await waitForResponse(1, STARTUP_TIMEOUT)).error).toBeUndefined();

    // Send initialized notification (no response expected)
    if (proc.stdin) {
      proc.stdin.write(buildContentLengthFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    }

    const deadline = Date.now() + STARTUP_TIMEOUT;
    for (let id = 100; Date.now() < deadline; id++) {
      send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'health_check', arguments: {} } });
      const response = await waitForResponse(id, Math.max(1, deadline - Date.now()));
      expect(response.error).toBeUndefined();
      const health = extractToolResult(response) as { catalog?: { reason?: string } } | undefined;
      expect(health).toBeDefined();
      if (health?.catalog?.reason !== 'catalog_preparing') return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Dispatcher test catalog was still preparing at the startup deadline');
  }, STARTUP_TIMEOUT * 2 + 1000);

  afterEach(async () => {
    if (proc && !proc.killed) {
      proc.kill();
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  });

  it('capabilities version matches package.json, not 0.0.0 zombie sentinel (#506)', async () => {
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'capabilities' }
    }});

    const resp = await waitForResponse(2);
    expect(resp.error).toBeUndefined();

    const result = extractToolResult(resp) as { version: string };
    const pkgVersion = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')).version;
    expect(result.version).toBe(pkgVersion);
    expect(result.version).not.toBe('0.0.0');
  }, TIMEOUT);

  it('capabilities supportedActions has no duplicates (#507)', async () => {
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'capabilities' }
    }});

    const resp = await waitForResponse(3);
    expect(resp.error).toBeUndefined();

    const result = extractToolResult(resp) as { supportedActions: string[] };
    const unique = [...new Set(result.supportedActions)];
    expect(result.supportedActions).toHaveLength(unique.length);
  }, TIMEOUT);

  it('capabilities supportedActions matches handler registry exactly', async () => {
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'capabilities' }
    }});

    const resp = await waitForResponse(4);
    expect(resp.error).toBeUndefined();

    const result = extractToolResult(resp) as { supportedActions: string[]; mutationEnabled: boolean };
    expect(result.mutationEnabled).toBe(true);

    const expectedActions = [
      // Query handlers (instructionActions keys)
      'list', 'listScoped', 'get', 'getEnhanced', 'search', 'diff', 'export', 'query', 'categories', 'dir',
      // Revision reads: dispatcher-local, like get (Epic #668 S6, design §9)
      'listRevisions', 'getRevision', 'diffRevisions', 'revisionStatus',
      // Mutation/governance handlers (methodMap keys)
      'add', 'import', 'patch', 'remove', 'reload', 'groom', 'repair', 'enrich',
      'governanceHash', 'governanceUpdate', 'health', 'inspect',
      'archive', 'restore', 'purgeArchive', 'listArchived', 'getArchived',
      // Revision mutations: admin-tier handlers behind methodMap (Epic #668 S7, design §9)
      'restoreRevision', 'pruneRevisions',
      // Special-cased dispatcher actions
      'capabilities', 'batch', 'manifestStatus', 'manifestRefresh', 'manifestRepair',
      // First-write confirmation through a core tool (#867)
      'bootstrapRequest', 'bootstrapConfirm'
    ].sort();
    expect([...result.supportedActions].sort()).toEqual(expectedActions);
  }, TIMEOUT);

  it('invalid action returns enhanced error with capabilities hint', async () => {
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'invalid_action_name' }
    }});

    const resp = await waitForResponse(3);

    expect(resp.result).toBeUndefined();
    expect(resp.error).toBeDefined();
    expect(resp.error?.code).toBe(-32601);

    // Verify enhanced error message mentions capabilities
    expect(resp.error?.message).toMatch(/capabilities/i);
    expect(resp.error?.message).toContain('invalid_action_name');

    // Verify error data includes helpful information
    expect(resp.error?.data).toBeDefined();
    const errorData = resp.error?.data as { hint?: string; validActions?: string[]; action?: string; reason?: string };

    expect(errorData.hint).toMatch(/capabilities/i);
    expect(errorData.validActions).toBeInstanceOf(Array);
    expect(errorData.validActions?.length).toBeGreaterThanOrEqual(21);
    expect(errorData.action).toBe('invalid_action_name');
    expect(errorData.reason).toBe('unknown_action');

    // Verify new schema/examples fields
    const schemaData = errorData as { schema?: { required?: string[]; properties?: { action?: { enum?: string[] } } }; examples?: Record<string, unknown> };
    expect(schemaData.schema).toBeDefined();
    expect(schemaData.schema?.required).toContain('action');
    expect(schemaData.schema?.properties?.action?.enum).toBeInstanceOf(Array);
    expect(schemaData.examples).toBeDefined();
    expect(schemaData.examples?.list).toEqual({ action: 'list' });
    expect(schemaData.examples?.search).toEqual({ action: 'search', q: 'keyword' });
  }, TIMEOUT);

  it('missing action parameter returns validation error', async () => {
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: {}
    }});

    const resp = await waitForResponse(4);

    expect(resp.result).toBeUndefined();
    expect(resp.error).toBeDefined();
    // MCP spec: -32602 for invalid params
    expect([-32602, -32600]).toContain(resp.error?.code);

    // Verify schema/hint/example in error data
    if (resp.error?.code === -32602) {
      const errorData = resp.error.data as { reason?: string; hint?: string; schema?: { required?: string[] }; example?: Record<string, unknown> };
      expect(errorData).toBeDefined();
      expect(errorData.reason).toBe('missing_action');
      expect(errorData.hint).toMatch(/action/i);
      expect(errorData.schema).toBeDefined();
      expect(errorData.schema?.required).toContain('action');
      expect(errorData.example).toBeDefined();
      expect(errorData.example?.action).toBe('search');
    }
  }, TIMEOUT);

  it('valid action with valid params succeeds', async () => {
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'list' }
    }});

    const resp = await waitForResponse(5);

    expect(resp.error).toBeUndefined();
    expect(resp.result).toBeDefined();
    const result = extractToolResult(resp) as { hash?: string; count?: number; items?: unknown[] };

    expect(result.hash).toBeDefined();
    expect(typeof result.count).toBe('number');
    expect(result.items).toBeInstanceOf(Array);
  }, TIMEOUT);

  it('health action returns status information', async () => {
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'health' }
    }});

    const resp = await waitForResponse(6);

    expect(resp.error).toBeUndefined();
    expect(resp.result).toBeDefined();
    const result = extractToolResult(resp) as { count?: number; hash?: string; governanceHash?: string };

    expect(typeof result.count).toBe('number');
    expect(result.hash).toBeDefined();
    expect(result.governanceHash).toBeDefined();
  }, TIMEOUT);

  it('categories action returns category list', async () => {
    send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'categories' }
    }});

    const resp = await waitForResponse(7);

    expect(resp.error).toBeUndefined();
    expect(resp.result).toBeDefined();
    const result = extractToolResult(resp) as { count?: number; categories?: Array<{ name: string; count: number }> };

    expect(typeof result.count).toBe('number');
    expect(result.categories).toBeInstanceOf(Array);
  }, TIMEOUT);

  it('dir action returns directory information', async () => {
    send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'dir' }
    }});

    const resp = await waitForResponse(8);

    expect(resp.error).toBeUndefined();
    expect(resp.result).toBeDefined();
    const result = extractToolResult(resp) as { dir?: string; filesCount?: number; files?: string[] };

    expect(result.dir).toBeDefined();
    expect(typeof result.filesCount).toBe('number');
    expect(result.files).toBeInstanceOf(Array);
  }, TIMEOUT);

  it('export action returns instruction data', async () => {
    send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'export', id: 'test-dispatcher-instruction' }
    }});

    const resp = await waitForResponse(9);

    expect(resp.error).toBeUndefined();
    expect(resp.result).toBeDefined();
    const result = extractToolResult(resp) as { hash?: string; count?: number; items?: unknown[] };

    expect(result.hash).toBeDefined();
    expect(typeof result.count).toBe('number');
    expect(result.items).toBeInstanceOf(Array);
  }, TIMEOUT);

  it('search action with query parameter works', async () => {
    send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: {
      name: 'index_dispatch',
      arguments: { action: 'search', q: 'test' }
    }});

    const resp = await waitForResponse(10);

    expect(resp.error).toBeUndefined();
    expect(resp.result).toBeDefined();
    const result = extractToolResult(resp) as { hash?: string; count?: number; items?: unknown[] };

    expect(result.hash).toBeDefined();
    expect(typeof result.count).toBe('number');
    expect(result.items).toBeInstanceOf(Array);
  }, TIMEOUT);
});

describe('Dispatcher Tool Schema Validation', () => {
  let proc: ChildProcess;
  let parser: StdioFramingParser;

  function send(msg: JsonRpcRequest) {
    if (!proc.stdin) throw new Error('stdin not available');
    proc.stdin.write(buildContentLengthFrame(msg));
  }

  function waitForResponse(id: number | string, timeoutMs = 5000): Promise<JsonRpcResponse> {
    return parser.waitForId(Number(id), timeoutMs, 50).then(frame => JSON.parse(frame.raw) as JsonRpcResponse);
  }

  beforeEach(async () => {
    parser = new StdioFramingParser();

    const tmpDir = path.join(__dirname, '../../tmp/dispatcher-schema-test');
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const env = createCleanEnv();
    env.INDEX_SERVER_DIR = tmpDir;

    proc = spawn(process.execPath, [SERVER], { env });

    proc.stdout?.setEncoding('utf8');
    proc.stderr?.resume();

    proc.stdout?.on('data', (chunk: string) => parser.push(chunk));

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } });
    expect((await waitForResponse(1, STARTUP_TIMEOUT)).error).toBeUndefined();

    // Send initialized notification (no response expected)
    if (proc.stdin) {
      proc.stdin.write(buildContentLengthFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    }

  }, STARTUP_TIMEOUT + 1000);

  afterEach(async () => {
    if (proc && !proc.killed) {
      proc.kill();
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  });

  it('tools/list includes dispatcher with action enum', async () => {
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

    const resp = await waitForResponse(2);

    expect(resp.error).toBeUndefined();
    expect(resp.result).toBeDefined();
    const result = extractToolResult(resp) as { tools: Array<{ name: string; description: string; inputSchema: unknown }> };

    const dispatcherTool = result.tools.find(t => t.name === 'index_dispatch');
    expect(dispatcherTool).toBeDefined();

    // Verify inputSchema has action property with enum
    const schema = dispatcherTool!.inputSchema as { properties?: { action?: { enum?: string[]; description?: string } } };
    expect(schema.properties).toBeDefined();
    expect(schema.properties?.action).toBeDefined();
    expect(schema.properties?.action?.enum).toBeInstanceOf(Array);
    expect(schema.properties?.action?.enum?.length).toBeGreaterThanOrEqual(21);

    // #687: param descriptions outside the curated set are no longer published;
    // the pointer to action="capabilities" lives on the tool description.
    expect(dispatcherTool!.description).toMatch(/action="capabilities"/);
  }, TIMEOUT);

  it('dispatcher tool description is comprehensive', async () => {
    send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });

    const resp = await waitForResponse(3);

    expect(resp.error).toBeUndefined();
    const result = extractToolResult(resp) as { tools: Array<{ name: string; description: string }> };

    const dispatcherTool = result.tools.find(t => t.name === 'index_dispatch');
    expect(dispatcherTool).toBeDefined();

    // Verify description includes usage examples
    const desc = dispatcherTool!.description;
    expect(desc).toMatch(/action/i);
    expect(desc).toMatch(/capabilities/i);
    expect(desc).toMatch(/list|get|search|add|query/);
  }, TIMEOUT);
});
