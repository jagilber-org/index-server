/**
 * The wizard's runtime deploy runs `npm install` in the data folder. On Linux
 * onnxruntime-node's postinstall then fetches ~215 MiB of CUDA binaries unless
 * ONNXRUNTIME_NODE_INSTALL_CUDA=skip. The wizard sets it unless the user set it
 * or chose the CUDA device.
 */
import { describe, expect, it } from 'vitest';
import path from 'path';
import { pathToFileURL } from 'url';

const WIZARD = pathToFileURL(path.resolve(__dirname, '..', '..', '..', '..', 'scripts', 'build', 'setup-wizard.mjs')).href;

describe('setup wizard deploy install env', () => {
  it('skips the CUDA download by default, keeps a user value, and keeps CUDA when the cuda device is chosen', async () => {
    const { deployInstallEnv, deployInstallCommand } = await import(WIZARD) as {
      deployInstallEnv: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
      deployInstallCommand: (env: NodeJS.ProcessEnv, spec: string, platform: string) => string;
    };
    expect(deployInstallEnv({ PATH: 'x' })).toEqual({ PATH: 'x', ONNXRUNTIME_NODE_INSTALL_CUDA: 'skip' });
    expect(deployInstallEnv({ ONNXRUNTIME_NODE_INSTALL_CUDA: 'v12' }).ONNXRUNTIME_NODE_INSTALL_CUDA).toBe('v12');
    expect(deployInstallEnv({ INDEX_SERVER_SEMANTIC_DEVICE: 'cuda' }).ONNXRUNTIME_NODE_INSTALL_CUDA).toBeUndefined();
    expect(deployInstallCommand({}, 'pkg@1', 'linux')).toBe('ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install pkg@1');
    expect(deployInstallCommand({}, 'pkg@1', 'win32')).toBe('set ONNXRUNTIME_NODE_INSTALL_CUDA=skip&& npm install pkg@1');
    expect(deployInstallCommand({ INDEX_SERVER_SEMANTIC_DEVICE: 'cuda' }, 'pkg@1', 'linux')).toBe('npm install pkg@1');
  });
});
