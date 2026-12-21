import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

it("v1.4.3.1: one Pi session runs two independent research tasks and preserves first terminal", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "v1431-session-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "T"], { cwd });
  writeFileSync(join(cwd, "app.py"), "def limit():\n    return 3\n", "utf8");
  writeFileSync(join(cwd, "ci_gate.py"), "from app import limit\nassert limit() == 5\n", "utf8");
  writeFileSync(join(cwd, ".adaptive-pi-checks.json"),
    JSON.stringify({ checks: [{ id: "ci", label: "CI", commandPattern: "ci_gate\\.py" }] }), "utf8");
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd });
  const agentDir = join(cwd, "agent");
  const eventPath = join(cwd, "events.jsonl");
  const closePath = `${eventPath}.close.json`;
  const env = {
    ADAPTIVE_PI_MEMORY_MODE: "off", ADAPTIVE_PI_JOURNAL_MODE: "off", ADAPTIVE_PI_PROMPT_MODE: "off",
    ADAPTIVE_PI_TELEMETRY_MODE: "on", ADAPTIVE_PI_TELEMETRY_INDEX: "0", ADAPTIVE_PI_WORKSPACE_GUARD: "0",
    ADAPTIVE_PI_COMPUTE_MODE: "full", ADAPTIVE_PI_ALLOWED_RESOURCES: "openai-codex/gpt-6.3-astra,USTC/deepseek-flash",
    ADAPTIVE_PI_TRACE: join(cwd, "trace.jsonl"), ADAPTIVE_PI_MEMORY_DB: ":memory:",
    ADAPTIVE_PI_V143_OBSERVER_FILE: eventPath, ADAPTIVE_PI_V143_OBSERVER_SOURCE: "mock",
  };
  const original = { ...process.env };
  Object.assign(process.env, env);
  let secondStartedResolve: (() => void) | undefined;
  const secondStarted = new Promise<void>(resolve => { secondStartedResolve = resolve; });
  let heldResponse: { writeHead: (code: number, headers: Record<string, string>) => void;
    write: (chunk: string) => void; end: (chunk?: string) => void } | undefined;
  let requestCount = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requestCount += 1;
    const tool = (name: string, args: Record<string, unknown>, id: string) => ({ role: "assistant",
      tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    if (requestCount === 4) {
      heldResponse = res;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": waiting\n\n");
      secondStartedResolve?.();
      return;
    }
    let delta: Record<string, unknown>;
    if (requestCount === 1) delta = tool("write", { path: "app.py", content: "def limit():\n    return 5\n" }, "s-w");
    else if (requestCount === 2) delta = tool("bash", { command: "python3 -B ci_gate.py" }, "s-c");
    else delta = { role: "assistant", content: "done" };
    const finish = delta.tool_calls ? "tool_calls" : "stop";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ]) res.write(`data: ${JSON.stringify({ id: `r-${requestCount}`, object: "chat.completion.chunk",
      model: payload.model, created: 1, ...chunk })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  for (const [provider, id, name, slug] of [
    ["USTC", "deepseek-flash", "Flash", "deepseek-flash"],
  ] as const) {
    modelRuntime.registerProvider(provider, {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test", api: "openai-completions",
      models: [{ id, name, reasoning: true, thinkingLevelMap: { low: "low" }, input: ["text"],
        contextWindow: 32_000, maxTokens: 2_000, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
    });
    void slug;
  }
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [adaptivePiExtension] });
  await loader.reload();
  const model = modelRuntime.getModel("USTC", "deepseek-flash")!;
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager,
    resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), model, thinkingLevel: "low" });
  await session.bindExtensions({ mode: "print", onError: e => { throw e.error; } });
  let disposed = false;
  try {
    await session.prompt("First task: fix the limit and run the check.");
    assert.equal(readFileSync(join(cwd, "app.py"), "utf8"), "def limit():\n    return 5\n");
    assert.equal(session.getLastAssistantText(), "done");
    const second = session.prompt("Second task: this one will be cancelled.").catch(() => undefined);
    await secondStarted;
    await session.abort();
    await second;
    for (let i = 0; i < 40; i += 1) {
      if (existsSync(eventPath) && readFileSync(eventPath, "utf8").includes("task_terminal")) {
        const lines = readFileSync(eventPath, "utf8").trim().split("\n").filter(Boolean);
        if (lines.filter(line => JSON.parse(line).eventKind === "task_terminal").length >= 2) break;
      }
      await sleep(25);
    }
    const events = existsSync(eventPath)
      ? readFileSync(eventPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    await session.reload();
    session.dispose(); disposed = true;
    // session_shutdown from reload flushes and atomically publishes the close receipt.
    assert.equal(existsSync(closePath), true);
    const closeReceipt = JSON.parse(readFileSync(closePath, "utf8"));
    assert.equal(closeReceipt.closed, true);
    assert.equal(closeReceipt.dropped, 0);
    assert.equal(closeReceipt.attempted, closeReceipt.accepted);
    const captureDir = process.env.V143_CAPTURE_DIR;
    if (captureDir) {
      const dir = join(captureDir, "S");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "events.jsonl"),
        events.map(event => JSON.stringify(event)).join("\n") + "\n", "utf8");
      writeFileSync(join(dir, "receipt.json"), JSON.stringify({
        scenario: "S", source: "mock", request_count: requestCount,
        event_count: events.length, event_bytes: statSync(eventPath).size,
        close_receipt: closeReceipt,
      }, null, 2) + "\n", "utf8");
    }
    const opens = events.filter(e => e.eventKind === "task_open");
    const ends = events.filter(e => e.eventKind === "task_terminal");
    assert.equal(opens.length, 2);
    assert.equal(ends.length, 2);
    assert.equal(new Set(opens.map(e => e.taskId)).size, 2);
    for (const open of opens) {
      assert.equal(ends.filter(e => e.taskId === open.taskId).length, 1);
    }
    const firstEnd = ends.find(e => e.taskId === opens[0].taskId);
    const secondEnd = ends.find(e => e.taskId === opens[1].taskId);
    assert.equal(firstEnd?.status, "pass");
    assert.equal(secondEnd?.status, "cancelled");
    // First task accounting is unaffected by second task.
    const firstDispatches = events.filter(e => e.taskId === opens[0].taskId && e.eventKind === "dispatch");
    const firstSettles = events.filter(e => e.taskId === opens[0].taskId && e.eventKind === "settle");
    assert.equal(firstDispatches.length, 3);
    assert.equal(firstSettles.length, 3);
    assert.equal(readFileSync(join(cwd, "app.py"), "utf8"), "def limit():\n    return 5\n");
    // The event file is flushed by agent_settled and contains no raw prompt.
    assert.doesNotMatch(readFileSync(eventPath, "utf8"), /First task|Second task/);
    void closePath;
  } finally {
    if (!disposed) session.dispose();
    heldResponse?.end?.();
    server.closeAllConnections(); server.close();
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
    rmSync(cwd, { recursive: true, force: true });
  }
});
