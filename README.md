# agent-tools — Zero-Dependency Multi-Harness Delegation MCP

A single-file, zero-dependency stdio MCP server (`delegate-mcp.mjs`) that lets one approved coding-agent CLI (such as **Codex**) delegate reviews, research, or isolated worktree edits to another approved CLI (**Claude Code**, **Antigravity `agy`**, **Codex**, or **Cursor/Grok `agent`**)—and inspect/resume local Claude Code sessions—without installing T3 Code or any third-party packages.

## Tools exposed
- **`delegate_task`** — Delegate a self-contained task (`sync` or `async`, optional `model`/`effort`, optional `resumeSessionId`). Defaults to read-only `review` in your current repo (`isolation: "shared"`); `implementation` defaults to an auto-cleaned temporary `git worktree` and returns the captured diff.
- **`task_status`** — Check live progress (`lastActivity` / `recentActivity`), wait up to `waitSeconds`, or fetch the final result of a running/finished `delegate_task` run (or omit `taskId` to list all tasks).
- **`task_cancel`** — Stop a running `delegate_task` run and its entire child process group cleanly.
- **`list_claude_sessions`** — List recent local Claude Code sessions from `~/.claude/projects/` (started either by you or by Codex).
- **`read_claude_session`** — Read recent messages from a local Claude Code `.jsonl` session transcript by `sessionId`.

## Features & safety guards
- **Zero dependencies:** Pure Node.js ESM built-ins only.
- **45s soft-wait handoff (never trips 60s MCP timeouts):** In default `sync` mode, `delegate_task` waits up to `45s` (`DELEGATE_SYNC_WAIT_SECONDS`). Fast runs return in 1 tool call; longer runs hand back `{ taskId, status: "running", lastActivity }` without cancelling the child so Codex can continue waiting via `task_status({ taskId, waitSeconds: 45 })`.
- **Live `stream-json` progress:** Parses streaming NDJSON from `claude`, `agy`, and `codex` to track live tool activity, emit MCP `notifications/progress` (when `_meta.progressToken` is provided), and record activity in run logs.
- **Process-group cleanup:** Spawns children in their own process group (`detached: true`) and kills the whole group (`process.kill(-pid)`) on `task_cancel`, timeout, or MCP stdin close—no orphaned build/test subprocesses.
- **Error classification:** Classifies `usage_limit`, `auth_required`, `model_unavailable`, `timed_out`, `cancelled`, and `spawn_error` with clear hints so callers don't blindly retry rate-limited or signed-out CLIs.
- **Enforced read-only reviews:** `role: "review"` (default) and `"research"` hardcode read-only flags (`claude --permission-mode plan`, `agy --mode plan`, `codex --sandbox read-only`, `agent --mode ask`).
- **Role-based model & effort defaults:** Configure defaults once in `config.toml` (e.g. `DELEGATE_REVIEW_MODEL = "opus"`, `DELEGATE_REVIEW_EFFORT = "high"`), overridable per prompt.
- **Secret-scrubbed `0o600` Markdown run logs:** Writes a clean log per run (prompt, tool activity, response, `sessionId`, and any diff) to `~/.delegate-mcp/logs/` (`0o700` dir, `0o600` files, common tokens/keys scrubbed; set `DELEGATE_LOG_DIR=off` to disable).
- **Recursion guard & backend allowlist:** Blocks nested delegation (`DELEGATE_MCP_DEPTH`) and restricts callable backends (`DELEGATE_ALLOWED_BACKENDS`).

---

## Setup on your work machine (Codex → Claude Code)

### 1. Register the MCP server in `~/.codex/config.toml`

```toml
[mcp_servers.claude_delegate]
command = "node"
args = ["/path/to/agent-tools/delegate-mcp.mjs"]
# Optional: raise Codex's per-tool timeout (even without this, the 45s soft-wait prevents timeouts)
tool_timeout_sec = 600

[mcp_servers.claude_delegate.env]
DELEGATE_BACKEND = "claude"
DELEGATE_ALLOWED_BACKENDS = "claude"
# Optional: pin defaults when you don't name a model/effort in your prompt
# DELEGATE_MODEL = "sonnet"
# DELEGATE_REVIEW_MODEL = "opus"
# DELEGATE_REVIEW_EFFORT = "high"
```

*(If `claude` is installed at a non-PATH location, also set `DELEGATE_BIN_CLAUDE = "/abs/path/to/claude"`.)*

### 2. Add delegation guidelines to `~/.codex/AGENTS.md`

Copy [codex-agents-snippet.md](./codex-agents-snippet.md) into `~/.codex/AGENTS.md` so Codex reliably routes Claude requests to `delegate_task` instead of shelling out to `claude` in bash.

---

## Testing locally

### Layer 1: Automated suite (zero tokens needed)

```sh
node --test ./delegate-mcp.test.mjs
```

### Layer 2: End-to-end with `agy` CLI (`agy → MCP → agy`)

Make sure standalone `agy` is logged in (`agy login`), then:

```sh
# 1. Register temporarily
agy mcp add --env DELEGATE_BACKEND=agy delegate-test node /path/to/agent-tools/delegate-mcp.mjs

# 2. Run a real delegated review
agy -p "Use delegate_task (backend: agy, role: review) to inspect delegate-mcp.mjs and summarize what safety guards it enforces." \
  --mode auto --settings '{"permissions":{"allow":["mcp(*)"]}}'

# 3. Clean up when done
agy mcp remove delegate-test
```

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DELEGATE_BACKEND` | `claude` | Default target backend when `backend` is omitted |
| `DELEGATE_ALLOWED_BACKENDS` | all (`claude,codex,agy,cursor`) | Comma-separated allowlist of callable backends |
| `DELEGATE_SYNC_WAIT_SECONDS` | `45` | Soft-wait cap for `sync` mode before returning a running `taskId` (`0` disables cap) |
| `DELEGATE_MODEL` / `DELEGATE_EFFORT` | CLI default | Global fallback model / effort (`low`, `medium`, `high`) |
| `DELEGATE_<ROLE>_MODEL` / `DELEGATE_<ROLE>_EFFORT` | unset | Per-role default (e.g. `DELEGATE_REVIEW_MODEL=opus`, `DELEGATE_REVIEW_EFFORT=high`) |
| `DELEGATE_LOG_DIR` | `~/.delegate-mcp/logs` | Directory for secret-scrubbed `0o600` run logs (`off` or `false` to disable) |
| `DELEGATE_CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Override Claude Code session directory |
| `DELEGATE_BIN_CLAUDE` / `_CODEX` / `_AGY` / `_CURSOR` | `claude` / `codex` / `agy` / `agent` | Override executable path for a backend |
| `DELEGATE_MAX_DEPTH` | `1` | Max delegation nesting depth (prevents recursion loops) |
