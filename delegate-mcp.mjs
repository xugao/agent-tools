#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SERVER_NAME = "agent-delegate-mcp";
const SERVER_VERSION = "0.2.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_TIMEOUT_SECONDS = 900;
const MAX_OUTPUT_CHARS = 48_000;
const MAX_DIFF_CHARS = 24_000;
const MAX_TASKS = 64;

const RECURSION_GUARD_TEXT =
  "You were invoked as a delegated child agent. Do the work yourself and do not invoke delegate_task, codex, claude, agy, or other sub-harnesses.";

const SUPPORTED_BACKENDS = ["claude", "codex", "agy", "cursor"];
const SUPPORTED_ROLES = ["review", "research", "implementation", "general"];
const SUPPORTED_EFFORTS = ["low", "medium", "high"];

function allowedBackends() {
  const raw = process.env.DELEGATE_ALLOWED_BACKENDS;
  if (!raw || !raw.trim()) return new Set(SUPPORTED_BACKENDS);
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => SUPPORTED_BACKENDS.includes(s)),
  );
}

function defaultBackend() {
  const envDefault = (process.env.DELEGATE_BACKEND || "claude").trim().toLowerCase();
  return SUPPORTED_BACKENDS.includes(envDefault) ? envDefault : "claude";
}

function resolveBinary(backend) {
  const envKey = `DELEGATE_BIN_${backend.toUpperCase()}`;
  if (process.env[envKey]?.trim()) return process.env[envKey].trim();
  switch (backend) {
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "agy":
      return "agy";
    case "cursor":
      return "agent";
    default:
      return backend;
  }
}

function resolveModelAndEffort(role, explicitModel, explicitEffort) {
  const roleKey = role.toUpperCase();
  const model =
    explicitModel ||
    process.env[`DELEGATE_${roleKey}_MODEL`]?.trim() ||
    process.env.DELEGATE_MODEL?.trim() ||
    undefined;

  const rawEffort =
    explicitEffort ||
    process.env[`DELEGATE_${roleKey}_EFFORT`]?.trim().toLowerCase() ||
    process.env.DELEGATE_EFFORT?.trim().toLowerCase() ||
    undefined;
  const effort = SUPPORTED_EFFORTS.includes(rawEffort) ? rawEffort : undefined;

  return { model, effort };
}

function resolveLogDir() {
  const raw = process.env.DELEGATE_LOG_DIR;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "off" || trimmed.toLowerCase() === "false") {
      return null;
    }
    return path.resolve(trimmed);
  }
  return path.join(os.homedir(), ".delegate-mcp", "logs");
}

function resolveClaudeProjectsDir() {
  if (process.env.DELEGATE_CLAUDE_PROJECTS_DIR?.trim()) {
    return path.resolve(process.env.DELEGATE_CLAUDE_PROJECTS_DIR.trim());
  }
  return path.join(os.homedir(), ".claude", "projects");
}

function encodeClaudeProjectDir(cwd) {
  // Claude Code encodes directory paths by replacing non-alphanumeric separators with '-'.
  return cwd.replaceAll(/[^a-zA-Z0-9-]/g, "-");
}

function truncateText(text, maxChars, label = "output") {
  if (typeof text !== "string") return "";
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[${label} truncated: ${omitted} chars omitted]`;
}

function isGitRepo(cwd) {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function gitRepoRoot(cwd) {
  return execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempWorktree(cwd) {
  const realCwd = fs.realpathSync(cwd);
  const root = fs.realpathSync(gitRepoRoot(realCwd));
  const relSubdir = path.relative(root, realCwd);
  const baseDir = path.join(os.tmpdir(), "delegate-mcp-worktrees");
  fs.mkdirSync(baseDir, { recursive: true });
  const worktreeRoot = path.join(baseDir, `wt-${Date.now()}-${randomUUID().slice(0, 8)}`);
  execFileSync("git", ["worktree", "add", "--detach", worktreeRoot, "HEAD"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const effectiveCwd = relSubdir ? path.join(worktreeRoot, relSubdir) : worktreeRoot;
  return { repoRoot: root, worktreeRoot, effectiveCwd };
}

function captureWorktreeChanges(worktreeRoot) {
  try {
    const status = execFileSync("git", ["status", "--short"], {
      cwd: worktreeRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const diff = execFileSync("git", ["diff", "HEAD"], {
      cwd: worktreeRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return { status, diff };
  } catch (err) {
    return { status: "", diff: "", error: String(err?.message ?? err) };
  }
}

function removeTempWorktree(repoRoot, worktreeRoot) {
  try {
    execFileSync("git", ["worktree", "remove", "--force", worktreeRoot], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    try {
      fs.rmSync(worktreeRoot, { recursive: true, force: true });
      execFileSync("git", ["worktree", "prune"], {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // Best-effort cleanup
    }
  }
}

function writeRunLog({
  taskId,
  backend,
  role,
  isolation,
  model,
  effort,
  cwd,
  task,
  status,
  durationMs,
  sessionId,
  responseText,
  stderr,
  changes,
}) {
  const logDir = resolveLogDir();
  if (!logDir) return null;
  try {
    fs.mkdirSync(logDir, { recursive: true });
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
    const filename = `${stamp}-${backend}-${role}-${taskId.slice(0, 8)}.md`;
    const filePath = path.join(logDir, filename);
    const lines = [
      `# Delegated ${backend} (${role})`,
      "",
      `- **Task ID:** \`${taskId}\``,
      `- **Status:** ${status}`,
      `- **Backend:** \`${backend}\``,
      `- **Role:** \`${role}\``,
      `- **Isolation:** \`${isolation}\``,
      ...(model ? [`- **Model:** \`${model}\``] : []),
      ...(effort ? [`- **Effort:** \`${effort}\``] : []),
      `- **CWD:** \`${cwd}\``,
      `- **Duration:** ${durationMs}ms`,
      ...(sessionId ? [`- **Session ID:** \`${sessionId}\``] : []),
      "",
      "## Prompt",
      "",
      task,
      "",
      "## Response",
      "",
      responseText || "(empty response)",
    ];
    if (changes?.status) {
      lines.push("", "## Worktree status", "", "```", changes.status, "```");
    }
    if (changes?.diff) {
      lines.push(
        "",
        "## Worktree diff",
        "",
        "```diff",
        truncateText(changes.diff, MAX_DIFF_CHARS, "diff"),
        "```",
      );
    }
    if (stderr?.trim()) {
      lines.push(
        "",
        "## Stderr",
        "",
        "```",
        truncateText(stderr.trim(), 8_000, "stderr"),
        "```",
      );
    }
    fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
    return filePath;
  } catch {
    return null;
  }
}

function buildInvocation({ backend, task, role, model, effort, resumeSessionId }) {
  const readOnly = role === "review" || role === "research";
  const bin = resolveBinary(backend);

  if (backend === "claude") {
    const args = [
      "-p",
      task,
      "--permission-mode",
      readOnly ? "plan" : "acceptEdits",
      "--output-format",
      "json",
      "--append-system-prompt",
      RECURSION_GUARD_TEXT,
    ];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { bin, args };
  }

  if (backend === "agy") {
    const promptWithGuard = `${RECURSION_GUARD_TEXT}\n\n${task}`;
    const args = [
      "-p",
      promptWithGuard,
      "--mode",
      readOnly ? "plan" : "accept-edits",
      "--output-format",
      "json",
    ];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { bin, args };
  }

  if (backend === "codex") {
    const promptWithGuard = `${RECURSION_GUARD_TEXT}\n\n${task}`;
    const args = [
      "exec",
      "--sandbox",
      readOnly ? "read-only" : "workspace-write",
      "--json",
    ];
    if (model) args.push("-m", model);
    if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
    args.push(promptWithGuard);
    return { bin, args };
  }

  if (backend === "cursor") {
    const promptWithGuard = `${RECURSION_GUARD_TEXT}\n\n${task}`;
    const args = ["-p", promptWithGuard, "--output-format", "json"];
    if (readOnly) args.push("--mode", "ask");
    if (model) args.push("--model", model);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { bin, args };
  }

  throw new Error(`Unsupported backend: ${backend}`);
}

function parseBackendOutput(backend, stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return { text: "", sessionId: undefined };

  if (backend === "codex") {
    let lastText = "";
    let sessionId;
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean.startsWith("{")) continue;
      try {
        const evt = JSON.parse(clean);
        if (typeof evt.thread_id === "string") sessionId = evt.thread_id;
        if (typeof evt.session_id === "string") sessionId = evt.session_id;
        if (
          evt.type === "item.completed" &&
          evt.item?.type === "agent_message" &&
          typeof evt.item.text === "string"
        ) {
          lastText = evt.item.text;
        } else if (typeof evt.result === "string") {
          lastText = evt.result;
        } else if (typeof evt.text === "string") {
          lastText = evt.text;
        }
      } catch {
        // Ignore non-JSON log lines
      }
    }
    return { text: lastText || trimmed, sessionId };
  }

  const tryParse = (candidate) => {
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === "object") {
        const text =
          typeof obj.result === "string"
            ? obj.result
            : typeof obj.response === "string"
              ? obj.response
              : typeof obj.text === "string"
                ? obj.text
                : typeof obj.message === "string"
                  ? obj.message
                  : undefined;
        const sessionId =
          typeof obj.session_id === "string"
            ? obj.session_id
            : typeof obj.conversation_id === "string"
              ? obj.conversation_id
              : typeof obj.sessionId === "string"
                ? obj.sessionId
                : undefined;
        if (text !== undefined || sessionId !== undefined) {
          return { text: text ?? trimmed, sessionId };
        }
      }
    } catch {
      // Fallback below
    }
    return null;
  };

  const whole = tryParse(trimmed);
  if (whole) return whole;

  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const parsed = tryParse(line.trim());
    if (parsed) return parsed;
  }

  return { text: trimmed, sessionId: undefined };
}

// --- In-memory async task manager ---

const tasks = new Map();

function pruneOldTasks() {
  if (tasks.size <= MAX_TASKS) return;
  for (const [id, entry] of tasks) {
    if (tasks.size <= MAX_TASKS) break;
    if (entry.status !== "running") tasks.delete(id);
  }
}

function launchTask({
  taskId,
  backend,
  role,
  isolation,
  model,
  effort,
  requestedCwd,
  runCwd,
  worktree,
  keepWorktree,
  task,
  bin,
  cliArgs,
  childEnv,
  timeoutSeconds,
}) {
  const startedAt = Date.now();
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let cancelled = false;
  let settled = false;
  let killTimer;

  const child = spawn(bin, cliArgs, {
    cwd: runCwd,
    env: childEnv,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  // Close stdin immediately so the child CLI never blocks waiting for TTY input.
  child.stdin.end();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (stdout.length < MAX_OUTPUT_CHARS * 4) stdout += chunk;
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    if (stderr.length < MAX_OUTPUT_CHARS * 2) stderr += chunk;
  });

  const killChild = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      // Process may already have exited
    }
    killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }, 3_000);
  };

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    killChild();
  }, timeoutSeconds * 1000);

  const entry = {
    taskId,
    backend,
    role,
    isolation,
    model,
    effort,
    cwd: requestedCwd,
    status: "running",
    startedAt,
    completedAt: null,
    durationMs: null,
    sessionId: undefined,
    logPath: null,
    result: null,
    cancel: () => {
      if (settled || entry.status !== "running") return false;
      cancelled = true;
      killChild();
      return true;
    },
    done: null,
  };

  entry.done = new Promise((resolve) => {
    const finalize = ({ code, spawnError }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);

      let changes = null;
      try {
        if (worktree) {
          changes = captureWorktreeChanges(worktree.worktreeRoot);
        }
      } finally {
        if (worktree && !keepWorktree) {
          removeTempWorktree(worktree.repoRoot, worktree.worktreeRoot);
        }
      }

      const durationMs = Date.now() - startedAt;
      entry.completedAt = Date.now();
      entry.durationMs = durationMs;

      if (spawnError) {
        entry.status = "failed";
        entry.logPath = writeRunLog({
          taskId,
          backend,
          role,
          isolation,
          model,
          effort,
          cwd: requestedCwd,
          task,
          status: "failed",
          durationMs,
          responseText: `Spawn error: ${spawnError}`,
          stderr,
          changes,
        });
        entry.result = {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to launch '${bin}' for backend '${backend}': ${spawnError}`,
            },
          ],
        };
        resolve(entry.result);
        return;
      }

      const parsed = parseBackendOutput(backend, stdout);
      entry.sessionId = parsed.sessionId;

      if (cancelled) {
        entry.status = "cancelled";
        entry.logPath = writeRunLog({
          taskId,
          backend,
          role,
          isolation,
          model,
          effort,
          cwd: requestedCwd,
          task,
          status: "cancelled",
          durationMs,
          sessionId: parsed.sessionId,
          responseText: parsed.text,
          stderr,
          changes,
        });
        entry.result = {
          isError: true,
          content: [
            {
              type: "text",
              text: `Delegated ${backend} task ${taskId} was cancelled after ${durationMs}ms.`,
            },
          ],
        };
        resolve(entry.result);
        return;
      }

      if (timedOut) {
        entry.status = "timed_out";
        entry.logPath = writeRunLog({
          taskId,
          backend,
          role,
          isolation,
          model,
          effort,
          cwd: requestedCwd,
          task,
          status: "timed_out",
          durationMs,
          sessionId: parsed.sessionId,
          responseText: parsed.text,
          stderr,
          changes,
        });
        entry.result = {
          isError: true,
          content: [
            {
              type: "text",
              text: `Delegated ${backend} task timed out after ${timeoutSeconds}s.\n\nPartial stdout:\n${truncateText(stdout, 4_000, "stdout")}\n\nStderr:\n${truncateText(stderr, 4_000, "stderr")}`,
            },
          ],
        };
        resolve(entry.result);
        return;
      }

      if (code !== 0) {
        entry.status = "failed";
        entry.logPath = writeRunLog({
          taskId,
          backend,
          role,
          isolation,
          model,
          effort,
          cwd: requestedCwd,
          task,
          status: "failed",
          durationMs,
          sessionId: parsed.sessionId,
          responseText: parsed.text,
          stderr,
          changes,
        });
        entry.result = {
          isError: true,
          content: [
            {
              type: "text",
              text: [
                `Delegated ${backend} task failed (exit code ${code ?? "null"}, ${durationMs}ms).`,
                parsed.text ? `\nOutput:\n${truncateText(parsed.text, 8_000, "stdout")}` : "",
                stderr.trim() ? `\nStderr:\n${truncateText(stderr.trim(), 8_000, "stderr")}` : "",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          ],
        };
        resolve(entry.result);
        return;
      }

      entry.status = "completed";
      entry.logPath = writeRunLog({
        taskId,
        backend,
        role,
        isolation,
        model,
        effort,
        cwd: requestedCwd,
        task,
        status: "completed",
        durationMs,
        sessionId: parsed.sessionId,
        responseText: parsed.text,
        stderr,
        changes,
      });

      const metaParts = [
        `taskId=${taskId}`,
        `backend=${backend}`,
        `role=${role}`,
        `isolation=${isolation}`,
        ...(model ? [`model=${model}`] : []),
        ...(effort ? [`effort=${effort}`] : []),
        `duration=${durationMs}ms`,
        ...(parsed.sessionId ? [`sessionId=${parsed.sessionId}`] : []),
      ];

      const sections = [
        `[delegate_task ${metaParts.join(" ")}]`,
        "",
        truncateText(parsed.text || "(empty response)", MAX_OUTPUT_CHARS, "response"),
      ];

      if (worktree && changes) {
        if (changes.status) {
          sections.push("", "### Worktree status", "```", changes.status, "```");
        }
        if (changes.diff) {
          sections.push(
            "",
            "### Worktree diff",
            "```diff",
            truncateText(changes.diff, MAX_DIFF_CHARS, "diff"),
            "```",
          );
        }
        if (keepWorktree) {
          sections.push("", `Worktree preserved at: ${worktree.worktreeRoot}`);
        }
      }
      if (entry.logPath) {
        sections.push("", `Run log: ${entry.logPath}`);
      }

      entry.result = {
        content: [{ type: "text", text: sections.join("\n") }],
      };
      resolve(entry.result);
    };

    child.on("error", (err) => finalize({ code: null, spawnError: err.message }));
    child.on("close", (code) => finalize({ code, spawnError: null }));
  });

  tasks.set(taskId, entry);
  pruneOldTasks();
  return entry;
}

async function handleDelegateTask(args) {
  const depth = Number.parseInt(process.env.DELEGATE_MCP_DEPTH || "0", 10) || 0;
  const maxDepth = Number.parseInt(process.env.DELEGATE_MAX_DEPTH || "1", 10) || 1;
  if (depth >= maxDepth) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Delegation blocked: max nesting depth (${maxDepth}) reached (DELEGATE_MCP_DEPTH=${depth}). Complete the task directly without delegating again.`,
        },
      ],
    };
  }

  const task = typeof args?.task === "string" ? args.task.trim() : "";
  if (!task) {
    return {
      isError: true,
      content: [{ type: "text", text: "Invalid arguments: 'task' must be a non-empty string." }],
    };
  }

  const backend =
    typeof args?.backend === "string" && args.backend.trim()
      ? args.backend.trim().toLowerCase()
      : defaultBackend();
  const allowed = allowedBackends();
  if (!SUPPORTED_BACKENDS.includes(backend)) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Unsupported backend '${backend}'. Supported: ${SUPPORTED_BACKENDS.join(", ")}.`,
        },
      ],
    };
  }
  if (!allowed.has(backend)) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Backend '${backend}' is disabled by DELEGATE_ALLOWED_BACKENDS (${[...allowed].join(", ")}).`,
        },
      ],
    };
  }

  const role = SUPPORTED_ROLES.includes(args?.role) ? args.role : "review";
  const mode = args?.mode === "async" ? "async" : "sync";

  const requestedCwd =
    typeof args?.cwd === "string" && args.cwd.trim() ? path.resolve(args.cwd.trim()) : process.cwd();
  if (!fs.existsSync(requestedCwd) || !fs.statSync(requestedCwd).isDirectory()) {
    return {
      isError: true,
      content: [{ type: "text", text: `Working directory does not exist: ${requestedCwd}` }],
    };
  }

  const inGitRepo = isGitRepo(requestedCwd);
  const isolation =
    args?.isolation === "shared" || args?.isolation === "worktree"
      ? args.isolation
      : role === "implementation" && inGitRepo
        ? "worktree"
        : "shared";

  const keepWorktree = args?.keepWorktree === true;
  const explicitModel =
    typeof args?.model === "string" && args.model.trim() ? args.model.trim() : undefined;
  const explicitEffort = SUPPORTED_EFFORTS.includes(args?.effort) ? args.effort : undefined;
  const { model, effort } = resolveModelAndEffort(role, explicitModel, explicitEffort);

  const resumeSessionId =
    typeof args?.resumeSessionId === "string" && args.resumeSessionId.trim()
      ? args.resumeSessionId.trim()
      : undefined;

  const rawTimeout =
    typeof args?.timeoutSeconds === "number" && Number.isFinite(args.timeoutSeconds)
      ? args.timeoutSeconds
      : DEFAULT_TIMEOUT_SECONDS;
  const timeoutSeconds = Math.max(1, Math.min(MAX_TIMEOUT_SECONDS, rawTimeout));

  let worktree = null;
  let runCwd = requestedCwd;
  if (isolation === "worktree") {
    if (!inGitRepo) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `isolation='worktree' requires a Git repository, but '${requestedCwd}' is not inside one.`,
          },
        ],
      };
    }
    try {
      worktree = createTempWorktree(requestedCwd);
      runCwd = worktree.effectiveCwd;
    } catch (err) {
      return {
        isError: true,
        content: [
          { type: "text", text: `Failed to create temporary git worktree: ${err?.message ?? err}` },
        ],
      };
    }
  }

  const childEnv = { ...process.env, DELEGATE_MCP_DEPTH: String(depth + 1) };
  delete childEnv.CLAUDECODE;
  // Clear inherited nested Antigravity session/profile vars so child `agy -p` runs cleanly.
  for (const key of [
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_APP_DATA_DIR",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_CSRF_TOKEN",
    "ANTIGRAVITY_LS_ADDRESS",
    "ANTIGRAVITY_LS_VERSION",
    "ANTIGRAVITY_ROOT_CONVERSATION_ID",
    "ANTIGRAVITY_SOURCE_METADATA",
    "ANTIGRAVITY_TRAJECTORY_ID",
  ]) {
    delete childEnv[key];
  }

  const { bin, args: cliArgs } = buildInvocation({
    backend,
    task,
    role,
    model,
    effort,
    resumeSessionId,
  });

  const taskId = `dt-${randomUUID().slice(0, 12)}`;
  const entry = launchTask({
    taskId,
    backend,
    role,
    isolation,
    model,
    effort,
    requestedCwd,
    runCwd,
    worktree,
    keepWorktree,
    task,
    bin,
    cliArgs,
    childEnv,
    timeoutSeconds,
  });

  if (mode === "async") {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              taskId,
              status: "running",
              backend,
              role,
              isolation,
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              next: "Call task_status with this taskId to check progress or read the final result, or task_cancel to stop it.",
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return entry.done;
}

async function handleTaskStatus(args) {
  const taskId = typeof args?.taskId === "string" ? args.taskId.trim() : "";
  if (!taskId) {
    // When taskId is omitted, return a summary list of tracked tasks.
    const summary = [...tasks.values()].map((t) => ({
      taskId: t.taskId,
      status: t.status,
      backend: t.backend,
      role: t.role,
      elapsedMs: (t.completedAt ?? Date.now()) - t.startedAt,
      ...(t.sessionId ? { sessionId: t.sessionId } : {}),
      ...(t.logPath ? { logPath: t.logPath } : {}),
    }));
    return {
      content: [{ type: "text", text: JSON.stringify({ tasks: summary }, null, 2) }],
    };
  }

  const entry = tasks.get(taskId);
  if (!entry) {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown taskId: ${taskId}` }],
    };
  }

  if (entry.status === "running") {
    const waitSeconds =
      typeof args?.waitSeconds === "number" && Number.isFinite(args.waitSeconds)
        ? Math.max(0, Math.min(60, args.waitSeconds))
        : 0;
    if (waitSeconds > 0) {
      let waitTimer;
      try {
        await Promise.race([
          entry.done,
          new Promise((r) => {
            waitTimer = setTimeout(r, waitSeconds * 1000);
          }),
        ]);
      } finally {
        clearTimeout(waitTimer);
      }
    }
  }

  if (entry.status === "running") {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              taskId: entry.taskId,
              status: "running",
              backend: entry.backend,
              role: entry.role,
              elapsedMs: Date.now() - entry.startedAt,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return entry.result;
}

async function handleTaskCancel(args) {
  const taskId = typeof args?.taskId === "string" ? args.taskId.trim() : "";
  if (!taskId) {
    return {
      isError: true,
      content: [{ type: "text", text: "Invalid arguments: 'taskId' is required." }],
    };
  }
  const entry = tasks.get(taskId);
  if (!entry) {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown taskId: ${taskId}` }],
    };
  }
  if (entry.status !== "running") {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ taskId, status: entry.status, cancelled: false }, null, 2),
        },
      ],
    };
  }
  entry.cancel();
  await entry.done;
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ taskId, status: entry.status, cancelled: true }, null, 2),
      },
    ],
  };
}

// --- Claude Code local session discovery & reading (~/.claude/projects) ---

function extractClaudeMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      parts.push(`[tool_use: ${block.name}]`);
    } else if (block.type === "tool_result") {
      const inner =
        typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? block.content
                .filter((c) => c?.type === "text" && typeof c.text === "string")
                .map((c) => c.text)
                .join("\n")
            : "";
      if (inner) parts.push(`[tool_result: ${truncateText(inner, 300, "tool_result")}]`);
    }
  }
  return parts.join("\n").trim();
}

function parseClaudeJsonlMessages(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const messages = [];
  let sessionCwd = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!sessionCwd && typeof record.cwd === "string") sessionCwd = record.cwd;
    const role = record.message?.role ?? (record.type === "user" || record.type === "assistant" ? record.type : null);
    if (role !== "user" && role !== "assistant") continue;
    const text = extractClaudeMessageText(record.message?.content ?? record.content);
    if (!text) continue;
    messages.push({
      role,
      timestamp: typeof record.timestamp === "string" ? record.timestamp : undefined,
      text,
    });
  }
  return { cwd: sessionCwd, messages };
}

function findClaudeSessionDirs({ cwd, allProjects }) {
  const root = resolveClaudeProjectsDir();
  if (!fs.existsSync(root)) return [];

  if (allProjects) {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(root, d.name));
  }

  const targetCwd = cwd ? path.resolve(cwd) : process.cwd();
  const candidates = new Set([encodeClaudeProjectDir(targetCwd)]);
  try {
    candidates.add(encodeClaudeProjectDir(fs.realpathSync(targetCwd)));
  } catch {
    // Ignore if targetCwd cannot be realpath'd
  }

  const found = [];
  for (const dirName of candidates) {
    const full = path.join(root, dirName);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
      found.push(full);
    }
  }
  return found;
}

function handleListClaudeSessions(args) {
  const allProjects = args?.allProjects === true;
  const cwd = typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
  const limit =
    typeof args?.limit === "number" && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(50, Math.trunc(args.limit)))
      : 15;

  const dirs = findClaudeSessionDirs({ cwd, allProjects });
  const files = [];
  for (const dir of dirs) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        files.push({
          sessionId: entry.name.slice(0, -".jsonl".length),
          projectDir: path.basename(dir),
          filePath: fullPath,
          updatedAt: stat.mtime.toISOString(),
          mtimeMs: stat.mtimeMs,
          sizeBytes: stat.size,
        });
      } catch {
        // Ignore transient files
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sessions = files.slice(0, limit).map((f) => {
    let preview = "";
    let sessionCwd = null;
    try {
      const parsed = parseClaudeJsonlMessages(f.filePath);
      sessionCwd = parsed.cwd;
      const firstUser = parsed.messages.find((m) => m.role === "user");
      preview = firstUser ? truncateText(firstUser.text.replaceAll(/\s+/g, " "), 140, "preview") : "";
    } catch {
      // Best-effort preview
    }
    return {
      sessionId: f.sessionId,
      cwd: sessionCwd ?? f.projectDir,
      updatedAt: f.updatedAt,
      sizeBytes: f.sizeBytes,
      preview,
    };
  });

  return {
    content: [{ type: "text", text: JSON.stringify({ sessions }, null, 2) }],
  };
}

function handleReadClaudeSession(args) {
  const sessionId = typeof args?.sessionId === "string" ? args.sessionId.trim() : "";
  if (!sessionId || /[/\\]/.test(sessionId) || sessionId.includes("..")) {
    return {
      isError: true,
      content: [{ type: "text", text: "Invalid 'sessionId'." }],
    };
  }
  const cwd = typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
  const maxMessages =
    typeof args?.maxMessages === "number" && Number.isFinite(args.maxMessages)
      ? Math.max(1, Math.min(100, Math.trunc(args.maxMessages)))
      : 20;

  // Search scoped project dir first, then fall back to all projects.
  const searchDirs = [
    ...findClaudeSessionDirs({ cwd, allProjects: false }),
    ...findClaudeSessionDirs({ cwd, allProjects: true }),
  ];
  const seen = new Set();
  let matchedFile = null;
  for (const dir of searchDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      matchedFile = candidate;
      break;
    }
  }

  if (!matchedFile) {
    return {
      isError: true,
      content: [{ type: "text", text: `Claude session '${sessionId}' not found.` }],
    };
  }

  const parsed = parseClaudeJsonlMessages(matchedFile);
  const sliced = parsed.messages.slice(-maxMessages);
  const formatted = sliced.map(
    (m, idx) =>
      `### ${idx + 1}. ${m.role}${m.timestamp ? ` (${m.timestamp})` : ""}\n${truncateText(m.text, 4_000, "message")}`,
  );
  const header = `[claude_session sessionId=${sessionId}${parsed.cwd ? ` cwd=${parsed.cwd}` : ""} showing=${sliced.length}/${parsed.messages.length}]`;
  return {
    content: [
      {
        type: "text",
        text: truncateText(`${header}\n\n${formatted.join("\n\n")}`, MAX_OUTPUT_CHARS, "transcript"),
      },
    ],
  };
}

const TOOL_DEFINITIONS = [
  {
    name: "delegate_task",
    description:
      "Delegate a self-contained task (review, research, or isolated implementation) to another coding-agent CLI (Claude Code, Codex, Antigravity agy, or Cursor/Grok agent). The child receives NO parent conversation history—include exact file paths, goal, and constraints in `task`. Never include secrets in `task`. Defaults to read-only review mode; implementation defaults to an isolated temporary git worktree. Supports `mode: 'async'` for parallel background runs (follow with `task_status` / `task_cancel`) and `resumeSessionId` to continue a previous session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["task"],
      properties: {
        task: {
          type: "string",
          description: "Self-contained prompt/brief for the delegated agent. No parent history is passed.",
        },
        backend: {
          type: "string",
          enum: SUPPORTED_BACKENDS,
          description: `Target CLI backend (default: ${defaultBackend()}).`,
        },
        role: {
          type: "string",
          enum: SUPPORTED_ROLES,
          description:
            "'review' (default) and 'research' enforce read-only mode. 'implementation' allows edits and defaults to isolation='worktree'.",
        },
        mode: {
          type: "string",
          enum: ["sync", "async"],
          description:
            "'sync' (default) waits for completion and returns the response. 'async' returns a taskId immediately for parallel runs.",
        },
        isolation: {
          type: "string",
          enum: ["shared", "worktree"],
          description:
            "'shared' runs in cwd (default for review/research). 'worktree' creates a clean temporary git worktree from HEAD (default for implementation) and returns the diff.",
        },
        model: {
          type: "string",
          description:
            "Optional model name/slug (e.g. 'opus', 'sonnet', 'haiku'). Omit to use configured env defaults or the target CLI's default.",
        },
        effort: {
          type: "string",
          enum: SUPPORTED_EFFORTS,
          description: "Optional reasoning effort level. Omit to use configured env defaults or CLI default.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory (defaults to server cwd).",
        },
        resumeSessionId: {
          type: "string",
          description: "Optional sessionId from a previous run or `list_claude_sessions` to continue an idle session.",
        },
        keepWorktree: {
          type: "boolean",
          description:
            "When isolation='worktree', keep the temp worktree on disk instead of removing it after returning the diff.",
        },
        timeoutSeconds: {
          type: "number",
          minimum: 1,
          maximum: MAX_TIMEOUT_SECONDS,
          description: `Hard timeout in seconds (default: ${DEFAULT_TIMEOUT_SECONDS}, max: ${MAX_TIMEOUT_SECONDS}).`,
        },
      },
    },
  },
  {
    name: "task_status",
    description:
      "Check status or fetch the final result of an async `delegate_task` run by `taskId` (or omit `taskId` to list all tasks started by this server). Optional `waitSeconds` (0-60) waits up to N seconds for completion.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: {
          type: "string",
          description: "Task ID returned by an async delegate_task call. Omit to list all tasks.",
        },
        waitSeconds: {
          type: "number",
          minimum: 0,
          maximum: 60,
          description: "Optional seconds to wait for a running task to finish before returning.",
        },
      },
    },
  },
  {
    name: "task_cancel",
    description: "Stop a running async `delegate_task` run by `taskId`.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["taskId"],
      properties: {
        taskId: { type: "string", description: "Task ID to cancel." },
      },
    },
  },
  {
    name: "list_claude_sessions",
    description:
      "List recent local Claude Code sessions from ~/.claude/projects (including sessions started by you or by Codex). Returns sessionId, cwd, updatedAt, and first-message preview.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        cwd: {
          type: "string",
          description: "Project directory to list sessions for (defaults to server cwd).",
        },
        allProjects: {
          type: "boolean",
          description: "If true, list recent sessions across all projects.",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 50,
          description: "Max sessions to return (default: 15).",
        },
      },
    },
  },
  {
    name: "read_claude_session",
    description:
      "Read recent user/assistant messages from a local Claude Code session transcript by `sessionId` (found via `list_claude_sessions` or a prior `delegate_task` result).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Claude Code session ID." },
        cwd: { type: "string", description: "Optional project directory hint." },
        maxMessages: {
          type: "number",
          minimum: 1,
          maximum: 100,
          description: "Max most-recent messages to return (default: 20).",
        },
      },
    },
  },
];

// --- Stdio JSON-RPC transport (supports both newline-delimited JSON and Content-Length framing) ---

let framing = "ndjson";

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (framing === "content-length") {
    const bytes = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

  const { id, method, params } = msg;
  if (id === undefined) return;

  try {
    if (method === "initialize") {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion:
            typeof params?.protocolVersion === "string"
              ? params.protocolVersion
              : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      });
      return;
    }

    if (method === "ping") {
      sendMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOL_DEFINITIONS },
      });
      return;
    }

    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments ?? {};
      let result;
      if (name === "delegate_task") result = await handleDelegateTask(args);
      else if (name === "task_status") result = await handleTaskStatus(args);
      else if (name === "task_cancel") result = await handleTaskCancel(args);
      else if (name === "list_claude_sessions") result = handleListClaudeSessions(args);
      else if (name === "read_claude_session") result = handleReadClaudeSession(args);
      else {
        sendMessage({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${String(name)}` },
        });
        return;
      }
      sendMessage({ jsonrpc: "2.0", id, result });
      return;
    }

    sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  } catch (err) {
    sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err?.message ?? String(err) },
    });
  }
}

let buffer = Buffer.alloc(0);

function drainBuffer() {
  while (buffer.length > 0) {
    if (buffer[0] === 0x0a || buffer[0] === 0x0d || buffer[0] === 0x20 || buffer[0] === 0x09) {
      let i = 0;
      while (
        i < buffer.length &&
        (buffer[i] === 0x0a || buffer[i] === 0x0d || buffer[i] === 0x20 || buffer[i] === 0x09)
      ) {
        i++;
      }
      buffer = buffer.subarray(i);
      if (buffer.length === 0) return;
    }

    if (buffer.subarray(0, 15).toString("ascii").toLowerCase().startsWith("content-length:")) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const headerText = buffer.subarray(0, headerEnd).toString("ascii");
      const match = /content-length:\s*(\d+)/i.exec(headerText);
      if (!match) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const bodyLen = Number.parseInt(match[1], 10);
      const totalLen = headerEnd + 4 + bodyLen;
      if (buffer.length < totalLen) return;
      framing = "content-length";
      const body = buffer.subarray(headerEnd + 4, totalLen).toString("utf8");
      buffer = buffer.subarray(totalLen);
      try {
        void handleRpcMessage(JSON.parse(body));
      } catch {
        // Ignore malformed frame
      }
      continue;
    }

    const nl = buffer.indexOf(0x0a);
    if (nl === -1) return;
    const line = buffer.subarray(0, nl).toString("utf8").trim();
    buffer = buffer.subarray(nl + 1);
    if (!line) continue;
    framing = "ndjson";
    try {
      void handleRpcMessage(JSON.parse(line));
    } catch {
      // Ignore malformed line
    }
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drainBuffer();
});

process.stdin.on("end", () => {
  if (buffer.length > 0) {
    buffer = Buffer.concat([buffer, Buffer.from("\n")]);
    drainBuffer();
  }
});
