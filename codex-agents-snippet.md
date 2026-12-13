## Delegating to Claude Code (`claude_delegate` MCP)

Ordinary coding tasks need no delegation.

- **Native vs. Claude:** Use your native `spawn_agent` tool for same-model subtasks. Use `delegate_task` (from `claude_delegate`) when the user asks to consult Claude, wants a second-opinion review from Claude, or asks for a parallel isolated implementation in a separate worktree. Never run `claude` (or another agent CLI) in the shell and never create a child's worktree manually—always use `delegate_task`.
- **Self-contained briefs:** Claude sees **no parent conversation history**. Pass exact file paths, goal, constraints, and what to check in `task`. Never put secrets or tokens in `task`.
- **Reviews & re-checks:** Default to `role: "review"` (enforces read-only mode in your current repo). Start a fresh `delegate_task` call for each review pass with the brief, findings, and objections; fix tiny review nits yourself instead of re-delegating.
- **Parallel & existing sessions:** Use `mode: "async"` with `task_status` / `task_cancel` for parallel runs. Use `list_claude_sessions` and `read_claude_session` to inspect local Claude sessions (including sessions the user started), and pass `resumeSessionId` to continue an idle session.
- **No silent fallbacks:** If `delegate_task` fails or the requested model is unavailable, report the error to the user rather than quietly doing the review yourself.
