#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SERVER_NAME = "agent-delegate-mcp";
const SERVER_VERSION = "0.3.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_TIMEOUT_SECONDS = 900;
const DEFAULT_SYNC_WAIT_SECONDS = 45;
const MAX_OUTPUT_CHARS = 48_000;
const MAX_DIFF_CHARS = 24_000;
const MAX_TASKS = 64;
const MAX_ACTIVITY_ENTRIES = 25;

const RECURSION_GUARD_TEXT =
  "You were invoked as a delegated child agent. Do the work yourself and do not invoke delegate_task, codex, claude, agy, or other sub-harnesses.";
const NO_PHI_GUARD_TEXT =
  "COMPLIANCE BOUNDARY: This harness is NOT HIPAA/PHI-approved. Never read or output patient data, PII/PHI fixtures, production dumps, CSV exports, logs, or .env files. Stop immediately if you encounter any.";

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

function defaultSyncWaitSeconds() {
  const raw = process.env.DELEGATE_SYNC_WAIT_SECONDS;
  if (raw === undefined || !raw.trim()) return DEFAULT_SYNC_WAIT_SECONDS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SYNC_WAIT_SECONDS;
  return Math.min(MAX_TIMEOUT_SECONDS, parsed);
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
  return cwd.replaceAll(/[^a-zA-Z0-9-]/g, "-");
}

function truncateText(text, maxChars, label = "output") {
  if (typeof text !== "string") return "";
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[${label} truncated: ${omitted} chars omitted]`;
}

// --- Secret scrubbing for local run logs ---

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /(Authorization:\s*Bearer\s+)[^\s"'`]+/gi,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bxai-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /(\b(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|CLIENT_SECRET|PASSWORD|PRIVATE_KEY)\s*[:=]\s*["']?)[^\s"'`,;]{8,}/gi,
];

function scrubSecrets(text) {
  if (typeof text !== "string" || !text) return "";
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (...matchArgs) => {
      const prefix = typeof matchArgs[1] === "string" ? matchArgs[1] : "";
      return `${prefix}[REDACTED]`;
    });
  }
  return out;
}

// --- Per-backend HIPAA / PII / PHI compliance guardrails ---

const PHI_MARKER_FILES = [".phi-restricted", ".no-non-hipaa"];

function parseCsvSet(raw) {
  if (!raw || !raw.trim()) return null;
  const values = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return values.length > 0 ? new Set(values) : null;
}

function parsePathList(raw) {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => {
      const resolved = path.resolve(p);
      try {
        return fs.realpathSync(resolved);
      } catch {
        return resolved;
      }
    });
}

function isSubpathOrEqual(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isNoPhiBackend(backend) {
  const explicitNoPhi = parseCsvSet(process.env.DELEGATE_NO_PHI_BACKENDS);
  if (explicitNoPhi) return explicitNoPhi.has(backend);
  const hipaaBackends = parseCsvSet(process.env.DELEGATE_HIPAA_BACKENDS);
  if (hipaaBackends) return !hipaaBackends.has(backend);
  return false;
}

function findAncestorMarker(dir, markers) {
  let current = dir;
  while (true) {
    for (const marker of markers) {
      if (fs.existsSync(path.join(current, marker))) {
        return marker;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function checkPathCompliance(backend, cwd) {
  let realCwd = path.resolve(cwd);
  try {
    realCwd = fs.realpathSync(realCwd);
  } catch {
    // Keep resolved path
  }

  const key = backend.toUpperCase();
  const allowedRoots = parsePathList(process.env[`DELEGATE_ALLOWED_PATHS_${key}`]);
  if (allowedRoots.length > 0 && !allowedRoots.some((root) => isSubpathOrEqual(realCwd, root))) {
    return [`path_not_in_allowlist(DELEGATE_ALLOWED_PATHS_${key})`];
  }

  const blockedRoots = [
    ...parsePathList(process.env.DELEGATE_BLOCKED_PATHS),
    ...parsePathList(process.env[`DELEGATE_BLOCKED_PATHS_${key}`]),
  ];
  if (blockedRoots.some((root) => isSubpathOrEqual(realCwd, root))) {
    return ["path_blocked_by_policy"];
  }

  if (isNoPhiBackend(backend)) {
    const marker = findAncestorMarker(realCwd, PHI_MARKER_FILES);
    if (marker) {
      return [`marker_file:${marker}`];
    }
  }
  return [];
}

function isLuhnValid(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "test.com",
  "test.local",
  "localhost",
]);

function scanTextForPiiOrPhi(text) {
  const reasons = new Set();
  if (typeof text !== "string" || !text) return [];

  if (/\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/.test(text)) {
    reasons.add("ssn");
  }

  for (const match of text.matchAll(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g)) {
    const domain = match[1].toLowerCase();
    if (!PLACEHOLDER_EMAIL_DOMAINS.has(domain)) {
      reasons.add("email");
      break;
    }
  }

  if (
    /(?:\+1[-.\s]?)?\([2-9]\d{2}\)[-.\s]?\d{3}[-.\s]?\d{4}\b|\+1[-.\s][2-9]\d{2}[-.\s]\d{3}[-.\s]\d{4}\b/.test(
      text,
    )
  ) {
    reasons.add("phone_number");
  }

  if (
    /\b(?:MRN|medical[ _-]?record(?:[ _-]?(?:number|no|id|#))?|patient[ _-]?id|member[ _-]?id|health[ _-]?plan[ _-]?id)\s*[:=#]\s*[A-Za-z0-9-]{4,}\b/i.test(
      text,
    )
  ) {
    reasons.add("medical_or_patient_id");
  }

  if (/\b(?:DOB|date[ _-]?of[ _-]?birth|birth[ _-]?date)\s*[:=]\s*\d{1,4}[/-]\d{1,2}[/-]\d{1,4}\b/i.test(text)) {
    reasons.add("date_of_birth");
  }

  for (const match of text.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
    const digits = match[0].replaceAll(/[ -]/g, "");
    if (isLuhnValid(digits)) {
      reasons.add("payment_card");
      break;
    }
  }

  const customRaw = process.env.DELEGATE_PHI_CUSTOM_PATTERNS;
  if (customRaw && customRaw.trim()) {
    const parts = customRaw
      .split(";;")
      .map((s) => s.trim())
      .filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      try {
        if (new RegExp(parts[i], "i").test(text)) {
          reasons.add(`custom_pattern_${i + 1}`);
        }
      } catch {
        // Ignore malformed custom regex
      }
    }
  }

  return [...reasons];
}

function enforceCompliance({ backend, cwd, task, containsPiiOrPhi }) {
  const reasons = [...checkPathCompliance(backend, cwd)];
  const noPhi = isNoPhiBackend(backend);

  if (noPhi) {
    if (containsPiiOrPhi === true) {
      reasons.push("declared_pii_or_phi");
    }
    reasons.push(...scanTextForPiiOrPhi(task));
  }

  if (reasons.length === 0) return null;

  const hipaaBackends = parseCsvSet(process.env.DELEGATE_HIPAA_BACKENDS);
  const hint = hipaaBackends
    ? `Backend '${backend}' is not approved for PII/PHI or this directory (HIPAA-approved backends: ${[...hipaaBackends].join(", ")}). Handle this directly in a HIPAA-approved harness or strip all PII/PHI and run only in an approved directory.`
    : `Backend '${backend}' is blocked from receiving PII/PHI or running in this directory. Handle this directly in a HIPAA-approved harness or strip all PII/PHI first.`;

  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `[delegate_error kind=compliance_blocked backend=${backend} reasons=${reasons.join(",")}]\n${hint}`,
      },
    ],
  };
}

// --- Error classification ---

function classifyProviderError({ backend, stdout, stderr, code, timedOut, cancelled, spawnError }) {
  if (spawnError) {
    return {
      kind: "spawn_error",
      hint: `Could not launch '${resolveBinary(backend)}'. Check that the CLI is installed or set DELEGATE_BIN_${backend.toUpperCase()}.`,
    };
  }
  if (cancelled) {
    return { kind: "cancelled", hint: "Task was cancelled by caller." };
  }
  if (timedOut) {
    return {
      kind: "timed_out",
      hint: "Task hit hard timeout. Split the task into a smaller scope or increase timeoutSeconds.",
    };
  }

  const combined = `${stderr}\n${stdout}`;
  if (
    /\b(rate[- ]?limit|usage[- ]?limit|quota exceeded|credit limit|too many requests|429|hit your limit|overloaded)\b/i.test(
      combined,
    )
  ) {
    return {
      kind: "usage_limit",
      hint: `Do not retry immediately: ${backend} hit a rate or usage limit. Inform the user.`,
    };
  }
  if (
    /\b(authentication required|please sign in|not logged in|unauthorized|invalid api key|expired token|401|login required|run .* login)\b/i.test(
      combined,
    )
  ) {
    return {
      kind: "auth_required",
      hint: `${backend} requires authentication. Do not retry—tell the user to sign in (e.g. '${backend} login') or check credentials.`,
    };
  }
  if (
    /\b(model not found|unknown model|invalid model|unsupported model|does not have access to model|model .* not available)\b/i.test(
      combined,
    )
  ) {
    return {
      kind: "model_unavailable",
      hint: `Requested model is unavailable on ${backend}. Report this to the user rather than silently switching models.`,
    };
  }

  return {
    kind: "execution_error",
    hint: `${backend} exited with code ${code ?? "null"}.`,
  };
}

// --- Git worktree helpers ---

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

// --- Secret-scrubbed 0o600 Markdown run logs ---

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
  errorKind,
  durationMs,
  sessionId,
  activityLog,
  responseText,
  stderr,
  changes,
}) {
  const logDir = resolveLogDir();
  if (!logDir) return null;
  try {
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(logDir, 0o700);
    } catch {
      // Best-effort on non-POSIX filesystems
    }
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
    const filename = `${stamp}-${backend}-${role}-${taskId.slice(0, 8)}.md`;
    const filePath = path.join(logDir, filename);
    const lines = [
      `# Delegated ${backend} (${role})`,
      "",
      `- **Task ID:** \`${taskId}\``,
      `- **Status:** ${status}${errorKind ? ` (\`${errorKind}\`)` : ""}`,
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
      scrubSecrets(task),
    ];
    if (Array.isArray(activityLog) && activityLog.length > 0) {
      lines.push("", "## Activity", "", ...activityLog.map((item) => `- ${scrubSecrets(item)}`));
    }
    lines.push("", "## Response", "", scrubSecrets(responseText || "(empty response)"));
    if (changes?.status) {
      lines.push("", "## Worktree status", "", "```", scrubSecrets(changes.status), "```");
    }
    if (changes?.diff) {
      lines.push(
        "",
        "## Worktree diff",
        "",
        "```diff",
        scrubSecrets(truncateText(changes.diff, MAX_DIFF_CHARS, "diff")),
        "```",
      );
    }
    if (stderr?.trim()) {
      lines.push(
        "",
        "## Stderr",
        "",
        "```",
        scrubSecrets(truncateText(stderr.trim(), 8_000, "stderr")),
        "```",
      );
    }
    fs.writeFileSync(filePath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best-effort
    }
    return filePath;
  } catch {
    return null;
  }
}

// --- Backend invocation & incremental stream-json parser ---

function buildInvocation({ backend, task, role, model, effort, resumeSessionId, noPhi }) {
  const readOnly = role === "review" || role === "research";
  const bin = resolveBinary(backend);
  const guardText = noPhi ? `${RECURSION_GUARD_TEXT} ${NO_PHI_GUARD_TEXT}` : RECURSION_GUARD_TEXT;

  if (backend === "claude") {
    const args = [
      "-p",
      task,
      "--permission-mode",
      readOnly ? "plan" : "acceptEdits",
      "--output-format",
      "stream-json",
      "--verbose",
      "--append-system-prompt",
      guardText,
    ];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { bin, args };
  }

  if (backend === "agy") {
    const promptWithGuard = `${guardText}\n\n${task}`;
    const args = [
      "-p",
      promptWithGuard,
      "--mode",
      readOnly ? "plan" : "accept-edits",
      "--output-format",
      "stream-json",
    ];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { bin, args };
  }

  if (backend === "codex") {
    const promptWithGuard = `${guardText}\n\n${task}`;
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
    const promptWithGuard = `${guardText}\n\n${task}`;
    const args = ["-p", promptWithGuard, "--output-format", "json"];
    if (readOnly) args.push("--mode", "ask");
    if (model) args.push("--model", model);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { bin, args };
  }

  throw new Error(`Unsupported backend: ${backend}`);
}

function summarizeToolInput(input) {
  if (!input || typeof input !== "object") return "";
  const candidate =
    input.file_path ??
    input.path ??
    input.Path ??
    input.command ??
    input.CommandLine ??
    input.pattern ??
    input.query;
  if (typeof candidate === "string" && candidate.trim()) {
    return truncateText(candidate.trim().replaceAll(/\s+/g, " "), 80, "arg");
  }
  return "";
}

function createStreamParser(backend, onActivity) {
  let lineBuf = "";
  let sessionId;
  let finalText = "";
  let streamedAssistantText = "";
  let lastAssistantText = "";
  let resultError = false;
  const activityLog = [];
  let lastActivity = null;

  const recordActivity = (label) => {
    const clean = label.trim();
    if (!clean || clean === lastActivity) return;
    lastActivity = clean;
    if (activityLog.length < MAX_ACTIVITY_ENTRIES) {
      activityLog.push(clean);
    } else {
      activityLog.shift();
      activityLog.push(clean);
    }
    onActivity?.(clean);
  };

  const handleEvent = (evt) => {
    if (!evt || typeof evt !== "object") return;

    // Session ID extraction across backends
    const sid =
      evt.session_id ??
      evt.conversation_id ??
      evt.thread_id ??
      evt.sessionId ??
      evt.result?.conversation_id ??
      evt.result?.session_id ??
      evt.step_update?.conversation_id;
    if (typeof sid === "string" && sid) sessionId = sid;

    // Antigravity (`agy --output-format stream-json`)
    if (backend === "agy" && typeof evt.event === "string") {
      if (evt.event === "init") {
        recordActivity("Session initialized");
      } else if (evt.event === "step_update" && evt.step_update) {
        const su = evt.step_update;
        if (typeof su.text_delta === "string") {
          streamedAssistantText += su.text_delta;
        }
        if (typeof su.tool_name === "string" && su.tool_name) {
          recordActivity(`Tool: ${su.tool_name}`);
        } else if (typeof su.step_type === "string" && su.step_type !== "user_input") {
          if (su.step_type === "agent_response") {
            recordActivity("Generating response");
          } else {
            recordActivity(`Step: ${su.step_type}`);
          }
        }
      } else if (evt.event === "result" && evt.result) {
        if (typeof evt.result.response === "string") finalText = evt.result.response;
        if (evt.result.status && evt.result.status !== "SUCCESS") resultError = true;
      }
      return;
    }

    // Codex (`codex exec --json`)
    if (backend === "codex") {
      if (evt.type === "thread.started") {
        recordActivity("Session started");
      } else if (evt.type === "item.started" && evt.item) {
        if (evt.item.type === "command_execution" && typeof evt.item.command === "string") {
          recordActivity(`Run: ${truncateText(evt.item.command, 80, "cmd")}`);
        } else if (typeof evt.item.type === "string") {
          recordActivity(`Running ${evt.item.type}`);
        }
      } else if (evt.type === "item.completed" && evt.item) {
        if (evt.item.type === "agent_message" && typeof evt.item.text === "string") {
          finalText = evt.item.text;
        } else if (evt.item.type === "command_execution" && typeof evt.item.command === "string") {
          recordActivity(`Ran: ${truncateText(evt.item.command, 80, "cmd")}`);
        }
      } else if (typeof evt.result === "string") {
        finalText = evt.result;
      } else if (typeof evt.text === "string") {
        finalText = evt.text;
      }
      return;
    }

    // Claude (`claude --output-format stream-json --verbose`) and generic JSON fallbacks
    if (evt.type === "system" && evt.subtype === "init") {
      recordActivity("Session initialized");
      return;
    }
    if (evt.type === "assistant" && evt.message && Array.isArray(evt.message.content)) {
      const textParts = [];
      for (const block of evt.message.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_use" && typeof block.name === "string") {
          const detail = summarizeToolInput(block.input);
          recordActivity(detail ? `${block.name}: ${detail}` : `Tool: ${block.name}`);
        } else if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        } else if (block.type === "thinking") {
          recordActivity("Thinking");
        }
      }
      if (textParts.length > 0) {
        lastAssistantText = textParts.join("\n");
        recordActivity("Generating response");
      }
      return;
    }
    if (evt.type === "result") {
      if (typeof evt.result === "string") finalText = evt.result;
      if (evt.is_error === true) resultError = true;
      return;
    }
    // Single-object JSON fallback (e.g., cursor or mock scripts emitting { result, session_id })
    if (typeof evt.result === "string") finalText = evt.result;
    else if (typeof evt.response === "string") finalText = evt.response;
    else if (typeof evt.text === "string") finalText = evt.text;
    else if (typeof evt.message === "string") finalText = evt.message;
  };

  const feedLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) return;
    try {
      handleEvent(JSON.parse(trimmed));
    } catch {
      // Ignore non-JSON log lines
    }
  };

  return {
    push(chunk) {
      lineBuf += chunk;
      let nl;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        feedLine(line);
      }
    },
    finish(rawStdout) {
      if (lineBuf.trim()) {
        feedLine(lineBuf);
        lineBuf = "";
      }
      const text =
        finalText ||
        streamedAssistantText ||
        lastAssistantText ||
        (typeof rawStdout === "string" ? rawStdout.trim() : "");
      return { text, sessionId, resultError, lastActivity, activityLog: [...activityLog] };
    },
    getState() {
      return { sessionId, lastActivity, activityLog: [...activityLog] };
    },
  };
}

// --- Process group management & in-memory task manager ---

const tasks = new Map();

function killProcessGroup(child, signal) {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct kill if group already exited
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited
  }
}

function cancelAllRunningTasks() {
  for (const entry of tasks.values()) {
    if (entry.status === "running") {
      entry.cancel();
    }
  }
}

function pruneOldTasks() {
  if (tasks.size <= MAX_TASKS) return;
  for (const [id, entry] of tasks) {
    if (tasks.size <= MAX_TASKS) break;
    if (entry.status !== "running") tasks.delete(id);
  }
}

function emitProgressNotification(progressToken, progress, message) {
  if (progressToken === undefined || progressToken === null) return;
  sendMessage({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken,
      progress,
      ...(message ? { message } : {}),
    },
  });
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
  const activityListeners = new Set();

  const parser = createStreamParser(backend, (activity) => {
    for (const listener of activityListeners) {
      listener(activity);
    }
  });

  const child = spawn(bin, cliArgs, {
    cwd: runCwd,
    env: childEnv,
    shell: false,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });

  // Close stdin immediately so the child CLI never blocks waiting for TTY input.
  child.stdin.end();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (stdout.length < MAX_OUTPUT_CHARS * 4) stdout += chunk;
    parser.push(chunk);
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    if (stderr.length < MAX_OUTPUT_CHARS * 2) stderr += chunk;
  });

  const killChild = () => {
    killProcessGroup(child, "SIGTERM");
    killTimer = setTimeout(() => {
      killProcessGroup(child, "SIGKILL");
    }, 3_000);
    killTimer.unref?.();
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
    getState: () => parser.getState(),
    onActivity: (fn) => {
      activityListeners.add(fn);
      return () => activityListeners.delete(fn);
    },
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
      activityListeners.clear();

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

      const parsed = parser.finish(stdout);
      entry.sessionId = parsed.sessionId;

      const failed = Boolean(spawnError) || cancelled || timedOut || code !== 0 || parsed.resultError;
      if (failed) {
        const classified = classifyProviderError({
          backend,
          stdout: parsed.text || stdout,
          stderr,
          code,
          timedOut,
          cancelled,
          spawnError,
        });
        entry.status = cancelled ? "cancelled" : timedOut ? "timed_out" : "failed";
        entry.logPath = writeRunLog({
          taskId,
          backend,
          role,
          isolation,
          model,
          effort,
          cwd: requestedCwd,
          task,
          status: entry.status,
          errorKind: classified.kind,
          durationMs,
          sessionId: parsed.sessionId,
          activityLog: parsed.activityLog,
          responseText: spawnError ? `Spawn error: ${spawnError}` : parsed.text,
          stderr,
          changes,
        });
        const detailLines = [
          `[delegate_error kind=${classified.kind} backend=${backend} taskId=${taskId} duration=${durationMs}ms]`,
          classified.hint,
          ...(spawnError ? [`Spawn error: ${spawnError}`] : []),
          ...(parsed.text ? ["", "Output:", truncateText(parsed.text, 8_000, "stdout")] : []),
          ...(stderr.trim() ? ["", "Stderr:", truncateText(stderr.trim(), 8_000, "stderr")] : []),
          ...(entry.logPath ? ["", `Run log: ${entry.logPath}`] : []),
        ];
        entry.result = {
          isError: true,
          content: [{ type: "text", text: detailLines.join("\n") }],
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
        activityLog: parsed.activityLog,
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

async function waitForEntryWithProgress(entry, waitSeconds, progressToken) {
  let progressStep = 0;
  const unsub =
    progressToken !== undefined && progressToken !== null
      ? entry.onActivity((activity) => {
          progressStep += 1;
          emitProgressNotification(progressToken, progressStep, `${entry.backend}: ${activity}`);
        })
      : null;

  let heartbeat;
  if (progressToken !== undefined && progressToken !== null) {
    heartbeat = setInterval(() => {
      if (entry.status !== "running") return;
      progressStep += 1;
      const state = entry.getState();
      const elapsedSec = Math.round((Date.now() - entry.startedAt) / 1000);
      emitProgressNotification(
        progressToken,
        progressStep,
        `${entry.backend} running (${elapsedSec}s)${state.lastActivity ? ` — ${state.lastActivity}` : ""}`,
      );
    }, 10_000);
    heartbeat.unref?.();
  }

  let waitTimer;
  try {
    if (waitSeconds > 0) {
      await Promise.race([
        entry.done,
        new Promise((r) => {
          waitTimer = setTimeout(r, waitSeconds * 1000);
        }),
      ]);
    } else {
      await entry.done;
    }
  } finally {
    if (waitTimer) clearTimeout(waitTimer);
    if (heartbeat) clearInterval(heartbeat);
    unsub?.();
  }
}

function runningTaskPayload(entry) {
  const state = entry.getState();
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
            isolation: entry.isolation,
            ...(entry.model ? { model: entry.model } : {}),
            ...(entry.effort ? { effort: entry.effort } : {}),
            elapsedMs: Date.now() - entry.startedAt,
            ...(state.sessionId ? { sessionId: state.sessionId } : {}),
            ...(state.lastActivity ? { lastActivity: state.lastActivity } : {}),
            ...(state.activityLog.length > 0
              ? { recentActivity: state.activityLog.slice(-5) }
              : {}),
            next: `Still running (not cancelled). Call task_status({ taskId: "${entry.taskId}", waitSeconds: ${DEFAULT_SYNC_WAIT_SECONDS} }) to continue waiting, or task_cancel to stop it.`,
          },
          null,
          2,
        ),
      },
    ],
  };
}

async function handleDelegateTask(args, meta) {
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

  const complianceFailure = enforceCompliance({
    backend,
    cwd: requestedCwd,
    task,
    containsPiiOrPhi: args?.containsPiiOrPhi === true,
  });
  if (complianceFailure) {
    return complianceFailure;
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
    noPhi: isNoPhiBackend(backend),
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
    return runningTaskPayload(entry);
  }

  // Soft-wait up to syncWaitSeconds (default 45s) so long runs never trip a client's 60s MCP timeout.
  const syncWait = defaultSyncWaitSeconds();
  const effectiveWait = syncWait === 0 ? 0 : Math.min(syncWait, timeoutSeconds);
  await waitForEntryWithProgress(entry, effectiveWait, meta?.progressToken);

  if (entry.status === "running") {
    return runningTaskPayload(entry);
  }
  return entry.result;
}

async function handleTaskStatus(args, meta) {
  const taskId = typeof args?.taskId === "string" ? args.taskId.trim() : "";
  if (!taskId) {
    const summary = [...tasks.values()].map((t) => {
      const state = t.getState();
      return {
        taskId: t.taskId,
        status: t.status,
        backend: t.backend,
        role: t.role,
        elapsedMs: (t.completedAt ?? Date.now()) - t.startedAt,
        ...(t.sessionId ?? state.sessionId ? { sessionId: t.sessionId ?? state.sessionId } : {}),
        ...(t.status === "running" && state.lastActivity ? { lastActivity: state.lastActivity } : {}),
        ...(t.logPath ? { logPath: t.logPath } : {}),
      };
    });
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
      await waitForEntryWithProgress(entry, waitSeconds, meta?.progressToken);
    }
  }

  if (entry.status === "running") {
    return runningTaskPayload(entry);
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
    const role =
      record.message?.role ??
      (record.type === "user" || record.type === "assistant" ? record.type : null);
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
    // Ignore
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
      "Delegate a self-contained task (review, research, or isolated implementation) to another coding-agent CLI (Claude Code, Codex, Antigravity agy, or Cursor/Grok agent). The child receives NO parent conversation history—include exact file paths, goal, and constraints in `task`. Never include secrets in `task`. Defaults to read-only review mode; implementation defaults to an isolated temporary git worktree. In `sync` mode, waits up to 45s (returning `{ taskId, status: 'running', lastActivity }` without cancelling if still running—follow with `task_status({ taskId, waitSeconds: 45 })`). Supports `mode: 'async'` for parallel runs and `resumeSessionId` to continue an idle session.",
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
            "'sync' (default) waits up to 45s and hands back a running taskId if longer. 'async' returns a taskId immediately for parallel runs.",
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
        containsPiiOrPhi: {
          type: "boolean",
          description:
            "Set true if the task or files involve PII/PHI; non-HIPAA backends will refuse the request.",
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
      "Check status, live activity, or fetch the final result of a running/finished `delegate_task` run by `taskId` (or omit `taskId` to list all tasks). Pass `waitSeconds` (e.g. 45) to wait for completion without hitting client timeouts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: {
          type: "string",
          description: "Task ID returned by delegate_task. Omit to list all tasks.",
        },
        waitSeconds: {
          type: "number",
          minimum: 0,
          maximum: 60,
          description: "Optional seconds to wait for a running task to finish before returning (recommended: 45).",
        },
      },
    },
  },
  {
    name: "task_cancel",
    description: "Stop a running `delegate_task` run (and its entire child process group) by `taskId`.",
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
      const meta = params?._meta;
      let result;
      if (name === "delegate_task") result = await handleDelegateTask(args, meta);
      else if (name === "task_status") result = await handleTaskStatus(args, meta);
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
  cancelAllRunningTasks();
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    cancelAllRunningTasks();
    process.exit(0);
  });
}
