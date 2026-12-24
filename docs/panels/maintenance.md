# Maintenance Panel

The Maintenance panel provides system operations and backup/restore controls.

## Maintenance Control

Displays the current maintenance mode status. When maintenance mode is active, the server returns a maintenance response to incoming MCP requests.

## System Operations

### Quick Actions

- **Create Backup** — creates a timestamped backup of all instruction files to the backups directory
- **Clear Caches** — flushes in-memory caches (manifest, stats, Index). the index reloads on next request.
- **Restart Server** — gracefully restarts the server process

### Backup Management

- **Backup to File** — exports the selected backup as a downloadable JSON file
- **Restore from File** — imports a backup from a previously exported JSON file

### Restore Backup

Select a backup snapshot from the dropdown and click Restore to replace the current instruction index with the backup contents.

### Backup Types

| Type | Created By | Location |
| ---- | ---------- | -------- |
| Auto-backup | Periodic timer | backups/auto-backup-YYYYMMDD-HHMMSS/ |
| Deploy backup | `scripts/deploy/deploy-local.ps1` (maintainer script) | backups/instructions-YYYYMMDD-HHMMSS/ |
| Rename backup | `scripts/migration/rename-server-in-instructions.ps1` | backup-{dir}-YYYYMMDD-HHMMSS.zip |
| Bulk delete | index_remove (force) | backups/pre-delete-YYYYMMDD-HHMMSS/ |

### Backup Environment Variables

| Variable | Default | Description |
| -------- | ------- | ----------- |
| INDEX_SERVER_BACKUPS_DIR | `<INDEX_SERVER_DIR>/../backups` | Backup storage directory (derived from the instruction directory when unset) |
| INDEX_SERVER_AUTO_BACKUP | 1 | Enable periodic auto-backup |
| INDEX_SERVER_AUTO_BACKUP_INTERVAL_MS | 3600000 | Backup interval (default 1 hour) |
| INDEX_SERVER_AUTO_BACKUP_MAX_COUNT | 10 | Maximum retained auto-backups |
| INDEX_SERVER_AUTO_BACKUP_EMBEDDINGS_MAX_COUNT | 2 | Retained sqlite auto-backups that keep their embeddings.db snapshot |
| INDEX_SERVER_BACKUP_BEFORE_BULK_DELETE | 1 | Auto-backup before forced bulk deletes |

### Restoring without the dashboard

Stop every server that uses the catalog, then copy the backup's files back into
`INDEX_SERVER_DIR` (JSON backend) or put the backed-up `index.db` back in place
(SQLite backend), and start the server again. On the SQLite backend the
**SQLite** tab restores a database backup from the dashboard and re-embeds.

---

**Related docs:** See [configuration.md](../configuration.md#backup) for the full backup configuration reference.
