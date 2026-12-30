import type { Reporter, TestModule } from 'vitest/node' with { 'resolution-mode': 'import' };
import fs from 'fs';
import path from 'path';

// Minimal custom reporter that writes a deterministic sentinel when the entire test run finishes.
// Provides both a unique marker and stable file names for polling automation.
export default class RunSentinelReporter implements Reporter {
  start = Date.now();
  onTestRunEnd(files: readonly TestModule[], errors: readonly unknown[]) {
    const end = Date.now();
    const durationMs = end - this.start;
    const root = process.cwd();
    // Derive aggregate test stats
    let testsTotal = 0;
    let testsFailed = 0;
    for (const file of files) {
      for (const test of file.children.allTests()) {
        testsTotal++;
        if (test.result().state === 'failed') testsFailed++;
      }
    }
    const summary = {
      started: this.start,
      ended: end,
      durationMs,
      node: process.version,
      filesTotal: files.length,
      filesFailed: files.filter(file => file.state() === 'failed').length,
      testsTotal,
      testsFailed,
      errors: errors.length,
    };
    const uniqueName = `.test-run-complete.${end}.marker`;
    try {
      // Purge stale markers from prior runs so the repo root doesn't accumulate them.
      try {
        for (const entry of fs.readdirSync(root)) {
          if (entry.startsWith('.test-run-complete.') && entry.endsWith('.marker')) {
            try { fs.unlinkSync(path.join(root, entry)); } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      fs.writeFileSync(path.join(root, uniqueName), JSON.stringify(summary,null,2));
      fs.writeFileSync(path.join(root, '.test-run-complete.latest'), uniqueName,'utf8');
      fs.writeFileSync(path.join(root, '.test-run-status.json'), JSON.stringify(summary,null,2));
      // eslint-disable-next-line no-console
      console.log(`[runSentinelReporter] wrote ${uniqueName} (duration=${durationMs}ms)`);
    } catch(err){
      // eslint-disable-next-line no-console
      console.error('[runSentinelReporter] failed to write sentinel:', (err as Error).message);
    }
  }
}
