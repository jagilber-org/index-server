/**
 * Docker (1.50.0): the compose file must not force a backend, so an existing
 * volume with JSON entries stays on JSON and an empty one gets SQLite; and the
 * state root must be on the mounted volumes, or the backend record (and the
 * database claim) is lost with the container and the next start can decide
 * differently. Static checks of the shipped files; Docker itself is not run.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const compose = fs.readFileSync(path.join(process.cwd(), 'docker-compose.yml'), 'utf8');
const dockerfile = fs.readFileSync(path.join(process.cwd(), 'Dockerfile'), 'utf8');

describe('docker storage defaults', () => {
  it('compose leaves INDEX_SERVER_STORAGE_BACKEND unset by default in every service', () => {
    const lines = compose.split('\n').filter(l => /^\s*-\s*INDEX_SERVER_STORAGE_BACKEND=/.test(l));
    expect(lines.length).toBe(2);
    for (const l of lines) expect(l.trim()).toBe('- INDEX_SERVER_STORAGE_BACKEND=${INDEX_SERVER_STORAGE_BACKEND:-}');
  });

  it('compose and the image put the state root on the mounted /app tree', () => {
    expect(compose.split('\n').filter(l => /^\s*-\s*INDEX_SERVER_STATE_ROOT=\$\{INDEX_SERVER_CONTAINER_ROOT:-\/app\}\s*$/.test(l)).length).toBe(2);
    expect(dockerfile).toMatch(/INDEX_SERVER_STATE_ROOT=\$\{INDEX_SERVER_HOME\}/);
    expect(dockerfile).not.toMatch(/INDEX_SERVER_STORAGE_BACKEND=/);
  });
});
