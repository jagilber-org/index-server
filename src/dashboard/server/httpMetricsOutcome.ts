/**
 * Whether an HTTP response counts as an error in the dashboard's request
 * metrics (error rate, `/api/health` `errors` check, Overview "Error Rate").
 *
 * A 5xx is an error, except a retryable "busy" refusal: a 503 sent with
 * `Retry-After`. Every such answer in the dashboard means "try again in a
 * moment" — the catalog is still being prepared (`catalog_preparing`) or another
 * process holds the catalog's preparation lock — and nothing failed. Counting
 * them made a new install's own dashboard, which polls during the first start's
 * preparation, push the error rate over the health threshold: the header turned
 * DEGRADED and System Health WARNING after preparation had ended (#867).
 */
export function countsAsHttpError(statusCode: number, retryAfter: unknown): boolean {
  if (statusCode < 500) return false;
  if (statusCode === 503 && retryAfter !== undefined && retryAfter !== null && String(retryAfter) !== '') return false;
  return true;
}
