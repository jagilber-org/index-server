// JSON Schemas for tool response contracts. These are used in tests to lock interfaces.
// Increment version in docs/tools.md when changing any stable schema.
//
// SOURCE OF TRUTH: instruction record/input schemas are derived from
// schemas/instruction.schema.json via src/schemas/instructionSchema.ts.
// This module re-exports them under their historic names so existing
// consumers keep working without restating the schema. Do NOT inline a
// copy here again — every duplicate causes the kind of drift that
// broke import round-trips.
import { RECORD_SCHEMA } from './instructionSchema';
export {
  RECORD_SCHEMA,
  INPUT_SCHEMA,
  splitEntry,
  RECORD_PROPERTY_KEYS,
  INPUT_KEYS,
  SERVER_MANAGED_KEYS,
  REQUIRED_RECORD_KEYS,
  REQUIRED_INPUT_KEYS,
  validateRecord,
  validateInput,
  buildToolImportEntrySchema,
  buildToolInputEntrySchema,
  INSTRUCTION_INPUT_SCHEMA_REF,
  INSTRUCTION_RECORD_SCHEMA_REF,
} from './instructionSchema';

export const instructionEntry = RECORD_SCHEMA;

// (listLike schema removed after dispatcher consolidation of read-only instruction methods)

/** A closed object of numeric counters (Epic #668 S10 metrics_snapshot `revisions`). */
const counts = (...keys: string[]) => ({ type: 'object', additionalProperties: false, required: keys, properties: Object.fromEntries(keys.map(k => [k, { type: 'number' }])) });

/**
 * Ids a server-driven transform skipped on a CAS conflict (RevisionConflict in
 * handlers/revisionPrecondition.ts, design §5.2). Declared on every closed
 * transform schema that can return it (#746).
 */
const revisionConflicts = { type: 'array', items: { oneOf: [
  { type: 'object', additionalProperties: false, required: ['id','error','expectedRevision','actualRevision'], properties: {
    id: { type: 'string' },
    error: { const: 'precondition_failed' },
    expectedRevision: { type: 'number' },
    actualRevision: { type: ['number','null'] }
  } },
  { type: 'object', additionalProperties: false, required: ['id','error','revision','newestKept','message','hint'], properties: {
    id: { type: 'string' },
    error: { const: 'revision_conflict' },
    revision: { type: 'number' },
    newestKept: { type: 'number' },
    message: { type: 'string' },
    hint: { type: 'string' }
  } }
] } };
const idErrors = { type: 'array', items: { type: 'object', required: ['id','error'], additionalProperties: false, properties: { id: { type: 'string' }, error: { type: 'string' } } } };

/**
 * The invalid_params refusal for caller ids (#812): refuseInvalidIds and the
 * single-id checks in handlers/instructions.shared.ts. A branch of every closed
 * schema whose tool can return it, so a correct refusal keeps the contract.
 * Positions only, never the ids.
 */
const invalidIdsRefusal = { type: 'object', additionalProperties: false, required: ['error','reason','action'], properties: {
  error: { const: 'invalid_params' },
  reason: { type: 'string' },
  action: { type: 'string' },
  invalidIndexes: { type: 'array', items: { type: 'integer', minimum: 0 } }
} };

/**
 * index_remove (handlers/instructions.remove.ts): one closed branch per shape
 * it returns, since mode and dryRun change the fields, not just their values.
 * `delete` is the reported mode of a call that omits `mode` (Morpheus R5 on #820).
 */
const stringList = { type: 'array', items: { type: 'string' } };
const historyRetained = { type: 'object', additionalProperties: { type: 'object', required: ['revisions','eraseWith'], additionalProperties: false, properties: {
  revisions: { type: 'integer', minimum: 0 },
  eraseWith: { type: 'string' }
} } };
const revisionCounts = { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } };
const removeRunFields = {
  removed: { type: 'number' },
  removedIds: stringList,
  missing: stringList,
  errorCount: { type: 'number' },
  // A revision_conflict keeps its code (S11 R2).
  errors: { type: 'array', items: { type: 'object', required: ['id','error'], additionalProperties: false, properties: { id: { type: 'string' }, error: { type: 'string' }, code: { type: 'string' } } } },
  strictVerified: { type: 'boolean' },
  strictFailed: stringList,
  backupDir: { type: 'string' }
};
const removeRunRequired = ['removed','removedIds','missing','errorCount','errors','strictFailed','mode'];
const removeDryRunFields = { dryRun: { const: true }, wouldRemove: { type: 'number' }, wouldRemoveIds: stringList, wouldMiss: stringList, removed: { const: 0 } };
const removeDryRunRequired = ['dryRun','mode','wouldRemove','wouldRemoveIds','wouldMiss','removed'];
const removeOutput = { anyOf: [
  // Nothing was attempted: no ids, the bulk-delete limit, or a failed pre-delete backup. `errors` holds the reason as text.
  { type: 'object', additionalProperties: false, required: ['removed','removedIds','missing','errorCount','errors'], properties: {
    removed: { const: 0 },
    removedIds: stringList,
    missing: stringList,
    errorCount: { type: 'number' },
    errors: stringList,
    bulkBlocked: { const: true },
    maxBulkDelete: { type: 'number' },
    requestedCount: { type: 'number' },
    backupFailed: { const: true },
    mode: { enum: ['delete','purge'] },
    defaultBehaviorChangeWarning: { type: 'string' }
  } },
  // mode omitted: the record is deleted and its history kept.
  { type: 'object', additionalProperties: false, required: [...removeRunRequired, 'defaultBehaviorChangeWarning'], properties: {
    ...removeRunFields, mode: { const: 'delete' }, historyRetained, defaultBehaviorChangeWarning: { type: 'string' }
  } },
  // mode:'purge' (or purge:true): the record and its history are erased.
  { type: 'object', additionalProperties: false, required: [...removeRunRequired, 'historyErased', 'verified'], properties: {
    ...removeRunFields, mode: { const: 'purge' }, historyErased: revisionCounts, verified: { type: 'boolean' }
  } },
  { type: 'object', additionalProperties: false, required: ['mode','archived','archivedIds','missing','archiveErrors'], properties: {
    mode: { const: 'archive' }, archived: { type: 'number' }, archivedIds: stringList, missing: stringList, archiveErrors: idErrors, historyRetained
  } },
  { type: 'object', additionalProperties: false, required: [...removeDryRunRequired, 'defaultBehaviorChangeWarning'], properties: {
    ...removeDryRunFields, mode: { const: 'delete' }, defaultBehaviorChangeWarning: { type: 'string' }
  } },
  { type: 'object', additionalProperties: false, required: [...removeDryRunRequired, 'historyWouldErase'], properties: {
    ...removeDryRunFields, mode: { const: 'purge' }, historyWouldErase: revisionCounts
  } },
  { type: 'object', additionalProperties: false, required: ['dryRun','mode','wouldArchive','wouldArchiveIds','wouldMiss','archived'], properties: {
    dryRun: { const: true }, mode: { const: 'archive' }, wouldArchive: { type: 'number' }, wouldArchiveIds: stringList, wouldMiss: stringList, archived: { const: 0 }
  } },
  invalidIdsRefusal
] };

/**
 * integrity_verify's `revisions` section (Epic #668 S9, storage/revisionIntegrity.ts):
 * the history report, or a refusal when the store cannot be read. A finding
 * carries the fields of its kind only (see IntegrityFinding).
 */
const integrityFinding = { type: 'object', additionalProperties: false, required: ['kind'], properties: {
  kind: { enum: ['undeclared_gap','snapshot_hash_mismatch','chain_break','unreadable_revision','orphan','high_water_behind','duplicate_op_id','current_inconsistent','invalid_gap'] },
  id: { type: 'string' },
  // null on the wire when a tampered SQLite revision column is not a number: unreadable_revision reports NaN (S12 tamper rows).
  revision: { type: ['number','null'] },
  from: { type: 'number' },
  to: { type: 'number' },
  highWater: { type: 'number' },
  newest: { type: 'number' },
  opId: { type: 'string' },
  ids: stringList,
  holders: { type: 'array', items: { type: 'object', required: ['id','revision'], additionalProperties: false, properties: { id: { type: 'string' }, revision: { type: 'number' } } } }
} };
const revisionIntegritySection = { anyOf: [
  { type: 'object', additionalProperties: false, required: ['digest','findings','declaredGaps'], properties: {
    digest: { type: 'string' },
    findings: { type: 'array', items: integrityFinding },
    declaredGaps: { type: 'array', items: { type: 'object', required: ['id','from','to'], additionalProperties: false, properties: { id: { type: 'string' }, from: { type: 'number' }, to: { type: 'number' } } } }
  } },
  { type: 'object', additionalProperties: false, required: ['error','reason'], properties: {
    error: { enum: ['catalog_store_unavailable','revision_integrity_failed'] },
    reason: { type: 'string' }
  } }
] };

/** #867 R4-1: on every catalog read while the catalog is served from its read-only fallback. */
const catalogWarningSchema = {
  type: 'object', additionalProperties: false, required: ['code', 'message', 'resultsMayBeIncomplete'],
  description: "Present while this catalog's database cannot be used and reads come from the JSON folder: the results may be incomplete. message is the health_check text: what is wrong and what to do.",
  properties: { code: { enum: ['read_only_fallback', 'catalog_db_unusable'] }, message: { type: 'string' }, resultsMayBeIncomplete: { const: true } },
};

// Using unknown for schema values to avoid any and preserve flexibility
export const schemas: Record<string, unknown> = {
  'health_check': {
    type: 'object', additionalProperties: false,
    required: ['status','timestamp','version'],
    properties: {
      status: { enum: ['ok','degraded'], description: "degraded: this catalog's database cannot be used (storage.warning says why); reads fall back to the JSON files and writes are refused." },
      timestamp: { type: 'string' },
      version: { type: 'string' },
      // 1.50.0: which catalog backend this server uses, and why (env, recorded default, or detected).
      storage: {
        type: 'object', additionalProperties: false,
        required: ['backend','source','reason','recordFile','catalogDir','sqlitePath'],
        properties: {
          backend: { enum: ['json','sqlite'] },
          source: { enum: ['env','recorded','detected'], description: 'env: INDEX_SERVER_STORAGE_BACKEND decided. recorded: an earlier start decided the default for this catalog. detected: decided from disk at this start.' },
          reason: { type: 'string' },
          recordFile: { type: 'string', description: 'Where the default decision for this catalog is (or would be) recorded.' },
          catalogDir: { type: 'string', description: 'The instruction catalog directory (INDEX_SERVER_DIR, or the default location).' },
          sqlitePath: { type: 'string', description: "The SQLite database this catalog uses on the sqlite backend (or would use if switched)." },
          warning: { type: 'string', description: 'Present when the operator should act: entries exist that this server does not show (another database or folder, an unreadable database), or an invalid setting.' },
          note: { type: 'string', description: 'Present when INDEX_SERVER_DIR is unset and the catalog in the working directory is used while the default catalog under the state root also holds entries (a different catalog).' }
        }
      },
      // #676 S6a: the in-process embedding cache (design_676_body_vectors.md section 5.1).
      semantic: {
        type: 'object', additionalProperties: false,
        required: ['loaded','cacheVectors','cacheBytes','lastSeenGeneration'],
        properties: {
          loaded: { type: 'boolean', description: 'False until a semantic search has loaded the cache; the counts below are then 0.' },
          cacheVectors: { type: 'number', description: 'Vectors this process caches for the active embedding store.' },
          cacheBytes: { type: 'number', description: 'Float32 payload of those vectors (vectors x dims x 4), without Map overhead.' },
          lastSeenGeneration: { type: ['string','null'], description: 'Store generation the cache last absorbed; null before the first load.' },
          recommendation: { type: 'string', description: 'Present above 20,000 cached vectors in standalone mode; advises INDEX_SERVER_MODE=auto if several processes run on the host.' }
        }
      }
    }
  },
  'index_dispatch': {
    // Dispatcher returns varying shapes; keep loose but assert required action echo when capabilities.
    anyOf: [
      { type: 'object', required: ['supportedActions','mutationEnabled','version'], additionalProperties: true, properties: {
        version: { type: 'string' },
        supportedActions: { type: 'array', items: { type: 'string' } },
        mutationEnabled: { type: 'boolean' },
        catalogWarning: catalogWarningSchema
      } },
      { type: 'object', required: ['results'], additionalProperties: true, properties: { results: { type: 'array' }, catalogWarning: catalogWarningSchema } },
      { type: 'object', required: ['hash'], additionalProperties: true, properties: { hash: { type: 'string' }, catalogWarning: catalogWarningSchema } },
      { type: 'object', required: ['error'], additionalProperties: true, properties: { error: { type: 'string' }, catalogWarning: catalogWarningSchema } }
    ]
  },
  'index_import': {
    anyOf: [
      { type: 'object', required: ['error'], properties: { error: { type: 'string' } }, additionalProperties: true },
      { type: 'object',
        required: ['hash','imported','skipped','overwritten','errors','total','verified','verifiedCount','verificationErrorCount','stripped','migrationCount','migrationDetails'],
        additionalProperties: false,
        properties: {
          hash: { type: 'string' },
          imported: { type: 'number' },
          skipped: { type: 'number' },
          overwritten: { type: 'number' },
          total: { type: 'number' },
          errors: { type: 'array', items: { type: 'object', required: ['id','error'], properties: { id: { type: 'string' }, error: { type: 'string' } }, additionalProperties: false } },
          verified: { type: 'boolean', description: 'True when every written entry was readable in the post-write reload (verifiedCount === written count, verificationErrorCount === 0).' },
          verifiedCount: { type: 'number', description: 'Number of newly written/overwritten entries successfully read back after reload.' },
          verificationErrorCount: { type: 'number', description: 'Number of newly written entries missing from the index after the post-write reload.' },
          stripped: {
            type: 'object',
            description: 'Per-key counts of server-managed fields (e.g. createdAt, updatedAt, sourceHash, schemaVersion) partitioned out of caller payloads via splitEntry. Empty object when no server-managed fields were supplied.',
            additionalProperties: { type: 'number' },
          },
          migrationCount: { type: 'number', description: 'Number of import entries migrated before canonical validation.' },
          migrationDetails: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                originalId: { type: 'string' },
                id: { type: 'string' },
                schemaVersion: { type: 'string' },
                changes: { type: 'array', items: { type: 'object', additionalProperties: true } },
              },
            },
          },
        }
      }
    ]
  },
  // #642: `dryRun` is now echoed on every response so a caller can prove which
  // mode actually ran, and preview mode reports the proposed old/new hashes
  // (#643 ask 2). This schema is additionalProperties:false, so the preview
  // fields must be declared here or a dry run fails output validation.
  'index_repair': { type: 'object', required: ['dryRun','repaired','updated','migrationCount','migrationDetails'], additionalProperties: false, properties: {
    dryRun: { type: 'boolean' },
    repaired: { type: 'number' },
    updated: { type: 'array', items: { type: 'string' } },
    skippedRepaired: { type: 'array', items: { type: 'string' } },
    // #746: set under sqlite, where the skipped-file pass does not read the dir.
    skippedFileScan: { type: 'string' },
    errors: { type: 'array', items: { type: 'object', additionalProperties: true } },
    conflicts: revisionConflicts,
    migrationCount: { type: 'number' },
    migrationDetails: { type: 'array', items: { type: 'object', additionalProperties: true } },
    wouldRepair: { type: 'number' },
    wouldRepairIds: { type: 'array', items: { type: 'string' } },
    wouldRepairSkippedIds: { type: 'array', items: { type: 'string' } },
    proposed: { type: 'array', items: { type: 'object', additionalProperties: true } }
  } },
  'prompt_review': {
    anyOf: [
      { type: 'object', required: ['truncated','message','max'], additionalProperties: false, properties: {
        truncated: { const: true },
        message: { type: 'string' },
        max: { type: 'number' }
      } },
      { type: 'object', required: ['issues','summary','length'], additionalProperties: false, properties: {
        // reviewed:false (with error 'no_review_criteria') means no rules ran; the empty issues list is meaningless then (#867).
        reviewed: { type: 'boolean' },
        error: { const: 'no_review_criteria' },
        message: { type: 'string' },
        issues: { type: 'array', items: { type: 'object' } },
        summary: { type: 'object' },
        length: { type: 'number' }
      } }
    ]
  },
  'integrity_verify': {
    type: 'object', additionalProperties: false,
    required: ['hash','count','issues','issueCount','revisions'],
    properties: {
      hash: { type: 'string' },
      count: { type: 'number' },
      issues: { type: 'array', items: { type: 'object', required: ['id','expected','actual'], properties: { id: { type: 'string' }, expected: { type: 'string' }, actual: { type: 'string' } }, additionalProperties: false } },
      issueCount: { type: 'number' },
      revisions: revisionIntegritySection
    }
  },
  'usage_track': {
    anyOf: [
      { type: 'object', required: ['error'], properties: { error: { type: 'string' } }, additionalProperties: true },
      { type: 'object', required: ['notFound'], properties: { notFound: { const: true } }, additionalProperties: true },
  { type: 'object', required: ['featureDisabled'], properties: { featureDisabled: { const: true } }, additionalProperties: true },
      { type: 'object', required: ['id','usageCount','lastUsedAt'], additionalProperties: false, properties: {
        id: { type: 'string' }, usageCount: { type: 'number' }, retrievedCount: { type: 'number' }, appliedCount: { type: 'number' },
        firstSeenTs: { type: 'string' }, lastUsedAt: { type: 'string' }, lastRetrievedAt: { type: 'string' }, lastAppliedAt: { type: 'string' },
        action: { type: 'string' }, signal: { type: 'string' }, comment: { type: 'string' }
      } }
    ]
  },
  'usage_hotset': {
    type: 'object', additionalProperties: false,
    required: ['hash','count','limit','items'],
    properties: {
      hash: { type: 'string' },
      count: { type: 'number' },
      catalogWarning: catalogWarningSchema,
    'feature_status': {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
      limit: { type: 'number' },
      items: { type: 'array', items: { type: 'object', required: ['id','usageCount'], additionalProperties: false, properties: {
        id: { type: 'string' }, usageCount: { type: 'number' }, retrievedCount: { type: 'number' }, appliedCount: { type: 'number' }, impressionCount: { type: 'number' },
        lastUsedAt: { type: 'string' }, lastRetrievedAt: { type: 'string' }, lastAppliedAt: { type: 'string' }, lastSignal: { type: 'string' }, lastComment: { type: 'string' }
      } } }
    }
  },
  'metrics_snapshot': {
    type: 'object', additionalProperties: false,
    required: ['generatedAt','methods'],
    properties: {
      generatedAt: { type: 'string' },
      methods: { type: 'array', items: { type: 'object', required: ['method','count','avgMs','maxMs'], additionalProperties: false, properties: {
        method: { type: 'string' }, count: { type: 'number' }, avgMs: { type: 'number' }, maxMs: { type: 'number' }
      } } },
      features: { type: 'object', additionalProperties: true },
      // Epic #668 S10: revision-history counts, bytes and durations; never an id, actor or body.
      revisions: { type: 'object', additionalProperties: false, required: ['captured','noop','failed','pruned','purged','restored','journalRecoveries','integrity','hardCapped','cleanup'], properties: {
        captured: counts('count','bytes'), noop: counts('count'), failed: counts('count'), pruned: counts('count','bytes'), purged: counts('count','bytes'),
        restored: counts('count','bytes'), journalRecoveries: counts('count','findings'), integrity: counts('runs','findings'), hardCapped: counts('count'),
        cleanup: { type: 'object', additionalProperties: false, required: ['runs','failed','totalMs','maxMs','lastMs'], properties: {
          runs: { type: 'number' }, failed: { type: 'number' }, totalMs: { type: 'number' }, maxMs: { type: 'number' }, lastMs: { type: ['number','null'] }
        } }
      } }
    }
  },
  'index_governanceHash': {
    type: 'object', additionalProperties: false,
    required: ['count','governanceHash','items'],
    properties: {
      count: { type: 'number' },
      governanceHash: { type: 'string' },
      items: { type: 'array', items: { type: 'object', required: ['id','title','version','owner','priorityTier','nextReviewDue','semanticSummarySha256','changeLogLength'], additionalProperties: false, properties: {
        id: { type: 'string' }, title: { type: 'string' }, version: { type: 'string' }, owner: { type: 'string' }, priorityTier: { type: 'string' }, nextReviewDue: { type: 'string' }, semanticSummarySha256: { type: 'string' }, changeLogLength: { type: 'number' }
      } } }
    }
  },
  'index_health': {
    anyOf: [
      { type: 'object', required: ['snapshot','hash','count'], additionalProperties: true, properties: { snapshot: { const: 'missing' }, hash: { type: 'string' }, count: { type: 'number' }, catalogWarning: catalogWarningSchema } },
      { type: 'object', required: ['snapshot','hash','count','missing','changed','extra','drift'], additionalProperties: true, properties: {
        snapshot: { const: 'present' }, hash: { type: 'string' }, count: { type: 'number' },
        missing: { type: 'array', items: { type: 'string' } },
        changed: { type: 'array', items: { type: 'string' } },
        extra: { type: 'array', items: { type: 'string' } },
        drift: { type: 'number' }
      } },
      { type: 'object', required: ['snapshot','hash','error'], additionalProperties: true, properties: { snapshot: { const: 'error' }, hash: { type: 'string' }, error: { type: 'string' } } }
    ]
  },
  'gates_evaluate': {
    anyOf: [
      { type: 'object', required: ['notConfigured'], properties: { notConfigured: { const: true } }, additionalProperties: true },
      { type: 'object', required: ['error'], properties: { error: { type: 'string' } }, additionalProperties: true },
      { type: 'object', required: ['generatedAt','results','summary'], additionalProperties: false, properties: {
        generatedAt: { type: 'string' },
        results: { type: 'array', items: { type: 'object', required: ['id','passed','count','op','value','severity'], additionalProperties: true, properties: {
          id: { type: 'string' }, passed: { type: 'boolean' }, count: { type: 'number' }, op: { type: 'string' }, value: { type: 'number' }, severity: { type: 'string' }, description: { type: 'string' }
        } } },
        summary: { type: 'object', required: ['errors','warnings','total'], properties: { errors: { type: 'number' }, warnings: { type: 'number' }, total: { type: 'number' } }, additionalProperties: false }
      } }
    ]
  }
  ,
  // Graph export (legacy v1 + enriched v2). Optional contract registration enabling future schema locking.
  'graph_export': {
    anyOf: [
      { type: 'object', required: ['meta','nodes','edges'], additionalProperties: true, properties: {
        meta: { type: 'object', required: ['graphSchemaVersion','nodeCount','edgeCount'], additionalProperties: true, properties: { graphSchemaVersion: { const: 1 }, nodeCount: { type: 'number' }, edgeCount: { type: 'number' } } },
        nodes: { type: 'array', items: { type: 'object', required: ['id'], additionalProperties: true, properties: { id: { type:'string' } } } },
        edges: { type: 'array', items: { type: 'object', required: ['from','to','type'], additionalProperties: true, properties: { from: { type:'string' }, to: { type:'string' }, type: { enum: ['primary','category'] } } } }
      } },
      { type: 'object', required: ['meta','nodes','edges'], additionalProperties: true, properties: {
        meta: { type: 'object', required: ['graphSchemaVersion','nodeCount','edgeCount'], additionalProperties: true, properties: { graphSchemaVersion: { const: 2 }, nodeCount: { type: 'number' }, edgeCount: { type: 'number' } } },
        nodes: { type: 'array', items: { type: 'object', required: ['id'], additionalProperties: true, properties: { id: { type:'string' }, nodeType: { enum: ['instruction','category'] }, categories: { type:'array', items:{ type:'string' } }, primaryCategory: { type:'string' }, usageCount: { type:'number' }, retrievedCount: { type:'number' }, appliedCount: { type:'number' } } } },
        edges: { type: 'array', items: { type: 'object', required: ['from','to','type'], additionalProperties: true, properties: { from: { type:'string' }, to: { type:'string' }, type: { enum: ['primary','category','belongs'] } } } },
        mermaid: { type: 'string' }, dot: { type: 'string' }
      } }
    ]
  }
  ,
  'meta_tools': {
    type: 'object', additionalProperties: true,
    required: ['stable','dynamic','tools'],
    properties: {
      // Legacy flat list (includes disabled flag)
      tools: { type: 'array', items: { type: 'object', required: ['method'], additionalProperties: true, properties: {
        method: { type: 'string' }, stable: { type: 'boolean' }, mutation: { type: 'boolean' }, disabled: { type: 'boolean' }
      } } },
      stable: {
        type: 'object', additionalProperties: false,
        required: ['tools'],
        properties: {
          tools: { type: 'array', items: { type: 'object', required: ['method','stable','mutation'], additionalProperties: true, properties: {
            method: { type: 'string' },
            stable: { type: 'boolean' },
            mutation: { type: 'boolean' }
          } } }
        }
      },
      dynamic: {
        type: 'object', additionalProperties: true,
        required: ['generatedAt','mutationEnabled','disabled'],
        properties: {
          generatedAt: { type: 'string' },
          mutationEnabled: { type: 'boolean' },
          disabled: { type: 'array', items: { type: 'object', required: ['method'], additionalProperties: false, properties: { method: { type: 'string' } } } }
        }
      },
      // New MCP style registry (optional for now)
      mcp: {
        type: 'object', additionalProperties: true,
        required: ['registryVersion','tools'],
        properties: {
          registryVersion: { type: 'string' },
          tools: { type: 'array', items: { type: 'object', required: ['name','description','stable','mutation','inputSchema'], additionalProperties: false, properties: {
            name: { type: 'string' },
            description: { type: 'string' },
            stable: { type: 'boolean' },
            mutation: { type: 'boolean' },
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' }
          } } }
        }
      }
    }
  },
  'help_overview': {
    type: 'object',
    additionalProperties: true,
    required: ['generatedAt','version','sections'],
    properties: {
      generatedAt: { type: 'string' },
      version: { type: 'string' },
      summary: { type: 'string' },
      sections: { type: 'array', items: { type: 'object', required: ['id','title','content'], additionalProperties: true, properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        bullets: { type: 'array', items: { type: 'string' } },
        nextActions: { type: 'array', items: { type: 'string' } }
      } } },
      lifecycleModel: { type: 'object', additionalProperties: true, properties: {
        tiers: { type: 'array', items: { type: 'object', required: ['tier','purpose'], additionalProperties: true, properties: { tier: { type: 'string' }, purpose: { type: 'string' } } } },
        promotionChecklist: { type: 'array', items: { type: 'string' } }
      } },
      toolDiscovery: { type: 'object', additionalProperties: true, properties: {
        primary: { type: 'array', items: { type: 'string' } },
        diagnostics: { type: 'array', items: { type: 'string' } }
      } }
    }
  },
  'index_schema': {
    type: 'object',
    additionalProperties: false,
    required: ['generatedAt','version','summary','schema','minimalExample','requiredFields','optionalFieldsCommon','promotionWorkflow','validationRules','nextSteps'],
    properties: {
      generatedAt: { type: 'string' },
      version: { type: 'string' },
      summary: { type: 'string' },
      schema: { type: 'object', additionalProperties: true },
      minimalExample: { type: 'object', additionalProperties: true },
      requiredFields: { type: 'array', items: { type: 'string' } },
      optionalFieldsCommon: { type: 'array', items: { type: 'string' } },
      promotionWorkflow: { type: 'array', items: { type: 'object', required: ['stage','description','checklistItems'], additionalProperties: false, properties: {
        stage: { type: 'string' },
        description: { type: 'string' },
        checklistItems: { type: 'array', items: { type: 'string' } }
      } } },
      validationRules: { type: 'array', items: { type: 'object', required: ['field','rule','constraint'], additionalProperties: false, properties: {
        field: { type: 'string' },
        rule: { type: 'string' },
        constraint: { type: 'string' }
      } } },
      nextSteps: { type: 'array', items: { type: 'string' } }
    }
  },
  'usage_flush': { type: 'object', required: ['flushed'], additionalProperties: false, properties: { flushed: { const: true } } },
  'index_reload': { type: 'object', required: ['reloaded','hash','count'], additionalProperties: false, properties: { reloaded: { const: true }, hash: { type: 'string' }, count: { type: 'number' } } },
  'index_remove': removeOutput,
  'index_enrich': { type: 'object', required: ['rewritten','updated','skipped'], additionalProperties: false, properties: {
    rewritten: { type: 'number' },
    updated: { type: 'array', items: { type: 'string' } },
    skipped: { type: 'array', items: { type: 'string' } },
    errors: idErrors,
    conflicts: revisionConflicts
  } },
  'index_add': {
    anyOf: [
      { type: 'object', required: ['error'], properties: {
        error: { type: 'string' },
        id: { type: 'string' },
        success: { const: false },
        message: { type: 'string' },
        validationErrors: { type: 'array', items: { type: 'string' } },
        hints: { type: 'array', items: { type: 'string' } },
        schemaRef: { type: 'string' },
        inputSchema: { type: 'object' }
      }, additionalProperties: true },
      { type: 'object', required: ['id','hash','skipped','created','overwritten'], additionalProperties: false, properties: {
        id: { type: 'string' }, hash: { type: 'string' }, skipped: { type: 'boolean' }, created: { type: 'boolean' }, overwritten: { type: 'boolean' }
      } }
    ]
  },
  // A groom pass, or mode.purgeArchive, which returns early with its own fields (#746), or its id refusal.
  'index_groom': { anyOf: [{
    type: 'object', additionalProperties: false,
    required: ['previousHash','hash','scanned','repairedHashes','normalizedCategories','deprecatedRemoved','duplicatesMerged','signalApplied','filesRewritten','purgedScopes','dryRun','notes'],
    properties: {
      previousHash: { type: 'string' },
      hash: { type: 'string' },
      scanned: { type: 'number' },
      repairedHashes: { type: 'number' },
      normalizedCategories: { type: 'number' },
      deprecatedRemoved: { type: 'number' },
      duplicatesMerged: { type: 'number' },
      signalApplied: { type: 'number', description: 'Always 0 since #680: usage signals no longer mutate entries. Retained for compatibility.' },
      filesRewritten: { type: 'number' },
      purgedScopes: { type: 'number' },
      migrated: { type: 'number' },
      remappedCategories: { type: 'number' },
      danglingLinksRemoved: { type: 'number' },
      danglingLinkDetails: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id','target','rel'], properties: { id: { type: 'string' }, target: { type: 'string' }, rel: { type: 'string' } } } },
      errors: idErrors,
      conflicts: revisionConflicts,
      wouldArchive: { type: 'number' },
      wouldArchiveIds: { type: 'array', items: { type: 'string' } },
      archived: { type: 'number' },
      archivedIds: { type: 'array', items: { type: 'string' } },
      archiveErrors: idErrors,
      archiveLocation: { type: 'string' },
      dryRun: { type: 'boolean' },
      notes: { type: 'array', items: { type: 'string' } },
      recommendations: {
        type: 'array',
        description: 'Entries usage signals suggest reviewing; reported only, never applied (#680). count = distinct recorded outdated events, not distinct callers.',
        items: {
          type: 'object', additionalProperties: false,
          required: ['id', 'reason', 'count'],
          properties: {
            id: { type: 'string' },
            reason: { type: 'string', enum: ['outdated-signal'] },
            count: { type: 'number' },
            lastSignal: { type: 'string' }
          }
        }
      }
    }
  }, {
    type: 'object', additionalProperties: false,
    required: ['dryRun','mode','purgeArchive'],
    properties: {
      dryRun: { type: 'boolean' },
      mode: { const: 'purgeArchive' },
      purgeArchive: { const: true },
      wouldPurge: { type: 'number' },
      wouldPurgeIds: { type: 'array', items: { type: 'string' } },
      historyWouldErase: { type: 'object', additionalProperties: { type: 'number' } },
      purged: { type: 'number' },
      purgedIds: { type: 'array', items: { type: 'string' } },
      historyErased: { type: 'object', additionalProperties: { type: 'number' } },
      verified: { type: 'boolean' },
      purgeErrors: idErrors,
      backupZip: { type: 'string' }
    }
  }, invalidIdsRefusal] },
  'index_search': {
    type: 'object',
    additionalProperties: false,
    required: ['results', 'totalMatches', 'query', 'executionTimeMs'],
    properties: {
      results: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['instructionId', 'relevanceScore', 'matchedFields'],
          properties: {
            instructionId: { type: 'string' },
            relevanceScore: { type: 'number' },
            matchedFields: {
              type: 'array',
              items: { type: 'string' }
            }
          }
        }
      },
      totalMatches: { type: 'number' },
      query: {
        type: 'object',
        additionalProperties: false,
        required: ['keywords', 'limit', 'includeCategories', 'caseSensitive'],
        properties: {
          keywords: { type: 'array', items: { type: 'string' } },
          mode: { type: 'string' },
          limit: { type: 'number' },
          includeCategories: { type: 'boolean' },
          caseSensitive: { type: 'boolean' },
          contentType: { type: 'string' },
          searchString: { type: 'string' },
          fields: { type: 'object', additionalProperties: true }
        }
      },
      executionTimeMs: { type: 'number' },
      autoTokenized: { type: 'boolean' },
      hints: { type: 'array', items: { type: 'string' } },
      _meta: {
        type: 'object',
        additionalProperties: true,
        properties: { afterRetrieval: { type: 'array', items: { type: 'string' } } }
      },
      catalogWarning: catalogWarningSchema,
      // #867: present only when semantic search was requested and keyword mode answered.
      semanticFallback: {
        type: 'object',
        additionalProperties: false,
        required: ['usedMode', 'reason', 'message'],
        properties: {
          usedMode: { type: 'string', enum: ['keyword'] },
          reason: { type: 'string', enum: ['model_not_cached_local_only', 'semantic_search_failed'] },
          message: { type: 'string' },
          setting: { type: 'string' }
        }
      }
    }
  }
};

export type SchemaMap = typeof schemas;
