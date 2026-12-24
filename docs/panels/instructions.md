# Instructions Panel

The Instructions panel provides a management interface for the instruction index.

## instruction index

Browse, search, create, edit, and delete instructions directly from the dashboard.

### Toolbar

- **Refresh** — reload the instruction list from the server
- **Create** — open the instruction editor to add a new entry
- **Filter** — search instructions by name (supports regex patterns)

### Instruction List

Each instruction entry displays:

- **ID** — unique instruction identifier (matches the JSON filename)
- **Title** — human-readable title
- **Categories** — assigned category tags
- **Priority** — priority tier (p0–p3)
- **Status** — governance status (approved, draft, deprecated)
- **Updated** — last modification timestamp

### Actions Per Instruction

- **View** — expand to see the full instruction body
- **Edit** — open the instruction editor with current values
- **Delete** — remove the instruction (disabled only when `INDEX_SERVER_MUTATION=0`). Removing keeps the entry's revision history unless it is purged
- **🕘 History** — (in the entry's detail pane) the entry's revision timeline: view or compare earlier versions and restore one. See the [Revisions panel](revisions.md)

### Creating Instructions

Required fields:

| Field | Description |
| ----- | ----------- |
| id | Unique identifier (kebab-case, used as filename) |
| title | Descriptive title |
| body | Instruction content (markdown supported). Bodies longer than `INDEX_SERVER_BODY_WARN_LENGTH` (default 50,000 characters) are refused or truncated; see [configuration.md](../configuration.md) |
| audience | Target audience: `individual`, `group` or `all` |
| requirement | Requirement level: `mandatory`, `critical`, `recommended`, `optional` or `deprecated` |
| priority | Priority number (1–100) |
| categories | Category tags (array, max 50) |

### Editing Instructions

**Edit** opens the entry as JSON. When you change the body and save, the version gets a patch bump and a changeLog entry, unless you set `version` yourself. The optional **What changed?** field (up to 500 characters) is the summary recorded in that changeLog entry and in the entry's revision history; left empty, the history shows "Edited in the dashboard". The field appears only when you edit an active entry: creating an entry, or editing an archived one, does not record a summary.

### MCP Tools

The instructions panel uses these MCP tools:

- `index_dispatch` with `action: "list"` — list all instructions
- `index_dispatch` with `action: "get"` — get instruction details
- `index_add` — create or update an instruction (extended tool set; `index_dispatch` with `action: "add"` does the same)
- `index_remove` — delete instructions (extended tool set; `index_dispatch` with `action: "remove"`)
- `index_search` — keyword search

### Bulk Operations

- **Import** — use `index_import` (extended tool set) or `index_dispatch` with `action: "import"` to bulk-add entries from a JSON array or directory
- **Export** — use `index_dispatch` with `action: "export"` for full Index export

---

**Note:** Write operations are enabled by default. Set `INDEX_SERVER_MUTATION=0` in the server environment when you want an explicit read-only runtime.
