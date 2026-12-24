#!/usr/bin/env node
// Builds eval/fixture/catalog.json: the synthetic catalog the search eval
// harness (issue #678) runs against.
//
// Everything here is invented engineering guidance -- no private catalog
// content, no PII, no machine paths. Output is deterministic (no clock, no
// randomness), so regenerating without editing this file is a no-op diff.
//
//   anchors      hand-written entries the query set targets. Each has a
//                distinct concept and at least one rare term. Entries that
//                carry a semanticSummary hide their body-only terms from the
//                embedding (built from title + semanticSummary; only a missing
//                summary is derived from the body), and that gap is exactly
//                what the body-only probes measure.
//   distractors  DOMAINS x PRACTICES templated entries that share vocabulary
//                with the anchors, so a ranker has to discriminate.
//   handbooks    LONG_BODY_TEAMS: long-body entries (#676), each with one
//                technical section buried deep in a long process body.
//
// Usage: node scripts/eval/build-fixture.mjs [--out <file>]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OWNER = 'eval-fixture';

// [id, title, semanticSummary | null, body, categories]
const ANCHORS = [
  ['http-retry-backoff-jitter', 'Exponential backoff with full jitter for outbound HTTP calls',
    'Retry transient HTTP failures with a capped exponential delay and randomised spacing so that synchronised clients do not stampede a recovering service.',
    'Compute each delay as random(0, min(cap, base * 2^attempt)). Retry only on 429, 502, 503 and 504 responses and on connection resets; never retry a 400. Give up after five attempts and surface the last error. A fleet that retries in lockstep produces a thundering herd that keeps the dependency down long after it has recovered.',
    ['reliability', 'http']],
  ['idempotency-keys-for-writes', 'Idempotency keys for non-idempotent API writes',
    'Let clients safely resend a create or charge request by attaching a unique key the server uses to return the original outcome instead of repeating the side effect.',
    'The client generates a random UUID per logical operation and sends it in an Idempotency-Key header. The server records key -> response in a dedupe table for 24 hours and replays the stored response when the same key arrives again. A key reused with a different request body is rejected with 422.',
    ['api', 'reliability']],
  ['graceful-worker-shutdown', 'Graceful shutdown for queue workers',
    'Stop taking new jobs, let in-flight work finish within a deadline, then exit cleanly so no job is lost or run twice.',
    'On SIGTERM the worker stops polling, waits for running handlers up to a 25 second deadline, negatively acknowledges anything still unfinished so the broker redelivers it, and exits with code 0. In Kubernetes add a preStop hook that sleeps a few seconds so the endpoint is removed before the signal arrives, and set terminationGracePeriodSeconds above the drain deadline.',
    ['operations', 'queues']],
  ['db-connection-pool-sizing', 'Sizing database connection pools',
    'Pick a small fixed pool per application instance; more connections than the database can execute in parallel only adds queueing and memory.',
    'Start from (core_count * 2) + effective_spindle_count on the database host and divide by the number of application instances. Use Little\'s law (concurrency = throughput x latency) to sanity-check. When many short-lived clients connect, put pgbouncer in transaction mode in front of the database instead of raising max_connections.',
    ['database', 'performance']],
  ['secret-rotation-dual-credentials', 'Rotating service credentials without downtime',
    'Keep two valid credentials during rotation so every instance can switch over before the old one is revoked.',
    'Create the new credential, deploy it to all consumers while the old one still works, verify through access logs that the old credential is no longer used, then revoke it. Never rotate by editing a credential in place. Store credentials in the secret manager with a lease, never in environment files committed to the repository.',
    ['security', 'operations']],
  ['replication-lag-alerting', 'Alerting on read-replica replication lag',
    'Watch how far read replicas trail the primary and route reads to the primary when a replica becomes too stale.',
    'Export seconds_behind_source from every replica. Page when it exceeds 30 seconds for 5 minutes; warn at 10. Reads that must observe a just-committed write (read-your-writes) go to the primary regardless of lag. Long-running analytical queries on a replica are the most common cause of lag spikes.',
    ['database', 'monitoring']],
  ['feature-flag-cleanup', 'Retiring stale feature flags',
    null,
    'Every flag gets an owner and an expiry date when it is created. A weekly report lists flags fully rolled out for more than 30 days. Remove the dead code path first, deploy, then delete the flag; deleting the flag first makes the old branch run again. Unremoved flags are flag debt and multiply the test matrix.',
    ['release', 'hygiene']],
  ['structured-log-fields', 'Required fields for structured JSON logs',
    'Every log line is one JSON object with a fixed set of fields so it can be searched and joined across services.',
    'Required fields: timestamp (ISO-8601, UTC), level, service, version, message, and a correlation_id that is carried from the inbound request. Add trace_id and span_id when tracing is enabled. Never log tokens, passwords or full request bodies. Use lower-case snake_case keys.',
    ['observability', 'logging']],
  ['trace-context-propagation', 'Propagating W3C trace context across services',
    null,
    'Forward the traceparent and tracestate headers on every outbound call, including calls made from background jobs. When a request crosses a message queue, copy the headers into message attributes and restore them in the consumer, otherwise the trace breaks at the queue. Do not put user data in baggage.',
    ['observability', 'tracing']],
  ['clock-skew-tolerance', 'Tolerating clock skew in token validation',
    'Allow a small leeway when checking token issue and expiry times, and never order events across hosts by wall-clock time.',
    'Accept tokens whose nbf or exp is within 60 seconds of the local clock. Keep hosts synchronised with chrony and alert when the offset exceeds 500 ms. Measure durations with a monotonic clock, not the wall clock, which can jump backwards after a sync.',
    ['security', 'time']],
  ['ulid-sortable-ids', 'Using ULIDs for time-sortable identifiers',
    null,
    'A ULID is a 128-bit identifier whose first 48 bits are a millisecond timestamp, encoded as 26 characters of Crockford base32. Lexicographic order matches creation order, which keeps B-tree inserts append-mostly. Do not expose ULIDs where creation time is sensitive, because the timestamp is readable.',
    ['data-modeling', 'database']],
  ['bloom-filter-negative-cache', 'Bloom filters as a negative lookup cache',
    null,
    'Before querying storage for a key, test a Bloom filter that holds every existing key. A negative answer is definitive and skips the read; a positive answer may be a false positive and still requires the lookup. Size the bit array for the expected key count at a 1% false positive rate, and rebuild it after bulk deletes because entries cannot be removed.',
    ['performance', 'data-structures']],
  ['hyperloglog-unique-counts', 'Approximate distinct counts with HyperLogLog',
    null,
    'HyperLogLog estimates the number of distinct values in a stream using a few kilobytes of memory with about 1% standard error. Sketches from different shards merge losslessly, so daily unique visitors can be computed from hourly sketches. Use an exact count when the number is billed to a customer.',
    ['analytics', 'data-structures']],
  ['tombstone-compaction', 'Tombstones and compaction in append-only stores',
    'Deletes in log-structured storage are written as markers that are only purged during compaction, and purging them too early can resurrect deleted data.',
    'A delete writes a tombstone; the old value is removed when compaction merges the files. Tombstones must outlive gc_grace, the window in which every replica is expected to have been repaired. If a replica is offline longer than gc_grace and then returns, it can reintroduce rows that were deleted everywhere else.',
    ['database', 'storage']],
  ['circuit-breaker-states', 'Circuit breaker states and thresholds',
    'Stop sending calls to a dependency that keeps failing, fail fast for a while, then probe it carefully before resuming normal traffic.',
    'The breaker is closed while the failure ratio over a 30 second rolling window stays under 50%. Above that it opens and calls fail immediately for a cool-down period. Afterwards it goes half-open and lets a handful of trial calls through; success closes it, failure opens it again. Expose the state as a metric.',
    ['reliability', 'resilience']],
  ['bulkhead-isolation', 'Bulkhead isolation for shared thread pools',
    null,
    'Give each downstream dependency its own bounded pool of workers or connections so one slow dependency cannot exhaust the threads every other request needs. Size each compartment from its own latency and throughput, and reject work when a compartment is full rather than queueing it without limit.',
    ['reliability', 'resilience']],
  ['rate-limit-token-bucket', 'Token bucket rate limiting at the API edge',
    'Limit each client to a sustained request rate with room for short bursts, and tell rejected clients when to come back.',
    'Each API key has a bucket with capacity 100 that refills at 10 tokens per second; a request spends one token. An empty bucket returns 429 with a Retry-After value. Unlike a leaky bucket, the token bucket allows a burst up to capacity. Keep bucket state in a shared store so limits hold across gateway replicas.',
    ['api', 'security']],
  ['blue-green-deploy', 'Blue-green deployments with instant rollback',
    null,
    'Run two identical production environments. Deploy to the idle one, run smoke tests against it, then switch the load balancer. Rollback is switching back. Database migrations must be backward compatible with both versions, because both environments share the database during the switch.',
    ['release', 'deployment']],
  ['canary-analysis', 'Automated canary analysis before full rollout',
    'Send a small share of traffic to the new version and let an automated comparison against the current version decide whether the rollout continues.',
    'Route 5% of traffic to the canary for 30 minutes. Compare error rate, p99 latency and saturation of the canary against a baseline started at the same time, not against the old fleet. Use a Mann-Whitney U test so that noisy metrics do not trigger false rollbacks. Abort automatically on a significant regression.',
    ['release', 'deployment']],
  ['schema-migration-expand-contract', 'Expand-and-contract database schema migrations',
    'Change a schema in backward-compatible steps so old and new application versions can run side by side during the rollout.',
    'Expand: add the new column as nullable and deploy code that writes both columns. Backfill existing rows. Switch reads to the new column. Contract: stop writing the old column and drop it in a later release. Each step is its own deploy and can be rolled back alone.',
    ['database', 'release']],
  ['backfill-throttling', 'Throttling large backfills against production databases',
    null,
    'Walk the table in primary-key ranges of a few thousand rows, commit each batch, and sleep between batches. Pause when replication lag or p99 latency rises. Record the last completed key in a checkpoint so the job can resume after a crash instead of starting over.',
    ['database', 'operations']],
  ['dead-letter-queue-triage', 'Triaging messages in a dead-letter queue',
    'Messages that repeatedly fail processing are moved aside; inspect them, fix the cause, and replay them deliberately.',
    'A poison message that fails maxReceiveCount times lands in the dead-letter queue. Alert on queue depth, not on individual messages. Group failures by error type, ship the fix, and then redrive the messages back to the source queue in small batches. Never redrive before the fix is deployed.',
    ['queues', 'operations']],
  ['at-least-once-idempotent-consumers', 'At-least-once delivery and idempotent consumers',
    null,
    'Brokers deliver at least once, so consumers must tolerate duplicates: record processed message ids and skip repeats. To publish an event exactly when a database change commits, use the transactional outbox pattern: write the event to an outbox table in the same transaction and let a relay publish it.',
    ['queues', 'reliability']],
  ['cache-stampede-prevention', 'Preventing cache stampedes on hot keys',
    'When a popular cached value expires, make sure only one request rebuilds it while the others wait or keep serving the old value.',
    'Coalesce concurrent misses for the same key with singleflight so only one caller recomputes the value. Alternatively refresh early with probabilistic early expiration (XFetch), where the chance of recomputing rises as the expiry approaches. Serving stale data for a few seconds is usually better than an overloaded database.',
    ['caching', 'performance']],
  ['cache-ttl-invalidation', 'Choosing TTLs and invalidation for read-through caches',
    null,
    'Set the TTL from how stale the data is allowed to be, not from how expensive it is to compute. Invalidate on write for data users edit themselves. Add random jitter of 10% to TTLs so entries written together do not expire together. Version cache keys when the value format changes.',
    ['caching', 'performance']],
  ['cursor-pagination', 'Cursor-based pagination instead of offsets',
    null,
    'Return an opaque cursor that encodes the sort key of the last item, and select the next page with WHERE sort_key > cursor. Offset pagination rescans skipped rows and shifts when rows are inserted. Include a unique tie-breaker such as the id in the sort so the order is stable.',
    ['api', 'database']],
  ['api-deprecation-policy', 'Deprecating public API versions',
    'Give consumers notice, machine-readable signals and a firm date before an API version is switched off.',
    'Announce deprecation at least six months ahead. Send the Deprecation and Sunset response headers on every call to the old version and link the migration guide. Track remaining callers by client id and contact the largest ones directly. On the sunset date return 410 Gone rather than silently removing the route.',
    ['api', 'lifecycle']],
  ['oncall-handoff-notes', 'Writing on-call handoff notes',
    null,
    'At the end of a rotation, list open incidents with their current state, alerts that fired and were silenced, risky changes scheduled for the coming week, and anything you would want to know if you were paged at 3 a.m. Keep notes short and link dashboards rather than pasting graphs.',
    ['operations', 'oncall']],
  ['incident-severity-levels', 'Incident severity levels and paging rules',
    null,
    'SEV1: customer-facing outage or data loss, page immediately and open a bridge. SEV2: major degradation with a workaround, page during business hours and after hours for the owning team. SEV3: minor impact, ticket. SEV4: cosmetic. Severity can be raised at any time; lowering it requires the incident commander.',
    ['operations', 'incident']],
  ['blameless-postmortem', 'Blameless postmortem template',
    null,
    'Sections: summary, impact, timeline in UTC, contributing factors, what went well, and action items each with an owner and due date. Describe what the system allowed to happen rather than who made a mistake. Avoid a single root cause; incidents rarely have one.',
    ['operations', 'incident']],
  ['slo-error-budget', 'SLOs and error budget burn-rate alerts',
    'Define a reliability target, treat the allowed failures as a budget, and alert on how quickly that budget is being spent.',
    'With a 99.9% monthly SLO the error budget is 43 minutes. Page on a burn rate of 14.4 sustained over 1 hour and 5 minutes (multiwindow), ticket on a burn rate of 1 over 3 days. When the budget is exhausted, freeze feature releases until reliability work brings it back.',
    ['monitoring', 'reliability']],
  ['dependency-lockfiles', 'Pinning dependencies with lockfiles',
    null,
    'Commit the lockfile and install with the lockfile-respecting command in CI (npm ci, not npm install). Group routine upgrades into a weekly automated pull request and review the changelog of anything with a major version bump. Never resolve version ranges at deploy time.',
    ['supply-chain', 'build']],
  ['build-provenance-verification', 'Verifying build provenance for release artifacts',
    null,
    'Produce SLSA provenance for every release artifact in CI and sign it with sigstore cosign using keyless signing. Deployment verifies the signature and that the provenance names the expected repository and workflow before pulling the artifact.',
    ['supply-chain', 'security']],
  ['minimal-container-images', 'Building minimal container images',
    null,
    'Use a multi-stage build: compile in a full toolchain image, copy only the binary and runtime files into a distroless or scratch base. Run as a non-root UID, set a read-only root filesystem, and pin the base image by digest rather than tag.',
    ['containers', 'security']],
  ['memory-leak-heap-snapshots', 'Finding memory leaks with heap snapshots',
    'Compare heap snapshots taken over time to find objects that keep accumulating.',
    'Take three heap snapshots a few minutes apart under steady load and compare them; objects whose count grows in every comparison are the leak candidates. Inspect the retainer path to see what keeps them alive. Common culprits are listeners never removed, unbounded in-process caches and closures held by timers.',
    ['performance', 'debugging']],
  ['cpu-flame-graphs', 'Reading CPU flame graphs',
    null,
    'Each box is a stack frame; width is the share of samples, not time order. Look for wide plateaus at the top, which is where CPU is actually spent. Sample for at least 30 seconds under representative load and compare a before and after profile rather than reading one in isolation.',
    ['performance', 'debugging']],
  ['tls-certificate-renewal', 'Automating TLS certificate renewal',
    'Renew certificates automatically well before they expire and alert if renewal stops working.',
    'Use an ACME client to renew when two thirds of the certificate lifetime has passed. Alert when any served certificate is within 14 days of expiry, measured from outside by probing the endpoint, not from the renewal job\'s own logs. Enable OCSP stapling.',
    ['security', 'operations']],
  ['dns-ttl-migrations', 'Lowering DNS TTLs before a migration',
    null,
    'Two days before moving a service, drop the record TTL to 60 seconds so resolvers pick up the change quickly. Cut over, keep the old endpoint serving until traffic to it stops, then raise the TTL again. Some clients cache longer than the TTL, so watch old-endpoint traffic rather than assuming.',
    ['networking', 'operations']],
  ['timestamps-in-utc', 'Storing timestamps in UTC',
    null,
    'Store instants as UTC (or with an explicit offset) and convert to the user\'s time zone only when displaying. Store a local time plus zone name only for future events such as meetings, because zone rules can change. Daylight saving transitions make some local times ambiguous or non-existent.',
    ['time', 'data-modeling']],
  ['unicode-normalization', 'Normalizing Unicode before comparing strings',
    null,
    'The same visible text can have different code point sequences. Normalize to NFC before storing and comparing, and to NFKC plus case folding for identifiers such as usernames. Reject or flag mixed-script identifiers to limit homoglyph spoofing.',
    ['text', 'security']],
  ['money-without-floats', 'Never use floating point for money',
    null,
    'Store amounts as integers in minor units (cents) together with an ISO 4217 currency code, or use a decimal type. Binary floating point cannot represent 0.10 exactly and errors accumulate across sums. Decide the rounding rule (for example banker\'s rounding) once and apply it in one place.',
    ['data-modeling', 'finance']],
  ['pii-redaction-in-logs', 'Redacting personal data from logs',
    'Keep personal data out of logs by allowing only known-safe fields and masking the rest.',
    'Log through a wrapper that drops fields not on an allowlist. Replace email addresses and account numbers with a keyed HMAC so events can still be correlated without exposing the value. Apply the same rules to error messages and stack traces. Keep log retention as short as debugging needs.',
    ['privacy', 'logging']],
  ['deletion-across-backups', 'Honouring data deletion requests across backups',
    'Make deleted user data unrecoverable everywhere, including backups that cannot be edited.',
    'Encrypt each user\'s records with a per-user key held in a key service. To delete, destroy the key: this crypto-shredding makes the data in every backup unreadable without rewriting the backups. Log the deletion request and the key destruction with timestamps for audit.',
    ['privacy', 'data-retention']],
  ['realistic-load-tests', 'Designing realistic load tests',
    'Generate load that resembles production traffic and measure latency in a way that does not hide slow responses.',
    'Use an open workload model that sends requests at a fixed arrival rate regardless of response time. A closed-loop tool that waits for each reply before sending the next suffers from coordinated omission and under-reports tail latency. Replay a production mix of endpoints and payload sizes, and include think time.',
    ['performance', 'testing']],
  ['failover-capacity-headroom', 'Keeping capacity headroom for failover',
    null,
    'Plan for N+1: with three zones, keep each zone below roughly 66% utilisation so the loss of one zone fits on the remaining two. Re-check headroom after every large traffic change and include the time autoscaling needs to add capacity.',
    ['capacity', 'reliability']],
  ['queue-backpressure', 'Applying backpressure when consumers fall behind',
    null,
    'Use bounded queues. When the queue is full, reject new work with a retryable error (503) instead of buffering without limit, which only converts an overload into an out-of-memory crash later. Propagate the signal upstream so producers slow down.',
    ['queues', 'resilience']],
  ['config-validation-at-startup', 'Failing fast on invalid configuration at startup',
    null,
    'Parse and validate all configuration when the process starts, before it accepts traffic. Reject unknown keys, out-of-range numbers and missing required values with an error naming the setting. A service that starts with a bad setting fails later, under load, far from the cause.',
    ['configuration', 'reliability']],
  ['composite-index-column-order', 'Choosing composite index column order',
    null,
    'Put columns used in equality predicates first and the range or sort column last. An index on (tenant_id, created_at) serves WHERE tenant_id = ? ORDER BY created_at; the reverse order does not. Confirm with EXPLAIN ANALYZE and consider a covering index to avoid table lookups.',
    ['database', 'performance']],
  ['n-plus-one-queries', 'Detecting N+1 query patterns',
    null,
    'Loading a list and then lazily loading a relation for each item issues one query per row. Eager-load the relation, or batch the lookups. Add a test that asserts the number of queries for a list endpoint so the pattern cannot quietly return.',
    ['database', 'performance']],
  ['git-bisect-regressions', 'Finding regressions with git bisect',
    null,
    'Mark a known good and a known bad commit and let git bisect binary-search the history. Automate it with git bisect run and a script that exits 0 for good and 1 for bad; exit 125 skips commits that cannot be built.',
    ['debugging', 'version-control']],
  ['flaky-test-quarantine', 'Quarantining flaky tests',
    null,
    'Move a test that fails intermittently into a quarantine suite that still runs but does not block merges, and open an issue with an owner. Automatic retries hide real race conditions, so record the flake rate instead of retrying silently. Delete quarantined tests nobody fixes within a month.',
    ['testing', 'ci']],
  ['risky-change-review-checklist', 'Code review checklist for risky changes',
    null,
    'For changes touching authentication, payments, data deletion or migrations, confirm: the change is behind a flag or can be rolled back, there is a test for the failure path, logs and metrics will show whether it works, and someone other than the author has run it.',
    ['review', 'release']],
];

// Templated distractors. {svc} is the domain's service name, {thing} the
// object it manages, {team} the owning team.
const DOMAINS = [
  ['payments', 'payment service', 'card authorizations', 'payments platform team'],
  ['search', 'search indexing service', 'index shards', 'discovery team'],
  ['identity', 'identity service', 'login sessions', 'identity team'],
  ['notifications', 'notification service', 'push and email messages', 'messaging team'],
  ['billing', 'billing service', 'invoices', 'revenue team'],
  ['inventory', 'inventory service', 'stock reservations', 'supply team'],
  ['analytics', 'analytics pipeline', 'event batches', 'data platform team'],
  ['mobile-sync', 'mobile sync service', 'device change sets', 'mobile team'],
  ['media', 'media transcoding service', 'video renditions', 'media team'],
  ['scheduler', 'job scheduler', 'scheduled jobs', 'workflow team'],
  ['geo', 'geo routing service', 'region assignments', 'edge team'],
  ['chat', 'chat relay', 'conversation streams', 'collaboration team'],
  ['reports', 'report export service', 'export files', 'insights team'],
  ['recommendations', 'recommendation service', 'ranked candidate lists', 'personalization team'],
  ['audit', 'audit trail service', 'audit records', 'compliance team'],
  ['gateway', 'API gateway', 'routed requests', 'platform team'],
  ['storage', 'object storage service', 'stored blobs', 'storage team'],
];

const PRACTICES = [
  ['retry-policy', 'retry policy', ['reliability'],
    'Calls from the {svc} to its dependencies retry at most three times with a growing delay.',
    'Only operations that are safe to repeat are retried; anything that changes {thing} needs a request token.',
    'Each retry is logged with its attempt number so repeated failures are visible.'],
  ['timeout-budget', 'timeout budget', ['reliability'],
    'Every request to the {svc} carries a deadline, and each downstream call gets only the time that remains.',
    'Work on {thing} that cannot finish inside the budget is abandoned rather than completed late.',
    'Default client timeouts are never used because they are usually far too long.'],
  ['logging-conventions', 'logging conventions', ['logging'],
    'The {svc} writes one structured log event per request with the outcome and duration.',
    'Identifiers of {thing} are logged, their contents are not.',
    'Debug logging is enabled per request through a header, never globally in production.'],
  ['metrics-naming', 'metrics naming', ['monitoring'],
    'Metrics emitted by the {svc} use the prefix of the service and units in the name, such as _seconds or _bytes.',
    'Counters for {thing} are monotonic; gauges are only used for current levels.',
    'Labels never contain unbounded values such as user ids.'],
  ['alert-thresholds', 'alert thresholds', ['monitoring'],
    'Alerts for the {svc} fire on symptoms users notice, such as error rate and latency, not on CPU alone.',
    'A backlog of {thing} only pages when it is growing and old, not merely large.',
    'Every alert links a runbook and names the {team} as owner.'],
  ['schema-migration', 'schema migration', ['database'],
    'Schema changes for the {svc} are applied by a migration job before the new version is deployed.',
    'Tables holding {thing} are altered online; long locks are not allowed during business hours.',
    'Every migration has a tested down step or an explicit note that it is irreversible.'],
  ['config-rollout', 'configuration rollout', ['configuration'],
    'Configuration for the {svc} is rolled out region by region, the same way as code.',
    'Settings that affect how {thing} are processed are validated before they are published.',
    'A bad configuration is reverted by publishing the previous version, never by editing hosts.'],
  ['secret-handling', 'secret handling', ['security'],
    'The {svc} reads credentials from the secret manager at startup and on rotation events.',
    'Credentials used to access {thing} are scoped to the minimum permissions required.',
    'Secrets never appear in logs, crash dumps or build output.'],
  ['load-testing', 'load testing', ['performance', 'testing'],
    'The {svc} is load tested before each major release at twice the expected peak.',
    'Test data mimics the real size distribution of {thing}.',
    'Results are compared with the previous release so regressions are caught early.'],
  ['dependency-upgrades', 'dependency upgrades', ['supply-chain'],
    'Libraries used by the {svc} are upgraded on a regular schedule instead of all at once each year.',
    'Upgrades that touch serialization of {thing} get an extra compatibility test.',
    'The {team} reviews release notes for any major version change.'],
  ['capacity-planning', 'capacity planning', ['capacity'],
    'Capacity for the {svc} is reviewed every quarter against the growth forecast.',
    'The volume of {thing} per day is the main driver of the plan.',
    'Headroom is kept so that a single zone failure does not cause overload.'],
  ['incident-runbook', 'incident runbook', ['operations', 'incident'],
    'The runbook for the {svc} starts with how to tell whether users are affected.',
    'It lists safe actions such as pausing intake of {thing} and how to undo them.',
    'Escalation goes to the {team} on-call, then to the platform on-call.'],
  ['data-retention', 'data retention', ['data-retention', 'privacy'],
    'The {svc} keeps {thing} only as long as the documented retention period.',
    'A daily job deletes expired records and reports how many were removed.',
    'Legal holds override the deletion job and are recorded with a reason.'],
  ['backfill-procedure', 'backfill procedure', ['database', 'operations'],
    'Backfills in the {svc} run as resumable jobs that process {thing} in small batches.',
    'The job pauses automatically when the primary database is under pressure.',
    'Progress is reported as a percentage so the {team} can estimate completion.'],
  ['api-versioning', 'API versioning', ['api'],
    'The {svc} versions its public API in the URL path and supports two versions at a time.',
    'Fields describing {thing} are only added, never renamed, within a version.',
    'Breaking changes go into the next version with a migration guide.'],
  ['access-review', 'access review', ['security'],
    'Access to the {svc} production environment is reviewed every quarter.',
    'Permissions to read {thing} are granted to roles, not individuals.',
    'Unused access is revoked automatically after 90 days.'],
  ['dashboards', 'dashboards', ['monitoring', 'observability'],
    'The main dashboard for the {svc} shows request rate, errors and latency at the top.',
    'Panels for {thing} sit below, grouped by dependency.',
    'Dashboards are defined as code and reviewed like any other change.'],
  ['oncall-handoff', 'on-call handoff', ['operations', 'oncall'],
    'The {team} hands over the {svc} pager every Monday with a short written summary.',
    'Open problems with {thing} are listed with their current state and next step.',
    'Silenced alerts are called out so they are not forgotten.'],
];

// Long-body entries (#676 S0): team handbooks of 12 sections, each well over
// 1,500 tokens. Title and semanticSummary are the same for every team except
// the name, so they say nothing about the one technical section ("needle")
// buried in each body. The long-body queries paraphrase that needle, so today's
// summary-only embedding cannot find them; body chunks (#676) can. The needle
// sits after section 4..10, past the first 512 tokens, at a different depth
// per team so a chunk geometry cannot line up with every needle.
//
// [slug, weekday, needle heading, needle paragraph]
const LONG_BODY_TEAMS = [
  ['alder', 'Monday', 'Meeting recordings',
    'Recorded calls are passed through speaker diarization before the transcript is stored. The diarization step clusters voice embeddings into turns and attaches a speaker label to every segment, so the transcript reads as a dialogue. Overlapping speech is marked rather than assigned to one voice, and a recording with more than eight distinct voices falls back to an unlabelled transcript.'],
  ['birch', 'Tuesday', 'Interface colours',
    'Every text colour must meet a contrast ratio of at least 4.5:1 against its background, and 3:1 for large headings and icons. The design tokens are checked by a script that computes relative luminance for each foreground and background pair and fails the build when a pair falls short. Placeholder text and disabled controls are not exempt.'],
  ['cedar', 'Wednesday', 'Bidirectional text',
    'Screens must render correctly in right-to-left scripts such as Arabic and Hebrew. Layouts use logical properties, start and end instead of left and right, so that the whole page mirrors automatically, while phone numbers, code samples and media controls keep their original direction. Bidirectional strings are wrapped in isolation marks so punctuation does not jump to the wrong end.'],
  ['dogwood', 'Thursday', 'Delivery zones',
    'A delivery zone is stored as a polygon of latitude and longitude points. To decide whether a courier is inside it, the zone checker runs a ray-casting point-in-polygon test: count how many polygon edges a horizontal ray from the point crosses, and an odd count means inside. Zones that cross the antimeridian are split in two before testing.'],
  ['elm', 'Friday', 'Photo fingerprints',
    'Uploaded photos are fingerprinted with a perceptual hash computed from a downscaled greyscale copy. Two images whose hashes differ in fewer than six bits are treated as near-duplicates even after resizing, recompression or a small crop. Exact byte hashes are still kept, but they only catch identical files.'],
  ['fir', 'Monday', 'Product codes',
    'Product codes are validated with the GTIN check digit before they are saved. Starting from the right, digits are weighted alternately by three and one and summed, and the check digit is whatever brings the total up to a multiple of ten. A single mistyped digit or two swapped neighbours is caught immediately at entry.'],
  ['ginkgo', 'Tuesday', 'Outgoing mail',
    'Outgoing mail is sent only from domains with SPF, DKIM and DMARC records in place. SPF lists the servers allowed to send, DKIM signs each message so tampering is detectable, and the DMARC policy starts at monitoring, moves to quarantine and ends at reject once the aggregate reports are clean.'],
  ['hazel', 'Wednesday', 'Sign-in secrets',
    'Account login secrets are stored as Argon2id hashes with a per-user salt, at least 64 MiB of memory and three iterations. The parameters are stored with each hash so they can be raised later; a stored hash with weaker parameters is upgraded the next time its owner signs in successfully.'],
  ['juniper', 'Thursday', 'Matching customer records',
    'Customer records are matched with Jaro-Winkler similarity on normalised surnames, which rewards strings that share a common prefix. Pairs scoring above 0.92 are merged automatically, pairs between 0.85 and 0.92 go to a manual check, and anything lower is kept separate.'],
  ['larch', 'Friday', 'Preview images',
    'Preview thumbnails use saliency-based cropping: a detector scores which regions of the picture draw attention, faces first, and the crop window is placed to keep the highest-scoring region. A centre crop is used only when the detector finds nothing above its confidence threshold.'],
  ['maple', 'Monday', 'Partner callbacks',
    'Incoming partner callbacks carry an HMAC-SHA256 signature over the timestamp and raw payload. The handler recomputes the signature with the shared secret, compares it in constant time, and rejects anything whose timestamp is more than five minutes old so a captured callback cannot be replayed later.'],
  ['oak', 'Tuesday', 'Training data',
    'Training sets are assembled with point-in-time joins: each label row is joined only to feature values that were known at the moment of that label. Joining the latest values instead leaks information from the future into training and produces a model that looks excellent offline and disappoints in production.'],
  ['pine', 'Wednesday', 'Store distances',
    'Distances between stores and shoppers are computed with the haversine formula on latitude and longitude in radians, using a mean earth radius of 6,371 km. Flat Euclidean distance on raw degrees is wrong by a wide margin away from the equator and is not allowed anywhere in the code base.'],
  ['poplar', 'Thursday', 'Dialogs and the keyboard',
    'Modal dialogs implement a focus trap: while a dialog is open, the Tab key cycles only through its controls, Escape closes it, and focus returns to the element that opened it. Without the trap, keyboard-only visitors tab into the page behind the dialog and lose their place.'],
  ['rowan', 'Friday', 'Spreadsheet exports',
    'Spreadsheet exports guard against formula injection: any cell that begins with an equals sign, plus, minus or at sign is prefixed with a single quote before it is written. Otherwise a value typed into a form can run as a formula, or launch a command, when an analyst opens the exported file.'],
  ['spruce', 'Monday', 'Break-glass key',
    'The break-glass master key is split with Shamir\'s secret sharing into five shares, any three of which reconstruct it. Shares are held by different people in different locations, and reconstruction happens only on an offline machine during a recorded ceremony.'],
  ['sycamore', 'Tuesday', 'Audio levels',
    'Every audio episode is loudness-normalised to an integrated target of -16 LUFS with true peaks kept below -1 dBTP before publication. Normalising by peak level alone leaves quiet and loud episodes sounding very different, which listeners notice when episodes play back to back.'],
  ['tamarack', 'Wednesday', 'Debug samples',
    'Debug samples are drawn from the event stream with reservoir sampling: keep the first k events, then let the n-th event replace a random slot with probability k/n. Every event has the same chance of ending up in the sample without the length of the stream being known in advance.'],
  ['walnut', 'Thursday', 'Uploaded archives',
    'Uploaded archives are expanded with hard limits on total extracted size, number of entries and compression ratio, which defends against decompression bombs. Extraction stops with an error as soon as any limit is crossed, and entries whose paths escape the target directory are rejected.'],
  ['willow', 'Friday', 'Concurrent edits',
    'Edits to shared records use optimistic concurrency with ETags: a read returns the current ETag, and the update sends it back in an If-Match header. If someone else changed the record in between, the server answers 412 and the editor reloads and reapplies their change instead of silently overwriting the other edit.'],
];

// Process boilerplate every handbook shares. {team} is "Team <Name>",
// {channel} the team's chat channel, {day} its weekday. Kept clear of the
// needles' vocabulary so a needle is the only place its concept appears.
const HANDBOOK_SECTIONS = [
  ['How we plan', [
    '{team} plans in six-week cycles, and each cycle starts with a short written pitch for every piece of work.',
    'A pitch names the problem, the appetite in weeks, and the parts that are explicitly out of scope.',
    'Pitches are read silently at the start of the planning session so that everyone has the same context.',
    'The group then picks what fits the cycle and writes down what it chose not to do and why.',
    'Nobody is assigned more than two pitches at a time, because switching between them costs more than it saves.',
    'Unplanned work that arrives mid-cycle goes into a visible list instead of interrupting someone quietly.',
    'The list is read every {day}, and anything still sitting there after two weeks is either scheduled or dropped.',
    'At the end of a cycle there is a two-week cool-down for tidying, small fixes and exploration.',
    'Plans are written in the shared notes space so that people outside {team} can see what is coming.']],
  ['Writing things down', [
    '{team} prefers written proposals over meetings for any decision that will be hard to undo.',
    'A proposal states the context, the options considered, the choice, and the consequences the authors expect.',
    'Comments are left inline, and the author resolves each one with either a change or a short reply.',
    'Decisions are recorded in a numbered log, and a later decision that reverses one links back to it.',
    'Notes from every meeting are posted in the {channel} channel within a day, with owners next to each action.',
    'If something was agreed out loud but never written down, the team treats it as not yet agreed.',
    'Diagrams are kept as text next to the code so they can be edited and compared like any other file.',
    'Long documents open with a summary of no more than five sentences for readers in a hurry.',
    'Outdated pages are marked as archived rather than deleted, so old links still explain what happened.']],
  ['Working hours and communication', [
    'Members of {team} work across several time zones, so the core overlap is two hours in the middle of the day.',
    'Questions that can wait go to the {channel} channel; anything urgent goes to the person directly.',
    'Nobody is expected to answer outside their own working hours, and status indicators are kept up to date.',
    'Video calls have an agenda posted beforehand, and a call without one can be declined politely.',
    'Recurring meetings are reconsidered every quarter, and any that no longer earn their time are cancelled.',
    'The weekly sync happens on {day} and lasts at most thirty minutes.',
    'Demos of finished work are recorded so that people in other time zones can watch them later.',
    'When a thread grows past twenty replies, someone summarises it and moves the decision into a document.',
    'Holidays and absences go on the shared calendar at least two weeks ahead whenever possible.']],
  ['Code changes', [
    'Every change to code owned by {team} is proposed as a small pull request with a clear description.',
    'A description explains why the change is needed, not only what it does, and links the related ticket.',
    'Pull requests aim to stay under four hundred changed lines so a reader can hold them in their head.',
    'At least one teammate approves a change before it merges, and the author merges it themselves.',
    'Reviewers comment on behaviour and design first, and leave formatting to the automatic formatter.',
    'A comment marked as a nit is optional, and the author may ignore it without discussion.',
    'Work in progress is opened as a draft so that early feedback does not block the author.',
    'Large refactors are split into a sequence of changes that each leave the code working.',
    'The main branch must always build, and a broken build is fixed or reverted before anything else merges.']],
  ['Testing', [
    '{team} writes tests next to the code they cover, and a change without tests needs a sentence explaining why.',
    'Unit tests run in under a minute on a laptop so that people actually run them before pushing.',
    'Slower integration tests run in the pipeline and their results are posted on the pull request.',
    'A test that needs a real network connection is labelled as such and kept out of the fast suite.',
    'Test data is built by small helper functions rather than copied from production.',
    'When a bug is found, the first commit of the fix adds a test that fails without it.',
    'Coverage numbers are watched as a trend, not treated as a target to be met at any cost.',
    'Snapshot tests are read line by line when they change, never accepted in bulk.',
    'The team spends part of every cool-down deleting tests that no longer protect anything.']],
  ['Shipping', [
    '{team} ships small changes several times a day rather than batching them into large drops.',
    'Every merge to the main branch is built once, and the same artifact moves through each environment.',
    'New behaviour is hidden behind a toggle until the owner is satisfied that it works.',
    'Shipping is avoided late on {day} and on the day before a public holiday.',
    'The person who merged a change watches the dashboards for half an hour after it goes live.',
    'If something looks wrong, undoing the change comes first and investigating comes second.',
    'A short note in the {channel} channel announces anything that customers will notice.',
    'Changes that touch shared infrastructure are scheduled with the owning team in advance.',
    'Each environment shows which commit it is running so nobody has to guess.']],
  ['On-call', [
    '{team} keeps a weekly on-call rotation, with handover at the start of the working day on {day}.',
    'The person on call has no planned project work that week and spends spare time on small fixes.',
    'Every alert that pages someone must have a written runbook entry that says what to check first.',
    'An alert that fires without needing action twice in a week is tuned or removed.',
    'If the on-call engineer is unsure, they escalate early; nobody is criticised for asking for help.',
    'Pages outside working hours earn time off later that fortnight.',
    'At handover, the outgoing engineer lists open problems and anything they silenced.',
    'New members shadow two rotations before they hold the pager alone.',
    'The rotation is published a quarter ahead so that swaps can be arranged early.']],
  ['Onboarding', [
    'A new member of {team} gets a buddy who is not their manager for their first six weeks.',
    'During the first week the goal is a small change merged to the main branch, not a big project.',
    'The onboarding checklist covers laptop setup, access requests and the main architecture overview.',
    'Newcomers are encouraged to fix anything confusing they find in the onboarding guide.',
    'Each new member meets every teammate one to one during their first fortnight.',
    'The buddy reads the newcomer\'s first few pull requests and explains the unwritten conventions.',
    'After six weeks the newcomer writes down what surprised them, and the guide is updated.',
    'Access is granted through groups so that nobody has to file a dozen separate tickets.',
    'Questions are welcome in the {channel} channel, and no question is considered too basic.']],
  ['Ownership and boundaries', [
    '{team} keeps a list of the components it owns, with a named primary and backup for each.',
    'Asks from other teams arrive through a single intake form so that nothing gets lost.',
    'The intake form is triaged twice a week and every item receives an answer within five working days.',
    'Components without a clear owner are raised at the architecture forum.',
    'When {team} depends on another team, the expectations are written down in a short agreement.',
    'Shared libraries changed by {team} get a changelog entry describing anything that behaves differently.',
    'Before taking on a new component the team checks it has the capacity to look after it properly.',
    'Retired components are removed completely, including their dashboards and alerts.',
    'Ownership changes are announced in the {channel} channel and recorded in the component list.']],
  ['Retrospectives', [
    '{team} holds a retrospective at the end of every cycle, facilitated by a different person each time.',
    'The retrospective looks at what helped, what got in the way and what to try next.',
    'Each retrospective ends with no more than three actions, each with a single owner.',
    'Actions from the previous retrospective are checked first, before new topics are raised.',
    'Topics are collected anonymously beforehand so that quieter members are heard.',
    'The facilitator keeps time and stops any discussion that turns into blame.',
    'Notes are shared with the whole team, but individual comments are not attributed.',
    'Twice a year the team looks back across all its retrospectives for recurring themes.',
    'An experiment that did not work is still written up, because the lesson is worth keeping.']],
  ['Hiring and interviews', [
    '{team} interviews with a structured loop so that every candidate is assessed on the same skills.',
    'Interviewers write their feedback independently before reading anyone else\'s notes.',
    'The practical exercise is a small, realistic task rather than a puzzle.',
    'Candidates are told the format in advance and may ask for adjustments.',
    'Every interviewer completes training and shadows two interviews before leading one.',
    'The debrief focuses on evidence from the interviews, not on general impressions.',
    'A decision is sent to the candidate within a week, whatever the outcome.',
    'Feedback from candidates about the process is collected and read every quarter.',
    'Referrals go through exactly the same loop as every other application.']],
  ['Learning and growth', [
    'Every member of {team} has a few hours each week for learning that is not tied to current work.',
    'Short internal talks happen on {day} afternoons and are open to anyone in the company.',
    'Engineers rotate into unfamiliar parts of the code base on purpose to spread knowledge.',
    'Conference budgets are shared fairly, and attendees write a short summary of what they learned.',
    'Pairing is encouraged for tricky problems and for teaching, not as a permanent arrangement.',
    'Career conversations happen every quarter and are separate from performance discussions.',
    'The team keeps a reading list of articles and books that shaped how it works.',
    'Mentoring outside the team is recognised as real work and counted in planning.',
    'Mistakes are discussed openly so that the whole group learns from them.']],
];

function handbookEntry([slug, day, needleHeading, needle], i) {
  const name = `Team ${capitalize(slug)}`;
  const vars = s => s.replace(/\{team\}/g, name).replace(/\{channel\}/g, `${slug}-eng`).replace(/\{day\}/g, day);
  const needleAfter = 4 + (i % 7);
  const sections = [];
  HANDBOOK_SECTIONS.forEach(([heading, sentences], si) => {
    const r = (i + si) % sentences.length;
    const rotated = [...sentences.slice(r), ...sentences.slice(0, r)].map(vars);
    sections.push(`## ${heading}\n\n${rotated.slice(0, 5).join(' ')}\n\n${rotated.slice(5).join(' ')}`);
    if (si + 1 === needleAfter) sections.push(`## ${needleHeading}\n\n${needle}`);
  });
  const categories = ['team-handbook', 'process'];
  return {
    id: `team-${slug}-handbook`,
    title: `${name} engineering handbook`,
    semanticSummary: `How ${name} plans its work, writes things down, reviews and ships code changes, runs on-call, and onboards new engineers.`,
    body: sections.join('\n\n'),
    priority: 60 + (i % 20),
    audience: 'all',
    requirement: 'recommended',
    categories,
    primaryCategory: categories[0],
    contentType: 'knowledge',
    owner: OWNER,
  };
}

function fill(template, d) {
  return template.replace(/\{svc\}/g, d[1]).replace(/\{thing\}/g, d[2]).replace(/\{team\}/g, d[3]);
}

function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

export function buildCatalog() {
  const entries = [];
  ANCHORS.forEach(([id, title, summary, body, categories], i) => {
    const e = {
      id, title, body,
      priority: 20 + (i % 50),
      audience: 'all',
      requirement: 'recommended',
      categories,
      primaryCategory: categories[0],
      contentType: i % 5 === 0 ? 'knowledge' : 'instruction',
      owner: OWNER,
    };
    if (summary) e.semanticSummary = summary;
    entries.push(e);
  });
  DOMAINS.forEach((d, di) => {
    PRACTICES.forEach(([pid, pname, pcats, s1, s2, s3], pi) => {
      const categories = [d[0], ...pcats];
      const e = {
        id: `${d[0]}-${pid}`,
        title: `${capitalize(d[1])}: ${pname}`,
        body: [s1, s2, s3].map(s => fill(s, d)).join(' '),
        priority: 40 + ((di + pi) % 50),
        audience: 'all',
        requirement: 'recommended',
        categories,
        primaryCategory: categories[0],
        contentType: 'instruction',
        owner: OWNER,
      };
      // Two of every three distractors carry a summary, mirroring a catalog
      // where only some authors wrote one.
      if ((di + pi) % 3 !== 0) e.semanticSummary = fill(s1, d);
      entries.push(e);
    });
  });
  LONG_BODY_TEAMS.forEach((t, i) => entries.push(handbookEntry(t, i)));
  const ids = new Set();
  for (const e of entries) {
    if (ids.has(e.id)) throw new Error(`duplicate fixture id: ${e.id}`);
    ids.add(e.id);
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id));
}

function main() {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf('--out');
  const out = outIdx >= 0 ? path.resolve(argv[outIdx + 1]) : path.join(REPO_ROOT, 'eval', 'fixture', 'catalog.json');
  const catalog = buildCatalog();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
  process.stdout.write(`[build-fixture] wrote ${catalog.length} entries -> ${path.relative(REPO_ROOT, out)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
