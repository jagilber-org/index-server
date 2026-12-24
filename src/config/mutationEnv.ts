/**
 * The one parser for `INDEX_SERVER_MUTATION` (#706).
 *
 * runtimeConfig builds `mutation.enabled` from it, and the messaging mailbox
 * uses it as its default read-only probe, so a mailbox loaded without
 * services/mutationGate.ts is still read-only under `INDEX_SERVER_MUTATION=0`.
 * A security default must not depend on which module happened to load first.
 *
 * Keep this file free of the config chain: it may import only envUtils, which
 * imports nothing. The cross-process messaging spec loads the built mailbox in
 * a bare node process, and anything heavier would not resolve there.
 *
 * Unset means enabled. Any other value enables writes only if it is one of
 * envUtils' TRUTHY_VALUES (trimmed, case-insensitive); empty, falsy and
 * unrecognised values all disable them.
 */
import { parseBooleanEnv } from '../utils/envUtils';

export function parseMutationEnv(raw: string | undefined = process.env.INDEX_SERVER_MUTATION): boolean {
  if(raw === undefined) return true;
  return parseBooleanEnv(raw, false);
}
