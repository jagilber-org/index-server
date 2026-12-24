import { defineConfig } from 'vitest/config';

/**
 * The storage-decision matrix (#867): every combination of setting, database
 * path, folder, own database, shared database and record (31,752 states in 8
 * shards), checked against rules A-H (storageBackendMatrix.harness.ts).
 *
 * Kept out of the default runs: the files are named *.matrix.ts, which the
 * main config (src/tests/**\/*.spec.ts), test:fast and the push lane's
 * coverage run never include. Run it with `npm run test:storage-matrix`; the
 * storage-matrix workflow runs it on demand and when the decision changes.
 * The named rows that pin each rule stay in the fast suite
 * (storageBackendRound2/3/4.spec.ts, storageBackendDefault.spec.ts).
 */
export default defineConfig({
  test: {
    // Same machine-wide state isolation as the main config: nothing reaches the operator's real state.
    setupFiles: ['src/tests/setupStateIsolation.ts'],
    include: ['src/tests/**/*.matrix.ts'],
    pool: 'forks',
    maxWorkers: 4,
    testTimeout: 1_800_000,
    hookTimeout: 60_000,
  },
});
