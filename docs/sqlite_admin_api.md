# SQLite Admin REST API

The dashboard serves a set of maintenance routes for the SQLite storage backend under
`/api/sqlite/`. The dashboard's SQLite panel uses them; you can also call them directly. They
are defined in `src/dashboard/server/routes/sqlite.routes.ts`.

The examples below are real responses from a 1.50.0 server with
`INDEX_SERVER_STORAGE_BACKEND=sqlite`; absolute paths are shortened to `<STATE_ROOT>`, and backup timestamps (`YYYY-MM-DD-HHMMSS-mmm`, UTC) to `<timestamp>`.

## Access rules

- **Admin authentication applies to every route here**, reads included. The admin router's
  `router.use(dashboardAdminAuth)` runs before these routes. Without `INDEX_SERVER_ADMIN_API_KEY`
  only loopback callers are accepted (others get `403`); with a key, every request needs
  `Authorization: Bearer <key>` (otherwise `401`). See
  [architecture.md](architecture.md#dashboard-http-authentication).
- **State-changing requests** (`POST`) from a non-browser client need an `Origin` matching the
  dashboard, or the `X-Index-Server: 1` header, or an `Authorization` header. Otherwise `403`.
- **Read-only mode.** Under `INDEX_SERVER_MUTATION=0` every non-GET `/api` route is refused with
  `403 mutation_disabled`, so of these routes only the `GET` ones work.
- **Backend.** On the JSON backend, `GET /api/sqlite/info` answers
  `{"success":true,"active":false,"backend":"json","message":"SQLite backend is not active. Set INDEX_SERVER_STORAGE_BACKEND=sqlite to enable."}`
  and every other route except `GET /api/sqlite/backups` returns
  `400 {"success":false,"error":"SQLite backend not active"}`.
- Every response is JSON with `success`. Errors are `{ "success": false, "error": "<message>" }`
  with status `400`, `403`, `404`, `409` when the request was refused and nothing changed
  (export into a folder holding ids the catalog does not have), `500`, or `503` when another
  process holds the catalog (restore and reset).

## Routes

| Method | Path | Changes data | Purpose |
|--------|------|:------------:|---------|
| GET | [`/api/sqlite/info`](#get-apisqliteinfo) | no | Database path, sizes, row counts, pragmas |
| POST | [`/api/sqlite/query`](#post-apisqlitequery) | no | Run one read-only SQL statement |
| POST | [`/api/sqlite/integrity-check`](#post-apisqliteintegrity-check) | no | `PRAGMA integrity_check` |
| GET | [`/api/sqlite/validate`](#get-apisqlitevalidate) | no | Nine consistency checks |
| POST | [`/api/sqlite/backup`](#post-apisqlitebackup) | adds a backup | Consistent snapshot into the backups directory |
| GET | [`/api/sqlite/backups`](#get-apisqlitebackups) | no | List snapshots |
| POST | [`/api/sqlite/restore`](#post-apisqliterestore) | **replaces the catalog** | Restore a named snapshot |
| POST | [`/api/sqlite/reset`](#post-apisqlitereset) | **empties the catalog** | Empty the catalog |
| POST | [`/api/sqlite/export`](#post-apisqliteexport) | writes JSON files | Write the catalog out as JSON files |
| POST | [`/api/sqlite/wal-checkpoint`](#post-apisqlitewal-checkpoint) | no content | `PRAGMA wal_checkpoint(TRUNCATE)` |
| POST | [`/api/sqlite/vacuum`](#post-apisqlitevacuum) | no content | `VACUUM` |
| POST | [`/api/sqlite/optimize`](#post-apisqliteoptimize) | no content | Optimize the full-text index |
| POST | [`/api/sqlite/analyze`](#post-apisqliteanalyze) | no content | `ANALYZE` |
| POST | [`/api/sqlite/reindex`](#post-apisqlitereindex) | no content | `REINDEX` |
| POST | [`/api/sqlite/groom`](#post-apisqlitegroom) | can delete rows | Remove orphaned usage rows (not those of archived or restorable entries), optimize, `ANALYZE` |

To move a JSON catalog into SQLite, start the server with `INDEX_SERVER_STORAGE_BACKEND=sqlite`:
the first start imports the JSON directory once. See
[migration.md](migration.md#3-moving-a-catalog-between-json-and-sqlite).

### GET /api/sqlite/info

```json
{"success":true,"active":true,"backend":"sqlite","dbPath":"<STATE_ROOT>\\data\\index.db","exists":true,
 "fileSize":4096,"walSize":292552,"shmSize":32768,"walEnabled":true,
 "tableStats":{"instructions":2,"instructions_archive":0,"instruction_revisions":0,"usage":0,"metadata":4},
 "pragmas":{"journalMode":"wal","pageSize":4096,"pageCount":41,"freelistCount":0}}
```

`tableStats` counts active entries (`instructions`), archived entries (`instructions_archive`),
kept revisions (`instruction_revisions`), usage rows and metadata keys.

### POST /api/sqlite/query

Body: `{ "sql": "<one statement>" }`. The statement must start with `SELECT`, `PRAGMA` or
`EXPLAIN` (otherwise `403`), be at most 10,000 characters (otherwise `400`) and contain no second
statement after a `;` (otherwise `403`). It runs on a read-only connection.

```json
// request
{ "sql": "SELECT id, title FROM instructions ORDER BY id LIMIT 2" }
// response
{"success":true,"columns":["id","title"],
 "rows":[{"id":"002-content-model","title":"Index Server Content Model & Field Reference"},
         {"id":"003-content-types","title":"Index Server Content Types"}],"rowCount":2}
```

There is no row limit beyond the one in your statement.

### POST /api/sqlite/integrity-check

```json
{"success":true,"ok":true,"results":[{"integrity_check":"ok"}]}
```

### GET /api/sqlite/validate

Runs, on a read-only connection: `integrity_check`, `instructions_exist`, `fts5_sync` (full-text
rows equal instruction rows), `usage_no_orphans`, `embedding_meta_sync` and
`embedding_no_orphans` (when embedding tables exist), `no_null_ids`, `no_null_titles`,
`no_null_bodies`, `wal_mode`. `usage_no_orphans` uses the same definition as
[`POST /api/sqlite/groom`](#post-apisqlitegroom): a usage row whose id is archived, or has a kept
revision, is not an orphan.

```json
{"success":true,"valid":true,"totalChecks":9,"passed":9,"failed":0,"checks":[
 {"name":"integrity_check","pass":true,"detail":"ok"},
 {"name":"instructions_exist","pass":true,"detail":"count=2"},
 {"name":"fts5_sync","pass":true,"detail":"instructions=2, fts=2"},
 {"name":"usage_no_orphans","pass":true,"detail":"orphans=0"},
 {"name":"embedding_meta_sync","pass":true,"detail":"embedding tables not present (ok)"},
 {"name":"no_null_ids","pass":true,"detail":"count=0"},
 {"name":"no_null_titles","pass":true,"detail":"count=0"},
 {"name":"no_null_bodies","pass":true,"detail":"count=0"},
 {"name":"wal_mode","pass":true,"detail":"journal_mode=wal"}]}
```

### POST /api/sqlite/backup

Writes a consistent snapshot (`VACUUM INTO`) of `index.db`, plus `embeddings.db` when it exists,
into a new `manual-backup-<YYYY-MM-DD-HHMMSS-mmm>` directory under the backups directory
(`INDEX_SERVER_BACKUPS_DIR`). An existing backup is never overwritten. `404` if the database file
does not exist.

```json
{"success":true,"message":"Backup created","backupDir":"<STATE_ROOT>\\backups\\manual-backup-<timestamp>","backupSize":167936}
```

### GET /api/sqlite/backups

Lists directories under the backups directory that contain an `index.db`, newest first. This
includes the `pre-restore-` and `pre-reset-` safety copies.

```json
{"success":true,"backups":[{"name":"manual-backup-<timestamp>","path":"<STATE_ROOT>\\backups\\manual-backup-<timestamp>","dbSize":167936,"created":"2026-12-17T19:25:50.368Z"}]}
```

### POST /api/sqlite/restore

Body: `{ "backupName": "<directory name from /api/sqlite/backups>" }`. A name containing `..`,
`/` or `\` is refused with `400`; an unknown name returns `404`.

The restore takes a safety snapshot of the live catalog first (`pre-restore-...`), stages the
backup, carries the revision high-water records forward (so a re-added id never reuses a
revision number), and publishes the result in one step that every open handle sees. It returns
`503` instead of half-applying when another process holds the catalog. `embeddings.db` is not
restored; the restored catalog is re-embedded. Restoring needs Node.js 22.16 or later.

```json
{"success":true,"message":"Restored from manual-backup-<timestamp>",
 "preRestoreSnapshot":"<STATE_ROOT>\\backups\\pre-restore-<timestamp>\\index.db","idsCarried":2}
```

### POST /api/sqlite/reset

Empties the catalog through the same path as restore, from an empty catalog: a `pre-reset-...`
safety snapshot is taken first, and revision high-water records are kept.

```json
{"success":true,"message":"Database reset — schema reinitialized, revision high-water records kept",
 "preResetSnapshot":"<STATE_ROOT>\\backups\\pre-reset-<timestamp>\\index.db","idsCarried":2}
```

### POST /api/sqlite/export

Writes every entry in the SQLite catalog as `<id>.json` into the configured instructions
directory (`INDEX_SERVER_DIR`), and archived entries under its `.archive` folder; the route
takes no target parameter. Files already in that directory are overwritten for ids the catalog
holds. If the directory holds a file for an id the catalog does not have (deleted since the
import, or never in SQLite), the export is refused with `409` and nothing is written or
deleted, because the JSON backend would serve that entry again. Point `INDEX_SERVER_DIR` at a
new, empty directory, or move those files out, before you export.

```json
{"success":true,"message":"Exported 2 entries and 0 archived entries to JSON","exported":2,"archivedExported":0,"errors":[]}
```

### POST /api/sqlite/wal-checkpoint

```json
{"success":true,"message":"WAL checkpoint completed (TRUNCATE)","checkpoint":{"busy":0,"log":0,"checkpointed":0},"walSizeAfter":0}
```

### POST /api/sqlite/vacuum

```json
{"success":true,"message":"VACUUM completed","sizeAfter":167936}
```

### POST /api/sqlite/optimize

```json
{"success":true,"message":"FTS5 index optimized"}
```

### POST /api/sqlite/analyze

```json
{"success":true,"message":"ANALYZE completed — query planner stats updated"}
```

### POST /api/sqlite/reindex

```json
{"success":true,"message":"REINDEX completed — all indexes rebuilt"}
```

### POST /api/sqlite/groom

Runs three steps and reports each:

1. Deletes orphaned `usage` rows. A row is an orphan only when its instruction id is not in the
   active `instructions` table, is not archived, and has no kept revision in
   `instruction_revisions`. Usage counts of archived entries, and of removed entries that can
   still be restored with `restoreRevision`, are kept.
2. Optimizes the full-text index (reported as `FTS5 optimize: skipped` if that fails).
3. Runs `ANALYZE`.

It is not the same operation as the `index_groom` tool, which retires deprecated entries by
archiving them and keeps their history.

```json
{"success":true,"message":"Grooming completed","results":["Orphaned usage records removed: 0",
 "FTS5 index optimized","ANALYZE completed"]}
```
