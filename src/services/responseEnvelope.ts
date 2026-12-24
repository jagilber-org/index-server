import { flagEnabled } from './featureFlags';
import { findPackageVersion } from '../utils/version';

// Resolve version once for envelope (install-relative, never cwd)
const version = findPackageVersion(__dirname);

export interface EnvelopeV1<T=unknown>{ version: number; serverVersion: string; data: T }

export function wrapResponse<T>(data: T): T | EnvelopeV1<T> {
  if(!flagEnabled('response_envelope_v1')) return data;
  return { version: 1, serverVersion: version, data };
}
