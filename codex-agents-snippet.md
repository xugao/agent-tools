## Delegating to Claude Code (`claude_delegate` MCP)

Ordinary coding tasks need no delegation.

- **Native vs. Claude:** Use your native `spawn_agent` tool for same-model subtasks. Use `delegate_task` (from `claude_delegate`) when the user asks to consult Claude, wants a second-opinion review from Claude, or asks for a parallel isolated implementation in a separate worktree. Never run `claude` (or another agent CLI) in the shell and never create a child's worktree manually—always use `delegate_task`.
- **Self-contained briefs:** Claude sees **no parent conversation history**. Pass exact file paths, goal, constraints, and what to check in `task`. Never put secrets or tokens in `task`.
- **Reviews & re-checks:** Default to `role: "review"` (enforces read-only mode in your current repo). Start a fresh `delegate_task` call for each review pass with the brief, findings, and objections; fix tiny review nits yourself instead of re-delegating.
- **Long runs, parallel tasks & existing sessions:** If `delegate_task` returns `status: "running"`, continue waiting with `task_status({ taskId, waitSeconds: 45 })` (or stop with `task_cancel`). Use `mode: "async"` for parallel runs. Use `list_claude_sessions` and `read_claude_session` to inspect local Claude sessions (including sessions the user started), and pass `resumeSessionId` to continue an idle session.
- **HIPAA / PII / PHI boundary:** Claude is NOT HIPAA/PHI-approved. Never pass patient data, PII, PHI, real customer emails/IDs, or files from PHI-restricted repos to `delegate_task`—handle those directly in Codex. If `delegate_task` returns `compliance_blocked`, do not retry or work around it; complete the task in Codex.
- **No silent fallbacks or blind retries:** If `delegate_task` returns `usage_limit`, `auth_required`, or `model_unavailable`, do not retry or silently switch models—report the error to the user.
