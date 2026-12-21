import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function runSessionScenario(observerOn: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), "v1432-session-"));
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
    ...(observerOn ? {
      ADAPTIVE_PI_V143_OBSERVER_FILE: eventPath, ADAPTIVE_PI_V143_OBSERVER_SOURCE: "mock",
    } : {}),
  };
  const original = { ...process.env };
  Object.assign(process.env, env);
  let secondStartedResolve: (() => void) | undefined;
  const secondStarted = new Promise<void>(resolve => { secondStartedResolve = resolve; });
  let heldResponse: { writeHead: (code: number, headers: Record<string, string>) => void;
    write: (chunk: string) => void; end: (chunk?: string) => void } | undefined;
  let requestCount = 0;
  const requests: Array<{ model: string; messages: unknown; tools?: unknown }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requestCount += 1;
    requests.push({ model: payload.model, messages: structuredClone(payload.messages), tools: payload.tools });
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
  modelRuntime.registerProvider("USTC", {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test", api: "openai-completions",
    models: [{ id: "deepseek-flash", name: "Flash", reasoning: true, thinkingLevelMap: { low: "low" },
      input: ["text"], contextWindow: 32_000, maxTokens: 2_000,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
  });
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
    if (observerOn) {
      for (let i = 0; i < 40; i += 1) {
        if (existsSync(eventPath) && readFileSync(eventPath, "utf8").includes("task_terminal")) {
          const lines = readFileSync(eventPath, "utf8").trim().split("\n").filter(Boolean);
          if (lines.filter(line => JSON.parse(line).eventKind === "task_terminal").length >= 2) break;
        }
        await sleep(25);
      }
    }
    const normalized = JSON.parse(JSON.stringify(requests).split(cwd).join("<CWD>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<UUID>")
      .replace(/\b1[0-9]{12}\b/g, "<TS>"));
    await session.reload();
    session.dispose(); disposed = true;
    const eventText = observerOn && existsSync(eventPath) ? readFileSync(eventPath, "utf8") : "";
    const events = observerOn && eventText
      ? eventText.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    const closeReceipt = observerOn && existsSync(closePath)
      ? JSON.parse(readFileSync(closePath, "utf8")) : null;
    const opens = events.filter(e => e.eventKind === "task_open");
    const ends = events.filter(e => e.eventKind === "task_terminal");
    const firstEnd = ends.find(e => e.taskId === opens[0]?.taskId);
    const secondEnd = ends.find(e => e.taskId === opens[1]?.taskId);
    return {
      normalized, requestCount, events, eventText, closeReceipt,
      text: session.getLastAssistantText() ?? "",
      eventBytes: observerOn && existsSync(eventPath) ? statSync(eventPath).size : 0,
      opens, ends, firstEnd, secondEnd,
      firstDispatches: events.filter(e => e.taskId === opens[0]?.taskId && e.eventKind === "dispatch").length,
      firstSettles: events.filter(e => e.taskId === opens[0]?.taskId && e.eventKind === "settle").length,
      file: readFileSync(join(cwd, "app.py"), "utf8"),
    };
  } finally {
    if (!disposed) session.dispose();
    heldResponse?.end?.();
    server.closeAllConnections(); server.close();
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
    rmSync(cwd, { recursive: true, force: true });
  }
}

it("v1.4.3.2: one Pi session runs two independent tasks, second cancels, observer switch-equivalent", async () => {
  const off = await runSessionScenario(false);
  const on = await runSessionScenario(true);
  assert.deepEqual(on.normalized, off.normalized);
  assert.equal(on.text, off.text);
  assert.equal(on.file, off.file);
  assert.equal(on.events.length > 0, true);
  assert.equal(on.opens.length, 2);
  assert.equal(on.ends.length, 2);
  assert.equal(new Set(on.opens.map(e => e.taskId)).size, 2);
  for (const open of on.opens) {
    assert.equal(on.ends.filter(e => e.taskId === open.taskId).length, 1);
  }
  assert.equal(on.firstEnd?.status, "pass");
  assert.equal(on.secondEnd?.status, "cancelled");
  assert.equal(on.firstDispatches, 3);
  assert.equal(on.firstSettles, 3);
  assert.equal(on.closeReceipt?.closed, true);
  assert.equal(on.closeReceipt?.dropped, 0);
  assert.equal(on.closeReceipt?.attempted, on.closeReceipt?.accepted);
  assert.doesNotMatch(on.eventText, /First task|Second task|def limit/);
  const captureDir = process.env.V143_CAPTURE_DIR;
  if (captureDir) {
    const dir = join(captureDir, "S");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), on.eventText, "utf8");
    writeFileSync(join(dir, "receipt.json"), JSON.stringify({
      scenario: "S", source: "mock", request_count: on.requestCount,
      event_count: on.events.length, event_bytes: on.eventBytes,
      close_receipt: on.closeReceipt,
    }, null, 2) + "\n", "utf8");
    writeFileSync(join(dir, "comparison.json"), JSON.stringify({
      scenario: "S",
      off_request_count: off.requestCount, on_request_count: on.requestCount,
      off_requests_sha256: hash(off.normalized), on_requests_sha256: hash(on.normalized),
      requests_equal: JSON.stringify(off.normalized) === JSON.stringify(on.normalized),
      text_equal: off.text === on.text, file_equal: off.file === on.file,
      off_errors: 0, on_errors: 0,
      off_event_count: off.events.length, on_event_count: on.events.length,
      on_event_bytes: on.eventBytes,
      on_close_closed: on.closeReceipt?.closed ?? null,
      on_close_dropped: on.closeReceipt?.dropped ?? null,
      on_close_errors: on.closeReceipt?.errors ?? null,
      on_close_written: on.closeReceipt?.written ?? null,
      privacy_raw_prompt_absent: !/First task|Second task/.test(JSON.stringify(on.events)),
      privacy_raw_content_absent: !/def limit/.test(JSON.stringify(on.events)),
    }, null, 2) + "\n", "utf8");
  }
});
