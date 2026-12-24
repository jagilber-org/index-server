/**
 * What every instruction write runs before it reaches the store (indexContext
 * writeEntry and updateArchivedEntry): the DI-4 normalize / migrate / validate
 * pipeline, and the per-write capture request (Epic #668 S5).
 */
import { InstructionEntry } from '../models/instruction';
import { ClassificationService } from './classificationService';
import { resolveOwner } from './ownershipService';
import { assertValidInstructionRecord } from './instructionRecordValidation';
import { validateForDisk } from './loaderSchemaValidator';
import { migrateInstructionRecord } from '../versioning/schemaVersion';
import { mintCapture } from './storage/captureMeta';
import type { MutationType } from './storage/revisionTypes';
import type { WriteOptions } from './storage/types';

/** Options for writeEntry: the store's WriteOptions, with the capture request minted per write. */
export interface EntryWriteOptions extends Omit<WriteOptions, 'capture'> {
  /** The design §5.3 path performing this write. Every src/ caller passes it (writePathGuard R1). */
  mutation?: MutationType;
  /** Optional caller summary stored on the captured revision (bounded). */
  summary?: string;
}

/**
 * The store options for one write: a fresh capture request per call, so a
 * batch never shares an opId (design §5.2).
 * @param opts - The caller's options.
 * @returns Store WriteOptions, with `capture` when a mutation type was given.
 */
export function storeWriteOptions(opts?: EntryWriteOptions): WriteOptions | undefined {
  if (!opts) return undefined;
  const { mutation, summary, ...rest } = opts;
  return mutation ? { ...rest, capture: mintCapture(mutation, summary) } : rest;
}

/**
 * The writer half of DI-4: normalize, migrate and validate a record exactly as
 * the loader does on read, so what is written reloads unchanged.
 * @param entry - The record to write.
 * @returns The normalized, migrated record.
 * @throws When the record fails the loader schema (isInstructionValidation).
 */
export function prepareForDisk(entry: InstructionEntry): InstructionEntry {
  const classifier = new ClassificationService();
  let record = classifier.normalize(entry);
  if(record.owner === 'unowned'){ const auto = resolveOwner(record.id); if(auto){ record.owner = auto; record.updatedAt = new Date().toISOString(); } }
  record = assertValidInstructionRecord(record);
  // Run the SAME migration the loader runs on read so the write path is
  // symmetric with the read path. This brings legacy in-memory records
  // (carrying old schemaVersion or missing v3+ defaults) up to current
  // schema BEFORE validateForDisk gates them against the loader schema.
  // Without this, callers passing legacy records would be silently rejected
  // by the loader-symmetric validator even though the loader itself would
  // have migrated them transparently.
  migrateInstructionRecord(record as unknown as Record<string, unknown>);
  // Validate against the SAME JSON schema the loader uses at reload time.
  // This prevents schema drift from silently dropping entries on reload.
  const diskCheck = validateForDisk(record);
  if (!diskCheck.valid) {
    const err = new Error(`Pre-write loader-schema validation failed for '${entry.id}': ${diskCheck.errors?.join('; ')}`);
    (err as unknown as Record<string, unknown>).validationErrors = diskCheck.errors;
    (err as unknown as Record<string, unknown>).isInstructionValidation = true;
    throw err;
  }
  return record;
}
