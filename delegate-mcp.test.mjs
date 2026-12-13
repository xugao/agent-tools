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

  return { request, close };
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

test("claude review enforces read-only plan mode, applies role defaults, and writes Markdown run log", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-test-"));
  const logDir = path.join(tmpDir, "logs");
  try {
    const fakeClaude = makeFakeCli(
      tmpDir,
      "fake-claude",
      `
      const args = process.argv.slice(2);
      console.log(JSON.stringify({
        session_id: "sess-claude-123",
        result: "ECHO_ARGS:" + JSON.stringify(args) + "|DEPTH:" + process.env.DELEGATE_MCP_DEPTH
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
      const trickyTask = 'Review "$HOME" `backticks` and \'single quotes\'\nline 2';
      const res = await client.request("tools/call", {
        name: "delegate_task",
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
      assert.ok(text.includes('"--model","opus"'));
      assert.ok(text.includes('"--effort","high"'));
      assert.ok(text.includes("DEPTH:1"));

      // Verify Markdown run log was written.
      const logFiles = fs.readdirSync(logDir).filter((f) => f.endsWith(".md"));
      assert.equal(logFiles.length, 1);
      const logContent = fs.readFileSync(path.join(logDir, logFiles[0]), "utf8");
      assert.ok(logContent.includes("sess-claude-123"));
      assert.ok(logContent.includes(trickyTask));

      // Verify research role falls back to global DELEGATE_MODEL=sonnet and explicit model overrides it.
      const res2 = await client.request("tools/call", {
        name: "delegate_task",
        arguments: {
          task: "Research auth",
          role: "research",
          cwd: tmpDir,
        },
      });
      assert.ok(res2.result.content[0].text.includes('"--model","sonnet"'));

      const res3 = await client.request("tools/call", {
        name: "delegate_task",
        arguments: {
          task: "Quick check",
          role: "review",
          model: "haiku",
          effort: "low",
          cwd: tmpDir,
        },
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

test("agy and codex backends pass their native flags and parse JSON/NDJSON output", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-backends-"));
  try {
    const fakeAgy = makeFakeCli(
      tmpDir,
      "fake-agy",
      `
      const args = process.argv.slice(2);
      console.log(JSON.stringify({ conversation_id: "conv-agy-1", response: "AGY_OK:" + args.join(" ") }));
      `,
    );
    const fakeCodex = makeFakeCli(
      tmpDir,
      "fake-codex",
      `
      const args = process.argv.slice(2);
      console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-codex-9" }));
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
      assert.match(agyRes.result.content[0].text, /--mode plan/);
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
      console.log(JSON.stringify({ result: "Edited hello.txt in " + process.cwd() }));
      `,
    );

    const client = startMcpClient({
      DELEGATE_BACKEND: "claude",
      DELEGATE_BIN_CLAUDE: fakeEditor,
    });
    try {
      const res = await client.request("tools/call", {
        name: "delegate_task",
        arguments: {
          task: "Update hello.txt",
          role: "implementation",
          cwd: repoDir,
        },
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

test("async mode supports task_status waiting, listing, and task_cancel", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-mcp-async-"));
  try {
    const delayedClaude = makeFakeCli(
      tmpDir,
      "delayed-claude",
      `
      setTimeout(() => {
        console.log(JSON.stringify({ session_id: "sess-async-1", result: "ASYNC_DONE" }));
      }, 250);
      `,
    );
    const hangingClaude = makeFakeCli(tmpDir, "hanging-claude", "setTimeout(() => {}, 10_000);");

    const client = startMcpClient({
      DELEGATE_BACKEND: "claude",
      DELEGATE_BIN_CLAUDE: delayedClaude,
    });
    try {
      const startRes = await client.request("tools/call", {
        name: "delegate_task",
        arguments: { task: "Run async review", mode: "async", cwd: tmpDir },
      });
      const started = JSON.parse(startRes.result.content[0].text);
      assert.equal(started.status, "running");
      assert.match(started.taskId, /^dt-/);

      const finalRes = await client.request("tools/call", {
        name: "task_status",
        arguments: { taskId: started.taskId, waitSeconds: 5 },
      });
      assert.equal(finalRes.result.isError, undefined);
      assert.match(finalRes.result.content[0].text, /ASYNC_DONE/);
      assert.match(finalRes.result.content[0].text, /sessionId=sess-async-1/);

      const listRes = await client.request("tools/call", {
        name: "task_status",
        arguments: {},
      });
      const listed = JSON.parse(listRes.result.content[0].text);
      assert.equal(listed.tasks.length, 1);
      assert.equal(listed.tasks[0].status, "completed");
    } finally {
      await client.close();
    }

    const cancelClient = startMcpClient({
      DELEGATE_BACKEND: "claude",
      DELEGATE_BIN_CLAUDE: hangingClaude,
    });
    try {
      const startRes = await cancelClient.request("tools/call", {
        name: "delegate_task",
        arguments: { task: "Long job", mode: "async", cwd: tmpDir },
      });
      const { taskId } = JSON.parse(startRes.result.content[0].text);

      const cancelRes = await cancelClient.request("tools/call", {
        name: "task_cancel",
        arguments: { taskId },
      });
      const cancelled = JSON.parse(cancelRes.result.content[0].text);
      assert.equal(cancelled.cancelled, true);
      assert.equal(cancelled.status, "cancelled");
    } finally {
      await cancelClient.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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

test("blocks recursive delegation and disallowed backends, and enforces timeouts", async () => {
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
      assert.match(timedOut.result.content[0].text, /timed out after 1s/);
    } finally {
      await guardedClient.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
