/**
 * resolveDevice: a CUDA backend that ONNX Runtime lists but does not bundle
 * (`{ name: 'cuda', bundled: false }`) is only usable when the CUDA provider
 * library is actually installed next to the binding.
 *
 * onnxruntime-node on Linux x64 lists cuda as `bundled: false` whether or not
 * `libonnxruntime_providers_cuda.so` exists in its bin folder, so trusting the
 * list makes INDEX_SERVER_SEMANTIC_DEVICE=cuda pick a provider that cannot
 * load. Ruled fix (Morpheus, surfaced gating #807): probe for the .so, fall
 * back to cpu when it is absent, and log exactly one WARN via log('WARN').
 *
 * The ORT backend list and the filesystem probe are both injected; no GPU,
 * no real onnxruntime-node, no real filesystem.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { OrtModule } from '../../services/embeddingService';

const MOCK_LOGGING = { level: 'warn', verbose: false, json: false, sync: false, diagnostics: false, protocol: false, sentinelRequested: false };

/** Filesystem/platform seam the fix adds as resolveDevice's third argument. */
interface CudaProviderProbe {
  platform: NodeJS.Platform;
  arch: string;
  fileExists: (p: string) => boolean;
}
type ResolveDeviceWithProbe = (requested: string, ortModule?: OrtModule, probe?: CudaProviderProbe) => Promise<string>;

const CUDA_SO = /onnxruntime-node[\\/]bin[\\/](.+[\\/])?libonnxruntime_providers_cuda\.so$/;

const ortWith = (...backends: Array<{ name: string; bundled: boolean }>): OrtModule => ({
  listSupportedBackends: () => backends,
});

describe('resolveDevice: cuda listed but not bundled', () => {
  let resolveDevice: ResolveDeviceWithProbe;
  let log: ReturnType<typeof vi.fn>;
  let logWarn: ReturnType<typeof vi.fn>;

  const warnRecords = () => log.mock.calls.filter(c => c[0] === 'WARN');

  beforeEach(async () => {
    vi.resetModules();
    log = vi.fn();
    logWarn = vi.fn();

    vi.doMock('../../config/runtimeConfig', () => ({
      getRuntimeConfig: () => ({ logging: MOCK_LOGGING }),
    }));
    vi.doMock('../../services/logger', () => ({
      log,
      logInfo: vi.fn(),
      logWarn,
      logDebug: vi.fn(),
      logError: vi.fn(),
    }));

    const mod = await import('../../services/embeddingService.js');
    resolveDevice = mod.resolveDevice as unknown as ResolveDeviceWithProbe;
  });

  it('falls back to cpu with one WARN when the CUDA provider .so is absent', async () => {
    const fileExists = vi.fn<(p: string) => boolean>(() => false);
    const result = await resolveDevice(
      'cuda',
      ortWith({ name: 'cpu', bundled: true }, { name: 'cuda', bundled: false }),
      { platform: 'linux', arch: 'x64', fileExists },
    );

    expect(result).toBe('cpu');
    expect(fileExists.mock.calls.some(([p]) => CUDA_SO.test(String(p)))).toBe(true);
    expect(warnRecords()).toHaveLength(1);
    const msg = String(warnRecords()[0][1]);
    expect(msg).toContain('libonnxruntime_providers_cuda.so');
    expect(msg).toMatch(/cpu/);
    // the ruling routes this WARN through log('WARN'), never logWarn
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('keeps cuda when the CUDA provider .so is present', async () => {
    const fileExists = vi.fn<(p: string) => boolean>((p) => CUDA_SO.test(p));
    const result = await resolveDevice(
      'cuda',
      ortWith({ name: 'cpu', bundled: true }, { name: 'cuda', bundled: false }),
      { platform: 'linux', arch: 'x64', fileExists },
    );

    expect(result).toBe('cuda');
    // cuda is only trusted after the probe found the library
    expect(fileExists.mock.calls.some(([p]) => CUDA_SO.test(String(p)))).toBe(true);
    expect(warnRecords()).toHaveLength(0);
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('keeps cuda without probing when ORT bundles it', async () => {
    const fileExists = vi.fn<(p: string) => boolean>(() => false);
    const result = await resolveDevice(
      'cuda',
      ortWith({ name: 'cpu', bundled: true }, { name: 'cuda', bundled: true }),
      { platform: 'linux', arch: 'x64', fileExists },
    );

    expect(result).toBe('cuda');
    expect(fileExists).not.toHaveBeenCalled();
    expect(warnRecords()).toHaveLength(0);
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('returns cpu for a cpu request without probing or warning', async () => {
    const fileExists = vi.fn<(p: string) => boolean>(() => false);
    const listSupportedBackends = vi.fn(() => [{ name: 'cpu', bundled: true }, { name: 'cuda', bundled: false }]);
    const result = await resolveDevice('cpu', { listSupportedBackends }, { platform: 'linux', arch: 'x64', fileExists });

    expect(result).toBe('cpu');
    expect(listSupportedBackends).not.toHaveBeenCalled();
    expect(fileExists).not.toHaveBeenCalled();
    expect(warnRecords()).toHaveLength(0);
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('probes next to the native binding for the probe platform and arch', async () => {
    // linux/arm64 matches no CI host, so a probe built from process.platform/arch cannot pass
    const AT_BINDING = /onnxruntime-node[\\/]bin[\\/]napi-v3[\\/]linux[\\/]arm64[\\/]libonnxruntime_providers_cuda\.so$/;
    const fileExists = vi.fn<(p: string) => boolean>((p) => AT_BINDING.test(p));
    const result = await resolveDevice(
      'cuda',
      ortWith({ name: 'cpu', bundled: true }, { name: 'cuda', bundled: false }),
      { platform: 'linux', arch: 'arm64', fileExists },
    );

    expect(result).toBe('cuda');
    expect(warnRecords()).toHaveLength(0);
  });

  // Pending Morpheus confirmation: the conservative reading of the ruling is
  // cpu even when dml is also listed (the pre-fix fallback order went to dml).
  it('falls back to cpu, not dml, when the .so is absent and dml is listed', async () => {
    const fileExists = vi.fn<(p: string) => boolean>(() => false);
    const result = await resolveDevice(
      'cuda',
      ortWith({ name: 'cpu', bundled: true }, { name: 'dml', bundled: true }, { name: 'cuda', bundled: false }),
      { platform: 'linux', arch: 'x64', fileExists },
    );

    expect(result).toBe('cpu');
    expect(warnRecords()).toHaveLength(1);
    expect(logWarn).not.toHaveBeenCalled();
  });

  // Pending Morpheus confirmation: win32 probes the same Linux library name,
  // so an unbundled cuda there fails closed to cpu even if a .dll is present.
  it('probes the .so on win32 and falls back to cpu', async () => {
    const fileExists = vi.fn<(p: string) => boolean>((p) => /\.dll$/i.test(p));
    const result = await resolveDevice(
      'cuda',
      ortWith({ name: 'cpu', bundled: true }, { name: 'cuda', bundled: false }),
      { platform: 'win32', arch: 'x64', fileExists },
    );

    expect(result).toBe('cpu');
    expect(fileExists.mock.calls.some(([p]) => CUDA_SO.test(String(p)))).toBe(true);
    expect(warnRecords()).toHaveLength(1);
    expect(logWarn).not.toHaveBeenCalled();
  });
});
