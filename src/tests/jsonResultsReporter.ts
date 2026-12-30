// Minimal Vitest custom reporter emitting a consolidated JSON summary for CI artifact upload.
// Produces: test-results/results.json (one file) with high-level pass/fail stats and failed test details.
import type { Reporter, Vitest, TestModule } from 'vitest/node' with { 'resolution-mode': 'import' };
import fs from 'fs';
import path from 'path';

export default class JsonResultsReporter implements Reporter {
  onInit(ctx: Vitest) {
    // Ensure target directory exists early (harmless if already present)
    try { fs.mkdirSync('test-results', { recursive: true }); } catch { /* ignore */ }
    ctx.logger.log('[jsonResultsReporter] initialized');
  }
  onTestRunEnd(files: readonly TestModule[]): void {
    try {
      const failedFiles = files.filter(file => file.state() === 'failed');
      const summary = {
        fileCount: files.length,
        failedFileCount: failedFiles.length,
        passedFileCount: files.filter(file => file.state() === 'passed').length,
        testFailures: failedFiles.flatMap(file => Array.from(file.children.allTests('failed'), test => {
          const result = test.result();
          const firstErr = result.state === 'failed' ? result.errors[0] : undefined;
          return {
            name: test.name,
            file: file.relativeModuleId,
            error: firstErr ? {
              message: firstErr.message,
              stack: typeof firstErr.stack === 'string' ? firstErr.stack.split('\n').slice(0,10).join('\n') : undefined
            } : undefined
          };
        }))
      };
      const outPath = path.join('test-results','results.json');
      fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[jsonResultsReporter] failed to write results:', (err as Error).message);
    }
  }
}
