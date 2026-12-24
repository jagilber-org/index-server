# Instruction Graph: `graph_export` for agents

`graph_export` returns the instruction relationship graph for MCP clients, agents and the
dashboard Graph panel. This page covers the response shapes and how an agent should use the
graph without over-fetching. The full parameter list is in [tools.md](tools.md#graph_export---instruction-relationship-graph);
`graph_export` is in the extended tool set (`INDEX_SERVER_FLAG_TOOLS_EXTENDED=1`).

## Parameters

| Parameter | Effect |
|-----------|--------|
| `enrich` | Schema v2 nodes with instruction metadata (below). Off: schema v1, `{ id }` only. |
| `includeCategoryNodes` | Materializes `category:<name>` nodes and enables `belongs` edges (enriched mode). |
| `includeEdgeTypes` | Any of `primary`, `category`, `belongs`, `link`. Applied before truncation. |
| `maxEdges` | Caps the edge list after stable ordering; `meta.truncated` is then `true`. |
| `includeUsage` | Adds `retrievedCount`, `appliedCount` and the deprecated derived `usageCount`. |
| `format` | `json` (default), `dot` (Graphviz) or `mermaid`. DOT and Mermaid are for display only. |

Edge types:

- `primary`: instruction to its `primaryCategory` (to the `category:` node in enriched mode with category nodes).
- `category`: pairwise edges between instructions that share a category. This grows quadratically; avoid it on large catalogs.
- `belongs`: instruction to each of its `category:` nodes (enriched mode with category nodes).
- `link`: from each entry's structured `links` array. In enriched mode the reverse edge of `prerequisite`, `sequel`, `part-of` and `related` is added with `inverse: true`; `see-also` stays one-way.

## Enriched node metadata

With `enrich:true`, instruction nodes carry metadata from the instruction record, so a consumer
can reason without fetching every entry:

- `nodeType: "instruction"`
- `categories`, `primaryCategory`
- `priority`, `priorityTier`, `requirement`
- `owner`, `status`, `contentType`
- `createdAt`, `updatedAt`
- with `includeUsage:true`: `retrievedCount`, `appliedCount` and `usageCount` (deprecated derived total)

`contentType` uses the canonical taxonomy in `schemas/instruction.schema.json`. Category nodes and
schema v1 nodes omit it. The enriched response schema is `schemas/graph-export-v2.schema.json`.

Request and an enriched node from a 1.50.0 server:

```json
{ "enrich": true, "includeCategoryNodes": true, "includeEdgeTypes": ["primary", "link"] }
```

```json
{
  "id": "002-content-model",
  "nodeType": "instruction",
  "categories": ["bootstrap", "content-model", "reference", "schema"],
  "primaryCategory": "reference",
  "priority": 95,
  "priorityTier": "P4",
  "requirement": "recommended",
  "owner": "system",
  "status": "approved",
  "contentType": "knowledge"
}
```

## Using the graph from an agent

Goal: find the instructions most relevant to a task, suggest related ones, and notice gaps, in as
few calls as possible.

1. **Cache by governance hash.** Call `index_governanceHash` first; reuse a cached graph while the
   hash is unchanged, and refetch when it changes.
2. **Start sparse:** `{ enrich:true, includeCategoryNodes:true, includeEdgeTypes:["primary"] }`.
3. **Expand on demand:** add `belongs` (and `link`, for authored relationships) only when you need
   category membership or explicit prerequisites.
4. **Avoid `category` edges** except for a small, filtered catalog. Compute category overlap
   locally instead: Jaccard similarity of the category sets, `|A∩B| / |A∪B|`.
5. **Say when the view is partial.** If `meta.truncated` is `true`, the answer rests on part of the graph.

A simple ranking that works well on the enriched data, each term normalized to [0, 1]:

```text
score = 0.5 * categoryOverlap + 0.25 * log(1 + appliedCount) + 0.15 * recency + 0.10 * degree
```

Redistribute the weights when a feature is missing. Present results as a short ranked list with
the reason for each, not as the raw graph.

If `graph_export` fails, retry once with `{ enrich:false, includeEdgeTypes:["primary"] }`, then
fall back to `index_search`, and say that the answer did not use the graph.

Worth reporting through `feedback_submit`: instructions with no categories or no edges, heavily
connected entries that have not been updated in a long time, and near-duplicates (high category
overlap plus similar text).
