/**
 * Startup step for the default storage backend (1.50.0). Runs once in main(),
 * before seeding and before any store opens: records this catalog's default
 * decision (storageBackendChoice.ts), reloads config if another process
 * recorded a different one first, and logs one line saying which backend and
 * why. A catalog on SQLite whose node:sqlite cannot be used gets an ERROR line
 * instead of a quiet switch to JSON.
 */
import { getRuntimeConfig, reloadRuntimeConfig } from '../config/runtimeConfig';
import { describeInstructionsDir } from '../config/pathResolution';
import { storageBackendInputs } from '../config/featureConfig';
import {
  persistStorageBackendChoice, describeStorageBackend, sqliteUnavailableReason, type PersistOutcome,
} from '../config/storageBackendChoice';
import fs from 'fs';
import { log } from '../services/logger';

export function applyStorageBackendChoiceAtStartup(): PersistOutcome {
  const cfg = getRuntimeConfig();
  const catalog = describeInstructionsDir();
  const firstStart = !fs.existsSync(cfg.storage.backendRecordFile);
  const outcome = persistStorageBackendChoice(storageBackendInputs(), { mutationEnabled: cfg.mutation?.enabled !== false });
  if (outcome.choice.backend !== cfg.storage.backend || outcome.choice.source !== cfg.storage.backendSource || outcome.choice.sqlitePath !== cfg.storage.sqlitePath) reloadRuntimeConfig();
  const unavailable = outcome.choice.backend === 'sqlite' ? sqliteUnavailableReason() : null;
  // The catalog-location note (N14) is a WARN only on a catalog's first start; INFO after that.
  const noteWarns = !!catalog.note && firstStart;
  const line = `${describeStorageBackend(outcome)} catalog=${catalog.dir} (${catalog.reason})${catalog.note ? ` ${noteWarns ? 'WARNING' : 'NOTE'}: ${catalog.note}` : ''}`;
  if (unavailable) {
    log('ERROR', `${line}, but ${unavailable}. Reads fall back to the JSON catalog files, which are not the source of truth and may be stale; writes are refused. To fix: run on a Node version in the supported range, or switch deliberately (docs/configuration.md, "Switching backends").`);
  } else {
    log(outcome.choice.warning || noteWarns ? 'WARN' : 'INFO', line);
  }
  return outcome;
}
