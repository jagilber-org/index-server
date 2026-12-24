import { registerHandler } from '../server/registry';
import { requestBootstrapToken, finalizeBootstrapToken, getBootstrapStatus, mutationGatedReason } from './bootstrapGating';
import { getRuntimeConfig } from '../config/runtimeConfig';

/**
 * Issue #358: bootstrap-confirm responses must surface the runtime mutation
 * flag at the moment operators need it. Without this, an operator that has
 * confirmed bootstrap but left INDEX_SERVER_MUTATION=0 sees no signal that
 * writes will fail; mutation attempts then silently no-op (see
 * `instructions.add.ts` visibility-anomaly branch).
 *
 * Returns `{ mutationEnabled }` always, plus an actionable `mutationHint`
 * only when mutations are disabled.
 */
function mutationStatusFields(): { mutationEnabled: boolean; mutationHint?: string } {
  const enabled = getRuntimeConfig().mutation.enabled;
  if (enabled) return { mutationEnabled: true };
  return {
    mutationEnabled: false,
    mutationHint: 'INDEX_SERVER_MUTATION is disabled — mutation tools will return errors. Set INDEX_SERVER_MUTATION=1 (or leave it unset, which defaults to enabled) in the server environment, then restart the server.',
  };
}

function bootstrapGuidance(status: ReturnType<typeof getBootstrapStatus>, mutationEnabled: boolean) {
  if (!mutationEnabled) {
    return {
      purpose: 'mutation_confirmation_only',
      readOperationsRequireBootstrap: false,
      doNotRetry: true,
      nextAction: 'enable_mutations_before_bootstrap',
    } as const;
  }
  if (status.requireConfirmation) {
    return {
      purpose: 'mutation_confirmation_only',
      readOperationsRequireBootstrap: false,
      doNotRetry: false,
      nextAction: 'request_confirmation_before_mutation',
    } as const;
  }
  return {
    purpose: 'mutation_confirmation_only',
    readOperationsRequireBootstrap: false,
    doNotRetry: true,
    nextAction: 'use_requested_tool',
  } as const;
}

function currentBootstrapState() {
  const status = getBootstrapStatus();
  const mutation = mutationStatusFields();
  return { status, mutation, guidance: bootstrapGuidance(status, mutation.mutationEnabled) };
}

registerHandler('bootstrap_request', (p:{ rationale?: string }) => {
  const reason = mutationGatedReason();
  return { status: getBootstrapStatus(), gatedReason: reason, ...requestBootstrapToken(p?.rationale), ...mutationStatusFields() };
});

registerHandler('bootstrap_confirmFinalize', (p:{ token:string }) => {
  if(!p || typeof p.token !== 'string' || !p.token.trim()) return { error:'missing_token', ...mutationStatusFields() };
  // #673: finalizing writes bootstrap.confirmed.json into the catalog. Under a
  // read-only runtime report status plus the #358 hint instead of writing.
  const mutation = mutationStatusFields();
  if(!mutation.mutationEnabled) return { result: { refused: true, reason: 'mutation_disabled' }, status: getBootstrapStatus(), ...mutation };
  const result = finalizeBootstrapToken(p.token.trim());
  return { result, status: getBootstrapStatus(), ...mutationStatusFields() };
});

registerHandler('bootstrap_status', () => {
  return { status: getBootstrapStatus(), gatedReason: mutationGatedReason(), ...mutationStatusFields() };
});

// Unified bootstrap handler (002 Phase 2c)
registerHandler('bootstrap', (params: { action: string; [k: string]: unknown }) => {
  const { action, ...rest } = params || {} as { action: string };
  if (!action) throw new Error('Missing required parameter: action');

  if (action === 'status') {
    const { status, mutation, guidance } = currentBootstrapState();
    return { ...status, ...mutation, ...guidance };
  }
  if (action === 'request') {
    const current = currentBootstrapState();
    if (!current.status.requireConfirmation || !current.mutation.mutationEnabled) {
      return {
        status: current.status,
        gatedReason: mutationGatedReason(),
        alreadySatisfied: !current.status.requireConfirmation,
        ...current.mutation,
        ...current.guidance,
      };
    }
    const reason = mutationGatedReason();
    return { status: current.status, gatedReason: reason, ...requestBootstrapToken((rest as { rationale?: string }).rationale), ...current.mutation, ...current.guidance };
  }
  if (action === 'confirm') {
    const current = currentBootstrapState();
    if (!current.status.requireConfirmation || !current.mutation.mutationEnabled) {
      return {
        result: { alreadySatisfied: !current.status.requireConfirmation },
        status: current.status,
        ...current.mutation,
        ...current.guidance,
      };
    }
    const token = (rest as { token?: string }).token;
    if (!token || typeof token !== 'string' || !token.trim()) return { error: 'missing_token', ...current.mutation, ...current.guidance };
    const result = finalizeBootstrapToken(token.trim());
    const updated = currentBootstrapState();
    return { result, status: updated.status, ...updated.mutation, ...updated.guidance };
  }

  throw new Error(`Unknown bootstrap action: ${action}. Valid: request, confirm, status`);
});
