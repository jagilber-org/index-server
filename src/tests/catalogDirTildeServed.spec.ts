/**
 * End-to-end finding: INDEX_SERVER_DIR=~/x recorded the backend for <home>/x,
 * but the catalog actually served (indexContext.getInstructionsDir) was
 * <cwd>/~/x, which it also created. The served directory and the config must
 * be the same path. Child process on the built code, with a temp home.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const ic = path.join(process.cwd(), 'dist', 'services', 'indexContext.js').replace(/\\/g, '/');
const rc = path.join(process.cwd(), 'dist', 'config', 'runtimeConfig.js').replace(/\\/g, '/');

describe('INDEX_SERVER_DIR with a leading ~', () => {
  it('serves <home>/x, the same directory the config resolves, and creates nothing under <cwd>/~', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-served-'));
    try {
      const home = path.join(tmp, 'home'), project = path.join(tmp, 'project');
      fs.mkdirSync(home); fs.mkdirSync(project);
      const r = spawnSync(process.execPath, ['-e', `const d=require(${JSON.stringify(ic)}).getInstructionsDir();const c=require(${JSON.stringify(rc)}).getRuntimeConfig().index.baseDir;process.stdout.write(JSON.stringify({d,c}))`], {
        cwd: project, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, INDEX_SERVER_DIR: '~/cat', USERPROFILE: home, HOME: home, INDEX_SERVER_STATE_ROOT: path.join(tmp, 'state') },
      });
      expect(r.status, r.stderr).toBe(0);
      const { d, c } = JSON.parse(r.stdout) as { d: string; c: string };
      expect(d).toBe(path.join(home, 'cat'));
      expect(c).toBe(d);
      expect(fs.existsSync(path.join(project, '~'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 90_000);
});
