# Documentation Index

<!-- GENERATED FILE — do not edit by hand.
     Source: `git ls-files` + each document's own first heading and first prose line.
     Regenerate: `npm run docs:index`   Verify: `npm run guard:docs` -->

Every published Markdown document in `docs/` and the repository root, with the title and
summary each file gives itself. `npm run guard:docs` fails CI when a link here does not resolve
(case-sensitively) or when a document under `docs/` is linked from neither this index nor
[README.md](../README.md), or when a file name under `docs/` breaks the lowercase_underscore rule.

**New to Index Server?** Read the six documents under [Start Here](#start-here) in order: install,
connect a client, see what it is for, learn the tools, tune the configuration, and upgrade.

Documents indexed: 54.

## Start Here

| Document | Summary |
|----------|---------|
| [Quick Start Guide](quickstart.md) | Get Index Server running, connected to your MCP client, and verified. |
| [GitHub Copilot Setup (Copilot CLI and VS Code)](copilot_setup.md) | A walkthrough for wiring index-server into GitHub Copilot: the Copilot CLI and GitHub Copilot in VS Code (the Copilot harness). |
| [Use Case Scenarios](use_cases.md) | Real-world examples showing how Index Server provides value as a central, persistent knowledge source for AI agents across repos and sessions. |
| [Index - Tools API Reference](tools.md) | Every MCP tool Index Server registers: what it does, its parameters and responses, and which tier lists it. |
| [Configuration Guide](configuration.md) | Complete configuration and deployment reference for Index. |
| [Migration & Verification Guide](migration.md) | How to upgrade an existing Index Server install to 1.50.0, how to roll back, how to move a catalog between the JSON and SQLite backends, and how to check… |

## Setup & Clients

| Document | Summary |
|----------|---------|
| [`--init-cert`: Bootstrap a Self-Signed TLS Certificate](cert_init.md) | --init-cert is a built-in CLI switch on index-server that generates a self-signed TLS certificate + key suitable for the admin dashboard. |
| [Index Server — Interactive Setup Walkthrough](interactive_setup_walkthrough.md) | A walkthrough of the bundled setup wizard, from launch to a working MCP client. |
| [MCP Client Configuration Reference](mcp_configuration.md) | Where each MCP client (GitHub Copilot, Claude Code, Claude Desktop, Codex) keeps its server entries, how index-server reads and writes them, and the --mcp-… |
| [Network Privacy & Verification Guide](network_privacy.md) | Complete reference for Index outbound network behavior, embedded AI components, and how to verify the server makes no unwanted connections. |

## Using Index Server

| Document | Summary |
|----------|---------|
| [Index Server Client Scripts](client_scripts.md) | REST client scripts for agents and users that lack MCP tool access. |
| [Index Content Guidance](content_guidance.md) | What belongs in the index and what does not, and how to split instructions between repository-local files and a shared server. |
| [Instruction Graph: `graph_export` for agents](graph.md) | graphexport returns the instruction relationship graph for MCP clients, agents and the dashboard Graph panel. |
| [Knowledge Store REST API](knowledge_api_spec.md) | Three dashboard REST endpoints that store and retrieve cross-repository agent insights. |
| [Lifecycle Hooks](lifecycle_hooks.md) | Lifecycle hooks let an operator run a trusted local command after Index Server commits an instruction mutation. |
| [Messaging System](messaging.md) | Inter-agent messaging for the MCP Index Server. |
| [Revision history: rollout, capacity and incident runbook](revision_history.md) | Revision history keeps earlier versions of an instruction when its content changes. |
| [SQLite Admin REST API](sqlite_admin_api.md) | The dashboard serves a set of maintenance routes for the SQLite storage backend under /api/sqlite/. |
| [Generated Tool Registry](tools_generated.md) | Registry Version: 2026-11-19 |
| [Versioning](versioning.md) | How index-server numbers its releases, what a version promises, and how instruction version fields behave when you add or overwrite entries. |

## Operating & Upgrading

| Document | Summary |
|----------|---------|
| [Admin Dashboard Guide](dashboard.md) | The admin dashboard is the browser UI for monitoring and managing an Index Server catalog. |
| [Index Deployment & Troubleshooting Guide](deployment.md) | Running Index Server beyond a single workstation: deployment profiles, promotion, operations and troubleshooting. |
| [Docker Deployment Guide](docker_deployment.md) | Building and running Index Server in a container. |
| [index-server 1.50.0 release notes](release_notes_1.50.0.md) | 1.50.0 is the first public release since 1.42.4 (15 September 2026). |
| [Logging, Tracing & Diagnostics](tracing.md) | How Index Server logs, how to turn on tracing for a short investigation, what the process does on a crash or a signal, and a triage checklist. |

## Architecture & Internals

| Document | Summary |
|----------|---------|
| [ARCHITECTURE](architecture.md) | How Index Server 1.50.0 is built: components, data flow, hashing, write safety, storage, revision history and the dashboard security model. |
| [Index Loading: Normalization, Salvage and Quality Gates](index_normalization.md) | What the loader (src/services/indexLoader.ts) does to each instruction file when it reads the catalog: which files it skips and why, which harmless… |
| [Index Manifest & Materialization Architecture](manifest.md) | Manifest file format version: 1, checked against 1.50.0. |
| [MCP Stdio Logging — Fixing `\[warning\] \[server stderr\]` in VS Code](mcp_stdio_logging.md) | VS Code's MCP host hardcodes all stderr output as LogLevel.Warning with the prefix [server stderr]. |
| [Multi-Instance Design: Standalone & Leader/Follower Modes](multi_instance_design.md) | Index Server supports two operational modes for multi-instance environments where many VS Code windows, Copilot Chat sessions, or Squad agents each spawn… |

## Contributing

| Document | Summary |
|----------|---------|
| [Mandatory PR Review Checklist — AI Agent-Generated Code & Tests](pr_review_checklist.md) | AI agents (GitHub Copilot, coding agents, other LLM-based tooling) have repeatedly introduced defective code and tests that passed CI but delivered no real… |
| [Security & Governance Guards](security_guards.md) | The repository's commit, push and CI checks for secrets, personal data and vulnerable dependencies, and which of them block. |
| [Stress Testing](stress_testing.md) | This guide covers the PowerShell stress test scripts for Index Server and how to run them locally or in CI. |
| [Testing](testing.md) | How the test suite is organized and run, how tests stay isolated from your machine, and the evaluation harnesses for search and storage. |

## Dashboard Panels

| Document | Summary |
|----------|---------|
| [Configuration Panel](panels/config.md) | The dashboard Configuration tab is the registry-driven view of Index Server runtime settings. |
| [Graph Panel](panels/graph.md) | The Graph panel visualizes relationships between instructions in the index. |
| [Instructions Panel](panels/instructions.md) | The Instructions panel provides a management interface for the instruction index. |
| [Lifecycle Hooks](panels/lifecycle-hooks.md) | Lifecycle hooks run trusted local commands after Index Server durably commits an instruction mutation. |
| [Maintenance Panel](panels/maintenance.md) | The Maintenance panel provides system operations and backup/restore controls. |
| [Monitoring Panel](panels/monitoring.md) | The Monitoring panel provides real-time observability into server operations. |
| [Overview Panel](panels/overview.md) | The Overview panel is the first operational readout for the Index Server admin dashboard. |
| [Revisions Panel](panels/revisions.md) | The Revisions panel is the catalog-wide view of revision history: which instructions have saved versions, what changed recently, what retention will delete,… |
| [Sessions Panel](panels/sessions.md) | The Sessions panel monitors active connections and session history. |

## Examples

| Document | Summary |
|----------|---------|
| [Agent learning loop example](examples/agent_learning_loop/README.md) | An agent configuration that uses index-server as shared memory: it looks up what is already known before a task, and writes back what it learned afterwards. |
| [Learning loop snippet for AGENTS.md or CLAUDE.md](examples/agent_learning_loop/agents_md_snippet.md) | Paste the section between the lines into AGENTS.md (Codex, GitHub Copilot, and other clients that read it) or CLAUDE.md (Claude Code). |
| [Index learning loop](examples/agent_learning_loop/index_learning_loop_agent.md) | Use index-server (MCP server index-server), a shared knowledge base of lessons earlier agents validated, around the task you are given: look up before,… |

## Repository Root

| Document | Summary |
|----------|---------|
| [Changelog](../CHANGELOG.md) | All notable changes to this project will be documented in this file. |
| [Contributor Covenant Code of Conduct](../CODE_OF_CONDUCT.md) | We as members, contributors, and leaders pledge to make participation in our community a harassment-free experience for everyone, regardless of age, body… |
| [Contributing](../CONTRIBUTING.md) | Thanks for your interest in contributing. |
| [Privacy Policy](../PRIVACY.md) | Effective Date: 2025-06-15 Last Updated: 2026-11-20 Project: Index (@jagilber-org/index-server) License: MIT |
| [Index Server](../README.md) | A shared, versioned knowledge base that AI agents search and add to over the Model Context Protocol (MCP). |
| [Security Policy](../SECURITY.md) | Do NOT open public issues for security vulnerabilities. |
| [Third-Party Licenses](../THIRD-PARTY-LICENSES.md) | @jagilber-org/index-server is licensed under the MIT licence (see LICENSE). |
| [Index Constitution](../constitution.md) | Version: 2.11.0 Ratified: 2026-02-16 |
