/**
 * #867: a retryable "busy" refusal (503 + Retry-After: the catalog is being
 * prepared, or another process holds its lock) is not a failed request, so it
 * must not raise the dashboard's error rate. Measured before the fix: a new
 * install with the dashboard open during a 16 s first-start preparation reached
 * an error rate of 9.09% (System Health WARNING) and the header badge turned
 * DEGRADED ~15 s after preparation had ended.
 */
import { describe, expect, it } from 'vitest';
import { countsAsHttpError } from '../../dashboard/server/httpMetricsOutcome';

describe('countsAsHttpError (#867)', () => {
  it('a 503 with Retry-After is a busy refusal, not an error', () => {
    expect(countsAsHttpError(503, '2')).toBe(false);
    expect(countsAsHttpError(503, 2)).toBe(false);
  });
  it('a 503 without Retry-After, and every other 5xx, is still an error', () => {
    expect(countsAsHttpError(503, undefined)).toBe(true);
    expect(countsAsHttpError(503, '')).toBe(true);
    expect(countsAsHttpError(500, '2')).toBe(true);
    expect(countsAsHttpError(502, undefined)).toBe(true);
  });
  it('4xx and success are never errors', () => {
    for (const s of [200, 204, 304, 400, 404, 409, 429]) expect(countsAsHttpError(s, undefined)).toBe(false);
  });
});
