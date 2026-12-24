# Schemas

JSON Schemas for persisted and exchanged objects, plus two generated data files.

| File | Description |
|------|-------------|
| `instruction.schema.json` | Canonical instruction entry (record `schemaVersion` 6 to 10). Also returned by the `index_schema` tool. |
| `feedback-entry.schema.json` | Feedback subsystem persistent record. |
| `graph-export-v2.schema.json` | `graph_export` response with `enrich: true` (graph schema v2). |
| `manifest.schema.json` | The index manifest file (`snapshots/index-manifest.json`); see `docs/manifest.md`. |
| `mcp.claude.schema.json`, `mcp.copilot-cli.schema.json`, `mcp.vscode.schema.json` | MCP client configuration files that the setup wizard and `--mcp-validate` check. |
| `mcp.indexServerEnv.schema.json` | The `env` block of an index-server MCP server entry. |
| `usage-event.schema.json`, `usage-batch.schema.json`, `usage-buckets.schema.json` | Usage event, batch and temporal bucket shapes. Not read by the server in 1.50.0; kept for external tooling. |
| `manifest.json` | Generated: the list of TypeScript types exported as JSON Schema under `json-schema/`. |
| `index-server.code-schema.json` | Generated: an inventory of source files, exports and types. |
| `json-schema/` | Generated per-type schemas (instruction model and session persistence). Not included in the npm package. |

The schemas are draft-07. The two generated `.json` data files are not schemas and have no `$schema`.
Internal references use relative `$ref` where applicable.
