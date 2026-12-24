# Revisions Panel

The Revisions panel is the catalog-wide view of revision history: which instructions have saved versions, what changed recently, what retention will delete, and the history of any entry, including archived and removed ones.

Revision history keeps the replaced version of an instruction each time its content changes (default on). The per-entry **🕘 History** button in the Instructions panel shows one entry at a time; this panel shows them all. Settings, retention rules and the incident runbook are in [Revision history](../revision_history.md) and [configuration.md, Revision History](../configuration.md#revision-history).

![Revisions panel: policy and health, retention preview, and the entries with history](../screenshots/panel-revisions.png)

## Revision policy & health

- **Capture on / off**: whether new edits are recorded (`INDEX_SERVER_REVISION_HISTORY_ENABLED`). With capture off, history already kept stays readable.
- **Kept revisions**: revisions, entries and bytes kept now.
- **Due for pruning**: revisions the retention policy would delete on its next pass.
- **Always kept / Older ones pruned after / Cleanup every**: the retention policy. The newest `INDEX_SERVER_REVISION_MAX_PER_ENTRY` revisions of each entry are kept regardless of age, and older ones are pruned once they are more than `INDEX_SERVER_REVISION_RETENTION_DAYS` old. No entry keeps more than `INDEX_SERVER_REVISION_HARD_CAP_PER_ENTRY` (oldest pruned first). The pass runs every `INDEX_SERVER_REVISION_CLEANUP_INTERVAL_MS`.
- **Last cleanup**, **Last integrity check**, and the journal when it has pending or quarantined writes.
- **Since server start**: the `revisions` counters from `GET /api/metrics` (captured, restored, pruned, purged, capture failures, hard-capped, cleanup runs).
- **Retention settings** opens the Configuration panel filtered to the `INDEX_SERVER_REVISION_*` settings. Those settings take effect after a restart.

## Retention preview

**Preview retention (dry run)** lists, per entry, the revision range the policy would delete now. It writes nothing.

When the server allows writes, **Prune now…** runs that same policy pass immediately, the one the scheduled cleanup runs. It is offered only after a dry run and asks you to type `PRUNE` to confirm. It deletes old revisions only; current content is never touched. The pass applies the policy as it stands when you confirm, so it can differ from the preview if entries changed in between. Erasing all of one entry's history (purge) is not available here: use `index_remove {mode:"purge"}` or `pruneRevisions {purgeAll:true}` as described in the [incident runbook](../revision_history.md#incident-runbook-a-leaked-secret-or-personal-data). Neither a prune nor a purge reaches backups, exports, or copies held elsewhere: they remove history from the live index only.

## Entries with history

One row per instruction id with kept history:

- **Status**: *Active*, *Archived*, or *Removed · history kept* (the record is gone but its history remains; the Instructions panel cannot reach these).
- **Revisions**, **Size**, **Last captured**, and **Last change** (the mutation type of the newest kept revision, and the latest lifecycle event).

The list can hold more entries than **Kept revisions** counts. **Kept revisions** counts entries with at least one saved revision; this list also shows entries whose only history is a lifecycle event. An entry archived without any earlier edit, for example, appears here as *Archived* with 0 revisions and one `archived` event, so the **All** count in the status filter is higher than the entry count under **Kept revisions**.

Filter by id or status, and sort by any column. The table draws at most 500 rows at a time; filter and sort cover every id, so narrow the filter to reach the rest. **History** opens the entry's timeline below the table: view a revision, diff it against another or the current content, and restore it (when the server allows writes). Restore asks for a reason and is refused if the entry changed after the history was loaded. **Open** shows an active entry in the Instructions panel.

## Reading an entry's timeline

The timeline (from **History** here, or **🕘 History** in the Instructions panel) lists the entry newest first.

![The revision timeline of one entry: current content, then each kept revision with the change that replaced it](../screenshots/panel-instructions-history.png)

- **Current content** is the first row: the current revision number, and *Last changed* with the time, the kind of write, who made it, and its summary.
- **Each kept revision** shows its own revision number (`r3`) and the version it had (`v1.1.0`), then *Replaced …*: the time, kind of write, actor and summary of the change that **replaced** it. A revision is the content as it was before that change, so the summary on a row describes what came next, not how that row's content was made. For example, `r1 v1.0.0 — Replaced … by patch: Add backoff` means version 1.0.0 was replaced by the change "Add backoff".
- **Gaps** mark revision numbers with no kept snapshot (capture was off, or an archive or restore renumbered the entry), and **lifecycle events** (archived, restored, removed, pruned) appear where they happened.

The summary comes from whoever made the change: the `summary` passed to `index_dispatch` `patch`, the reason given for a restore, or, for a dashboard edit, the editor's **What changed?** field (see the [Instructions panel](instructions.md)). A dashboard edit saved without one shows "Edited in the dashboard"; other writes without one show a generated text, or none.

**View** shows a revision read-only, as text. **Diff vs current** and **Diff vs r*N*** compare two versions: each changed field side by side, then a line diff of the body. Structured fields read as lists: a `changeLog` entry is one line of version, date and summary; categories and team ids one per line; a link as `rel → target (label)`. Items the newer side added are labelled **new**, and items it dropped **removed**. A field value longer than 2,000 characters is cut and flagged, and long body diffs offer a longer view.

![Diff of r1 against the current content: changed fields side by side, new changeLog items labelled, then the body as a line diff](../screenshots/panel-instructions-diff.png)

## Recent activity

The newest captures and lifecycle events (archived, restored, removed, pruned) across the catalog, newest first. Select an id to open its history.

## Access

The panel reads `GET /api/revisions/catalog` and the `index_dispatch` revision actions through the admin tools bridge, so it needs the same admin access as the rest of the admin panel (localhost, or `INDEX_SERVER_ADMIN_API_KEY`).
