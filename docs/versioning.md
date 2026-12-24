# Versioning

How index-server numbers its releases, what a version promises, and how instruction `version`
fields behave when you add or overwrite entries.

## Semantic Versioning

This project follows Semantic Versioning (SemVer): MAJOR.MINOR.PATCH

- MAJOR: Backward-incompatible protocol or contract changes (tool method response shape, removed fields).
- MINOR: Backward-compatible feature additions (new tools, new optional response fields) or performance improvements.
- PATCH: Backward-compatible bug fixes; documentation-only changes may share a patch bump when releasing other fixes; docs-only can aggregate until next functional release.

## Tool Contract Stability Labels

- experimental: Subject to change; no stability guarantee.
- stable: Version-locked; breaking changes require a MAJOR bump.

Promotion Path: experimental -> stable (after: test coverage, schema, documented examples, usage in at least 1 integration).

## Changelog Conventions

CHANGELOG.md entries grouped per version with date (UTC) and categories:

- Added
- Changed
- Fixed
- Deprecated
- Removed
- Security

Example skeleton:

```markdown
## [0.2.0] - 2025-08-24
### Added
- New tool: usage_track

### Fixed
- Handle invalid JSON gracefully in loader.
```

## Breaking Change Process

1. Mark the field or tool as deprecated in documentation and responses (for example `deprecated: true`, or a warning field such as `index_remove`'s `defaultBehaviorChangeWarning`).
2. Provide the alternative for at least one MINOR release.
3. Remove it in the next MAJOR release.

## Version Source of Truth

`package.json` `version` is canonical; `health_check` reports it, and `CHANGELOG.md` records each release.

## Instruction Version Semantics

### Strict SemVer Enforcement (Create & Update)

All supplied `version` values on `index_add` (create or overwrite) must match `MAJOR.MINOR.PATCH` exactly (`^\d+\.\d+\.\d+$`); pre-release and build metadata are rejected. Measured on 1.50.0: `1.0` is rejected with `invalid_semver`, and `1.0.0-beta` with `invalid_instruction` (the schema pattern). Other malformed versions (e.g., `2`, `1.0.0+bad+extra`) are rejected with one of those two errors.

Rationale:

- Prevents non-linear version lineage that complicates deterministic governance hashing.
- Ensures changeLog entries map 1:1 to a valid semantic version.

### Auto Patch Bump Logic

If body content changes and caller omits a `version`, server auto-increments PATCH. ChangeLog entry summary includes an auto-bump note. Body change with same or lower explicit version -> `version_not_bumped` error.

### Metadata-Only Overwrite Hydration

When `overwrite:true` and the caller omits `body` (and optionally `title`), server hydrates existing body/title from the on-disk record **before** validation. This allows governance-only edits (priority, owner, classification, version bump) without resending full content.

Implications:

- Returned flags: `overwritten:true` when existing record modified even if body unchanged.
- An edit that leaves the body alone (metadata, `rationale`, `changeLog`) needs no bump: `version` omitted or equal to the stored one is accepted, a higher one is a bump, a lower one returns `version_not_bumped`. Supply a higher version when the change is semantically meaningful.
- `changeLog` counts as a change: an overwrite whose only change is `changeLog` is written. The incoming list is compared with the stored one in order after the repair rule below (`version` and `summary` always, `changedAt` only when the incoming entry has an ISO timestamp), so re-sending the stored list unchanged is `skipped: true`.

### Content-Type Taxonomy

The instruction schema defines the canonical `contentType` enum as `agent`,
`skill`, `instruction`, `prompt`, `workflow`, `knowledge`, `template`, and
`integration`. Runtime input validation, search filters, and tool schemas use
the same enum. Records with values outside the canonical taxonomy fail
validation and are handled by the existing rejection/quarantine paths.

### ChangeLog Repair & Normalization

Malformed `changeLog` arrays (wrong shapes, missing fields) are silently repaired:

- Invalid entries dropped.
- Missing initial entry synthesized from current version.
- Ensures final element corresponds to authoritative version.

### Overwrite Flag Accuracy

`overwritten:true` now reflects any successful overwrite intent where the record existed pre-call (including metadata-only version increments). This improves mutation telemetry reliability for governance analytics.

### Client Guidance Summary

| Scenario | Provide Version? | Provide Body? | Outcome |
| ---------- | ------------------ | --------------- | --------- |
| First create | Optional (default 1.0.0) | Required | Created 1.0.0 |
| Body edit, no version | Omitted | New body | Auto bump PATCH |
| Body edit, same version | Same | New body | Error: version_not_bumped |
| Metadata-only change, higher version | Higher | Omitted | Hydrate + overwrite |
| Metadata-only change, no version | Omitted | Omitted | No version bump; governance fields updated (no ChangeLog append) |
| Metadata-only change, same version | Same | Omitted | Overwrite, no version bump |
| Metadata-only change, lower version | Lower | Omitted | Error: version_not_bumped |
| `changeLog`-only change | Omitted or same | Omitted | Overwrite, no version bump |
| Malformed version | Invalid | Any | Error: invalid_semver |
