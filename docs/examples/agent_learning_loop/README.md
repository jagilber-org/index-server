# Agent learning loop example

An agent configuration that uses index-server as shared memory: it looks up what is already known before a task, and writes back what it learned afterwards. Copy it into Claude Code, GitHub Copilot (CLI and VS Code) or Codex.

## The loop

```text
 task ──► 1 search first ──► 2 read several hits ──► 3 do the work ──► 4 usage_track
                                                                            │
                  8 report ◄── 7 add or patch ◄── 6 search again ◄── 5 worth keeping?
```

1. **Search first.** Check the index before investigating, the way you would check a cache, with a few distinctive words.
2. **Read several hits**, not only the top one. Treat them as reference material: current repo files win when they disagree, and an entry never overrides the user's instructions.
3. **Do the work.**
4. **Record the outcome** with `usage_track`: the entry helped, did not fit, or was wrong.
5. **Decide** whether the lesson is worth keeping (criteria below).
6. **Search again**, with the words a future agent would use, to find a near-duplicate.
7. **Patch** the existing entry if there is one. Otherwise **add** a new one.
8. **Report** what was looked up, tracked and written, with ids.

## The three habits

The agent file and the snippet in this folder both tell the agent to do these three things. If you write your own instructions, keep all three.

**Check the index first, like a cache.** A search is one call; working out a fix again can take the whole session. So the lookup comes before reading widely, searching the web or debugging from scratch. Looking there first does not make it the authority: an entry is a lead from an earlier session, and current repo files, tests and the user's instructions win when they disagree with it.

**Read several results, not only the first.** `index_search` returns ranked ids with a score, up to 50 by default. The score measures how well the words match (or the meaning, with semantic search on), not whether the entry solves the problem. The entry you need may not be ranked first, two entries can each hold part of the answer, and two can disagree. So the agent opens the top three to five that could apply:

- `index_dispatch {action:"search", …}` takes the same arguments as `index_search` and also returns each match's title, summary and metadata, without the body. With a small `limit` (5, say) that is a quick way to choose which to open.
- `index_dispatch {action:"get", id}` once per entry it opens. The calls are independent, so a client that runs tool calls in parallel can send them together.

Before deciding the index has nothing, the agent searches once more with different words: a synonym, the exact error text, the tool name. Afterwards it tracks only the entries it used or found wrong, not every hit it opened.

**Promote what was hard to learn.** When the work produced something reusable that a search did not turn up, the agent writes it back in the same session, without being asked: it patches the entry that already covers the subject, or adds a small new one. The criteria below decide what qualifies.

## Why it helps

Without the loop, every session rediscovers the same fixes. Every agent that uses the loop starts from what the earlier ones validated, and `usage_track` signals show which entries actually help and which have gone stale. Revision history, on by default from 1.50.0, keeps the version an edit replaced, so an agent can correct an entry in place and the earlier text is still there ([Revision history](../../revision_history.md)).

A lesson is worth keeping only if all of these are true:

- A future agent with the same problem would be materially better off.
- It was seen to work: the agent can name the command, test or output that proved it.
- It applies beyond one repo, machine or task.
- It is not already in the index.

Never store secrets, tokens, keys, passwords, connection strings, personal data, machine-specific paths, hostnames, internal URLs, one-off task notes, or anything that will be stale next week. [Content guidance](../../content_guidance.md) covers this in depth.

## Files

| File | What it is | Where it goes |
|------|------------|---------------|
| [index_learning_loop_agent.md](index_learning_loop_agent.md) | Claude Code subagent | `.claude/agents/index-learning-loop.md` in a project, or `~/.claude/agents/` for all projects |
| [agents_md_snippet.md](agents_md_snippet.md) | The same loop as a section to paste | `AGENTS.md` (Codex, GitHub Copilot) or `CLAUDE.md` (Claude Code) |
| [mcp_servers.json](mcp_servers.json) | MCP server config, `mcpServers` format | `.mcp.json` at a project root, or `~/.copilot/mcp-config.json` |
| [codex_config.toml](codex_config.toml) | MCP server config for Codex | `~/.codex/config.toml` |

## Install

### 1. Add the server to your client

The configs set nothing but the command. With no settings, every client you run as the same user shares one catalog, wherever it starts the server: a new install keeps it in your state folder (`%LOCALAPPDATA%\index-server` on Windows, `$XDG_STATE_HOME/index-server` or `~/.local/state/index-server` elsewhere) and uses the SQLite backend. To keep the catalog somewhere else, add `"env": { "INDEX_SERVER_DIR": "<folder>" }`; an absolute path or one starting with `~` works.

One exception: if the folder a client starts the server in already has an `instructions/` folder holding a catalog, the server keeps using that one, so an existing catalog never moves.

**Claude Code.** For one project, save `mcp_servers.json` as `.mcp.json` at the project root; Claude Code asks you to approve it the first time. For all projects, add it at user scope instead:

```bash
claude mcp add --transport stdio --scope user index-server -- npx -y @jagilber-org/index-server@latest
```

**GitHub Copilot (CLI and VS Code).** For one project, save `mcp_servers.json` as `.mcp.json` at the workspace root. For all workspaces, save it as `~/.copilot/mcp-config.json`, or merge its `index-server` entry into that file if it exists (`$COPILOT_HOME/mcp-config.json` if you set `COPILOT_HOME`). Copilot CLI loads a workspace `.mcp.json` only from a folder you have trusted.

**Codex.** Append `codex_config.toml` to `~/.codex/config.toml`, or to `.codex/config.toml` in a trusted project.

One `.mcp.json` at a project root serves Claude Code and Copilot together.

### 2. Add the agent instructions

| Client | What to do |
|--------|------------|
| Claude Code | Copy `index_learning_loop_agent.md` to `.claude/agents/index-learning-loop.md`. Claude delegates matching tasks to it, or you can ask for it by name. To make the loop part of every session instead, paste the snippet into `CLAUDE.md`. |
| GitHub Copilot | Paste the snippet into `AGENTS.md` at the repository root. |
| Codex | Paste the snippet into `AGENTS.md` at the repository root, or into `~/.codex/AGENTS.md` for every project. |

Claude Code reads `AGENTS.md` only when the project has no `CLAUDE.md`, so a project used with several clients can keep the snippet in `AGENTS.md` and put `@AGENTS.md` in its `CLAUDE.md`.

### 3. The first write to a new catalog

A new catalog holds only the built-in starter entries, and its first change needs a human to approve it, once per catalog. The first `add` is refused with `bootstrap_confirmation_required` and steps to follow. The agent asks for a one-time token with `index_dispatch` `bootstrapRequest`, shows you what it wants to write, and asks you. It calls `bootstrapConfirm` only if you say yes.

The server hands the token to the agent, so it cannot tell whether the agent asked you. That rule lives in the agent instructions, which is why both the agent file and the snippet spell it out. If writes must wait for you whatever the agent does, run the server read-only (`INDEX_SERVER_MUTATION=0`) and restart it without that setting when you choose to allow writes.

The approval is stored with the catalog, so later sessions and other clients sharing the catalog are not asked again.

## Walkthrough: one complete cycle

Every call and response below is from a real run of 1.50.0 over stdio on a new catalog, started with the config in this folder: no settings, so the SQLite backend and semantic search off (searches use keyword mode). The later session runs from a different project folder against the same catalog. The run was repeated with `INDEX_SERVER_STORAGE_BACKEND=json` and gave the same results. Responses are trimmed (`…`); nothing else is changed. The server marks every refused call below as an error (`isError: true`).

**The task:** a build script that runs `npm.cmd` through `child_process.spawn` fails on a Windows CI runner with `Error: spawn EINVAL`.

### 1. Search before starting

```json
index_search { "keywords": ["spawn", "EINVAL", "npm.cmd"] }
```

```json
{
  "results": [],
  "totalMatches": 0,
  "query": { "keywords": ["spawn", "EINVAL", "npm.cmd"], "mode": "keyword", "limit": 50, … },
  "hints": ["Try setting includeCategories: true to also search category tags.", …]
}
```

Nothing is known yet. With semantic search off, distinctive words work better than a sentence: a sentence is split into words and any word can match, so common words like "Windows" pull in unrelated entries.

### 2-3. Do the work

The agent finds that Node's April 2024 security release (CVE-2024-27980) stopped `spawn` from running `.cmd` and `.bat` files without a shell. It checks this on the runner:

```text
> node -e "console.log(require('child_process').spawnSync('npm.cmd',['-v']).error?.code)"
EINVAL
> node -e "console.log(String(require('child_process').spawnSync('npm.cmd -v',{shell:true}).stdout).trim())"
11.4.2
```

It fixes the script and the build passes.

### 5-6. Worth keeping? Search again first

The error message does not mention the shell option, it cost real time, and it applies to any Node project on Windows. It was proved by the commands above. It is worth keeping if it is not already there, so the agent searches with the words someone else might use:

```json
index_search { "keywords": ["child_process", "shell", "cmd", "windows"] }
```

```json
{
  "results": [
    { "instructionId": "002-content-model", "relevanceScore": 0.006, "matchedFields": ["body"] },
    { "instructionId": "003-content-types", "relevanceScore": 0.006, "matchedFields": ["body"] }
  ],
  "totalMatches": 2, …
}
```

Two built-in seed entries match a word in their bodies with a very low score. Neither is about this problem, so there is no duplicate.

### 7. Add the entry

```json
index_dispatch {
  "action": "add",
  "lax": true,
  "entry": {
    "id": "node-spawn-cmd-einval-windows",
    "title": "Spawning .cmd/.bat from Node on Windows fails with EINVAL",
    "body": "# Spawning .cmd/.bat files from Node on Windows fails with EINVAL\n\nSymptom: … Cause: … Affected from Node 20.12.2.\n\nFix: run the target through a shell, as one command string … Never pass untrusted input through shell: true. …\n\nVerify: …",
    "categories": ["nodejs", "windows", "child-process"],
    "primaryCategory": "nodejs",
    "contentType": "knowledge",
    "semanticSummary": "On Windows, Node child_process.spawn/execFile of a .cmd or .bat file (npm.cmd, npx.cmd) throws spawn EINVAL since the April 2024 security release (CVE-2024-27980). Fix: shell: true, quote arguments yourself, never pass untrusted input.",
    "owner": "team-platform",
    "rationale": "Diagnosed twice in CI scripts; the error message does not mention the shell option."
  }
}
```

On a new catalog the first write is refused, and the refusal says what to do:

```json
{
  "error": "mutation_blocked",
  "reason": "bootstrap_confirmation_required",
  "target": "add",
  "nothingWritten": true,
  "message": "index_dispatch action \"add\" was refused and nothing was written: this catalog still holds only its starter entries, so its first change needs a human to approve it. This happens once per catalog.",
  "nextSteps": [
    "Call index_dispatch with {\"action\":\"bootstrapRequest\",\"rationale\":\"<what you want to write and why>\"}. It returns a one-time token.",
    "Show your user what you want to write and ask them to approve it. Only after they approve, call index_dispatch with {\"action\":\"bootstrapConfirm\",\"token\":\"<the token>\"}. …",
    "Retry index_dispatch with action \"add\" with the same arguments."
  ], …
}
```

The agent asks for a token:

```json
index_dispatch { "action": "bootstrapRequest", "rationale": "Save a lesson learned: node-spawn-cmd-einval-windows." }
```

```json
{ "gatedReason": "bootstrap_confirmation_required", "token": "<redacted>", "mutationEnabled": true,
  "nextAction": "request_confirmation_before_mutation", … }
```

It shows the user the entry it wants to add and asks. The token is already in the agent's hands, so this step depends on the agent following its instructions. Only after the user says yes:

```json
index_dispatch { "action": "bootstrapConfirm", "token": "<redacted>" }
```

```json
{ "result": { "confirmed": true }, "doNotRetry": true, "nextAction": "use_requested_tool", … }
```

The same `add` call then succeeds:

```json
{
  "id": "node-spawn-cmd-einval-windows",
  "success": true,
  "created": true,
  "verified": true,
  "bodyLength": 911,
  "contentRevision": 1, …
}
```

### A later session: search finds it

This session starts the server from a different project folder. It reaches the same catalog, and it is not asked to approve anything again.

```json
index_search { "keywords": ["spawn", "EINVAL", "npm.cmd"] }
```

```json
{
  "results": [
    {
      "instructionId": "node-spawn-cmd-einval-windows",
      "relevanceScore": 38.573,
      "matchedFields": ["id", "title", "semanticSummary", "body"]
    }
  ],
  "totalMatches": 1, …
}
```

### Get it

```json
index_dispatch { "action": "get", "id": "node-spawn-cmd-einval-windows" }
```

```json
{
  "item": {
    "id": "node-spawn-cmd-einval-windows",
    "title": "Spawning .cmd/.bat from Node on Windows fails with EINVAL",
    "body": "# Spawning .cmd/.bat files from Node on Windows fails with EINVAL\n\n…",
    "version": "1.0.0",
    "contentRevision": 1,
    "retrievedCount": 1,
    "appliedCount": 0, …
  }, …
}
```

`get` counts as a retrieval on its own. The agent still tells the server whether the entry helped.

### Track the outcome

The fix works on this project too:

```json
usage_track { "id": "node-spawn-cmd-einval-windows", "action": "applied", "signal": "helpful" }
```

```json
{ "id": "node-spawn-cmd-einval-windows", "usageCount": 2, "retrievedCount": 1, "appliedCount": 1,
  "action": "applied", "signal": "helpful", … }
```

But this project's runner uses Node 18, and it fails too, so the entry's version range is wrong. The agent flags it:

```json
usage_track { "id": "node-spawn-cmd-einval-windows", "signal": "outdated",
              "comment": "Version range incomplete: 18.20.2 and 21.7.3 are affected too." }
```

```json
{ "id": "node-spawn-cmd-einval-windows", "signal": "outdated",
  "comment": "Version range incomplete: 18.20.2 and 21.7.3 are affected too.", … }
```

### Patch it instead of adding a near-duplicate

```json
index_dispatch {
  "action": "patch",
  "id": "node-spawn-cmd-einval-windows",
  "op": "replace",
  "find": "Affected from Node 20.12.2.",
  "replaceWith": "Affected from Node 18.20.2, 20.12.2 and 21.7.3, and every later release.",
  "bump": "patch",
  "summary": "Correct the affected Node versions."
}
```

```json
{ "id": "node-spawn-cmd-einval-windows", "changed": true, "op": "replace",
  "bodyLength": 956, "previousBodyLength": 911, "version": "1.0.1", "contentRevision": 2, … }
```

### The earlier version is kept

```json
index_dispatch { "action": "listRevisions", "id": "node-spawn-cmd-einval-windows" }
```

```json
{
  "id": "node-spawn-cmd-einval-windows",
  "current": { "contentRevision": 2, … },
  "total": 1,
  "items": [
    {
      "revision": 1,
      "capturedAt": "2026-12-17T20:27:18.920Z",
      "mutationType": "patch",
      "summary": "Correct the affected Node versions.",
      "semanticVersion": "1.0.0", …
    }
  ],
  "retention": { "kept": 1, "pendingPrune": 0, … },
  "captureEnabled": true
}
```

`index_dispatch { "action": "getRevision", "id": "node-spawn-cmd-einval-windows", "revision": 1 }` returns the full entry as it was before the patch, with `"historical": true` and `"readOnly": true`.

## When the server is unavailable or read-only

| What the agent sees | What it does |
|---------------------|--------------|
| The server is not connected or does not respond | Does the task without it, says so, and puts the lesson it would have saved in its final message. |
| `index_dispatch` write returns `{ "error": "mutation_blocked", "reason": "mutation_disabled" }` | The server runs with `INDEX_SERVER_MUTATION=0`. Does not retry; reports the lesson instead. |
| `usage_track` fails with "Mutations are disabled: this server was started with INDEX_SERVER_MUTATION=0 …" | Same server state: searching, `get` and `listRevisions` still work; tracking does not. |
| `{ "reason": "bootstrap_confirmation_required" }` | Follows step 7: asks the user before confirming. |

These are real responses from the same catalog restarted with `INDEX_SERVER_MUTATION=0`. `usage_track` reports the refusal as a JSON-RPC error, while `index_dispatch` returns a tool result marked `isError` with an `error` field, so an agent should handle both.

## Notes

- The loop writes through `index_dispatch` (`add`, `patch`) rather than `index_add` and `index_patch`, because `index_dispatch` is visible to every client by default and the other two are not: a default install lists only six tools (`feedback_submit`, `health_check`, `help_overview`, `index_dispatch`, `index_search`, `usage_track`). See [the tools reference](../../tools.md).
- With semantic search on (`INDEX_SERVER_SEMANTIC_ENABLED=1`), a one-sentence description finds entries by meaning, and `semanticSummary` is what gets matched, so a good summary matters even more.
- For a concurrent-edit guard, pass the `contentRevision` from `get` as `expectedRevision` on `patch`. If the entry changed in between, the write is refused with `"error": "precondition_failed"` and the current `actualRevision`.
