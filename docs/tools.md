# Index - Tools API Reference

Every MCP tool Index Server registers: what it does, its parameters and responses, and which tier
lists it.

**Protocol:** Model Context Protocol (MCP) v1.0+  
**Transport:** JSON-RPC 2.0 over stdio, REST bridge via dashboard HTTP(S)  
**Server version:** see `package.json` — this document tracks the tool registry, not a release.  
**Currency:** the [Tool Inventory](#tool-inventory-authoritative-reference) below is generated from
`src/services/toolRegistry.ts` and gated by `npm run contract:tools`. The surrounding prose is
hand-written and dated by git history.

## 📖 Overview

the index provides a comprehensive instruction index management system through the Model Context Protocol. This document serves as the complete API reference for all available tools, following enterprise standards for security, reliability, and ease of integration.

### 🎯 Key Features

* **Protocol Compliance**: Full MCP SDK v1.0+ compatibility
* **Enterprise Security**: Mutation controls and audit logging
* **Governance Ready**: Built-in versioning and change tracking
* **Developer Friendly**: Comprehensive error handling and diagnostics
* **Feedback Subsystem**: MCP tool for structured client feedback (submit only; dashboard CRUD via operator HTTP API)
* **Structured Tracing (1.1.2+)**: Rotated JSONL trace lines `[trace:category[:sub]] { json }` for reliable test parsing
* **Schema-Aided Add Failures**: Inline JSON Schema returned on early structural `index_add` errors (1.1.0+)

### 🤖 Agent Graph Strategy Reference

For how an agent should consume `graph_export` (start sparse, expand on demand, cache by governance hash, rank locally), see [graph.md](graph.md).

## 🏗️ Architecture Overview

```mermaid
---
config:
    layout: elk
---
graph TB
    subgraph "MCP Client Environment"
        C[MCP Client<br/>VS Code / Claude Desktop]
        A[AI Assistant<br/>Claude / GPT]
    end
    
    subgraph "Index"
        D[JSON-RPC Handler<br/>stdio transport]
        E[Dispatcher Engine<br/>index_dispatch]
        F[Index Manager<br/>CRUD operations]
        G[Security Layer<br/>Mutation controls]
        H[Governance Engine<br/>Version & compliance]
    end
    
    subgraph "Data Layer"
        I[Catalog<br/>SQLite database or JSON files]
        J[Usage Metrics<br/>Tracking & analytics]
        K[Audit Logs<br/>Change tracking]
    end
    
    C <--> D
    A <--> C
    D --> E
    E --> F
    E --> G
    E --> H
    F --> I
    G --> J
    H --> K
    
    style C fill:#1f6feb
    style D fill:#238636
    style E fill:#da3633
    style F fill:#fb8500
    style G fill:#8b5cf6
    style H fill:#f85149
```

## 🔧 Transport & Protocol

### JSON-RPC 2.0 Specification

the index implements JSON-RPC 2.0 strictly following the [MCP Protocol Specification](https://spec.modelcontextprotocol.io/).

#### Request Format

Every tool is called with the MCP method `tools/call`; the tool name and its arguments go in
`params`. Sending a tool name as the JSON-RPC method (for example `"method": "index_dispatch"`)
returns `-32601 Method not found`.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "index_dispatch", "arguments": { "action": "list", "limit": 10 } }
}
```

#### Response Format

A tool result is an MCP content array whose first item is the JSON result as text:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": { "content": [ { "type": "text", "text": "{\n  \"hash\": \"…\",\n  \"count\": 2,\n  \"items\": [ … ] }" } ] }
}
```

The request and response examples in the rest of this document show only the `arguments`
object and the parsed JSON text.

### 🚀 Connection Lifecycle

```mermaid
---
config:
    layout: elk
---
sequenceDiagram
    participant C as MCP Client
    participant S as Index Server
    
    Note over C,S: Initialization Phase
    C->>S: initialize request
    Note right of S: Validate client capabilities
    S-->>C: initialize response
    
    Note over C,S: Ready State
    C->>S: tools/call index_dispatch
    Note right of S: Process tool request
    S-->>C: tool response
    
    C->>S: Additional tool calls...
    S-->>C: Responses...
    
    Note over C,S: Shutdown Phase
    C->>S: close stdin
    Note right of S: Flush pending writes and exit
```

### 🔒 Security & Environment Controls

#### Environment Variables

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `INDEX_SERVER_MUTATION` | Boolean | `1` | Write operations are enabled by default; set `0` for an explicit read-only runtime |
| `INDEX_SERVER_MESSAGING_ENABLED` | Boolean | `1` | Inter-agent messaging subsystem. Set `0` to remove all `messaging_*` MCP tools from `tools/list`, skip the dashboard REST routes, and hide the Messaging tab. |
| `INDEX_SERVER_VERBOSE_LOGGING` | Boolean | `0` | Enable detailed logging to stderr |
| `INDEX_SERVER_LOG_FILE` | Path | `1` (all profiles) | File logging; `1` means `logs/mcp-server.log` under the state root |
| `GOV_HASH_TRAILING_NEWLINE` | Boolean | `0` | Governance hash compatibility mode |

The full list of settings is in [configuration.md](configuration.md).

#### Security Model

```mermaid
---
config:
    layout: elk
---
graph TD
    A[Incoming Request] --> B{Mutation Required?}
    B -->|No| C[Process Read Operation]
    B -->|Yes| D{INDEX_SERVER_MUTATION=0?}
    D -->|Yes| E[Refused<br/>mutation_blocked]
    D -->|No| F[Validate Request Schema]
    F --> G{Valid Schema?}
    G -->|No| H[Return Error -32602<br/>Invalid Params]
    G -->|Yes| I[Execute Mutation]
    I --> J[Audit Log Entry]
    C --> K[Return Result]
    J --> K
    
    style E fill:#f85149
    style H fill:#f85149
    style A fill:#238636
    style K fill:#238636
```

## 🛠️ Tools Reference

### Primary Tool: `index_dispatch`

The main entry point for instruction index operations. One tool, routed by `action`.
`index_dispatch {"action":"capabilities"}` returns every action, the full search `fields` schema,
and the parameter text for each action.

#### Base Request Structure

```json
{ "name": "index_dispatch", "arguments": { "action": "<action>", "...": "action-specific parameters" } }
```

Actions: `list`, `listScoped`, `get`, `getEnhanced`, `search`, `query`, `categories`, `diff`,
`export`, `dir`, `listArchived`, `getArchived`, `listRevisions`, `getRevision`, `diffRevisions`,
`revisionStatus`, `add`, `import`, `patch`, `remove`, `reload`, `groom`, `repair`, `enrich`,
`governanceHash`, `governanceUpdate`, `health`, `inspect`, `archive`, `restore`, `purgeArchive`,
`restoreRevision`, `pruneRevisions`, `capabilities`, `batch`, `manifestStatus`, `manifestRefresh`,
`manifestRepair`, `bootstrapRequest`, `bootstrapConfirm`. An unknown action fails with `-32601`.

#### When a write is refused

Through `index_dispatch`, a refused write is a normal result, not a JSON-RPC error, and nothing is
written:

```json
{ "error": "mutation_blocked", "reason": "mutation_disabled", "target": "add", "mutationEnabled": false, "mutationHint": "INDEX_SERVER_MUTATION=0 makes this an explicit read-only runtime …" }
```

| `reason` | Cause | What to do |
|----------|-------|------------|
| `mutation_disabled` | The server runs with `INDEX_SERVER_MUTATION=0` | Restart without it. Calling a write tool directly (for example `index_add`) under this setting fails with `-32601` instead. |
| `bootstrap_confirmation_required` | First-write confirmation: the catalog holds only the bootstrap seed entries and no one has confirmed writes yet | `index_dispatch {"action":"bootstrapRequest","rationale":"…"}` returns a one-time token; after the user approves, `index_dispatch {"action":"bootstrapConfirm","token":"…"}`; then retry. The extended `bootstrap` tool (`request`, `confirm`, `status`) does the same. |
| `reference_mode_read_only` | The server runs in reference mode (`INDEX_SERVER_REFERENCE_MODE=1`) | Reference catalogs are read-only by design |

Reference mode and first-write confirmation apply to the 17 tools that change the catalog
(`CATALOG_WRITE_TOOLS` in `src/services/mutationGate.ts`), whether called directly or through
`index_dispatch`: `index_add`, `index_import`, `index_patch`, `index_remove`, `index_groom`,
`index_repair`, `index_enrich`, `index_governanceUpdate`, `index_normalize`, `index_archive`,
`index_restore`, `index_purgeArchive`, `index_restoreRevision`, `index_pruneRevisions`,
`promote_from_repo`, `manifest_refresh` and `manifest_repair`. `usage_track`, feedback and
messaging are not catalog writes and stay available in reference mode.

The `bootstrap` tool is in the extended tier, and `tools/list` does not add it while
confirmation is pending: a default client lists the same six tools. Confirmation therefore goes
through `index_dispatch` (`bootstrapRequest`, `bootstrapConfirm`), which every client lists. The
token is returned to the calling agent, so first-write confirmation is a prompt for the agent to
ask its user, not a lock; use `INDEX_SERVER_MUTATION=0` to stop writes.

### 📖 Read Operations

#### `list` - List Instructions

**Purpose**: Page through active entries, optionally filtered by category or content type
**Mutation**: No

```typescript
// Request
{
  "action": "list",
  "category"?: string,      // one category, case-insensitive
  "contentType"?: string,
  "limit"?: number,         // default 50 (INDEX_SERVER_DEFAULT_PAGE_SIZE); 0 returns every entry
  "offset"?: number,
  "includeBody"?: boolean,  // default false: items omit body
  "expectId"?: string       // put this id first; reload once if it is missing (see the recovery guide)
}

// Response
{ "hash": string, "count": number, "items": InstructionEntry[] }
```

**Example** (`{"action":"list","category":"release","limit":10}`), trimmed:

```json
{ "hash": "cf266661…", "count": 1, "items": [ { "id": "deploy-checklist", "title": "Deploy checklist", "priority": 20,
  "categories": ["docs","release"], "primaryCategory": "docs", "schemaVersion": "10", "version": "1.0.0", "contentRevision": 1, "…": "…" } ] }
```

`list` is not usage-tracked.


#### `get` - Retrieve Single Instruction

**Purpose**: Fetch one entry by id, optionally a window of its body
**Mutation**: No (records one retrieval when usage tracking is on)

```typescript
// Request
{
  "action": "get",
  "id": string,
  "bodyOffset"?: number,      // start, in UTF-16 code units
  "bodyLimit"?: number,       // window length
  "includeArchived"?: boolean // also look in the archive
}

// Response
{ "hash": string, "item": InstructionEntry, "bodyPagination"?: { "offset", "length", "totalBodyLength", "hasMore", "nextOffset" } }
| { "notFound": true, "id": string, "hint": string, "example": object }
```

With `{"action":"get","id":"deploy-checklist","bodyOffset":0,"bodyLimit":12}` the item's `body` is
`"Run the smok"` and the response carries
`"bodyPagination": { "offset": 0, "length": 12, "totalBodyLength": 40, "hasMore": true, "nextOffset": 12 }`.


#### `search` - Text and Structural Search

**Purpose**: Search instructions by keywords, phrase input, and/or structural predicates.
`index_search` is the primary search tool and returns ids; `index_dispatch` `search` takes the same
parameters and also returns the matching entries.
**Mutation**: No (the top 3 results are recorded as impressions when usage tracking is on)

```typescript
// Request (index_search arguments; index_dispatch adds "action": "search")
{
  "q"?: string,                 // phrase alias (index_search also accepts "query")
  "keywords"?: string[] | string, // tokens; mutually exclusive with searchString
  "searchString"?: string,      // phrase, at most 500 chars; mutually exclusive with keywords
  "fields"?: SearchFields,      // structural predicates; may be used without text input
  "contentType"?: string,
  "limit"?: number,             // index_search: 1-100, default 50
  "includeCategories"?: boolean, // default false
  "caseSensitive"?: boolean,
  "mode"?: "keyword" | "regex" | "semantic"  // default: semantic when INDEX_SERVER_SEMANTIC_ENABLED=1, otherwise keyword
}

// index_search response
{
  "results": [ { "instructionId": string, "relevanceScore": number, "matchedFields": string[] } ],
  "totalMatches": number,
  "query": { "keywords": string[], "searchString"?: string, "fields"?: SearchFields, "mode": string,
             "limit": number, "includeCategories": boolean, "caseSensitive": boolean },
  "executionTimeMs": number,
  "autoTokenized"?: boolean,    // a phrase was split into words
  "hints"?: string[],           // on zero results
  "_meta"?: { "afterRetrieval": string[] },  // on results: call usage_track / feedback_submit
  "semanticFallback"?: {        // semantic search was requested, keyword mode answered
    "usedMode": "keyword",
    "reason": "model_not_cached_local_only" | "semantic_search_failed",
    "message": string,
    "setting"?: string          // e.g. "INDEX_SERVER_SEMANTIC_LOCAL_ONLY=0"
  }
}

// index_dispatch search response
{ "hash": string, "count": number, "totalMatches": number, "items": InstructionEntry[] /* without body */,
  "results": [ ... ], "query": { ... }, "autoTokenized"?: boolean, "hints"?: string[] }
```

**Example** (`index_search {"keywords":["release"]}`):

```json
{ "results": [ { "instructionId": "doc-audit-a", "relevanceScore": 4.393, "matchedFields": ["semanticSummary","body"] } ],
  "totalMatches": 1,
  "query": { "keywords": ["release"], "mode": "keyword", "limit": 50, "includeCategories": false, "caseSensitive": false },
  "executionTimeMs": 0.79 }
```

`semanticFallback` appears only when semantic search was requested (`mode: "semantic"`, or no
mode with `INDEX_SERVER_SEMANTIC_ENABLED=1`) and could not run, so keyword mode answered.
`model_not_cached_local_only` means the model is not in the cache and
`INDEX_SERVER_SEMANTIC_LOCAL_ONLY` blocks downloading it; `setting` names the change. Any other
failure is `semantic_search_failed`, and the error is in the server log.

**Search Modes**:
- **keyword**: ranks entries that match any query word (BM25), matching at the start of a word and ignoring English stopwords. A phrase is split into words.
- **regex**: Full regex pattern matching (e.g., `"deploy|release"`, `"Type[Ss]cript"`). Patterns are capped at 200 chars and screened for catastrophic backtracking before execution.
- **semantic**: Embedding similarity. Requires `INDEX_SERVER_SEMANTIC_ENABLED=1`; with it off, `mode:"semantic"` fails with `-32602 Search failed: Semantic search mode is disabled`. When the model cannot be loaded, search falls back to keyword mode. Configure the model with `INDEX_SERVER_SEMANTIC_MODEL` (default `Xenova/all-MiniLM-L6-v2`).
  - `INDEX_SERVER_SEMANTIC_DEVICE`: `cpu` (default), `cuda` (NVIDIA) or `dml` (DirectML on Windows). A device that is not available falls back to `cpu` with one WARN.
  - `INDEX_SERVER_SEMANTIC_LOCAL_ONLY`: `1` (default) blocks model downloads, so the model must already be cached.


**Phrase input (`searchString`)**:

`searchString` is a convenience parameter for callers that have one phrase instead
of pre-tokenized `keywords`. It is mutually exclusive with `keywords`, capped at
500 characters, trimmed before search, and echoed in the response query object.

```json
{
  "action": "search",
  "searchString": "graph export content type",
  "mode": "keyword"
}
```

**Structural predicates (`fields`)**:

`fields` filters candidates before text scoring. It can also be used by itself for
structural-only queries; those results are deterministically ordered by priority,
newest `updatedAt`, then `id`.

Supported predicate forms:

| Predicate kind | Examples | Semantics |
|----------------|----------|-----------|
| Scalar exact | `{ "owner": "docs-team" }`, `{ "status": "approved" }` | Exact match on canonical instruction fields |
| OneOrMany scalar/enum | `{ "contentType": ["integration", "knowledge"] }` | Arrays mean OR for scalar and enum fields |
| Array membership | `{ "categories": "security" }` | Canonical array fields match when any expected value is present |
| Array operators | `{ "categoriesAny": ["security", "docs"] }`, `{ "categoriesAll": ["security", "hooks"] }`, `{ "categoriesNone": ["deprecated"] }` | Any/all/none membership checks; also available for `teamIdsAny`, `teamIdsAll`, `teamIdsNone` |
| ID prefix | `{ "idPrefix": "search-" }` | Fast prefix match against instruction IDs |
| Safe ID regex | `{ "idRegex": "^search-[0-9]+$" }` | Regex match against IDs after the same safety validation used by regex search |
| Numeric ranges | `{ "priorityMin": 1, "priorityMax": 20 }`, `{ "riskScoreMax": 5 }` | Inclusive range checks for numeric metadata |
| Date ranges | `{ "updatedAfter": "2026-01-01T00:00:00Z" }`, `{ "nextReviewDueBefore": "2026-06-01T00:00:00Z" }` | Inclusive ISO date range checks |

Validation is strict: unknown field names are rejected, empty arrays are rejected,
enum values must come from the canonical instruction schema, inverted ranges are
invalid, and `fields` must contain at least one predicate.

```json
{
  "action": "search",
  "fields": {
    "contentType": ["integration", "knowledge"],
    "categoriesAll": ["search", "docs"],
    "updatedAfter": "2026-01-01T00:00:00Z"
  },
  "limit": 10
}
```

```json
{
  "action": "search",
  "searchString": "release readiness",
  "fields": {
    "idPrefix": "search-",
    "categoriesAny": ["docs", "release"],
    "updatedAfter": "2026-01-01T00:00:00Z",
    "updatedBefore": "2026-06-01T00:00:00Z"
  }
}
```

#### `query` - Filter by Category, Priority and Requirement

**Purpose**: Filter active entries without text scoring
**Mutation**: No (the top 3 results are recorded as impressions when usage tracking is on)

```typescript
// Request
{
  "action": "query",
  "categoriesAll"?: string[],     // entry has every one
  "categoriesAny"?: string[],     // entry has at least one
  "excludeCategories"?: string[],
  "contentType"?: string,
  "priorityMin"?: number,
  "priorityMax"?: number,
  "priorityTiers"?: ("P1" | "P2" | "P3" | "P4")[],
  "requirements"?: ("mandatory" | "critical" | "recommended" | "optional" | "deprecated")[],
  "text"?: string,                // case-insensitive substring of title or body
  "limit"?: number,               // 1-1000, default 100
  "offset"?: number
}

// Response
{ "hash": string, "total": number, "count": number, "offset": number, "limit": number,
  "items": InstructionEntry[], "applied": object /* the filters as parsed */ }
```

Unknown parameters are ignored, not rejected: a misspelled filter returns every entry. For
structural predicates such as owner, status, dates or id prefixes, use `search` with `fields`.

**Example** (`{"action":"query","categoriesAny":["release"],"priorityMax":30,"limit":5}`), trimmed:

```json
{ "hash": "cf266661…", "total": 1, "count": 1, "offset": 0, "limit": 5,
  "items": [ { "id": "deploy-checklist", "title": "Deploy checklist", "priority": 20, "categories": ["docs","release"], "…": "…" } ] }
```

#### `categories` - Category Counts

**Purpose**: Category names with the number of active entries in each
**Mutation**: No

```json
// Request
{ "action": "categories" }
// Response (real call)
{ "count": 8, "categories": [ { "name": "bootstrap", "count": 2 }, { "name": "content-model", "count": 1 },
  { "name": "docs", "count": 1 }, { "name": "release", "count": 1 }, "…" ] }
```

#### `diff` - Incremental Synchronization

**Purpose**: Let a client that caches entries fetch only what changed
**Mutation**: No

```typescript
// Request
{
  "action": "diff",
  "clientHash"?: string,                                // the index hash you last saw
  "known"?: Array<{ "id": string, "sourceHash": string }>
}

// Response, nothing changed
{ "upToDate": true, "hash": string }
// Response, with known
{ "hash": string, "added": InstructionEntry[], "updated": InstructionEntry[], "removed": string[] }
// Response, without known and with a stale or missing clientHash: the full list
{ "hash": string, "changed": InstructionEntry[] }
```

#### `export` - Export Entries

**Purpose**: Return full entries, or entries with their revision history
**Mutation**: No (each explicitly requested id is recorded as a retrieval)

```typescript
// Request
{
  "action": "export",
  "ids"?: string[],              // omit for every active entry
  "metaOnly"?: boolean,          // bodies returned as ""
  "includeHistory"?: boolean,    // revision export; needs 1-50 ids
  "includeArchived"?: boolean
}

// Response
{ "hash": string, "count": number, "items": InstructionEntry[] }
// Response with includeHistory: true
{ "format": "index-server/revision-export", "formatVersion": 1, "exportedAt": string,
  "source": { "serverVersion": string, "schemaVersion": string },
  "items": [ { "id": string, "current": InstructionEntry, "archived": boolean, "revisions": Revision[], ... } ],
  "notFound"?: string[] }
```

A history export is never cut to fit a size limit, and `index_import` with `history: true` reads it
back. [revision_history.md](revision_history.md#export) describes the document.

**Example** (`{"action":"export","ids":["deploy-checklist"],"includeHistory":true}`), trimmed:

```json
{ "format": "index-server/revision-export", "formatVersion": 1, "exportedAt": "2026-12-17T19:27:54.901Z",
  "source": { "serverVersion": "1.50.0", "schemaVersion": "10" },
  "items": [ { "id": "deploy-checklist", "current": { "id": "deploy-checklist", "version": "1.0.2", "contentRevision": 4, "…": "…" },
    "archived": false,
    "revisions": [ { "id": "deploy-checklist", "revision": 1, "capturedAt": "2026-12-17T19:27:54.801Z", "mutationType": "add-overwrite", "semanticVersion": "1.0.0", "…": "…" } ] } ] }
```

#### `listScoped` - Entries for a User, Workspace or Team

```typescript
// Request
{ "action": "listScoped", "userId"?: string, "workspaceId"?: string, "teamIds"?: string[] }
// Response
{ "hash": string, "count": number, "scope": "user" | "workspace" | "team" | "all", "items": InstructionEntry[] }
```

The first scope that matches anything wins, in the order user, workspace, team; with no match the
scope is `"all"` and every entry is returned. Not usage-tracked.

#### `getEnhanced` - Get with Visibility Repair

Same request and response as `get`. When the id is missing from the loaded index, it invalidates
the cache and reloads before answering. Use it in the [recovery guide](#index-visibility--index-recovery-guide).

#### `dir` - Catalog Directory

`{"action":"dir"}` returns `{ "dir": string, "filesCount": number, "files": string[] }`: the
configured instructions directory and one `<id>.json` name per active entry (on SQLite, the names
the entries would have on disk).

> **Active vs archive surface.**
> Read actions `list`, `listScoped`, `query`, `search`, `categories`, `get`, `export`, `diff`
> and `governanceHash` operate on the **active** surface by default; archived entries are
> excluded. Pass `includeArchived: true` to fold archived entries into the result set
> (active ∪ archive), or `onlyArchived: true` to read the archive alone. See `listArchived` /
> `getArchived` below for archive-only reads with full archive metadata.


#### `listArchived` - List Archived Instructions

**Purpose**: Enumerate archived entries with archive-metadata filtering  
**Mutation**: No  
**Performance**: O(n) over the archive store; supports `limit` / `offset` paging

```typescript
// Request
{
  "action": "listArchived",
  "category"?: string,
  "contentType"?: string,
  "reason"?: "deprecated" | "superseded" | "duplicate-merge" | "manual" | "legacy-scope",
  "source"?: "groom" | "remove" | "archive" | "import-migration",
  "archivedBy"?: string,
  "restoreEligible"?: boolean,
  "includeContent"?: boolean,    // Default false: body omitted to keep payloads small
  "limit"?: number,
  "offset"?: number
}

// Response
{
  "count": number,
  "items": Array<InstructionEntry & {
    "archived": true,
    "archivedAt": string,
    "archivedBy"?: string,
    "archiveReason"?: ArchiveReason,
    "archiveSource"?: ArchiveSource,
    "restoreEligible"?: boolean
  }>
}
```

Items are sorted by `archivedAt` ascending, then `id` ascending. Set `includeContent: true` to
include each entry's `body` (default omits it).

#### `getArchived` - Fetch Single Archived Instruction

**Purpose**: Fetch one archived entry by id with full archive metadata  
**Mutation**: No  
**Performance**: O(1) keyed lookup against the archive store

```typescript
// Request
{
  "action": "getArchived",
  "id": string
}

// Response
{
  "item": InstructionEntry & { "archived": true, "archivedAt": string, ... }
} | {
  "notFound": true,
  "id": string
}
```

`getArchived` does **not** fall back to the active surface — use `get` for
active entries.

#### Revision history reads

The four actions below read an entry's earlier versions. They are `index_dispatch`
actions, not tools, so they never appear in `tools/list`. They never write, and they
answer under `INDEX_SERVER_MUTATION=0` and with capture off
(`INDEX_SERVER_REVISION_HISTORY_ENABLED=0`), reporting `captureEnabled: false`.

Common rules:

- `id` must be a valid instruction id. A malformed id, or one that would address a
  path outside the revision store, returns `{ "error": "invalid_params" }` before
  anything is read. An invalid revision number does too.
- An id with no record and no history returns `{ "notFound": true, "id" }`. So does
  a well-formed revision that is not kept (with `revision`).
- An **archived** entry's history needs `includeArchived: true`, as `get` does. A
  **removed** entry whose history was kept answers without it, with `current: null`.

#### `listRevisions` - List an Entry's Kept Revisions

**Purpose**: Revision metadata, newest first. Never returns snapshot bodies.  
**Mutation**: No

```typescript
// Request
{ "action": "listRevisions", "id": string, "limit"?: number /* default 20, max 200 */,
  "offset"?: number, "since"?: string, "until"?: string /* ISO, on capturedAt, inclusive */,
  "includeArchived"?: boolean }

// Response
{
  "id": string,
  "current": { "contentRevision": number, "projectionHash": string } | null,
  "total": number,
  "items": [{ "revision", "capturedAt", "mutationType", "actor", "summary", "semanticVersion",
              "sourceHash", "snapshotHash", "snapshotBytes", "gap"?: { "from", "to" } }],
  "retention": { "kept": number, "oldestCapturedAt": string | null, "pendingPrune": number },
  "captureEnabled": boolean
}
```

A `limit` above 200 is clamped to 200. `gap` marks revisions allocated while capture
was off, so they were never stored.

#### `getRevision` - Read One Earlier Version

**Purpose**: The stored snapshot of one revision, marked `historical` and `readOnly`.  
**Mutation**: No

```typescript
// Request
{ "action": "getRevision", "id": string, "revision": number,
  "bodyOffset"?: number, "bodyLimit"?: number, "includeArchived"?: boolean }

// Response
{
  "id": string, "revision": number, "historical": true, "readOnly": true,
  "capturedAt": string, "mutationType": string, "actor": string | null, "summary": string | null,
  "snapshotHash": string, "prevHash": string | null,
  "entry": InstructionEntry /* content fields only */,
  "bodyLength": number, "bodyOffset": number, "bodyTruncated": boolean
}
```

`bodyOffset`/`bodyLimit` window `entry.body` exactly as `get` does. `bodyLength` is the
whole body; `bodyTruncated` is true when more body follows the window.

#### `diffRevisions` - Compare Two Versions

**Purpose**: The content fields that differ, plus a bounded line diff of the body.  
**Mutation**: No

```typescript
// Request
{ "action": "diffRevisions", "id": string, "from": number,
  "to"?: number | "current" /* default */, "maxBodyLines"?: number /* default 200, max 2000 */,
  "includeArchived"?: boolean }

// Response
{
  "id": string, "from": number, "to": number | "current", "toRevision"?: number,
  "fields": [{ "field": string, "from": unknown, "to": unknown, "truncated"?: true }],
  "body": { "changed": boolean, "fromSourceHash": string, "toSourceHash": string,
            "fromLength": number, "toLength": number, "truncated": boolean,
            "hunks": [{ "fromStart", "fromLines", "toStart", "toLines", "lines": string[] }] }
}
```

Only content fields are compared; unchanged fields are omitted, and values over 2,000
characters are cut and flagged `truncated`. Hunk lines start with `-`, `+` or a space
(3 lines of context); `maxBodyLines` counts every line shown.

#### `revisionStatus` - History Counts and Policy

**Purpose**: One entry's history counts, or the whole store's.  
**Mutation**: No

```typescript
// Request
{ "action": "revisionStatus", "id"?: string, "includeArchived"?: boolean }

// Response, with id
{ "id", "count", "bytes", "oldest": { "revision", "capturedAt" } | null, "newest": ... ,
  "pendingPrune", "declaredGaps": [{ "from", "to" }],
  "events": { "total": number, "recent": RevisionEvent[] /* newest 20 */ }, "captureEnabled" }

// Response, without id
{ "captureEnabled", "policy": { "maxPerEntry", "retentionDays", "hardCapPerEntry", "cleanupIntervalMs" },
  "totals": { "ids", "revisions", "bytes" }, "pendingPrune", "lastCleanup",
  "journal": { "pendingIntents", "quarantined" }, "captureStateWindows", "integrity": { "lastRun", "findings" } }
```

`pendingPrune` is the number of revisions the retention policy would prune now.
`lastCleanup` is `{ at, durationMs, pruned }` for this process's last retention pass,
or `null` before the first. `bytes` counts the raw snapshot JSON kept; on SQLite the
table takes about 1.21 × that on disk ([capacity guidance](revision_history.md#capacity-guidance)).
`journal` is always zero on SQLite, which has no journal files.
`captureStateWindows` lists the periods when capture was off after it had been on,
`[{ "from", "to" }]` oldest first, with `to` `null` while capture is still off. A change of
`INDEX_SERVER_REVISION_HISTORY_ENABLED` is recorded when the catalog is next loaded, so the
times are load times. A catalog that never had capture on, and a read-only load
(`INDEX_SERVER_MUTATION=0`), record nothing. `integrity` is this process's last
`integrity_verify` run on this catalog: `{ lastRun, findings }`, where `findings` counts
revision findings (declared gaps are not findings), or `{ "lastRun": null, "findings": null }`
before the first run. It is kept in memory only, so a restart resets it. See
[Integrity](revision_history.md#integrity).

#### Revision history mutations

`restoreRevision` and `pruneRevisions` change history, so unlike the reads above they
are admin-tier tools (`index_restoreRevision`, `index_pruneRevisions`) in the mutation
set. Agents reach them through `index_dispatch`; their parameters are documented on the
admin-tier tool schemas, not on `index_dispatch`. Both are refused under
`INDEX_SERVER_MUTATION=0` (dry runs included) and are bootstrap-gated like `patch`.
An empty, blank or malformed `id` returns `{ "error": "invalid_params" }` and touches
nothing. Each real mutation writes exactly one audit row (`restore_revision` or
`prune_revisions`) with ids, revisions, counts and an `opId`, never content; a dry
run, a noop or a refusal writes none.

#### `restoreRevision` - Restore a Kept Revision

**Purpose**: Roll an entry back to a kept revision, as a new forward revision.
**Mutation**: Yes (admin tier: `index_restoreRevision`)

```typescript
// Request
{ "action": "restoreRevision", "id": string, "revision": number /* >= 1 */,
  "expectedRevision"?: number /* current contentRevision; 0 = removed id */,
  "expectedCurrentHash"?: string /* listRevisions current.projectionHash */,
  "reason": string /* required, at most 500 chars */,
  "bump"?: "patch" | "minor" | "major" /* default patch */ }

// Response
{ "id", "restoredFrom": number, "contentRevision": number, "version": string, "changed": true }
```

**Example**: `{"action":"restoreRevision","id":"deploy-checklist","revision":1,"expectedRevision":4,"reason":"roll back the doc edit"}`
returned `{ "id": "deploy-checklist", "restoredFrom": 1, "contentRevision": 5, "version": "1.0.3", "changed": true }`.

- The restore never rewinds: the entry moves to **1 + high-water**, and the displaced
  current is kept as a revision with `mutationType: "restore-revision"`.
- Content comes from the snapshot, except `version` (`bump` applied to the current
  version) and `changeLog` (the current one, plus
  `{ version, changedAt, summary: "restoreRevision r<k>: <reason>" }`). `createdAt` is
  kept; `updatedAt` is now.
- `expectedRevision` or `expectedCurrentHash` is required. Given both, both must match.
- A **removed** entry whose history was kept is re-created with `expectedRevision: 0`,
  from the snapshot's `version` and `createdAt`.

Errors: `{ "error": "precondition_failed", "actualRevision" }` (nothing written);
`{ "error": "archived" }` for an archived entry (restore it from the archive first);
`{ "error": "noop" }` when the revision's content already equals the current record;
`{ "error": "integrity_failed", "id", "revision", "reason" }` when the revision's snapshot no longer
matches its stored hash (`integrity_verify` reports it as `snapshot_hash_mismatch`; nothing written);
`{ "notFound": true, "id", "revision"? }` for an unknown id, or a revision that is not
kept (never captured, pruned, or the current number).

#### `pruneRevisions` - Prune or Erase Revision History

**Purpose**: Prune history oldest-first, or erase all of one entry's history.
**Mutation**: Yes (admin tier: `index_pruneRevisions`)

```typescript
// Request
{ "action": "pruneRevisions", "dryRun": boolean /* required, no default */,
  "id"?: string /* omit for the whole catalog */,
  "keepLatest"?: number /* >= 1 */, "before"?: string /* ISO 8601 */,
  "purgeAll"?: boolean, "confirm"?: boolean, "backupHistory"?: boolean /* default false */ }

// Response (prune)
{ "dryRun": true, "wouldPrune": [{ "id", "revisions": [first, last] }], "hardCapped": string[] }
{ "dryRun": false, "pruned": [{ "id", "revisions": [first, last] }], "hardCapped", "kept", "verified" }

// Response (purgeAll)
{ "dryRun": true, "purgeAll": true, "wouldPrune": [...], "historyWouldErase": number }
{ "dryRun": false, "purgeAll": true, "pruned": [...], "historyErased": number, "kept": 0,
  "verified": boolean, "backup"?: string }
```

- With no overrides this is the retention policy pass (`revisionStatus.pendingPrune`
  previews it). `keepLatest` replaces the count floor and drops the age test; `before`
  replaces the age test and keeps the floor; with both, a revision goes only when it
  matches both. Pruning is always an oldest-first prefix and appends a `pruned` anchor.
- `keepLatest` or `before` **without** `id` trims every entry, so a real run needs
  `confirm: true`. A dry run needs no `confirm`.
- `purgeAll` (requires `id` and `confirm: true`) erases every revision and event of
  the id, whether it is live, archived or removed. The current and archived records and
  their `contentRevision` are untouched, and numbering continues above every erased
  revision. Run it with `dryRun: true` first.
- `verified: true` means no erased revision or event is readable through the server
  afterwards. Erasure is logical: it does not reach backups, exports, or data the
  storage engine or file system may still hold. **If the content was a credential,
  rotate it.**
- No history backup is written unless `backupHistory: true`; then `backup` is the
  file's path. Destroy it once the purge is verified.

For a leaked secret or personal data, follow the
[incident runbook](revision_history.md#incident-runbook-a-leaked-secret-or-personal-data):
it covers cleaning the current record first, backups, and storage cleanup.

#### `graph_export` - Instruction Relationship Graph

Exports a structural or enriched graph representation of the instruction index. Backward-compatible dual-schema design:

* Schema v1 (default): Minimal nodes `{ id }`, edge types `primary`, `category`.
* Schema v2 (opt-in via `enrich:true`): Enriched instruction nodes with metadata + optional category nodes and `belongs` edges.

**Stability**: Stable (read-only).  
**Caching**: Small per-env signature cache map for default (schema v1) invocation with no params. Explicit env overrides disable caching for determinism. Enriched or formatted (dot/mermaid) invocations uncached.  
**Determinism**: Node list and edges are lexicographically ordered; filters and truncation applied post-deterministic ordering.

**Parameters (all optional):**

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `includeEdgeTypes` | string[] (subset of `primary`,`category`,`belongs`,`link`) | all | Edge type allowlist (filter applied before truncation) |
| `maxEdges` | number >=0 | unlimited | Truncate edge list (stable slice) |
| `format` | `json` \| `dot` \| `mermaid` | `json` | Output format (DOT & Mermaid visualizations). Mermaid now emits a `flowchart TB` block (top-bottom); edges use `---` (no arrows) so the layout appears undirected. |
| `enrich` | boolean | false | Enable schema v2 enrichment (metadata + optional new edge type) |
| `includeCategoryNodes` | boolean | false | Materialize explicit category nodes `category:<name>` (enriched only) |
| `includeUsage` | boolean | false | Attach real `usageCount` (falls back to 0 if absent) |

**Environment Knobs:**

| Env | Effect |
|-----|--------|
| `INDEX_SERVER_GRAPH_INCLUDE_PRIMARY_EDGES=0` | Suppress `primary` edges entirely |
| `INDEX_SERVER_GRAPH_LARGE_CATEGORY_CAP=<N>` | Skip generating pairwise category edges when member size > N (note added to `meta.notes`) |

**JSON Schema (Input):** (excerpt – note `mermaid` now included)

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "includeEdgeTypes": {"type": "array", "items": {"type": "string", "enum": ["primary","category","belongs","link"]}, "maxItems": 4},
    "maxEdges": {"type": "number", "minimum": 0},
  "format": {"type": "string", "enum": ["json","dot","mermaid"]},
    "enrich": {"type": "boolean"},
    "includeCategoryNodes": {"type": "boolean"},
    "includeUsage": {"type": "boolean"}
  }
}
```

**Zod Schema (Internal Validation):** (excerpt – `mermaid` added)

```ts
const GraphExportParams = z.object({
  includeEdgeTypes: z.array(z.enum(['primary','category','belongs','link'])).max(4).optional(),
  maxEdges: z.number().int().min(0).optional(),
  format: z.enum(['json','dot','mermaid']).optional(),
  enrich: z.boolean().optional(),
  includeCategoryNodes: z.boolean().optional(),
  includeUsage: z.boolean().optional()
}).strict();
```

**Response (Schema v1 minimal):**

```json
{
  "meta": {"graphSchemaVersion":1,"nodeCount":number,"edgeCount":number,"truncated"?:boolean,"notes"?:string[]},
  "nodes": [{"id":"string"}],
  "edges": [{"from":"id","to":"categoryOrCatId","type":"primary|category"}]
}
```

**Response (Schema v2 enriched example)** (see full JSON Schema: `schemas/graph-export-v2.schema.json`):

```json
{
  "meta": {"graphSchemaVersion":2,"nodeCount":3,"edgeCount":4},
  "nodes": [
    {"id":"instr.alpha","nodeType":"instruction","categories":["ai"],"primaryCategory":"ai","priority":10,"owner":"team-x","status":"approved","contentType":"integration","createdAt":"2025-09-01T12:00:00Z"},
    {"id":"instr.beta","nodeType":"instruction","categories":["ai","code"],"primaryCategory":"ai","contentType":"instruction"},
    {"id":"category:ai","nodeType":"category"}
  ],
  "edges": [
    {"from":"instr.alpha","to":"category:ai","type":"primary","weight":1},
    {"from":"instr.alpha","to":"instr.beta","type":"category","weight":1},
    {"from":"instr.beta","to":"category:ai","type":"primary","weight":1},
    {"from":"instr.beta","to":"category:ai","type":"belongs","weight":1}
  ]
}
```

**DOT and Mermaid output.** With `format: "dot"` or `"mermaid"` the result is still the JSON graph
above, with the text in an added `dot` or `mermaid` string field. The examples below show that
field's content.

**DOT Output Example:**

```dot
graph Instructions {
  "instr.alpha";
  "instr.beta";
  "category:ai";
  "instr.alpha" -- "category:ai" [label="primary"];
  "instr.alpha" -- "instr.beta" [label="category"];
  "instr.beta" -- "category:ai" [label="primary"];
  "instr.beta" -- "category:ai" [label="belongs"];
}
```
**Mermaid Output Example (with YAML frontmatter & themeVariables)**  
The server now emits a YAML frontmatter block as the first segment of Mermaid output. This block is authoritative for theming (including `themeVariables`) and high‑level metadata. The actual `flowchart TB` line appears *after* the terminating `---` marker. Tests and downstream tooling should not assume the first line starts with `flowchart` anymore—always scan for the `flowchart` directive after frontmatter.

```mermaid
---
title: instruction index Graph
description: Deterministic instruction relationship graph (schema v2 enriched example)
config:
  layout: elk
  theme: base
  themeVariables:
    primaryColor: '#1e3a8a'
    primaryTextColor: '#ffffff'
    lineColor: '#94a3b8'
    secondaryColor: '#334155'
    tertiaryColor: '#0f172a'
    noteBkgColor: '#f1f5f9'
    noteTextColor: '#0f172a'
meta:
  schemaVersion: 2
  generatedAt: 2025-09-15T12:00:00.000Z  # example timestamp
---
flowchart TB
  instr_alpha["instr.alpha"]
  instr_beta["instr.beta"]
  category_ai["category:ai"]
  instr_alpha ---|primary| category_ai
  instr_alpha ---|category| instr_beta
  instr_beta ---|primary| category_ai
  instr_beta ---|belongs| category_ai
```

Frontmatter / Theming Notes:

* Exactly one frontmatter block is emitted—clients should preserve it when copying or re‑rendering.
* `config.themeVariables` is the canonical place to customize colors; server may evolve defaults without breaking consumer parsing.
* Additional keys (e.g., `meta`) may appear; consumers should ignore unknown keys for forward compatibility.
* If you need to modify only visuals client‑side, prefer appending a second (non‑YAML) comment section rather than rewriting frontmatter to avoid drift.
* The graph body (nodes & edges) intentionally has no leading indentation beyond two spaces for readability and regex stability.

**Client Usage Examples:**

```ts
// Minimal (schema v1)
await client.callTool('graph_export', {});

// Enriched schema v2 with category nodes and only belongs edges
await client.callTool('graph_export', { enrich: true, includeCategoryNodes: true, includeEdgeTypes: ['belongs'] });

// Limit edges and request DOT format
await client.callTool('graph_export', { maxEdges: 25, format: 'dot' });

// Mermaid output (schema v2 enriched)
await client.callTool('graph_export', { enrich: true, includeCategoryNodes: true, format: 'mermaid' });

// Minimal mermaid (schema v1) – omit enrichment & category nodes
await client.callTool('graph_export', { format: 'mermaid' });

// Filter to only primary edges in mermaid
await client.callTool('graph_export', { format: 'mermaid', includeEdgeTypes: ['primary'] });
```

**Admin Dashboard Integration:**

When the dashboard is enabled (`INDEX_SERVER_DASHBOARD=1`), a live visualization panel uses the endpoint:

`GET /api/graph/mermaid`

Query parameters mirror tool params (subset):

| Param | Type | Notes |
|-------|------|-------|
| `enrich` | boolean | Enables schema v2 enrichment |
| `includeCategoryNodes` | boolean | Adds explicit `category:<name>` nodes |
| `includeEdgeTypes` | csv string | e.g. `primary,belongs` |
| `maxEdges` | number | Optional truncation |
| `includeUsage` | boolean | Adds usageCount (when present) |

Response shape:

```jsonc
{
  "success": true,
  "meta": { "graphSchemaVersion": 1|2, "nodeCount": n, "edgeCount": m, "truncated"?: true },
  "mermaid": "flowchart TB\n  ..."
}
```

The dashboard provides:

* Raw / rendered toggle (inline mermaid -> SVG)
* Copy source button
* Enrichment & category node toggles
* Edge type multi-select + usage overlay toggle


**Evolution & Compatibility:**

* Schema v1 behavior unchanged when `enrich` absent/false.
* Schema v2 enriched instruction nodes include `contentType` from instruction metadata; category nodes and schema v1 nodes omit it.
* Additional edge type `belongs` only appears when `enrich:true` & `includeCategoryNodes:true` or when filtered explicitly.
* Future planned additions: weighted edges from real usage metrics (`includeUsage` will switch placeholder to actual counts).
* Enriched & formatted responses intentionally excluded from current cache to prevent stale metadata propagation while schema evolves.
* `usageCount` now reflects live Index usage counters (monotonic) when `includeUsage:true`; enriched nodes also expose `retrievedCount`/`appliedCount` .
* **Link edges** (schema v8): a new `link` edge type is emitted from each instruction's `links` array. Edge metadata includes `rel` and `label`. In enriched mode, inverse edges are materialized per relationship semantics (`prerequisite`/`sequel`/`part-of` produce directional inverses, `related` produces bidirectional edges, `see-also` is directed only). Inverse edges carry `inverse: true` metadata. Category-based edges (`primary`, `category`, `belongs`) are unchanged.

### 🔐 Administrative Operations

#### `capabilities` - Server Discovery

**Purpose**: Discover every action and its parameters
**Mutation**: No

```typescript
// Request
{ "action": "capabilities" }

// Response
{
  "version": string,             // server version
  "supportedActions": string[],  // every index_dispatch action
  "mutationEnabled": boolean,
  "searchFields": object,        // the full JSON schema of search "fields"
  "actionParams": object         // parameter descriptions for each action
}
```

`tools/list` carries short descriptions only; `searchFields` and `actionParams` hold the full text.
A real call returned `"version": "1.50.0"`, 38 `supportedActions` and `"mutationEnabled": true`.

#### `health` - Index Drift Against a Canonical Snapshot

**Purpose**: Compare the loaded index with `snapshots/canonical-instructions.json` and report loader
statistics. For server health and version, use the `health_check` tool.
**Mutation**: No

```typescript
// Request
{ "action": "health" }

// Response (no snapshot file)
{
  "snapshot": "missing",
  "hash": string, "count": number, "governanceHash": string,
  "recursionRisk": "none" | string,
  "leakage": { "governanceLike": number, "keywordHit": number, "leakageRatio": number },
  "summary": { "scanned": number, "accepted": number, "skipped": number, "reasons": object, "salvage": object },
  "invariantRepairs": { "totalRepairs": number, "recentRepairs": object[] }
}
// With a snapshot: "snapshot": "present" and also "missing": string[], "changed": string[], "extra": string[], "drift": number
```


### ✏️ Mutation Operations (Enabled by default; set `INDEX_SERVER_MUTATION=0` for read-only)

#### `add` - Create New Instruction

**Purpose**: Add a single instruction, or replace one with `overwrite: true`
**Mutation**: Yes
**Validation**: Full schema validation with optional lax mode

```typescript
// Request (via index_dispatch): flat params
{
  "action": "add",
  "id": string,
  "body": string,
  "title"?: string,
  "overwrite"?: boolean,         // replace an existing entry with the same id
  "lax"?: boolean,               // fill missing fields with defaults
  "expectedRevision"?: number    // overwrite only if the stored contentRevision matches
}

// Request (via index_dispatch): entry wrapper
{ "action": "add", "entry": InstructionEntryInput, "overwrite"?: boolean, "lax"?: boolean, "expectedRevision"?: number }

// Direct tool call (index_add): the entry wrapper is required
{ "entry": InstructionEntryInput, "overwrite"?: boolean, "lax"?: boolean, "expectedRevision"?: number }

// Response
{
  "id": string,
  "success": boolean,
  "created": boolean,        // true only if persisted and readable
  "overwritten": boolean,
  "skipped": boolean,
  "hash": string,            // index hash after the write
  "verified": boolean,       // read-back passed
  "strictVerified": boolean,
  "strictMode": boolean,
  "bodyLength": number,
  "contentRevision": number,
  "linkWarnings"?: string[]  // links whose target id does not exist
}

// Refused
{
  "id": string, "success": false, "created": false, "overwritten": false, "skipped": false,
  "error": "invalid_instruction" | "invalid_semver" | "version_not_bumped" | "missing entry" | ...,
  "message": "Instruction not added.",
  "validationErrors"?: string[], "hints"?: string[],
  "feedbackHint": string, "reproEntry": object
}
// Stale expectedRevision: nothing written
{ "id": string, "error": "precondition_failed", "expectedRevision": number, "actualRevision": number, "hint": string }
```

**Example**: `index_add {"entry":{"id":"deploy-checklist","title":"Deploy checklist","body":"Run the smoke test before every release.","categories":["release","docs"],"priority":20},"lax":true}` returned

```json
{ "id": "deploy-checklist", "success": true, "created": true, "overwritten": false, "skipped": false,
  "hash": "cf266661…", "verified": true,
  "strictVerified": true, "strictMode": false, "bodyLength": 40, "contentRevision": 1 }
```

An overwrite sent with `"expectedRevision": 1` after another write had moved the entry to revision 2
returned `{ "id": "deploy-checklist", "error": "precondition_failed", "expectedRevision": 1, "actualRevision": 2, "hint": "The instruction changed since it was read. Re-read it (get) and retry against the current contentRevision." }`.


##### Governance Notes (since 1.3.1)

The `index_add` pathway now enforces additional server-side governance:

* Strict SemVer validation on create: `entry.version` MUST match `/^\d+\.\d+\.\d+$/` (no pre-release/build metadata). `1.0` is rejected with `error: "invalid_semver"`, and `1.0.0-beta` with `error: "invalid_instruction"` (the schema pattern).
* Auto Patch Bump (implicit): If the body text changes for an existing ID (detected via content hash comparison) and `overwrite` is true, the server will internally bump patch when the caller omits `version`. A body change sent with the stored or a lower `version` returns `version_not_bumped`. Client may still proactively increment; duplicate increments are normalized by repair logic.
* Metadata-Only Overwrite Hydration: When `overwrite: true` and the caller intentionally omits `entry.body` (or `title`), the server hydrates the persisted values prior to validation so that minor metadata adjustments (e.g., tags) do not require resending full content. Omit ONLY when you intend no body/title change.
* Version Rule on Overwrite: a body change needs a greater `version`, or omits it and is auto-bumped. An edit that leaves the body alone (metadata, `rationale`, `changeLog`) needs no bump: `version` omitted or equal to the stored one is accepted, a greater one is a bump, a lower one returns `version_not_bumped`, and a non-SemVer one returns `invalid_semver`; nothing is written on either error.
* ChangeLog in the No-op Check: an overwrite whose only change is `changeLog` is written. The incoming list is compared with the stored one in order, after the same per-entry repair the write applies (entries without a non-empty `version` and `summary` dropped, both trimmed): `version` and `summary` always, `changedAt` only when the incoming entry has an ISO timestamp. Re-sending the stored list unchanged returns `skipped: true`.
* Overwritten Flag Accuracy: `overwritten: true` only when an existing persisted instruction was actually replaced (metadata-only hydrations without a semantic version change still set `overwritten: true` because the on-disk record is rewritten after governance normalization).
* ChangeLog Repair: A malformed or missing ChangeLog entry for the ID is silently synthesized/normalized to keep governance hashes stable.
* Content Type Taxonomy: write inputs must use one of the schema v6 canonical values: `agent`, `skill`, `instruction`, `prompt`, `workflow`, `knowledge`, `template`, or `integration`.

Developer Tips:

```text
DO  supply a full SemVer (e.g., 2.4.7) on first creation.
DO  omit body ONLY with overwrite for metadata-only edits; server reuses stored body.
DO  increment patch when body changes if you want explicit client control.
DON'T send non-standard versions like 1.0, v1.0.0, 1.0.0-beta, or 2024.09.01.
DON'T rely on side effects of hydration to alter content; body changes require explicit body field.
```

Error Codes Added:

| code            | Condition                                    | Guidance                                          |
|-----------------|-----------------------------------------------|---------------------------------------------------|
| invalid_semver  | Version not MAJOR.MINOR.PATCH                 | Supply strict SemVer or let server assign default |
| hydration_mismatch | Body omitted but internal read failed     | Retry or resubmit with explicit body              |

These behaviors are fully described in [versioning.md](versioning.md#instruction-version-semantics) and surfaced here for quick implementer reference.

##### Structured Links (schema v8)

`index_add` accepts an optional `links` array on the entry:

```json
{
  "action": "add",
  "entry": {
    "id": "my-instruction",
    "body": "Content...",
    "links": [
      { "target": "prerequisite-id", "rel": "prerequisite" },
      { "target": "related-id", "rel": "related", "label": "See this for context" },
      { "target": "parent-id", "rel": "part-of" }
    ]
  },
  "lax": true
}
```

**Validation behavior:**

| Check | Outcome |
|-------|---------|
| Max 25 links | Schema-enforced rejection |
| `rel` not in enum | Schema-enforced rejection |
| `target` does not match ID pattern | Schema-enforced rejection |
| Self-referencing link (`target` = own `id`) | Rejected |
| Duplicate link (same `target` + same `rel`) | Silently deduplicated |
| Dead link (`target` ID not in current index) | `linkWarnings` in the response (not rejected) |
| Cycle in `prerequisite`/`sequel`/`part-of` edges | Rejected with cycle path in error |

`related` and `see-also` links are exempt from cycle detection (symmetric/informational).

**Relationship types:**

| `rel` | Semantics |
|-------|-----------|
| `related` | General association (default) |
| `prerequisite` | This entry requires the target |
| `sequel` | This entry precedes the target |
| `part-of` | This entry is part of the target |
| `see-also` | Informational reference |

#### `patch` - Partial Body Update

**Purpose**: Edit an instruction body **in place** without resending the whole body, or change
title, summary, categories or content type without touching it
**Mutation**: Yes
**Tool**: `index_patch` (tier: extended); also `index_dispatch` action `patch`

Prefer `patch` over `add` + `overwrite:true` whenever you are changing part of an
existing body. `add` requires the complete body on every edit, which costs tokens
twice (a full `get` plus a full write), and risks silent truncation when a model
regenerates a large body.

```typescript
// Request
{
  "action": "patch",
  "id": string,                                              // REQUIRED
  "op": "splice" | "append" | "prepend" | "replace" | "metadata",  // REQUIRED

  // op=append | prepend
  "text"?: string,

  // op=splice: a character window, mirroring get's bodyOffset/bodyLimit
  "bodyOffset"?: number,        // window start (UTF-16 code units)
  "bodyLength"?: number,        // units to remove; default 0 => pure insertion
  "text"?: string,              // replacement text; default "" => deletion

  // op=replace: LITERAL substring, never a regex
  "find"?: string,
  "replaceWith"?: string,       // default "" => deletion
  "replaceAll"?: boolean,       // default false => first occurrence only

  // op=metadata: body untouched
  "title"?: string, "semanticSummary"?: string, "categories"?: string[],
  "primaryCategory"?: string, "contentType"?: string,

  "expectedRevision"?: number,                 // compare-and-swap on contentRevision
  "expectedSourceHash"?: string,               // compare-and-swap on the body hash
  "bump"?: "patch"|"minor"|"major"|"none",     // default "patch" on a body change; "none" opts out
  "summary"?: string,                          // changelog summary for the bump
  "dryRun"?: boolean                           // compute without writing
}

// Success response (body op)
{
  "id": string, "changed": true, "op": string,
  "sourceHash": string, "previousSourceHash": string,
  "bodyLength": number, "previousBodyLength": number,
  "version": string, "contentRevision": number, "updatedAt": string
}
// Success response (op:"metadata")
{ "id", "changed": true, "op": "metadata", "sourceHash", "version", "contentRevision", "updatedAt",
  "title", "semanticSummary", "categories", "primaryCategory", "contentType" }
```

**Examples** (real calls):

```json
// {"action":"patch","id":"deploy-checklist","op":"append","text":"\nRecord the result.","expectedRevision":2,"summary":"add recording step"}
{ "id": "deploy-checklist", "changed": true, "op": "append",
  "sourceHash": "e1804aea…",
  "previousSourceHash": "69d21e3a…",
  "bodyLength": 82, "previousBodyLength": 63, "version": "1.0.2", "contentRevision": 3, "updatedAt": "2026-12-17T19:27:54.829Z" }

// {"action":"patch","id":"deploy-checklist","op":"metadata","title":"Release deploy checklist","categories":["release"]}
{ "id": "deploy-checklist", "changed": true, "op": "metadata",
  "sourceHash": "e1804aea…", "version": "1.0.2", "contentRevision": 4,
  "updatedAt": "2026-12-17T19:27:54.862Z", "title": "Release deploy checklist",
  "semanticSummary": "Run the smoke test and the rollback drill before every release.",
  "categories": ["release"], "primaryCategory": "release", "contentType": "instruction" }
```

**Lost-update protection.** Pass the `contentRevision` you read as `expectedRevision` (or the
`sourceHash` as `expectedSourceHash`). If the entry changed in the meantime the patch is refused
and **nothing is written**:

```json
// {"action":"patch","id":"deploy-checklist","op":"append","text":"x","expectedRevision":1}
{ "id": "deploy-checklist", "error": "precondition_failed", "expectedRevision": 1, "actualRevision": 4,
  "hint": "The instruction changed since it was read. Re-read it (get) and retry against the current contentRevision." }
```

With `expectedSourceHash` the refusal carries `expectedSourceHash` and `actualSourceHash` instead.


**Round-tripping a window.** `bodyOffset` uses the same units and the same
surrogate-safe boundary snapping as the `get` action, so a window you read can be
written straight back. A pair is never split: an offset landing on the low half of
a surrogate pair snaps back to the pair boundary.

Error codes:

| code                  | Condition                                            | Guidance                                                        |
|-----------------------|------------------------------------------------------|-----------------------------------------------------------------|
| `invalid_params`      | Missing `id`/`op`, unknown op, or missing operand    | Response includes `reason`; unknown ops also return `validOps`  |
| `notFound`            | No instruction with that id                           | Verify the id via `search` or `list`                            |
| `precondition_failed` | `expectedRevision` or `expectedSourceHash` did not match | Re-read the entry and retry against `actualRevision` / `actualSourceHash` |
| `find_not_found`      | `op:"replace"` and `find` is absent from the body     | Never silently succeeds — re-read and adjust the search text    |
| `body_limit_exceeded` | Result would exceed `INDEX_SERVER_BODY_WARN_LENGTH`   | Split into cross-linked instructions (same rule as `add`)       |
| `empty_body`          | Patch would leave the body empty                      | Use `remove`/`archive` to retire an instruction instead         |

Notes:

- Bodies are stored trimmed, so a patch whose result is the stored body once trimmed (for
  example, one that only appends blank lines) returns `{ "changed": false }` and does not write.
- **A body change bumps the version**, as `add` and `promote_from_repo` do: with no
  `bump` it is a patch bump (`1.2.3` → `1.2.4`) plus one `changeLog` entry, which records
  `summary` when you send one. `bump:"none"` keeps the version, `op:"metadata"` bumps only
  when `bump` is given, and `dryRun` writes nothing but reports the version it would write.
- **Canonical no-op rule.** Any change to the stored (trimmed) bytes is written and reported as
  `changed:true`, but only a change to the canonical body hash bumps the version, appends a
  `changeLog` line or re-derives `semanticSummary`. An edit that only touches line endings or
  trailing spaces inside the body keeps all three, and `sourceHash` stays the same. `add` with
  `overwrite:true` follows the same rule.
- Unlike `add`, the patched body is **not** trimmed — trimming would shift character
  offsets and break round-trip symmetry with the windowed `get` read.
- `find` is always literal. There is deliberately no regex mode, to avoid a ReDoS surface.
- A body op that changes the canonical body replaces `semanticSummary`, including a hand-written one, with one derived from the new body; `op:"metadata"` does not.
- **Editing current content does not erase history.** With revision history on
  (`INDEX_SERVER_REVISION_HISTORY_ENABLED`, on by default), the version a patch replaces is kept as a
  revision and stays readable through `getRevision`. To erase it, see the
  [incident runbook](revision_history.md#incident-runbook-a-leaked-secret-or-personal-data).

#### `import` - Bulk Import

**Purpose**: Add or replace many entries at once
**Mutation**: Yes

```typescript
// Request
{
  "action": "import",
  "entries"?: InstructionEntryInput[] | string, // an array, a JSON array as a string, or a path to a JSON file
  "source"?: string,                            // a directory of .json files (must be an allowed path)
  "mode"?: "skip" | "overwrite",                // default "skip": existing ids are left alone
  "history"?: boolean                           // entries is an index-server/revision-export document
}

// Response
{
  "hash": string, "imported": number, "skipped": number, "overwritten": number, "total": number,
  "errors": Array<{ "id": string, "error": string }>,
  "verified": boolean, "verifiedCount": number, "verificationErrorCount": number,
  "stripped": object, "migrationCount": number,
  "migrationDetails": Array<{ "originalId": string, "id": string, "changes": Array<{ "field", "to", "reason" }> }>
}
// Top-level refusal (nothing imported)
{ "error": "no entries" | "source directory not found" | "source path is outside allowed directories" | ..., "path"?: string }
```

Other `mode` values are not rejected and behave as `"skip"`. Each entry may carry
`expectedRevision`; a stale one is reported in `errors` as `precondition_failed`. Entries are
validated like `add` (body size, `links`, P1 and mandatory/critical entries need an owner). With
`history: true` the import rules in [revision_history.md](revision_history.md#import) apply.

**Example**: `index_import {"entries":[{"id":"imported-one","title":"Imported one","body":"From an inline array."}],"mode":"skip"}`, trimmed:

```json
{ "hash": "8778f59e…", "imported": 1, "skipped": 0, "overwritten": 0, "total": 1, "errors": [],
  "verified": true, "verifiedCount": 1, "verificationErrorCount": 0, "stripped": {}, "migrationCount": 1,
  "migrationDetails": [ { "originalId": "imported-one", "id": "imported-one",
    "changes": [ { "field": "priority", "to": 50, "reason": "missing priority default" }, "…" ] } ] }
```


#### `remove` - Delete Instructions

**Purpose**: Retire or delete instructions by ID  
**Mutation**: Yes  
**Safety**: Requires explicit confirmation for bulk operations

> ⚠️ **Default behavior change ahead.** Today an
> omitted `mode` deletes the record but does **not** erase its revision history
> (see below); it is not a purge. A future major release will flip the default
> to **archive** so retirement is non-destructive and reversible via `restore`.
> Pass `mode` explicitly today to insulate your caller from the flip:
>
> - `mode: "archive"` — move entry to the archive surface; reversible via
>   `index_restore`; payload, provenance, and audit context are preserved.
> - `mode: "purge"` (alias: `purge: true`) — deletes the entry **and its
>   revision history and events** (`historyErased`, `verified`). Logical
>   deletion only: backups are not touched.
>
> With the mode omitted, the record is deleted but its **history is kept**
> With capture on, the deleted record is kept as a `remove` revision
> and a `removed` event is appended, and the response says so per id in
> `historyRetained: { <id>: { revisions, eraseWith } }` (also with capture off,
> when the id already has history). `restoreRevision` with
> `expectedRevision: 0` can bring it back; `pruneRevisions { purgeAll }` erases it.
> A later `mode: "purge"` cannot: an id with no record is reported `missing`.
>
> Calls that omit `mode` delete the record without erasing its history, as
> above, and additionally emit a `remove_default_change_warning` audit entry plus
> a `defaultBehaviorChangeWarning` field on the response. To erase the history
> too, pass `mode: "purge"`.

```typescript
// Request
{
  "action": "remove",
  "ids": string[],
  "mode"?: "archive" | "purge",
  "purge"?: boolean,        // Alias for mode:"purge"
  "archivedBy"?: string,    // index_dispatch only; mode:"archive"
  "force"?: boolean,        // Required for bulk operations beyond INDEX_SERVER_MAX_BULK_DELETE
  "dryRun"?: boolean,
  "missingOk"?: boolean
}

// Response (mode: "archive")
{
  "mode": "archive",
  "archived": number,
  "archivedIds": string[],
  "missing": string[],
  "archiveErrors": Array<{ "id": string, "error": string }>,
  "historyRetained"?: { [id: string]: { "revisions": number, "eraseWith": string } }
}

// Response (mode omitted, or mode: "purge")
{
  "mode": "delete" | "purge",  // "delete" iff mode omitted: the record is deleted, its history kept
  "removed": number,
  "removedIds": string[],
  "missing": string[],
  "errorCount": number,
  "errors": Array<{ "id": string, "error": string, "code"?: "revision_conflict" }>,
  "backupDir"?: string,
  "defaultBehaviorChangeWarning"?: string,  // Present iff mode omitted
  "historyRetained"?: { [id: string]: { "revisions": number, "eraseWith": string } },  // mode omitted
  "historyErased"?: { [id: string]: number }, "verified"?: boolean  // explicit purge
  // dryRun with an explicit purge: "historyWouldErase": { [id: string]: number }
}
// dryRun: { "dryRun": true, "mode", "wouldRemove": number, "wouldRemoveIds": string[], "wouldMiss": string[], "removed": 0, ... }
```

**Example** (`{"action":"remove","ids":["search-guide"]}`, an entry with two kept revisions), trimmed:

```json
{ "removed": 1, "removedIds": ["search-guide"], "missing": [], "errorCount": 0, "errors": [], "strictFailed": [], "mode": "delete",
  "historyRetained": { "search-guide": { "revisions": 2, "eraseWith": "index_remove {mode:\"purge\"} instead, or index_dispatch pruneRevisions {id, purgeAll:true, confirm:true, dryRun:false}" } },
  "defaultBehaviorChangeWarning": "index_remove default behavior will change in an upcoming release: …" }
```

`mode` and `purge` work the same through `index_dispatch` and when `index_remove` is called
directly: both return `mode: "purge"` and `historyErased`, and `listRevisions` then reports
`notFound`.

#### `groom` - Index Maintenance

**Purpose**: Automated Index cleanup and optimization  
**Mutation**: Yes (conditional)  
**Safety**: Supports dry-run mode

> **Retirement archives.** When
> `mode.removeDeprecated`, `mode.mergeDuplicates`, or `mode.purgeLegacyScopes`
> retire an entry, the entry is moved to the archive surface (audit action
> `archive`) instead of being unlinked. A separate `mode.purgeArchive` flag
> deletes archived entries and their revision history; it cannot be combined with the
> retirement flags above. Bulk `purgeArchive` invocations are gated by
> `INDEX_SERVER_MAX_BULK_DELETE` and auto-create a zip backup
> (`purge_backup` audit) before deletion.

```typescript
// Request
{
  "action": "groom",
  "ids"?: string[],                  // Required only for purgeArchive when targeting specific ids
  "force"?: boolean,                 // Required to exceed INDEX_SERVER_MAX_BULK_DELETE for purgeArchive
  "mode": {
    "dryRun"?: boolean,
    "mergeDuplicates"?: boolean,
    "removeDeprecated"?: boolean,    // Retirement → archive (was: physical delete)
    "purgeLegacyScopes"?: boolean,   // Retirement → archive (was: physical delete)
    "remapCategories"?: boolean,
    "purgeArchive"?: boolean         // NEW — delete archived entries and their history
  }
}

// Response
{
  "previousHash": string,
  "hash": string,
  "scanned": number,
  "repairedHashes": number,
  "normalizedCategories": number,
  "deprecatedRemoved": number,       // count of entries moved to archive
  "duplicatesMerged": number,
  "signalApplied": number,
  "filesRewritten": number,
  "migrated": number,
  "remappedCategories": number,
  "purgedScopes": number,
  "archived"?: number,               // count of entries archived this run
  "archivedIds"?: string[],
  "archiveErrors"?: Array<{ "id": string, "error": string }>,
  "archiveLocation"?: string,        // "json:<path>/.archive" | "sqlite:instructions_archive"
  "danglingLinksRemoved": number,
  "dryRun": boolean,
  "notes": string[],
  "recommendations": Array<{ "id": string, "reason": "outdated-signal", "count": number, "lastSignal"?: string }>,
  "wouldArchive"?: number, "wouldArchiveIds"?: string[],   // dryRun
  "conflicts"?: object[]             // ids another writer changed meanwhile; skipped
}
```

**Example** (`{"action":"groom","mode":{"dryRun":true}}`):

```json
{ "previousHash": "cf266661…", "hash": "cf266661…", "scanned": 3, "repairedHashes": 0, "normalizedCategories": 0,
  "deprecatedRemoved": 0, "duplicatesMerged": 0, "signalApplied": 0, "filesRewritten": 0, "purgedScopes": 0,
  "migrated": 0, "remappedCategories": 0, "danglingLinksRemoved": 0, "dryRun": true, "notes": [],
  "recommendations": [], "wouldArchive": 0, "wouldArchiveIds": [] }
```

`ids`, `force` and `mode.purgeArchive` work the same through `index_dispatch` and when
`index_groom` is called directly. Over `INDEX_SERVER_MAX_BULK_DELETE` both refuse with
`bulk_limit_exceeded: <n> > <max>; set force=true to proceed` (error `-32603`) and both proceed
with `force: true`.

For `mode.purgeArchive` the response shape switches to
`{ purged, purgedIds, purgeErrors?, backupZip?, mode: "purgeArchive" }`.

#### `archive` - Archive Active Instructions

**Purpose**: Move active entries to the archive surface (non-destructive retirement)  
**Mutation**: Yes  
**Safety**: Bulk operations gated by `INDEX_SERVER_MAX_BULK_DELETE`

Archived entries are retained with full payload + provenance, suppressed from
default reads (see `includeArchived` / `onlyArchived` filters above), and are
reversible via `restore`. Their revision history is kept, and an `archived`
event is appended. A `reason` outside the taxonomy below is refused
with `{ "error": "invalid_params" }` naming the allowed values, on the
`index_dispatch` path too.

```typescript
// Request
{
  "action": "archive",
  "ids": string[],
  "reason"?: "deprecated" | "superseded" | "duplicate-merge" | "manual" | "legacy-scope",
  "archivedBy"?: string,             // Optional operator identity
  "dryRun"?: boolean
}

// Response
{
  "archived": number,
  "archivedIds": string[],
  "archiveErrors": Array<{ "id": string, "error": string }>,
  "dryRun": boolean
}
// dryRun: { "dryRun": true, "archived": 0, "archivedIds": [], "wouldArchive": number, "wouldArchiveIds": string[] }
```

**Example**: `{"action":"archive","ids":["flat-entry"],"reason":"superseded","archivedBy":"docs-team"}` returned
`{ "archived": 1, "archivedIds": ["flat-entry"], "archiveErrors": [], "dryRun": false }`.

Audit action: `archive`. Embedding vectors for archived ids are evicted (the
archived entry cannot surface in semantic search).

#### `restore` - Restore Archived Instructions

**Purpose**: Return one or more archived entries to the active surface  
**Mutation**: Yes  
**Eligibility**: Entries with `restoreEligible: false` are rejected

```typescript
// Request
{
  "action": "restore",
  "ids": string[],
  "restoreMode"?: "reject" | "overwrite",   // Default "reject" — collision with active id fails
  "dryRun"?: boolean
}

// Response
{
  "restored": number,
  "restoredIds": string[],
  "restoreErrors": Array<{ "id": string, "error": string }>,
  "restoreMode": "reject" | "overwrite",
  "dryRun": boolean
}
// dryRun: { "dryRun": true, "restored": 0, "restoredIds": [], "wouldRestore": number, "wouldRestoreIds": string[], "restoreMode" }
```

**Example**: `{"action":"restore","ids":["flat-entry"]}` returned
`{ "restored": 1, "restoredIds": ["flat-entry"], "restoreErrors": [], "restoreMode": "reject", "dryRun": false }`.

Audit action: `restore`. The restored entry's embedding vector is marked
stale so the next refresh recomputes it.

#### `purgeArchive` - Delete Archived Instructions and Their History

**Purpose**: Destructive deletion of archived entries, with their revision history and events  
**Mutation**: Yes  
**Safety**: Bootstrap mutation-gated; bulk operations require `force: true`
above `INDEX_SERVER_MAX_BULK_DELETE` and auto-create a zip backup
(`purge_backup` audit) before deletion. Audit `purge_blocked` on gate denial.

```typescript
// Request
{
  "action": "purgeArchive",
  "ids": string[],
  "force"?: boolean,
  "dryRun"?: boolean
}

// Response
{
  "purged": number,
  "purgedIds": string[],
  "missing": string[],
  "purgeErrors": Array<{ "id": string, "error": string }>,
  "backupDir"?: string,
  "historyErased": { [id: string]: number },  // revisions erased per id
  "verified": boolean,  // nothing of their history is readable afterwards
  "bulkBlocked"?: true,
  "maxBulkDelete"?: number,
  "requestedCount"?: number
}
// dryRun: { "dryRun": true, "purged": 0, "purgedIds": [], "wouldPurge", "wouldPurgeIds", "missing", "historyWouldErase": { [id: string]: number } }
```

**Example**: `{"action":"purgeArchive","ids":["flat-entry"]}` returned
`{ "purged": 1, "purgedIds": ["flat-entry"], "missing": [], "purgeErrors": [], "historyErased": { "flat-entry": 0 }, "verified": true }`.

Audit actions: `purge` (per id, with `historyErased`), `purge_backup` /
`purge_backup_failed` (pre-mutation backup), `purge_blocked` (gate denial).
**There is no restore path through the server.** Deletion is logical: backups
and file-system remnants are not touched. `index_groom` with `mode.purgeArchive`
erases the same history and reports it the same way (`historyWouldErase` on a dry
run, then `historyErased` and `verified`, also on its `purge` audit rows), but with
no `ids` it purges **every** archived entry. See the
[incident runbook](revision_history.md#incident-runbook-a-leaked-secret-or-personal-data).

#### `governanceUpdate` - Edit Governance Fields

**Tool**: `index_governanceUpdate` (extended); also `index_dispatch` action `governanceUpdate`
**Mutation**: Yes

```typescript
// Request
{
  "action": "governanceUpdate",
  "id": string,
  "owner"?: string, "status"?: "draft" | "review" | "approved" | "deprecated",
  "lastReviewedAt"?: string, "nextReviewDue"?: string,
  "riskScore"?: number, "priority"?: number, "priorityTier"?: "P1" | "P2" | "P3" | "P4",
  "requirement"?: string, "categories"?: string[],
  "bump"?: "patch" | "minor" | "major" | "none",
  "expectedRevision"?: number
}
```

**Example**: `{"action":"governanceUpdate","id":"search-guide","owner":"search-team","status":"review","bump":"minor"}` returned

```json
{ "id": "search-guide", "changed": true, "version": "1.1.0", "contentRevision": 2, "owner": "search-team", "status": "review",
  "lastReviewedAt": "2026-12-17T19:27:54.745Z", "nextReviewDue": "2027-03-17T19:27:54.745Z", "riskScore": 55,
  "priority": 50, "priorityTier": "P3", "requirement": "optional", "categories": ["docs"] }
```

Unsupported values are refused with an explicit error rather than ignored.

#### `repair`, `enrich`, `reload` - Maintenance

| Action | Tool | Request | Real response |
|--------|------|---------|---------------|
| `repair` | `index_repair` (admin) | `{ "dryRun"?: boolean }` | `{"dryRun":true,"repaired":0,"updated":[],"skippedRepaired":[],"errors":[],"migrationCount":0,"migrationDetails":[],"wouldRepair":0,"wouldRepairIds":[],"wouldRepairSkippedIds":[],"proposed":[]}` |
| `enrich` | `index_enrich` (admin) | none | `{"rewritten":0,"updated":[],"skipped":["002-content-model","…"]}` |
| `reload` | `index_reload` (extended) | none | `{"reloaded":true,"hash":"c8e62536…","count":5}` |

`repair` recomputes stored `sourceHash` values that drifted; `dryRun` lists the proposed changes in
`proposed` without writing. `enrich` writes missing governance fields to disk. `reload` drops
the in-memory index and loads it again. An id another writer changed during `repair` or `enrich`
is skipped and reported in `conflicts`.

#### `manifestStatus`, `manifestRefresh`, `manifestRepair` - Index Manifest

Dispatch forms of the admin tools `manifest_status`, `manifest_refresh` and `manifest_repair`
([manifest.md](manifest.md)). `{"action":"manifestStatus"}` returned
`{ "present": true, "hash": "c8e62536…", "manifestPresent": true, "count": 5, "drift": 0, "verified": true, "details": [] }`.

#### `batch` - Several Actions in One Call

```typescript
{ "action": "batch", "operations": Array<{ "action": string, ... }> }   // "ops" is accepted too
// Response
{ "results": unknown[] }   // one result per operation, in order; a failing operation does not stop the rest
```

**Example**: `{"action":"batch","operations":[{"action":"get","id":"search-guide"},{"action":"get","id":"missing-id"}]}`
returned `{ "results": [ { "hash": "…", "item": { "id": "search-guide", "…": "…" } }, { "notFound": true, "id": "missing-id", "hint": "…" } ] }`.

### 🛠️ **Common Troubleshooting**


#### Parameter Format Issues

#### Incorrect: Sending instruction object directly

```typescript
// This FAILS with "missing entry" error
{
  "method": "tools/call",
  "params": {
    "name": "index_add",
    "arguments": {
      "id": "my-instruction",
      "body": "Content..."
    }
  }
}
```

#### Correct: Wrap in entry field (index_add)

```typescript
{
  "method": "tools/call",
  "params": {
    "name": "index_add",
    "arguments": {
      "entry": {                 // ← Required wrapper for direct index_add
        "id": "my-instruction",
        "body": "Content..."
      },
      "lax": true
    }
  }
}
```

#### Also correct: Flat params via index_dispatch (v1.8.1+)

```typescript
{
  "method": "tools/call",
  "params": {
    "name": "index_dispatch",
    "arguments": {
      "action": "add",
      "id": "my-instruction",     // ← Flat params accepted by dispatcher
      "body": "Content...",
      "lax": true
    }
  }
}
```

#### Backup Restoration

#### Incorrect: Sending backup file directly

```typescript
// Backup files often contain arrays or metadata
{
  "entries": [
    {"id": "...", "body": "..."},
    {"id": "...", "body": "..."}
  ],
  "timestamp": "...",
  "version": "..."
}
```

#### Correct: Extract individual objects

```typescript
// Use index_import for multiple entries
{
  "action": "import", 
  "entries": [
    {"id": "...", "body": "..."},  // Individual instruction objects
    {"id": "...", "body": "..."}
  ],
  "mode": "skip"
}
```

#### Error Response Handling

### Index Visibility / Index Recovery Guide

This guide applies to the **JSON backend** (one file per entry). Use it when an instruction file exists on disk but one or more MCP operations (typically `index_dispatch` with action `list`) fail to show it, or when index hash/count drift is suspected. The server now self‑heals many cases automatically; these steps document observability and manual recovery levers.

#### 1. Quick Triage Decision Tree

| Symptom | Fast Check | Expected Auto‑Repair? | Next Step |
|---------|------------|-----------------------|-----------|
| `get` works, `list` missing id | Call `index_dispatch` with action `list` and `expectId` | Yes (targeted reload + late materialize) | If still absent, step 2 |
| Both `get` and `list` miss id but file present on disk | Call `index_dispatch` with action `getEnhanced` | Yes (invalidate + late materialize) | If not repaired, step 3 |
| Hash/count mismatch after bulk adds | Re‑invoke `list` with `expectId` for a missing representative id | Yes | If mismatch persists, step 4 |
| Many files absent / widespread drift | Check trace flags (`repairedVisibility`, `lateMaterialized`) | Partial (may be iterative) | Step 4 (full reload) |
| Corrupt JSON (parse error) | Manual open file; validate JSON | No (rejected) | Fix file or remove |
| Need clean forensic baseline | Confirm backups/ | n/a | Step 5 (reset modes) |

#### 2. Verify Auto‑Repair Flags

Enable tracing (`INDEX_SERVER_TRACE_LEVEL`, see [tracing.md](tracing.md)). Invoke:

```json
{ "name": "index_dispatch", "arguments": { "action": "list", "expectId": "your-id" } }
```

Trace line `[trace:list]` includes:

* `repairedVisibility: true` → entry surfaced via reload or late materialization
* `lateMaterialized: true` → file parsed & injected without full reload
* `attemptedReload/attemptedLate` → repair paths tried (even if final repair failed)

If `expectOnDisk:true` and `expectInIndex:false` AND no repair flags turned true, proceed to step 3.

#### 3. Target a Single ID Repair

Call enhanced getter (exposes repair):

```json
{ "name": "index_dispatch", "arguments": { "action": "getEnhanced", "id": "your-id" } }
```

Outcomes:

* Returns `{ item }` → repaired
* Returns `{ notFound:true }` but file exists → likely validation failure (check file JSON + required fields)

If repaired, re‑run `list` (no restart needed). If not, inspect file integrity:

1. Confirm `.json` extension & UTF‑8 encoding
2. Ensure `id` inside file matches filename
3. Validate mandatory fields: `id`, `body`

#### 4. Full Index Reload / Sanity Sweep

If multiple items missing:

1. Force a reload: `index_dispatch {"action":"reload"}`
2. Optionally trigger a groom (if enabled) for hash recomputation & normalization.
3. Run `integrity_verify` and check `issueCount: 0`.

#### 5. Reset / Seed Strategies

Back up the whole catalog first: the instructions directory, and on SQLite the database file with
its `-wal` and `-shm` files. To start again from the seed set, stop the server, move the catalog
aside and start the server: it seeds an empty catalog. To go back, stop the server and put the
backup in place of the catalog. On SQLite the dashboard's `POST /api/sqlite/reset` empties the
catalog after taking a safety snapshot ([sqlite_admin_api.md](sqlite_admin_api.md#post-apisqlitereset)).


#### 6. Bulk Validation After Recovery

After any repair/reset:

1. `index_dispatch` with action `list` → record `count` & `hash`
2. Spot check 2–3 representative IDs with `get`
3. Run `integrity_verify` and `index_dispatch {"action":"health"}`
4. Check traces for unexpected high frequency of `lateMaterializeRejected` (indicates malformed files)

#### 7. When to Escalate

Open an issue if ANY occurs:

* Repeated absence requiring >1 repair per same id per hour
* `lateMaterializeRejected` increments for properly formatted files
* index hash oscillates between >3 distinct values without mutations

Include in report: recent `[trace:list]` payload, file stat (mtime/size), and whether `invalidate` was manually triggered.

#### 8. Preventive Practices

* Avoid out‑of‑band writes that keep file open (write atomically: temp file + rename)
* Keep filenames stable; changing internal `id` without renaming breaks validation
* Run periodic groom in maintenance windows for normalization & hash check
* Use overwrite flag for planned corrections instead of editing large batches manually

---




All mutation operations now return enhanced error information:

```typescript
{
  "created": false,
  "error": "mandatory/critical require owner",  // Machine-readable
  "feedbackHint": "Submit feedback_submit with reproEntry",
  "reproEntry": {                               // Debugging context
    "id": "problem-id",
    "bodyPreview": "First 200 chars..."
  }
}
```

### 📊 Analytics & Governance

#### `governanceHash` - Governance Hash

**Purpose**: A stable hash over each entry's governance fields, for metadata drift detection
**Mutation**: No

```typescript
// Request
{ "action": "governanceHash" }

// Response
{
  "count": number,
  "governanceHash": string,
  "items": Array<{ "id", "title", "version", "owner", "priorityTier", "nextReviewDue", "semanticSummarySha256", "changeLogLength" }>
}
```

A real call returned `{ "count": 3, "governanceHash": "f0747495…", "items": [ { "id": "002-content-model", "title": "Index Server Content Model & Field Reference", "version": "1.0.0", "owner": "system", "priorityTier": "P4", "nextReviewDue": "2027-04-16T19:29:22.674Z", "semanticSummarySha256": "7b0304d6…", "changeLogLength": 1 }, "…" ] }`.
How the hash is computed: [migration.md](migration.md#6-governance-hash-reproducibility).

#### `usage_track` - Usage Analytics

**Purpose**: Record that an entry was retrieved, applied or cited, with an optional signal
**Mutation**: Yes (refused under `INDEX_SERVER_MUTATION=0`)

```typescript
// usage_track arguments
{
  "id": string,                     // or "instructionId"
  "action"?: "retrieved" | "applied" | "cited",
  "signal"?: "helpful" | "not-relevant" | "outdated" | "applied",
  "comment"?: string                // at most 256 chars
}

// Response
{ "id", "usageCount", "retrievedCount", "appliedCount", "firstSeenTs", "lastUsedAt",
  "lastRetrievedAt"?, "lastAppliedAt"?, "action"?, "signal"?, "comment"? }
```

**Example**: `usage_track {"id":"deploy-checklist","action":"applied","signal":"helpful","comment":"used in release 1.50"}` returned

```json
{ "id": "deploy-checklist", "usageCount": 2, "retrievedCount": 1, "appliedCount": 1,
  "firstSeenTs": "2026-12-17T19:29:22.577Z", "lastUsedAt": "2026-12-17T19:29:22.654Z",
  "lastRetrievedAt": "2026-12-17T19:29:22.633Z", "lastAppliedAt": "2026-12-17T19:29:22.654Z",
  "action": "applied", "signal": "helpful", "comment": "used in release 1.50" }
```

Usage tracking is on by default; `INDEX_SERVER_USAGE_ENABLED=0` turns it off.


**Split counters:** usage is tracked as two monotonic sub-counters:

| Field | Meaning |
| ----- | ------- |
| `retrievedCount` | Times the entry was explicitly retrieved (`get`, explicit-id `export`, `action:'retrieved'`). **Legacy:** counts recorded before 1.50.0 also include the search/query top-3 auto-track, and cannot be split out. |
| `appliedCount` | Times the entry was actually applied/cited (`action:'applied'` or `signal:'applied'`). |
| `impressionCount` | Times the entry appeared in an auto-tracked `index_search` or `query` top-3. Reported by `usage_hotset` only, and omitted there while unknown (a record from before 1.50.0). Not usage: it is not part of `usageCount`, moves no timestamp or signal, does not use the per-id usage rate-limit budget, and an impression-only entry is not in `usage_hotset`. Counted from the first impression after upgrade; earlier impressions are inside the legacy `retrievedCount`. |
| `usageCount` | **Deprecated** derived total = `retrievedCount + appliedCount`. Retained one minor version for backward compatibility. |

`lastRetrievedAt` / `lastAppliedAt` timestamp each sub-counter independently.

**Signal-only calls:** a *signal-only* call (e.g. `signal:'helpful'` with no `action`) now records the signal/comment **without** incrementing either counter. Previously it bumped `usageCount`. Pass `action:'applied'` (or `signal:'applied'`) to count an application.

**Auto-track scope:** when `INDEX_SERVER_AUTO_USAGE_TRACK` is on, `index_search` auto-records at most the **top-3** results (was top-10) as **impressions** (before 1.50.0, as retrievals); `index_dispatch` records the top-3 `query` results as impressions, and each explicit-id `export` and the entry a `get` returns as retrievals. A search followed by a `get` of the same entry therefore counts one impression and one retrieval, not two retrievals. `list`/`listScoped` are **not** auto-tracked (browse, not retrieval). No auto-tracked event ever advances `appliedCount` or records a signal.

### 🔍 Diagnostic Operations


#### `inspect` - Raw Entry for Debugging

**Tool**: `index_inspect` (admin); also `index_dispatch` action `inspect`
**Mutation**: No

```typescript
// Request
{ "action": "inspect", "id": string }

// Response, entry loaded
{ "id": string, "exists": true, "schemaErrors"?: string, "classificationIssues"?: string[],
  "normalized"?: InstructionEntry, "raw": InstructionEntry }
// Response, file on disk but not loaded (JSON backend)
{ "id": string, "exists": false, "fileMissing": false, "skipped": true, "skipReason": string }
// Response, unknown id
{ "id": string, "exists": false, "fileMissing": true }
```


### 📬 Inter-Agent Messaging

Eleven `messaging_*` tools (extended tier) provide short-lived inter-agent messaging. They are
**not** part of the instruction index: messages persist to JSONL on disk and expire, and nothing
about them enters the governed catalog.

`messaging_manage` is the recommended entry point — a single dispatcher whose `action` mirrors the
ten standalone `messaging_<action>` tools 1:1. The standalone tools remain registered.

All eleven are gated at registration on `INDEX_SERVER_MESSAGING_ENABLED` (default on). With it set
to `0` they vanish from `tools/list`, the dashboard REST routes are skipped, and the Messaging tab
is hidden (see the environment table above).

Full semantics, channel model, TTL and acknowledgement rules, and the REST surface:
**[messaging.md](messaging.md)**.

## Tool Inventory (Authoritative Reference)

<!-- BEGIN GENERATED: tool inventory (npm run docs:tools) -->

> **67 registered tools** — core 6, extended 28, admin 33.
>
> Generated from `src/services/toolRegistry.ts` at the **admin** tier, which is the
> full declared surface. `npm run contract:tools` fails when this table drifts from
> the registry. Use `meta_tools` for the runtime view of a specific server.
>
> `stable` and `mutation` are the registry visibility/gating contract, not a claim
> about persistence side effects. `feedback_submit` is `stable` and `core` so agents
> can always report issues even though it writes. The three `diagnostics_*` tools are
> `mutation` *and* gated at registration on `INDEX_SERVER_STRESS_DIAG=1` or
> `INDEX_SERVER_DEBUG=1`; without one of those they are not registered at all. The
> eleven `messaging_*` tools are likewise gated on `INDEX_SERVER_MESSAGING_ENABLED=1`
> and documented in [messaging.md](messaging.md).

| Tool Name | Classification | Tier | Description |
|-----------|---------------|------|-------------|
| `bootstrap` | mutation | extended | Mutation confirmation only. Never use for reads, search, help, or initialization. Call action=request only after a mutation reports bootstrap_confirmation_required, then action=confirm with the issued token. action=status is a one-time diagnostic and must not be retried when doNotRetry=true. |
| `bootstrap_confirmFinalize` | mutation | admin | Finalize bootstrap by submitting issued token; enables guarded mutations. |
| `bootstrap_request` | mutation | admin | Request a human confirmation bootstrap token (hash persisted, raw returned once). |
| `bootstrap_status` | stable | admin | Return bootstrap gating status (referenceMode, confirmed, requireConfirmation). |
| `dashboard_config` | stable | admin | Deterministic snapshot of every recognized environment / feature flag with metadata (category, stability, default, reload behavior). Flags marked sensitive return only a present boolean, never the value. |
| `diagnostics_block` | mutation | admin | Intentionally CPU blocks the event loop for N ms (diagnostic stress). |
| `diagnostics_handshake` | stable | admin | Return recent handshake events (ordering/ready/list_changed trace). |
| `diagnostics_memoryPressure` | mutation | admin | Allocate &amp; release transient memory to induce GC / memory pressure. |
| `diagnostics_microtaskFlood` | mutation | admin | Flood the microtask queue with many Promise resolutions to probe event loop starvation. |
| `feature_status` | stable | admin | Report active index feature flags and counters. |
| `feedback_manage` | mutation | extended | Manage feedback entries through a single action dispatcher. Actions: submit, list, get, update, delete, stats. |
| `feedback_submit` | stable | core | Submit feedback entry (issue, status report, security alert, feature request, etc.). Refused when INDEX_SERVER_MUTATION=0. |
| `gates_evaluate` | stable | extended | Evaluate configured gating criteria over current index. |
| `graph_export` | stable | extended | Export instruction relationship graph (schema v1 minimal or v2 enriched). |
| `health_check` | stable | core | Returns server health status &amp; version. |
| `help_overview` | stable | core | Structured onboarding guidance for new agents (tool discovery, index lifecycle, promotion workflow). |
| `index_add` | mutation | extended | Add a single instruction (lax mode fills defaults; overwrite optional). |
| `index_archive` | mutation | admin | Archive one or more active instructions (move to archive store, atomically). Closed-enum reason taxonomy (deprecated\|superseded\|duplicate-merge\|manual\|legacy-scope). Restorable unless restoreEligible:false. Surfaced via index_dispatch action:"archive". |
| `index_debug` | stable | admin | Dump raw index state for debugging (entry count, keys, load status). |
| `index_diagnostics` | stable | admin | Summarize loader diagnostics: scanned vs accepted, skipped reasons, missing IDs, optional trace sample. |
| `index_dispatch` | stable | core | Unified dispatcher for instruction index operations. Required: "action". Use action="capabilities" for every action and its parameters; prefer index_search for search. |
| `index_enrich` | mutation | admin | Persist normalization of placeholder governance fields to disk. |
| `index_getArchived` | stable | admin | Read a single archived entry by id. Surfaced via index_dispatch action:"getArchived". Returns null when not present. |
| `index_governanceHash` | stable | extended | Return governance projection &amp; deterministic governance hash. |
| `index_governanceUpdate` | mutation | extended | Patch governance fields (owner/status/review dates/riskScore/priority/priorityTier/requirement + optional version bump); supports an expectedRevision precondition. |
| `index_groom` | mutation | admin | Groom index: normalize, repair hashes, merge duplicates, ARCHIVE deprecated (was: remove), remap categories. Usage signals never change priority or requirement: entries with outdated signals are listed in recommendations[] ({ id, reason: "outdated-signal", count, lastSignal }) for review, and signalApplied is always 0. Idempotent: a second run over unchanged state writes nothing. Spec 006 Phase D: retirement paths now archive instead of delete; pass mode.purgeArchive=true (mutually exclusive with retirement flags) to purge archived entries and their revision history. |
| `index_health` | stable | admin | Compare live index to canonical snapshot for drift. |
| `index_import` | mutation | extended | Import instruction entries from: inline array (entries), stringified JSON array, file path to JSON array (entries as string), or directory of .json files (source). |
| `index_inspect` | stable | admin | Return raw instruction entry by ID for debugging (full JSON). |
| `index_listArchived` | stable | admin | List archived entries with optional filters (category, contentType, reason, source, archivedBy, restoreEligible). Set includeContent:true to include bodies. Surfaced via index_dispatch action:"listArchived". |
| `index_normalize` | mutation | admin | Normalize instruction JSON files (hash repair, version hydrate, timestamps) with optional dryRun. |
| `index_patch` | mutation | extended | Patch an instruction body in place (splice/append/prepend/replace) or update metadata fields (title/semanticSummary/categories/primaryCategory/contentType) via op:metadata without touching the body; supports expectedRevision (contentRevision) and expectedSourceHash preconditions for lost-update protection. A body change bumps the patch version unless bump says otherwise. Editing does not erase revision history. |
| `index_pruneRevisions` | mutation | admin | Prune revision history oldest-first, or erase one id's history (purgeAll); records untouched. Dry-run first. Erasure is logical: rotate exposed credentials. Surfaced via index_dispatch action:"pruneRevisions". |
| `index_purgeArchive` | mutation | admin | Delete archived entries and their revision history. Not undoable through the server; backups untouched; erasure is logical, so rotate exposed credentials. Bootstrap-gated; INDEX_SERVER_MAX_BULK_DELETE limit with auto-backup. Surfaced via index_dispatch action:"purgeArchive". |
| `index_reload` | mutation | extended | Force reload of instruction index from disk. |
| `index_remove` | mutation | extended | Delete instruction entries by id. Over INDEX_SERVER_MAX_BULK_DELETE (default 5) needs force=true and backs up first; dryRun=true previews. mode:"purge" (or purge:true) deletes the record and erases its revision history. Omitting mode deletes the record but does not erase its history (historyRetained), and returns defaultBehaviorChangeWarning: the default will become mode:"archive" (archive store, restorable). |
| `index_repair` | mutation | admin | Repair out-of-sync sourceHash fields (noop if none drifted). Pass dryRun:true to preview the affected ids and proposed old/new hashes without writing. |
| `index_restore` | mutation | admin | Restore archived entries back to the active store. restoreMode:"reject" (default) fails on id collision; restoreMode:"overwrite" replaces the active entry. Entries marked restoreEligible:false cannot be restored. Surfaced via index_dispatch action:"restore". |
| `index_restoreRevision` | mutation | admin | Restore a kept revision as a new forward revision; the displaced current becomes history. Version bumped, changeLog appended. Surfaced via index_dispatch action:"restoreRevision". |
| `index_schema` | stable | extended | Return instruction JSON schema, examples, validation rules, and promotion workflow guidance for self-documentation. |
| `index_search` | stable | core | 🔍 PRIMARY: Search instructions by keywords, phrase or structural fields; returns instruction IDs. Modes: keyword (words), regex, semantic (embeddings); omit mode for the server default. Use this FIRST, then index_dispatch get for details. |
| `integrity_manifest` | stable | admin | Verify integrity of index manifest entries against stored sourceHash values. |
| `integrity_verify` | stable | extended | Verify each instruction body hash against stored sourceHash. |
| `manifest_refresh` | mutation | admin | Rewrite manifest from current index state. |
| `manifest_repair` | mutation | admin | Repair manifest by reconciling drift with index. |
| `manifest_status` | stable | admin | Report index manifest presence and drift summary. |
| `messaging_ack` | mutation | extended | Acknowledge (mark as read) one or more messages by ID. |
| `messaging_get` | stable | extended | Get a single message by ID with full details. |
| `messaging_list_channels` | stable | extended | List all active messaging channels with message counts and latest timestamps. |
| `messaging_manage` | mutation | extended | Dispatcher consolidating all 10 messaging_&lt;action&gt; tools into a single MCP surface. Pick the underlying operation with action= (send/read/list_channels/ack/stats/get/update/purge/reply/thread). Mirrors the individual tools 1:1; the standalone messaging_&lt;action&gt; tools remain available but messaging_manage is the recommended entry-point. |
| `messaging_purge` | mutation | extended | Delete messages: all, by channel, or by specific IDs. |
| `messaging_read` | stable | extended | Read messages from a channel with visibility filtering. Supports unread-only, limit, mark-as-read, tag filtering, and sender filtering. markRead:true is refused when INDEX_SERVER_MUTATION=0. |
| `messaging_reply` | mutation | extended | Reply to a message with auto-populated channel and parentId. Supports reply-all (all original recipients) or reply-to-sender. |
| `messaging_send` | mutation | extended | Send a message to a channel with recipient targeting. Supports broadcast (*), directed, priority, TTL, threading, and structured payloads. |
| `messaging_stats` | stable | extended | Get messaging statistics for a reader: total, unread, channel count. |
| `messaging_thread` | stable | extended | Retrieve a full message thread by root parentId. Returns parent + all nested replies sorted chronologically. |
| `messaging_update` | mutation | extended | Update mutable fields of a message (body, recipients, payload, persistent flag). |
| `meta_activation_guide` | stable | admin | Comprehensive guide for activating Index Server tools in VSCode. Explains why settings.json alone is insufficient and provides activation function reference for all tool categories. |
| `meta_check_activation` | stable | admin | Check activation requirements for a specific tool. Returns the VSCode activation function needed and step-by-step instructions. |
| `meta_tools` | stable | admin | Enumerate available tools &amp; their metadata. |
| `metrics_snapshot` | stable | extended | Performance metrics summary for handled methods. |
| `promote_from_repo` | mutation | extended | Scan a local Git repository and promote its knowledge content (constitutions, docs, instructions, specs) into the instruction index. Reads .specify/config/promotion-map.json and instructions/*.json from the target repo. |
| `prompt_review` | stable | extended | Static analysis of a prompt returning issues &amp; summary. |
| `trace_dump` | stable | admin | Write the in-memory trace ring buffer to a file and return a summary (records count, bytes, env). Requires tracing to be enabled. Refused when INDEX_SERVER_MUTATION=0. |
| `usage_flush` | mutation | admin | Reset usage counters for a specific instruction (by id) or for entries with lastUsedAt before a given date. |
| `usage_hotset` | stable | extended | Return the most-used instruction entries (hot set). retrievedCount from before 1.50.0 includes search impressions. |
| `usage_track` | stable | core | Track instruction usage with optional qualitative signal. Params: id (required), action (retrieved\|applied\|cited), signal (helpful\|not-relevant\|outdated\|applied), comment (short text, max 256 chars). Refused when INDEX_SERVER_MUTATION=0. |

<!-- END GENERATED: tool inventory -->

### Tier Visibility

- **Core**: Always visible. Essential daily-use tools.
- **Extended**: Opt-in via `INDEX_SERVER_FLAG_TOOLS_EXTENDED=1`
- **Admin**: Opt-in via `INDEX_SERVER_FLAG_TOOLS_ADMIN=1`. Operations/debug tools.

**Tiers control what `tools/list` advertises, not what may be called.** A tool
hidden by tier stays callable by a client that already knows its name — that is
the intended contract: tiers reduce the visible count without removing anything. Enforcement is a separate concern, handled by the
mutation gate (`INDEX_SERVER_MUTATION`), bootstrap confirmation, and the
registration-time gates for dangerous diagnostics and messaging.

What `tools/call` *does* enforce is that the name is **declared in
the tool registry at all**. A handler registered without a registry entry is
refused with `-32601`, identically to an unknown tool, so the callable surface
always equals the declared surface (constitution A-2). Do not "upgrade" that
check to the flag-resolved tier: it would make `index_add`, `index_patch`,
`index_remove` and every other extended/admin tool uncallable by default.

## 📈 Performance

No latency or throughput targets are measured for this release. Measured figures, and the
commands that reproduce them, are in [CHANGELOG.md](../CHANGELOG.md). To measure search on your
own machine, run `scripts/perf/benchmark-search.ps1` against a running dashboard, and for search
quality `npm run eval:search` ([testing.md](testing.md#search-quality-evaluation-npm-run-evalsearch)).


## 🚨 Error Handling

### Standard JSON-RPC Error Codes

| Code | Name | Description | Resolution |
|------|------|-------------|------------|
| -32700 | Parse Error | Invalid JSON received | Check request format |
| -32600 | Invalid Request | Invalid JSON-RPC format | Verify protocol compliance |
| -32601 | Method Not Found | Unknown method/action | Check available actions |
| -32602 | Invalid Params | Parameter validation failed | Review parameter schema |
| -32603 | Internal Error | Server-side error | Check logs and report |

### Refusals that are results, not errors

The server defines no custom JSON-RPC error codes for tools. Most failures that a caller can act on
come back as a normal result with an `error` field, so they are never retried as transport errors:

| Result | Meaning |
|--------|---------|
| `{ "error": "mutation_blocked", "reason": ... }` | A write was refused through `index_dispatch` ([when a write is refused](#when-a-write-is-refused)) |
| `{ "error": "precondition_failed", "expectedRevision", "actualRevision" }` | `expectedRevision` or `expectedSourceHash` did not match; nothing written |
| `{ "error": "invalid_params", "reason": ... }` | A malformed id or argument the schema could not catch |
| `{ "notFound": true, "id": ... }` | The id does not exist |

JSON-RPC errors are used for: `-32601` (unknown tool, unknown dispatch action, or a direct write
tool under `INDEX_SERVER_MUTATION=0`) and `-32602` (arguments that fail the tool's input schema).


### Error Response Format

```typescript
interface ErrorResponse {
  jsonrpc: "2.0"
  id: string | number
  error: {
    code: number
    message: string
    data?: {
      action?: string
      validation?: object
      suggestion?: string
      documentation?: string
    }
  }
}
```

## 🔧 Integration Examples

### Node.js (MCP TypeScript SDK)

```typescript
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
  command: 'npx',
  args: ['-y', '@jagilber-org/index-server'],
  env: { ...process.env, INDEX_SERVER_FLAG_TOOLS_EXTENDED: '1' },
});
const client = new Client({ name: 'my-agent', version: '1.0.0' }, { capabilities: {} });
await client.connect(transport);

const { tools } = await client.listTools();
const res = await client.callTool({ name: 'index_dispatch', arguments: { action: 'list', limit: 10 } });
const page = JSON.parse(res.content[0].text);   // { hash, count, items }
await client.close();
```

### Raw JSON-RPC over stdio

Send one JSON object per line on the server's stdin: `initialize`, then
`notifications/initialized`, then `tools/call` requests.

```json
{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"raw","version":"0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"index_dispatch","arguments":{"action":"list","limit":1}}}
```

### Without MCP

Agents that cannot load MCP tools can use the REST client scripts described
[below](#rest-client-scripts-agent-access-without-mcp).


## 📚 Schema Reference

### Environment Variables (Runtime Behavior)

The settings that most affect tool behaviour. Every setting, with defaults and validation, is in
[configuration.md](configuration.md).

| Variable | Purpose | Default |
|----------|---------|---------|
| `INDEX_SERVER_MUTATION` | `0` makes the runtime read-only. | `1` |
| `INDEX_SERVER_DIR` | Instructions directory (JSON backend; import source for SQLite). | `instructions/` under the state root |
| `INDEX_SERVER_STORAGE_BACKEND` | `json` or `sqlite`. | see [configuration.md](configuration.md) |
| `INDEX_SERVER_FLAG_TOOLS_EXTENDED` / `INDEX_SERVER_FLAG_TOOLS_ADMIN` | Show the extended / admin tool tiers in `tools/list`. | `0` |
| `INDEX_SERVER_STRICT_CREATE` | Enforce strict create (no implicit upsert). | `0` |
| `INDEX_SERVER_STRICT_REMOVE` | Enforce strict remove (must exist). | `0` |
| `INDEX_SERVER_MAX_BULK_DELETE` | Above this many ids, remove and purge need `force: true` and take a backup first. | `5` |
| `INDEX_SERVER_BODY_WARN_LENGTH` | Largest body `add`, `import` and `patch` accept. | `50000` |
| `INDEX_SERVER_DEFAULT_PAGE_SIZE` | Default `list` page size. | `50` |
| `INDEX_SERVER_REVISION_HISTORY_ENABLED` | Keep earlier content on every content-changing write. | `1` |
| `INDEX_SERVER_USAGE_ENABLED` | Usage tracking (`usage_track`, auto-tracking, `usage_hotset`). | `1` |
| `INDEX_SERVER_AUTO_USAGE_TRACK` | Record search impressions and retrievals automatically. | see [configuration.md](configuration.md) |
| `INDEX_SERVER_FEATURES` | Extra feature counters (comma list: `window,hotness,drift,risk`). | none |
| `INDEX_SERVER_SEMANTIC_ENABLED` | Allow `mode: "semantic"`. | `0` |
| `INDEX_SERVER_MESSAGING_ENABLED` | Register the `messaging_*` tools. | `1` |
| `INDEX_SERVER_RATE_LIMIT` | Dashboard HTTP API and usage-tracking rate limit, requests per minute; `0` disables. | `0` |
| `INDEX_SERVER_AGENT_ID` | Identifier of the agent performing mutations. | unset |
| `INDEX_SERVER_WORKSPACE` | Source workspace recorded on new entries. | unset |
| `INDEX_SERVER_LOG_FILE` | File logging; `1` means `logs/mcp-server.log` under the state root. | `1` |
| `INDEX_SERVER_LOG_MAX_BYTES` / `INDEX_SERVER_LOG_MAX_FILES` | Log rotation size and file count; `0` bytes disables rotation. | 50 MiB / 5 |
| `INDEX_SERVER_VERBOSE_LOGGING` | Verbose RPC / transport logging. | `0` |
| `INDEX_SERVER_TRACE` / `INDEX_SERVER_TRACE_CATEGORIES` / `INDEX_SERVER_TRACE_DIR` | Structured tracing ([tracing.md](tracing.md)). | off |
| `INDEX_SERVER_DASHBOARD` | Admin dashboard. | `1` (all profiles) |
| `INDEX_SERVER_DASHBOARD_PORT` | Dashboard HTTP port. | `8787` |
| `INDEX_SERVER_DASHBOARD_HOST` | Dashboard bind address. | `127.0.0.1` |
| `INDEX_SERVER_DASHBOARD_TRIES` | Port retry attempts for the dashboard. | `10` |


### Core Data Types

#### InstructionEntry

The canonical record is `schemas/instruction.schema.json` (also returned by `index_schema`). Fields:

```typescript
interface InstructionEntry {
  // Authored
  id: string                    // lower-case, at most 120 chars
  title: string                 // at most 200 chars
  body: string                  // at most INDEX_SERVER_BODY_WARN_LENGTH (default 50000) chars
  rationale?: string
  semanticSummary?: string      // derived from the body unless sent
  categories: string[]
  primaryCategory?: string      // one of categories
  contentType: 'agent' | 'skill' | 'instruction' | 'prompt' | 'workflow' | 'knowledge' | 'template' | 'integration'
  priority: number              // 1-100, LOWER = more important; default 50
  audience: 'individual' | 'group' | 'all'
  requirement: 'mandatory' | 'critical' | 'recommended' | 'optional' | 'deprecated'
  links?: Array<{ target: string; rel?: 'related' | 'prerequisite' | 'sequel' | 'part-of' | 'see-also'; label?: string }> // at most 25
  deprecatedBy?: string
  supersedes?: string
  extensions?: object

  // Governance
  version: string               // MAJOR.MINOR.PATCH
  changeLog: Array<{ version: string; changedAt: string; summary: string }>
  status: 'draft' | 'review' | 'approved' | 'deprecated'
  owner: string
  classification: 'public' | 'internal' | 'restricted'
  priorityTier: 'P1' | 'P2' | 'P3' | 'P4'
  riskScore?: number
  reviewIntervalDays?: number
  lastReviewedAt?: string
  nextReviewDue?: string

  // Scoping
  workspaceId?: string
  userId?: string
  teamIds?: string[]
  sourceWorkspace?: string
  createdByAgent?: string

  // Server-managed
  schemaVersion: string         // "10" in 1.50.0
  sourceHash: string            // SHA-256 of the canonical body
  contentRevision: number       // compare-and-swap counter; see expectedRevision
  createdAt: string
  updatedAt: string

  // Usage (server-managed)
  usageCount?: number; retrievedCount?: number; appliedCount?: number
  firstSeenTs?: string; lastUsedAt?: string; lastRetrievedAt?: string; lastAppliedAt?: string
  signalHistory?: object[]; lastSignaledAt?: string

  // Archive (archived entries only)
  archivedAt?: string; archivedBy?: string
  archiveReason?: 'deprecated' | 'superseded' | 'duplicate-merge' | 'manual' | 'legacy-scope'
  archiveSource?: 'groom' | 'remove' | 'archive' | 'import-migration'
  restoreEligible?: boolean
}
```


## Dispatcher Quick Reference

Read actions:

| Action | Params | Result (primary fields) |
|--------|--------|-------------------------|
| list | { category?, contentType?, limit?, offset?, includeBody?, expectId? } | { hash, count, items } |
| get | { id, bodyOffset?, bodyLimit?, includeArchived? } | { hash, item, bodyPagination? } or { notFound } |
| search | see [search](#search---text-and-structural-search) | { hash, count, totalMatches, items, results, query } |
| query | { categoriesAll?, categoriesAny?, excludeCategories?, contentType?, priorityMin?, priorityMax?, priorityTiers?, requirements?, text?, limit?, offset? } | { hash, total, count, offset, limit, items } |
| categories | none | { count, categories: [{ name, count }] } |
| diff | { clientHash?, known? } | { upToDate, hash } or { hash, added, updated, removed } or { hash, changed } |
| export | { ids?, metaOnly?, includeHistory?, includeArchived? } | { hash, count, items } or a revision-export document |
| batch | { operations:[ { action,... }, ... ] } | { results:[ ... ] } |


Mutation actions (enabled by default unless `INDEX_SERVER_MUTATION=0`):

| Action | Params | Result (primary fields) | Notes |
|--------|--------|------------------------|-------|
| add | { id, body, title?, overwrite?, lax?, expectedRevision? } or { entry, overwrite?, lax?, expectedRevision? } | { id, success, created, overwritten, skipped, hash, verified, contentRevision } | Flat params or entry wrapper; lax fills defaults |
| import | { entries?, source?, mode?:"skip"\|"overwrite", history? } | { hash, imported, skipped, overwritten, total, errors, verified } | Bulk add/update |
| remove | { ids, mode?, purge?, force?, dryRun?, missingOk? } | { removed, removedIds, missing, errorCount, errors, historyRetained?, historyErased? } | Delete (history kept unless mode:"purge") |
| reload | none | { reloaded:true, hash, count } | Clears and reloads |
| groom | { mode? } | { previousHash, hash, scanned, repairedHashes, normalizedCategories, deprecatedRemoved, duplicatesMerged, signalApplied, filesRewritten, purgedScopes, migrated, remappedCategories, dryRun, notes, recommendations } | Normalization, duplicate merge, outdated-signal recommendations |
| repair | { dryRun? } | { repaired, updated, errors, wouldRepair?, proposed? } | Fix stored sourceHash mismatches |
| enrich | none | { rewritten, updated, skipped } | Persist missing governance fields |
| bootstrapRequest | { rationale? } | { status, gatedReason, token, expiresAt, nextAction } | First-write confirmation, step 1: returns a one-time token to the caller. Ask the user before step 2 |
| bootstrapConfirm | { token } | { result: { confirmed }, status, nextAction } | First-write confirmation, step 2. Then retry the refused write; it is not retried for you |
| governanceUpdate | { id, owner?, status?, lastReviewedAt?, nextReviewDue?, riskScore?, priority?, priorityTier?, requirement?, categories?, bump?, expectedRevision? } | { id, changed, version, contentRevision, owner, status, … } | Controlled governance metadata edit. Unsupported values are rejected with an explicit error rather than ignored. |

Batch example (`arguments` of a `tools/call` to `index_dispatch`):

```json
{
  "action": "batch",
  "operations": [
    { "action": "get", "id": "alpha" },
    { "action": "list" },
    { "action": "add", "entry": { "id": "temp", "body": "x" }, "lax": true }
  ]
}
```


## Tool Notes

Error semantics: an unknown `action` returns -32601. Arguments that fail the input schema return -32602.

Legacy per-method names were removed; clients must call the dispatcher and supply `action`.


### index_import (mutation)

See [import](#import---bulk-import). Entries may include an optional `links` array (same shape and validation as `index_add`).


### index_repair (mutation when rewriting)

Params: { dryRun?: boolean }
Result: { repaired, updated: [id], skippedRepaired, errors, migrationCount, migrationDetails } and, with dryRun, { wouldRepair, wouldRepairIds, wouldRepairSkippedIds, proposed }.
Notes: An id another writer changed between this pass's read and its write is skipped and listed in `conflicts` (the same shape as `index_groom`'s), never retried.


### index_reload (mutation)

Params: none
Result: { reloaded: true, hash, count }
Effect: Clears in-memory cache and reloads from disk.

### index_remove (mutation)

Params: { ids: string[], mode?: "archive" | "purge", purge?: boolean, force?: boolean, dryRun?: boolean, missingOk?: boolean } (`archivedBy` through `index_dispatch` only)
Result (mode:"archive"): { mode: "archive", archived, archivedIds: string[], missing: string[], archiveErrors: [{ id, error }] }
Result (mode omitted, or mode:"purge"): { mode: "delete" | "purge", removed, removedIds: string[], missing: string[], errorCount, errors: [{ id, error, code? }], backupDir?, defaultBehaviorChangeWarning?, historyRetained?, historyErased?, verified? }
Notes:

* The response `mode` (and the `remove` audit row's) is `"delete" | "archive" | "purge"`: `"delete"` when `mode` is omitted, since the record is deleted and its revision history kept (`historyRetained`); the input enum is unchanged.
* An `errors` item with `code: "revision_conflict"` was refused because the id's history already holds its revision with other content (the record was put back out of band); its `error` names the numbers and the recovery, and nothing was deleted.
* **Default behavior change ahead:** omitting `mode` deletes the record but keeps its history in this release, and emits a `remove_default_change_warning` audit entry and surfaces `defaultBehaviorChangeWarning` on the response. A future major release flips the default to `archive`. Pass `mode` explicitly to insulate callers.
* `mode:"archive"` moves entries to the archive surface (reversible via `index_restore` / dispatcher action `restore`).
* `mode:"purge"` (alias `purge: true`) deletes the entry with its revision history and events. Bulk operations beyond `INDEX_SERVER_MAX_BULK_DELETE` require `force: true` and auto-create a zip backup first.
* Missing ids are reported; operation still succeeds unless all fail. Set `INDEX_SERVER_MUTATION=0` to disable mutations.

### index_groom (mutation)

Params: { ids?: string[], force?: boolean, mode?: { dryRun?: boolean, mergeDuplicates?: boolean, removeDeprecated?: boolean, purgeLegacyScopes?: boolean, remapCategories?: boolean, purgeArchive?: boolean } }
Result: { previousHash, hash, scanned, repairedHashes, normalizedCategories, deprecatedRemoved, duplicatesMerged, signalApplied, filesRewritten, purgedScopes, migrated, remappedCategories, archived?, archivedIds?, archiveErrors?, archiveLocation?, wouldArchive?, wouldArchiveIds?, danglingLinksRemoved?, danglingLinkDetails?, errors?: [{ id, error }], conflicts?: RevisionConflict[], dryRun, notes: string[], recommendations: [{ id, reason: "outdated-signal", count, lastSignal? }] }
Notes:

* `conflicts` lists ids skipped because another writer changed them after groom read them: `{ id, error: "precondition_failed", expectedRevision, actualRevision }`, or `{ id, error: "revision_conflict", revision, newestKept, message, hint }` when the id's history already used that revision. Groom never retries them; the next run picks them up. `index_repair` and `index_enrich` report conflicts the same way.

* dryRun reports planned changes without modifying files (hash remains the same).
* **Retirement paths archive instead of delete:** `removeDeprecated`, `mergeDuplicates`, and `purgeLegacyScopes` move targeted entries to the archive surface (audit action `archive`) rather than unlinking them. `archivedIds` / `archiveErrors` / `archiveLocation` report the moves; `deprecatedRemoved` continues to count entries retired this run.
* `mode.purgeArchive` deletes archived entries with their revision history and events. Cannot be combined with the retirement flags above. Bulk invocations require `force: true` above `INDEX_SERVER_MAX_BULK_DELETE`; an auto-zip backup is created (`purge_backup` audit) before deletion. Response shape switches to `{ mode: "purgeArchive", purged, purgedIds, purgeErrors?, backupZip? }`.
* repairedHashes: number of entries whose stored sourceHash was corrected.
* normalizedCategories: entries whose categories were lowercased/deduped/sorted.
* duplicatesMerged: number of duplicate entry merges (non-primary members processed).
* purgedScopes: legacy scope:* category tokens removed from disk when purgeLegacyScopes enabled.
* mergeDuplicates selects a primary per identical body hash (prefers earliest createdAt then lexicographically smallest id) and merges categories, priority (min), riskScore (max).
* filesRewritten counts actual JSON files updated on disk (0 in dryRun).
* signalApplied is always 0. Groom does not change `priority` or `requirement` from usage signals: priority is an authored field. The field is kept so existing callers do not break.
* recommendations lists entries with `outdated` usage signals for review; groom never deprecates them itself. `count` is the number of distinct recorded `outdated` events in the retained signal history (newest 10), not the number of distinct callers -- signal events carry no agent or session identity, so independence cannot be shown. Entries already `requirement: deprecated`, or retired in this run, are omitted. Act on a recommendation with `index_governanceUpdate`.
* Groom is idempotent: a second run over unchanged state rewrites no files and leaves the index hash unchanged.
* migrated counts entries with missing required fields auto-filled (e.g., contentType).
* remappedCategories counts entries whose primaryCategory was derived from CATEGORY_RULES.
* danglingLinksRemoved counts links removed because their target no longer exists in the active index. `danglingLinkDetails` lists each removed link as `{ id, target, rel }`.
* notes array contains lightweight action hints (e.g., would-rewrite:N, would-archive:N in dryRun).

### promote_from_repo (mutation)

Params: { repoPath: string, scope?: 'all'|'governance'|'specs'|'docs'|'instructions', force?: boolean, dryRun?: boolean, repoId?: string }
Result: { repoPath, repoId, promoted: string[], skipped: string[], failed: [{ id, error }], dryRunEntries?: [{ id, title, action }], total, promotedAt }
Notes:

* Scans a local Git repository for promotable knowledge content and upserts into the instruction index.
* **Content discovery order:** 1) `.specify/config/promotion-map.json` (explicit source→instruction mappings), 2) `instructions/*.json` (valid instruction JSON files, skips `_` prefixed).
* **scope** filters which categories to process: governance (governance/constitution/coding-standards), docs (architecture/onboarding), specs (spec), instructions (bootstrap/speckit/runbook/instruction), all (no filter).
* **Content hash dedup:** SHA-256 hash of source file content compared against existing `sourceHash` in Index. Unchanged entries are skipped unless `force: true`.
* **dryRun:** Returns preview of what would be promoted/updated/skipped without writing to disk.
* **repoId:** Override the repository identifier used in category tags and `sourceWorkspace`. Defaults to directory name of `repoPath`.
* Entries are validated via `ClassificationService.normalize()` before writing. Invalid entries are reported in `failed[]`.
* Audit log entries emitted for each promoted/updated instruction.
* Enabled by default; set `INDEX_SERVER_MUTATION=0` to disable direct writes.

---

## REST Client Scripts (Agent Access Without MCP)

For subagents or environments that cannot load MCP tools, two REST client scripts are provided in `scripts/client/` (from an npm install: `node_modules/@jagilber-org/index-server/scripts/client/`). They invoke the same tool handlers via the dashboard HTTP REST bridge (`POST /api/tools/:name`).

**Prerequisite:** Dashboard must be enabled (`INDEX_SERVER_DASHBOARD=1` or `--dashboard` flag).

### PowerShell (`scripts/client/index-server-client.ps1`)

```powershell
# Health check
.\scripts\client\index-server-client.ps1 -BaseUrl http://localhost:8787 -Action health

# Search instructions
.\scripts\client\index-server-client.ps1 -Action search -Keywords deploy,release -Mode semantic -Limit 10

# Get a specific instruction
.\scripts\client\index-server-client.ps1 -Action get -Id my-instruction-id

# List instructions
.\scripts\client\index-server-client.ps1 -Action list -Limit 20
.\scripts\client\index-server-client.ps1 -Action list -Limit 20 -ExpectId my-instruction-id

# Add an instruction
.\scripts\client\index-server-client.ps1 -Action add -Id new-inst -Title "My Instruction" -Body "Content here" -Priority 50

# Remove an instruction
.\scripts\client\index-server-client.ps1 -Action remove -Id old-inst

# Track usage with signal
.\scripts\client\index-server-client.ps1 -Action track -Id some-inst -Signal helpful

# View hotset (most-used instructions)
.\scripts\client\index-server-client.ps1 -Action hotset -Limit 10

# Run groom (dry run)
.\scripts\client\index-server-client.ps1 -Action groom -DryRun

# HTTPS with self-signed cert (generate one via `index-server --init-cert`; see docs/cert_init.md)
.\scripts\client\index-server-client.ps1 -BaseUrl https://localhost:8787 -Action health -SkipCertCheck
```

**Environment:** Set `INDEX_SERVER_URL` to avoid passing `-BaseUrl` every time.

### Bash (`scripts/client/index-server-client.sh`)

```bash
# Health check
./scripts/client/index-server-client.sh health

# Search (space-separated keywords)
./scripts/client/index-server-client.sh search "deploy release" semantic 10

# Get / List / Add / Remove
./scripts/client/index-server-client.sh get my-instruction-id
./scripts/client/index-server-client.sh list 20
./scripts/client/index-server-client.sh add my-id "My Title" "Body content" 50
./scripts/client/index-server-client.sh remove my-id

# Track usage signal
./scripts/client/index-server-client.sh track some-inst helpful

# Hotset
./scripts/client/index-server-client.sh hotset 10

# Groom (dry run)
./scripts/client/index-server-client.sh groom --dry-run

# HTTPS with self-signed cert
INDEX_SERVER_SKIP_CERT=1 ./scripts/client/index-server-client.sh health
```

**Environment:** Set `INDEX_SERVER_URL` (default: `http://localhost:8787`), `INDEX_SERVER_SKIP_CERT=1` for self-signed TLS.

### Output Format

Both scripts return structured JSON:

```json
{ "success": true, "result": { ... } }
{ "success": false, "error": "message", "status": 404 }
```

### Supported Actions

| Action | Tool | Required Params | Description |
|--------|------|-----------------|-------------|
| `health` | `health_check` | none | Server health status |
| `search` | `index_search` | keywords | Keyword/regex/semantic search |
| `get` | `index_dispatch` | id | Get instruction by ID |
| `list` | `index_dispatch` | none | List all instructions |
| `add` | `index_add` | id, body | Add/overwrite instruction |
| `remove` | `index_remove` | id | Delete instruction |
| `track` | `usage_track` | id | Track usage with optional signal |
| `hotset` | `usage_hotset` | none | Top-N most-used instructions |
| `groom` | `index_groom` | none | Run Index groom (normalize, repair, outdated-signal recommendations) |
| `governanceHash` | `index_governanceHash` | none | Governance hash (PowerShell script only) |


## 📞 Support & Resources

* **Configuration**: [configuration.md](configuration.md)
* **Architecture**: [architecture.md](architecture.md)
* **Revision history**: [revision_history.md](revision_history.md)
* **Security**: [SECURITY.md](../SECURITY.md)
* **Contributing**: [CONTRIBUTING.md](../CONTRIBUTING.md)
