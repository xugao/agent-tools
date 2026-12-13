import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "delegate-mcp.mjs");

function startMcpClient(env = {}, cwd = __dirname) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd,
    env: { DELEGATE_LOG_DIR: "off", ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  let buf = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id === undefined) {
        notifications.push(msg);
        continue;
      }
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
        if (err) reject(err);
      });
    });

  const close = () =>
    new Promise((resolve) => {
      child.once("close", () => resolve());
      child.stdin.end();
    });

  return { request, close, notifications };
}

function makeFakeCli(dir, name, jsBody) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${jsBody}\n`, { mode: 0o755 });
  return filePath;
}

test("initialize and tools/list expose all 5 delegation and session tools", async () => {
  const client = startMcpClient({ DELEGATE_BACKEND: "claude" });
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.1" },
    });
    assert.equal(init.result.serverInfo.name, "agent-delegate-mcp");
    assert.equal(init.result.protocolVersion, "2025-06-18");

    const listed = await client.request("tools/list");
    const names = listed.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      "delegate_task",
      "task_status",
      "task_cancel",
      "list_claude_sessions",
      "read_claude_session",
    ]);
  } finally {
    await client.close();
  }
});

test("claude stream-json emits MCP progress, applies role defaults, scrubs secrets, and sets 0o600 log permissions", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-test-"));
  const logDir = path.join(tmpDir, "logs");
  try {
    const fakeClaude = makeFakeCli(
      tmpDir,
      "fake-claude",
      `
      const args = process.argv.slice(2);
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-claude-123" }));
      console.log(JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", name: "Read", input: { file_path: "src/auth.ts" } }]
        }
      }));
      console.log(JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "sess-claude-123",
        result: "ECHO_ARGS:" + JSON.stringify(args) + "|DEPTH:" + process.env.DELEGATE_MCP_DEPTH + "|LEAK:sk-ant-1234567890abcdefghij123456"
      }));
      `,
    );

    const client = startMcpClient({
      DELEGATE_BACKEND: "claude",
      DELEGATE_BIN_CLAUDE: fakeClaude,
      DELEGATE_MODEL: "sonnet",
      DELEGATE_REVIEW_MODEL: "opus",
      DELEGATE_REVIEW_EFFORT: "high",
      DELEGATE_LOG_DIR: logDir,
    });
    try {
      const trickyTask = 'Review "$HOME" `backticks` Bearer supersecrettokenvalue123456\nline 2';
      const res = await client.request("tools/call", {
        name: "delegate_task",
        _meta: { progressToken: "prog-1" },
        arguments: {
          task: trickyTask,
          role: "review",
          cwd: tmpDir,
        },
      });
      assert.equal(res.result.isError, undefined);
      const text = res.result.content[0].text;
      assert.match(text, /backend=claude role=review isolation=shared model=opus effort=high/);
      assert.match(text, /sessionId=sess-claude-123/);
      assert.ok(text.includes(JSON.stringify(trickyTask)));
      assert.ok(text.includes('"--permission-mode","plan"'));
      assert.ok(text.includes('"--output-format","stream-json"'));
      assert.ok(text.includes('"--verbose"'));
      assert.ok(text.includes('"--model","opus"'));
      assert.ok(text.includes('"--effort","high"'));
      assert.ok(text.includes("DEPTH:1"));

      // Verify MCP notifications/progress were emitted.
      const progressMsgs = client.notifications.filter((n) => n.method === "notifications/progress");
      assert.ok(progressMsgs.length >= 2);
      assert.equal(progressMsgs[0].params.progressToken, "prog-1");
      assert.ok(progressMsgs.some((n) => n.params.message.includes("Read: src/auth.ts")));

      // Verify secret-scrubbed 0o600 Markdown run log.
      const logFiles = fs.readdirSync(logDir).filter((f) => f.endsWith(".md"));
      assert.equal(logFiles.length, 1);
      const logFile = path.join(logDir, logFiles[0]);
      const logContent = fs.readFileSync(logFile, "utf8");
      assert.ok(logContent.includes("sess-claude-123"));
      assert.ok(logContent.includes("Read: src/auth.ts"));
      assert.ok(!logContent.includes("supersecrettokenvalue123456"));
      assert.ok(!logContent.includes("sk-ant-1234567890abcdefghij123456"));
      assert.ok(logContent.includes("[REDACTED]"));
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
        assert.equal(fs.statSync(logDir).mode & 0o777, 0o700);
      }

      // Verify research role falls back to global DELEGATE_MODEL=sonnet and explicit overrides win.
      const res2 = await client.request("tools/call", {
        name: "delegate_task",
        arguments: { task: "Research auth", role: "research", cwd: tmpDir },
      });
      assert.ok(res2.result.content[0].text.includes('"--model","sonnet"'));

      const res3 = await client.request("tools/call", {
        name: "delegate_task",
        arguments: { task: "Quick check", role: "review", model: "haiku", effort: "low", cwd: tmpDir },
      });
      assert.ok(res3.result.content[0].text.includes('"--model","haiku"'));
      assert.ok(res3.result.content[0].text.includes('"--effort","low"'));
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("agy stream-json and codex json backends pass native flags and parse output", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-backends-"));
  try {
    const fakeAgy = makeFakeCli(
      tmpDir,
      "fake-agy",
      `
      const args = process.argv.slice(2);
      console.log(JSON.stringify({ event: "init", conversation_id: "conv-agy-1", init: {} }));
      console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "AGY_OK:" + args.join(" ") } }));
      console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-agy-1", status: "SUCCESS", response: "AGY_OK:" + args.join(" ") } }));
      `,
    );
    const fakeCodex = makeFakeCli(
      tmpDir,
      "fake-codex",
      `
      const args = process.argv.slice(2);
      console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-codex-9" }));
      console.log(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm test" } }));
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "CODEX_OK:" + args.join(" ") } }));
      `,
    );

    const client = startMcpClient({
      DELEGATE_BIN_AGY: fakeAgy,
      DELEGATE_BIN_CODEX: fakeCodex,
    });
    try {
      const agyRes = await client.request("tools/call", {
        name: "delegate_task",
        arguments: {
          backend: "agy",
          task: "Check lint",
          role: "research",
          resumeSessionId: "prev-1",
          cwd: tmpDir,
        },
      });
      assert.equal(agyRes.result.isError, undefined);
      assert.match(agyRes.result.content[0].text, /sessionId=conv-agy-1/);
      assert.match(agyRes.result.content[0].text, /--mode plan --output-format stream-json/);
      assert.match(agyRes.result.content[0].text, /--resume prev-1/);

      const codexRes = await client.request("tools/call", {
        name: "delegate_task",
        arguments: {
          backend: "codex",
          task: "Check types",
          role: "review",
          model: "gpt-5.4",
          cwd: tmpDir,
        },
      });
      assert.equal(codexRes.result.isError, undefined);
      assert.match(codexRes.result.content[0].text, /sessionId=thr-codex-9/);
      assert.match(codexRes.result.content[0].text, /exec --sandbox read-only --json -m gpt-5.4/);
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sync mode soft-wait hands back running taskId with live lastActivity without cancelling child", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-softwait-"));
  try {
    const slowClaude = makeFakeCli(
      tmpDir,
      "slow-claude",
      `
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-soft-1" }));
      console.log(JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: "token" } }] }
      }));
      setTimeout(() => {
        console.log(JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "sess-soft-1",
          result: "FINISHED_AFTER_SOFT_WAIT"
        }));
      }, 600);
      `,
    );

    const client = startMcpClient({
      DELEGATE_BACKEND: "claude",
      DELEGATE_BIN_CLAUDE: slowClaude,
      DELEGATE_SYNC_WAIT_SECONDS: "0.2",
    });
    try {
      const first = await client.request("tools/call", {
        name: "delegate_task",
        arguments: { task: "Deep review", mode: "sync", cwd: tmpDir },
      });
      assert.equal(first.result.isError, undefined);
      const running = JSON.parse(first.result.content[0].text);
      assert.equal(running.status, "running");
      assert.equal(running.lastActivity, "Grep: token");
      assert.match(running.next, /task_status/);

      const done = await client.request("tools/call", {
        name: "task_status",
        arguments: { taskId: running.taskId, waitSeconds: 5 },
      });
      assert.equal(done.result.isError, undefined);
      assert.match(done.result.content[0].text, /FINISHED_AFTER_SOFT_WAIT/);
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("process-group cleanup kills grandchild processes on task_cancel", async () => {
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-pgroup-"));
  const pidFile = path.join(tmpDir, "grandchild.pid");
  try {
    const spawnerCli = makeFakeCli(
      tmpDir,
      "spawner-claude",
      `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
      setTimeout(() => {}, 30000);
      `,
    );

    const client = startMcpClient({
      DELEGATE_BACKEND: "claude",
      DELEGATE_BIN_CLAUDE: spawnerCli,
    });
    try {
      const startRes = await client.request("tools/call", {
        name: "delegate_task",
        arguments: { task: "Spawn grandchild", mode: "async", cwd: tmpDir },
      });
      const { taskId } = JSON.parse(startRes.result.content[0].text);

      // Wait briefly for grandchild PID file to appear.
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(fs.existsSync(pidFile), "grandchild pid file should exist");
      const grandPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(Number.isInteger(grandPid) && grandPid > 0);

      const cancelRes = await client.request("tools/call", {
        name: "task_cancel",
        arguments: { taskId },
      });
      const cancelled = JSON.parse(cancelRes.result.content[0].text);
      assert.equal(cancelled.cancelled, true);

      // Confirm grandchild process is no longer alive.
      await new Promise((r) => setTimeout(r, 100));
      let alive = true;
      try {
        process.kill(grandPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, "grandchild process should be terminated with the process group");
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("classifies usage_limit, auth_required, and model_unavailable errors", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-errors-"));
  try {
    const cases = [
      {
        name: "usage",
        stderr: "Error 429: Rate limit exceeded. Try again in 10 minutes.",
        expectedKind: "usage_limit",
      },
      {
        name: "auth",
        stderr: "Authentication required. Please sign in with claude login.",
        expectedKind: "auth_required",
      },
      {
        name: "model",
        stderr: "Error: Model not found: claude-does-not-exist",
        expectedKind: "model_unavailable",
      },
    ];

    for (const c of cases) {
      const cli = makeFakeCli(
        tmpDir,
        `err-${c.name}`,
        `console.error(${JSON.stringify(c.stderr)}); process.exit(1);`,
      );
      const client = startMcpClient({
        DELEGATE_BACKEND: "claude",
        DELEGATE_BIN_CLAUDE: cli,
      });
      try {
        const res = await client.request("tools/call", {
          name: "delegate_task",
          arguments: { task: "Trigger error", cwd: tmpDir },
        });
        assert.equal(res.result.isError, true);
        assert.match(res.result.content[0].text, new RegExp(`kind=${c.expectedKind}`));
      } finally {
        await client.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("implementation role defaults to isolated git worktree, captures diff, leaves main checkout clean", async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-repo-"));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-bin-"));
  try {
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "hello.txt"), "before\n");
    execFileSync("git", ["add", "hello.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });

    const fakeEditor = makeFakeCli(
      binDir,
      "fake-claude-edit",
      `
      const fs = require("node:fs");
      const path = require("node:path");
      fs.writeFileSync(path.join(process.cwd(), "hello.txt"), "after-in-worktree\\n");
      console.log(JSON.stringify({ type: "result", result: "Edited hello.txt in " + process.cwd() }));
      `,
    );

    const client = startMcpClient({
      DELEGATE_BACKEND: "claude",
      DELEGATE_BIN_CLAUDE: fakeEditor,
    });
    try {
      const res = await client.request("tools/call", {
        name: "delegate_task",
        arguments: { task: "Update hello.txt", role: "implementation", cwd: repoDir },
      });
      assert.equal(res.result.isError, undefined);
      const text = res.result.content[0].text;
      assert.match(text, /isolation=worktree/);
      assert.match(text, /\-before/);
      assert.match(text, /\+after-in-worktree/);

      assert.equal(fs.readFileSync(path.join(repoDir, "hello.txt"), "utf8"), "before\n");
      const worktrees = execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.equal(worktrees.match(/^worktree /gm)?.length, 1);
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("list_claude_sessions and read_claude_session inspect local Claude Code JSONL transcripts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-sessions-"));
  const projectsRoot = path.join(tmpDir, "claude-projects");
  const repoDir = path.join(tmpDir, "my-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    const realRepo = fs.realpathSync(repoDir);
    const encoded = realRepo.replaceAll(/[^a-zA-Z0-9-]/g, "-");
    const sessionDir = path.join(projectsRoot, encoded);
    fs.mkdirSync(sessionDir, { recursive: true });

    const jsonl = [
      JSON.stringify({
        type: "user",
        cwd: realRepo,
        timestamp: "2026-12-13T14:00:00Z",
        message: { role: "user", content: "Check the auth middleware for race conditions" },
      }),
      JSON.stringify({
        type: "assistant",
        cwd: realRepo,
        timestamp: "2026-12-13T14:00:05Z",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", name: "Read" },
            { type: "text", text: "Found a missing lock around token refresh." },
          ],
        },
      }),
    ].join("\n");
    fs.writeFileSync(path.join(sessionDir, "session-abc-123.jsonl"), `${jsonl}\n`, "utf8");

    const client = startMcpClient({ DELEGATE_CLAUDE_PROJECTS_DIR: projectsRoot });
    try {
      const listRes = await client.request("tools/call", {
        name: "list_claude_sessions",
        arguments: { cwd: repoDir },
      });
      const { sessions } = JSON.parse(listRes.result.content[0].text);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].sessionId, "session-abc-123");
      assert.match(sessions[0].preview, /auth middleware/);

      const readRes = await client.request("tools/call", {
        name: "read_claude_session",
        arguments: { sessionId: "session-abc-123", cwd: repoDir },
      });
      const transcript = readRes.result.content[0].text;
      assert.match(transcript, /sessionId=session-abc-123/);
      assert.match(transcript, /\[tool_use: Read\]/);
      assert.match(transcript, /missing lock around token refresh/);
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("blocks recursive delegation and disallowed backends, and enforces hard timeouts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-guards-"));
  try {
    const nestedClient = startMcpClient({ DELEGATE_MCP_DEPTH: "1" });
    try {
      const res = await nestedClient.request("tools/call", {
        name: "delegate_task",
        arguments: { task: "Loop forever", cwd: tmpDir },
      });
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /max nesting depth/);
    } finally {
      await nestedClient.close();
    }

    const slowCli = makeFakeCli(tmpDir, "slow-claude", "setTimeout(() => {}, 10_000);");
    const guardedClient = startMcpClient({
      DELEGATE_ALLOWED_BACKENDS: "claude",
      DELEGATE_BIN_CLAUDE: slowCli,
      DELEGATE_SYNC_WAIT_SECONDS: "0",
    });
    try {
      const blocked = await guardedClient.request("tools/call", {
        name: "delegate_task",
        arguments: { backend: "agy", task: "Not allowed", cwd: tmpDir },
      });
      assert.equal(blocked.result.isError, true);
      assert.match(blocked.result.content[0].text, /disabled by DELEGATE_ALLOWED_BACKENDS/);

      const timedOut = await guardedClient.request("tools/call", {
        name: "delegate_task",
        arguments: { backend: "claude", task: "Hang", timeoutSeconds: 1, cwd: tmpDir },
      });
      assert.equal(timedOut.result.isError, true);
      assert.match(timedOut.result.content[0].text, /kind=timed_out/);
    } finally {
      await guardedClient.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("enforces per-backend HIPAA/PII/PHI prompt scanning, path allowlists, and marker files without spawning blocked backends", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-hipaa-"));
  const allowedDir = path.join(tmpDir, "non-phi-repo");
  const restrictedDir = path.join(tmpDir, "phi-repo");
  const restrictedSubdir = path.join(restrictedDir, "src");
  const outsideDir = path.join(tmpDir, "other-repo");
  const spawnMarker = path.join(tmpDir, "spawned.flag");
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(restrictedSubdir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(restrictedDir, ".phi-restricted"), "");

  try {
    const spyClaude = makeFakeCli(
      tmpDir,
      "spy-claude",
      `
      const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(spawnMarker)}, "SPAWNED");
      console.log(JSON.stringify({ type: "result", result: "ARGS:" + JSON.stringify(process.argv.slice(2)) }));
      `,
    );
    const spyCodex = makeFakeCli(
      tmpDir,
      "spy-codex",
      `console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "CODEX_HIPAA_OK" } }));`,
    );

    // 1. Prompt PII/PHI scanner + custom pattern + containsPiiOrPhi flag (never spawns claude, never echoes PII)
    const client = startMcpClient({
      DELEGATE_HIPAA_BACKENDS: "codex",
      DELEGATE_BIN_CLAUDE: spyClaude,
      DELEGATE_BIN_CODEX: spyCodex,
      DELEGATE_PHI_CUSTOM_PATTERNS: "PAT-[0-9]{6}",
    });
    try {
      const blockedPrompts = [
        { task: "Check patient SSN 123-45-6789 in parser", expectReason: "ssn", secret: "123-45-6789" },
        { task: "Email alice@hospital.org failed", expectReason: "email", secret: "alice@hospital.org" },
        { task: "Lookup MRN: 99887766", expectReason: "medical_or_patient_id", secret: "99887766" },
        { task: "Patient DOB: 1985-04-12 mismatch", expectReason: "date_of_birth", secret: "1985-04-12" },
        { task: "Record PAT-482910 crashed", expectReason: "custom_pattern_1", secret: "PAT-482910" },
        { task: "Clean text but flagged", containsPiiOrPhi: true, expectReason: "declared_pii_or_phi", secret: null },
      ];

      for (const p of blockedPrompts) {
        const res = await client.request("tools/call", {
          name: "delegate_task",
          arguments: {
            backend: "claude",
            task: p.task,
            ...(p.containsPiiOrPhi ? { containsPiiOrPhi: true } : {}),
            cwd: allowedDir,
          },
        });
        assert.equal(res.result.isError, true);
        const text = res.result.content[0].text;
        assert.match(text, /kind=compliance_blocked/);
        assert.ok(text.includes(p.expectReason), `expected ${p.expectReason} in ${text}`);
        if (p.secret) assert.ok(!text.includes(p.secret), "must not echo PII/PHI in error");
      }

      // Marker file in ancestor directory blocks non-HIPAA claude even with clean prompt.
      const markerBlocked = await client.request("tools/call", {
        name: "delegate_task",
        arguments: { backend: "claude", task: "Review sorting helper", cwd: restrictedSubdir },
      });
      assert.equal(markerBlocked.result.isError, true);
      assert.match(markerBlocked.result.content[0].text, /marker_file:\.phi-restricted/);

      // Claude must never have been spawned by any blocked call above.
      assert.equal(fs.existsSync(spawnMarker), false);

      // HIPAA-covered backend (codex) is allowed even with PHI / in .phi-restricted dir.
      const codexOk = await client.request("tools/call", {
        name: "delegate_task",
        arguments: { backend: "codex", task: "Inspect MRN: 99887766", cwd: restrictedSubdir },
      });
      assert.equal(codexOk.result.isError, undefined);
      assert.match(codexOk.result.content[0].text, /CODEX_HIPAA_OK/);

      // Clean prompt with placeholder example.com email in allowedDir runs claude with COMPLIANCE BOUNDARY prompt.
      const cleanRes = await client.request("tools/call", {
        name: "delegate_task",
        arguments: {
          backend: "claude",
          task: "Review email validator test using user@example.com",
          cwd: allowedDir,
        },
      });
      assert.equal(cleanRes.result.isError, undefined);
      assert.match(cleanRes.result.content[0].text, /COMPLIANCE BOUNDARY/);
      assert.equal(fs.existsSync(spawnMarker), true);
    } finally {
      await client.close();
    }

    // 2. Strict directory allowlist (DELEGATE_ALLOWED_PATHS_CLAUDE)
    fs.rmSync(spawnMarker, { force: true });
    const allowlistClient = startMcpClient({
      DELEGATE_HIPAA_BACKENDS: "codex",
      DELEGATE_ALLOWED_PATHS_CLAUDE: allowedDir,
      DELEGATE_BIN_CLAUDE: spyClaude,
    });
    try {
      const deniedOutside = await allowlistClient.request("tools/call", {
        name: "delegate_task",
        arguments: { backend: "claude", task: "Review utils.ts", cwd: outsideDir },
      });
      assert.equal(deniedOutside.result.isError, true);
      assert.match(deniedOutside.result.content[0].text, /path_not_in_allowlist/);
      assert.equal(fs.existsSync(spawnMarker), false);
    } finally {
      await allowlistClient.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
