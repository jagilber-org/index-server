import Ajv, { ErrorObject } from 'ajv';
import addFormats from 'ajv-formats';
import draft7MetaSchema from 'ajv/dist/refs/json-schema-draft-07.json';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { getZodEnhancedRegistry } from './toolRegistry.zod';
import { ZodError, ZodTypeAny } from 'zod';
import { FIELDS_NOT_OBJECT_MESSAGE } from './instructionFieldFilters';

interface ValidatorEntry { validate: (data: unknown)=>boolean; errors: ErrorObject[] | null | undefined }
// Stop at the first error. Collecting every error makes validation cost grow
// with the size of a hostile request (CodeQL js/resource-exhaustion-from-deep-object-traversal).
const ajv = new Ajv({ allErrors: false, strict: false });
addFormats(ajv);
try {
  if(!ajv.getSchema('https://json-schema.org/draft-07/schema')) ajv.addMetaSchema(draft7MetaSchema, 'https://json-schema.org/draft-07/schema');
} catch {
  // ignore meta-schema registration errors (non-fatal)
}
const cache = new Map<string, ValidatorEntry | null>();

// Wrong-type refusals that replace the validator's generic text ("Expected
// object, received string" / "must be object"), keyed by tool then instance
// path. index_search's `fields` uses the sentence index_dispatch's search
// handler returns, so both tools give the same fix (#733).
const TYPE_ERROR_MESSAGES: Record<string, Record<string, string>> = {
  index_search: { '/fields': FIELDS_NOT_OBJECT_MESSAGE },
};

function withTypeErrorMessages(method: string, errors: ErrorObject[]): ErrorObject[] {
  const overrides = TYPE_ERROR_MESSAGES[method];
  if (!overrides) return errors;
  return errors.map(e => {
    const message = overrides[e.instancePath];
    // 'type' is Ajv's keyword; the Zod arm maps issue.code ('invalid_type') onto keyword.
    return message && (e.keyword === 'type' || e.keyword === 'invalid_type') ? { ...e, message } : e;
  });
}

// Validation mode feature flag is centrally defined via runtime config.
// Modes: 'ajv' => force Ajv only, 'zod' (default) => prefer Zod with Ajv fallback, 'auto' reserved for future heuristics.
function resolveValidationMode(): string {
  const mode = getRuntimeConfig().validation.mode;
  return mode && mode.trim().length ? mode : 'zod';
}

// Simple counters for metrics_snapshot (zod vs ajv path usage)
interface ValidationCounters { zodSuccess: number; zodFailure: number; ajvSuccess: number; ajvFailure: number; mode: string }
const validationCounters: ValidationCounters = { zodSuccess: 0, zodFailure: 0, ajvSuccess: 0, ajvFailure: 0, mode: resolveValidationMode() };

function resolveValidationSettings(){
  const mode = resolveValidationMode();
  validationCounters.mode = mode;
  return { mode, forceAjv: mode === 'ajv' };
}
declare global { // augment global type for side-channel metrics exposure
  // eslint-disable-next-line no-var
  var __MCP_VALIDATION_METRICS__ : ValidationCounters | undefined;
}
globalThis.__MCP_VALIDATION_METRICS__ = validationCounters;

// Composite validator prefers Zod (when present) then falls back to Ajv JSON Schema.
interface AjvLikeValidateFn {
  (data: unknown): boolean;
  errors?: ErrorObject[];
}
interface CompositeValidator extends ValidatorEntry { zod?: ZodTypeAny; ajvFn?: AjvLikeValidateFn }

function buildValidator(method: string): ValidatorEntry | null {
  try {
    const reg = getZodEnhancedRegistry().find(t => t.name === method);
    if(!reg) return null;
    const compiled = ajv.compile(reg.inputSchema as object) as AjvLikeValidateFn;
    const { forceAjv } = resolveValidationSettings();
    if(reg.zodSchema && !forceAjv){
      const z = reg.zodSchema as ZodTypeAny;
      const v: CompositeValidator = {
        validate: (d: unknown) => {
          try { z.parse(d ?? {}); return true; } catch(e){
            if(e instanceof ZodError){
              // Map Zod issues into Ajv-like errors for uniform consumption
              compiled.errors = e.issues.map(issue => ({
                instancePath: issue.path.length ? '/' + issue.path.join('/') : '',
                keyword: issue.code as string,
                message: issue.message,
                params: { issue },
                schemaPath: '#'
              })) as ErrorObject[];
              validationCounters.zodFailure++;
              return false;
            }
            validationCounters.zodFailure++;
            return false;
          }
        },
        errors: null,
        zod: z,
        ajvFn: compiled
      } as CompositeValidator;
      return v;
    }
    // Ajv-only arm: taken when the tool has no Zod schema, or when
    // INDEX_SERVER_VALIDATION_MODE=ajv forces it. `compiled` must be carried on
    // `ajvFn` so `validateParams` can reach the errors Ajv writes onto it —
    // they land on `compiled`, which the arrow below merely closes over and
    // would otherwise never expose, yielding an empty `errors` array and a
    // contentless `-32602`.
    return { validate: (d: unknown) => compiled(d), errors: null, ajvFn: compiled } as CompositeValidator;
  } catch { return null; }
}

/**
 * Validate request parameters against the registered JSON Schema (or Zod schema) for `method`.
 * Returns `{ ok: true }` when no schema is registered (fail-open) or when validation passes.
 * @param method - JSON-RPC method name whose schema should be used for validation
 * @param params - Parameter value received from the caller (may be `undefined`)
 * @returns `{ ok: true }` on success, or `{ ok: false; errors: ErrorObject[] }` on failure
 */
export function validateParams(method: string, params: unknown): { ok: true } | { ok: false; errors: ErrorObject[] } {
  let entry = cache.get(method);
  if(entry === undefined){ entry = buildValidator(method); cache.set(method, entry); }
  if(!entry) return { ok: true }; // no schema => accept
  const { forceAjv } = resolveValidationSettings();
  const ok = entry.validate(params === undefined ? {} : params);
  const hasZod = (entry as CompositeValidator).zod !== undefined && !forceAjv;
  if(ok){
    if(hasZod){ validationCounters.zodSuccess++; } else { validationCounters.ajvSuccess++; }
    return { ok: true };
  }
  if(hasZod){ validationCounters.zodFailure++; } else { validationCounters.ajvFailure++; }
  const cv = entry as CompositeValidator;
  const errors = cv.ajvFn?.errors || (entry.validate as unknown as { errors?: ErrorObject[] }).errors || [];
  return { ok: false, errors: withTypeErrorMessages(method, errors) };
}

/** Evict all cached validators, forcing re-compilation on the next call to {@link validateParams}. */
export function clearValidationCache(){ cache.clear(); }

/**
 * Return a snapshot of the validation counters for use in metrics reporting.
 * @returns Copy of the current Zod vs. Ajv success/failure counters and active mode
 */
export function getValidationMetrics(){ return { ...validationCounters }; }
