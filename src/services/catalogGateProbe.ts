/**
 * Late-bound link from the central mutation gate (mutationGate.ts) to the
 * bootstrap / reference-mode state (bootstrapGating.ts).
 *
 * mutationGate cannot import bootstrapGating: bootstrapGating already reaches
 * mutationGate through indexContext -> indexLoader -> instructions.shared, so a
 * direct import would close an import cycle (constitution CQ-4). Instead
 * bootstrapGating registers its reason function here when it loads, and
 * registry.ts imports bootstrapGating so the probe is installed before any
 * handler can be called. This module imports nothing.
 */
export type CatalogGateReason = 'reference_mode_read_only' | 'bootstrap_confirmation_required';

let probe: (() => string | null) | undefined;

/** Install the function that reports why catalog writes are gated (bootstrapGating.mutationGatedReason). */
export function setCatalogGateProbe(fn: () => string | null): void { probe = fn; }

/** Current catalog-write gate reason, or null when writes are allowed or no probe is installed. */
export function catalogGateReason(): CatalogGateReason | null {
  let r: string | null = null;
  // A probe that throws means the runtime config could not be read; every
  // other path fails loudly in that state, so this one does not add a second,
  // misleading refusal. Only partial config stubs in unit tests reach it.
  try { r = probe ? probe() : null; } catch { r = null; }
  return r === 'reference_mode_read_only' || r === 'bootstrap_confirmation_required' ? r : null;
}
