import { defineConfig } from 'vitest/config';

/**
 * Unit-test-only config for fast developer feedback.
 *
 * Runs only pure unit tests (src/tests/unit/) in parallel with multiple workers.
 * Tests that spawn child processes are excluded — they belong in the integration suite.
 *
 * Usage:  npm run test:unit          (typically <30s)
 *         npm run test:unit:watch    (re-runs on save)
 */
export default defineConfig({
  test: {
    // Same machine-wide state isolation as the main config. Without it, running
    // the unit suite alone still writes to the operator's real messaging store
    // and catalog.
    setupFiles: ['src/tests/setupStateIsolation.ts', 'src/tests/setupEventLoopYield.ts'],
    // Same default as setupDistReady.ts in the main config: suites predate
    // first-write confirmation and expect an empty catalog to accept writes.
    // Since #867 the gate applies to every catalog-writing tool in-process, so
    // without this the unit lane and the main lane disagree. Gating specs set
    // INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM=0 themselves.
    env: { INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM: process.env.INDEX_SERVER_BOOTSTRAP_AUTOCONFIRM ?? '1' },
    include: ['src/tests/unit/**/*.spec.ts'],
    exclude: [
      // Unit tests that spawn server/child processes — run these in integration suite
      'src/tests/unit/bootstrapFlow.spec.ts',
      'src/tests/unit/mcpConfigIntegration.spec.ts',
      'src/tests/unit/multiInstanceFailover.spec.ts',
      'src/tests/unit/multiInstanceIntegration.spec.ts',
      // Groom tests rely on shared module state (import real indexContext + handlers) — flaky in threads pool
      'src/tests/unit/groomJunkCategories.spec.ts',
      'src/tests/unit/groomSignalFeedback.spec.ts',
      // Tests that spawn server via createTestClient — integration tests, not unit tests
      'src/tests/unit/defaultsFill.spec.ts',
      'src/tests/unit/governanceHashNegative.spec.ts',
      'src/tests/unit/handlerNegative.spec.ts',
      'src/tests/unit/importNegative.spec.ts',
      'src/tests/unit/npmPackReadiness.spec.ts',
      'src/tests/unit/publishDryRun.spec.ts',
      'src/tests/unit/publishPipeline.spec.ts',
      'src/tests/unit/publishScripts.spec.ts',
      'src/tests/unit/publishStdoutDrain.spec.ts',
      'src/tests/unit/sdkServerHandshake.p1.spec.ts',
      'src/tests/unit/serverIndex.p1.spec.ts',
      'src/tests/unit/persistenceBetweenInstances.spec.ts',
      'src/tests/unit/thinClient.spec.ts',
      'dist/**',
      'node_modules/**',
    ],
    // forks, not threads. Threads share one process: one process.env, one pid, so
    // setupStateIsolation gives every worker the SAME state root, messaging store
    // and catalog. release.yml gates a tag on this config, and on Linux it failed
    // three runs in a row on three different rows, each one reading state another
    // worker had just changed (a catalog that appeared, a message thread that lost
    // a reply). The main config has always used forks; with forks each worker is a
    // process with its own pid and so its own state root.
    pool: 'forks',
    testTimeout: 10000,
    hookTimeout: 15000,
    reporters: ['default', 'junit'],
    outputFile: { junit: 'test-results/junit.xml' },
  },
});
