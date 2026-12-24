# Privacy Policy

**Effective Date:** 2025-06-15  
**Last Updated:** 2026-11-20  
**Project:** Index (`@jagilber-org/index-server`)  
**License:** MIT

---

## Summary

Index Server itself collects **no personal data**. All processing occurs locally on your machine in the default configuration. No telemetry, analytics, or phone-home behavior exists. Usage counters (how often each entry is retrieved) are kept locally and never leave the machine. Optional features (semantic search) may trigger a one-time third-party download — see [Optional Network Connections](#optional-network-connections) for details.

---

## Data Collection

**Index Server itself collects no personal data.** Specifically:

- **No personal information** is collected, stored, or transmitted by Index Server
- **No telemetry** is sent to any external service by Index Server
- **No usage analytics** leave your machine
- **No cookies** are set (the dashboard, if enabled, is localhost-only)
- **No user accounts** are required
- **No registration** is required

> **Scope note:** This policy covers only the Index Server application. Your MCP client, operating system, Node.js runtime, and npm registry may have their own data collection practices outside the scope of this policy.

---

## Local Processing

All Index operations — instruction CRUD, search, governance hashing, integrity verification, usage tracking, feedback, and audit logging — are performed entirely on the local machine. Data is stored in local files on disk. No data is transmitted to any external service during normal operation.

### Revision history

Revision history is on by default; set `INDEX_SERVER_REVISION_HISTORY_ENABLED=0` to turn it off. If you are upgrading from a version where it was off, read [Upgrading](docs/revision_history.md#upgrading-revision-history-is-on-by-default) first. **Editing or removing an instruction does not erase its earlier versions.** With revision history on, previous content is kept on the local machine and stays readable through `index_dispatch getRevision` by any client that can call this server:

- **Entries that still exist, including archived entries:** by default the newest 50 earlier versions are kept **with no time limit**, and older versions are pruned once they are more than 365 days old (`INDEX_SERVER_REVISION_MAX_PER_ENTRY`, `INDEX_SERVER_REVISION_RETENTION_DAYS`).
- **Entries removed without archiving** (`index_remove` with no `mode`): the removed content is kept as one more earlier version, and by default earlier versions are pruned once they are more than 365 days old.
- Pruning runs only while a server with mutations enabled is running. Turning revision history off does not delete history that already exists.

To erase an entry's earlier versions and keep the entry, use `index_dispatch pruneRevisions { id, purgeAll: true, confirm: true, dryRun: false }`; it works for any entry, including one already removed. To remove an entry together with its history, use `index_remove` with `mode: "purge"`, or `purgeArchive` for an archived entry. Purging removes history from the live index only. It does not reach backups, exports, or data the storage engine or file system may still hold. Auto-backups on both backends contain history, and so do exports made with `includeHistory: true` and the safety zip a dashboard restore takes. Importing such an export (`index_import` with `history: true`) brings another operator's history, including earlier versions of their content, into your catalog, and you become its controller. On the JSON backend, history is stored in `.revisions/` inside the instructions directory; if you sync, share or version-control that directory, exclude `.revisions/`, or history leaves the machine with it. **If the content was a credential, rotate it. Purging is not a substitute.** The steps are in the [incident runbook](docs/revision_history.md#incident-runbook-a-leaked-secret-or-personal-data).

A revision holds what the entry held at the time, including its identifier fields (`owner`, `userId`, `workspaceId`, `teamIds`, `createdByAgent`, `sourceWorkspace`), and the time it was captured, but not usage telemetry. Revision history does not itself collect information about the person or machine making a change: in this release a revision's `actor` field is always empty, and it is never derived from the OS account, host name or IP address.

---

## Optional Network Connections

Index has exactly **three** code paths of its own that make outbound network connections. **Which are active depends on the configuration profile**, and only one of the three ever leaves the machine.

Separately, operator-configured [lifecycle hooks](docs/lifecycle_hooks.md) run whatever commands the operator sets, which may include network calls. Hooks are off by default; with no hook configured, no such command runs.

| Connection | Destination | When | Default | How to Disable |
|------------|-------------|------|---------|----------------|
| Semantic search model download | `huggingface.co` and its CDN (HTTPS, port 443) | One-time download on first semantic search request | **Off on `default`; ON for `enhanced` and `experimental`** | `INDEX_SERVER_SEMANTIC_ENABLED=0` or `INDEX_SERVER_SEMANTIC_LOCAL_ONLY=1` |
| Leader/follower RPC | this machine: the leader's dashboard host, `127.0.0.1` by default | Multi-instance mode only | Off (`INDEX_SERVER_MODE=standalone`) | `INDEX_SERVER_MODE=standalone` |
| Instance health ping | this machine: each other instance's dashboard host, `127.0.0.1` by default | Only when several instances share a state folder | **ON for every profile** (pings nothing when one instance runs) | `INDEX_SERVER_DASHBOARD=0` |

> **The profile the setup wizard gives most users is `enhanced`.** It prompts for semantic search with "yes" preselected, and answering yes selects `enhanced` — which permits the one-time model download. If you want the fully-offline posture described below, choose the `default` profile or set `INDEX_SERVER_SEMANTIC_LOCAL_ONLY=1` explicitly.

**No user data is included in any outbound connection.** The only external download is a pre-trained open-source ML model from HuggingFace.

> **HuggingFace CDN note:** The one-time model download connects to `huggingface.co` and, for the model file, its CDN (measured: `us.aws.cdn.hf.co`) over HTTPS. HuggingFace's CDN infrastructure may log standard HTTP request metadata (IP address, user-agent, timestamps) according to their own [privacy policy](https://huggingface.co/privacy). Index Server does not control or have access to HuggingFace's server-side logging. After the one-time download, the model is cached locally and all subsequent operations are fully offline.

For detailed technical verification procedures (including Process Monitor and network audit commands), see [Network Privacy & Verification Guide](docs/network_privacy.md).

---

## Fully Offline Operation

Set `INDEX_SERVER_SEMANTIC_ENABLED=0`, `INDEX_SERVER_MODE=standalone` and `INDEX_SERVER_DASHBOARD=0`, and the server makes **zero outbound network connections of any kind** and opens no network listener, operating as a pure stdio process.

Two of those three are already the case on the `default` profile. **`INDEX_SERVER_DASHBOARD` is not** — every profile enables the dashboard, so a default install *does* open a listener. That listener binds to `127.0.0.1` only (`INDEX_SERVER_DASHBOARD_HOST` defaults to loopback), so it is not reachable from another machine, but it is a listener and `netstat` will show it. Set `INDEX_SERVER_DASHBOARD=0` for the no-listener posture.

See [Network Privacy & Verification Guide](docs/network_privacy.md) for air-gapped deployment instructions.

---

## Data Controller

If you use Index to process files or instructions that contain personal data, **you** are the sole data controller. Index is a local tool — it does not act as a data processor on your behalf. You are responsible for compliance with applicable data protection regulations (GDPR, CCPA, HIPAA, etc.) as they apply to the data you store in your instruction index.

That includes earlier versions kept by [revision history](#revision-history). Its retention defaults are engineering defaults, not a records-retention policy, and no setting makes an installation compliant with any regulation. You are responsible for retention and erasure obligations, including erasing history and the backups and copies that hold it.

---

## Third-Party Dependencies

Index's dependencies do not independently collect data. The optional `@huggingface/transformers` package performs local ML inference only. See [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md) for dependency license details.

---

## Changes to This Policy

Changes to this privacy policy will be documented in the [CHANGELOG.md](CHANGELOG.md) and reflected in the repository commit history.

---

## Contact

For privacy-related questions, open an issue on the [GitHub repository](https://github.com/jagilber-org/index-server/issues) or contact the maintainer via the email listed in the repository's GitHub profile.
