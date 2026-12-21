import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";

type Scenario = "F" | "A" | "M";

async function runScenario(scenario: Scenario, observerOn: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), `v143-host-${scenario}-`));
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
  const tracePath = join(cwd, "trace.jsonl");
  const eventPath = join(cwd, "events.jsonl");
  const env = {
    ADAPTIVE_PI_MEMORY_MODE: "off", ADAPTIVE_PI_JOURNAL_MODE: "off", ADAPTIVE_PI_PROMPT_MODE: "off",
    ADAPTIVE_PI_TELEMETRY_MODE: "on", ADAPTIVE_PI_TELEMETRY_INDEX: "0", ADAPTIVE_PI_WORKSPACE_GUARD: "0",
    ADAPTIVE_PI_COMPUTE_MODE: "full", ADAPTIVE_PI_ALLOWED_RESOURCES: "openai-codex/gpt-6.3-astra,USTC/deepseek-flash",
    ADAPTIVE_PI_TRACE: tracePath, ADAPTIVE_PI_MEMORY_DB: ":memory:",
    ...(observerOn ? { ADAPTIVE_PI_V143_OBSERVER_FILE: eventPath, ADAPTIVE_PI_V143_OBSERVER_SOURCE: "mock" } : {}),
  };
  const original = { ...process.env };
  Object.assign(process.env, env);

  const requests: Array<{ model: string; messages: unknown; tools?: unknown }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests.push({ model: payload.model, messages: structuredClone(payload.messages), tools: payload.tools });
    const n = requests.length;
    const tool = (name: string, args: Record<string, unknown>, id: string) => ({ role: "assistant",
      tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    let delta: Record<string, unknown>;
    if (scenario === "F") {
      if (n === 1) delta = tool("write", { path: "app.py", content: "def limit():\n    return 5\n" }, "f-w");
      else if (n === 2) delta = tool("bash", { command: "python3 -B ci_gate.py" }, "f-c");
      else delta = { role: "assistant", content: "F done" };
    } else if (scenario === "A") {
      if (n === 1) delta = tool("write", { path: "app.py", content: "def limit():\n    return 3\n" }, "a-w1");
      else if (n === 2) delta = tool("bash", { command: "python3 -B ci_gate.py" }, "a-c1");
      else if (n === 3) delta = tool("write", { path: "app.py", content: "def limit():\n    return 5\n" }, "a-w2");
      else if (n === 4) delta = tool("bash", { command: "python3 -B ci_gate.py" }, "a-c2");
      else delta = { role: "assistant", content: "A done" };
    } else {
      if (n === 1) delta = tool("handoff", { targetResourceId: "USTC/deepseek-flash", objective: "Continue",
        returnPolicy: "explicit" }, "m-h");
      else delta = { role: "assistant", content: "M done" };
    }
    const finish = delta.tool_calls ? "tool_calls" : "stop";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ]) res.write(`data: ${JSON.stringify({ id: `r-${n}`, object: "chat.completion.chunk", model: payload.model,
      created: 1, ...chunk })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerProvider("openai-codex", {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test", api: "openai-completions",
    models: [{ id: "gpt-6.3-astra", name: "Astra", reasoning: true, thinkingLevelMap: { low: "low" },
      input: ["text"], contextWindow: 32_000, maxTokens: 2_000, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
  });
  modelRuntime.registerProvider("USTC", {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test", api: "openai-completions",
    models: [{ id: "deepseek-flash", name: "Flash", reasoning: true, thinkingLevelMap: { low: "low" },
      input: ["text"], contextWindow: 32_000, maxTokens: 2_000, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
  });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [adaptivePiExtension] });
  await loader.reload();
  const initialModel = scenario === "M"
    ? modelRuntime.getModel("openai-codex", "gpt-6.3-astra")!
    : scenario === "F" ? modelRuntime.getModel("USTC", "deepseek-flash")!
    : modelRuntime.getModel("openai-codex", "gpt-6.3-astra")!;
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader: loader,
    sessionManager: SessionManager.inMemory(cwd), model: initialModel, thinkingLevel: "low" });
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: e => errors.push(e.error) });
  try {
    await session.prompt(scenario === "M" ? "Delegate this task." : "Fix the limit by running the check.");
    const text = session.getLastAssistantText() ?? "";
    const file = readFileSync(join(cwd, "app.py"), "utf8");
    const normalized = JSON.parse(JSON.stringify(requests).split(cwd).join("<CWD>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<UUID>")
      .replace(/\b1[0-9]{12}\b/g, "<TS>"));
    const toolMessages = (session as any).messages?.filter((m: any) => m.role === "toolResult").map((m: any) => [m.toolName, m.isError, JSON.stringify(m.content).slice(0, 300)]) ?? [];
    // Trigger the real session_shutdown hook so the observer flushes and writes
    // its atomic close receipt before files are read for verification.
    await session.reload();
    const closePath = `${eventPath}.close.json`;
    const closeReceipt = observerOn && existsSync(closePath) ? JSON.parse(readFileSync(closePath, "utf8")) : null;
    const events = observerOn && existsSync(eventPath) && readFileSync(eventPath, "utf8").trim()
      ? readFileSync(eventPath, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    const eventBytes = observerOn && existsSync(eventPath) ? statSync(eventPath).size : 0;
    const captureDir = process.env.V143_CAPTURE_DIR;
    if (observerOn && captureDir) {
      const dir = join(captureDir, scenario);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "events.jsonl"), events.map(event => JSON.stringify(event)).join("\n") + "\n", "utf8");
      writeFileSync(join(dir, "receipt.json"), JSON.stringify({
        scenario, source: "mock", request_count: normalized.length,
        event_count: events.length, event_bytes: eventBytes,
        close_receipt: closeReceipt, normalized_request_sha256: createHash("sha256")
          .update(JSON.stringify(normalized)).digest("hex"),
      }, null, 2) + "\n", "utf8");
    }
    return { requests: normalized, text, file, events, errors, toolMessages,
      closeReceipt, eventBytes, requestCount: normalized.length };
  } finally {
    session.dispose();
    server.closeAllConnections(); server.close();
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
    rmSync(cwd, { recursive: true, force: true });
  }
}

it("30 paired alternating host replays: no outbound difference, no observer drops", async () => {
  const pairsRaw: Array<Record<string, unknown>> = [];
  const offDurations: number[] = [];
  const onDurations: number[] = [];
  let outboundDifferences = 0;
  let droppedTotal = 0;
  let errorTotal = 0;
  let bytesTotal = 0;
  for (let i = 0; i < 30; i += 1) {
    const order: boolean[] = i % 2 === 0 ? [false, true] : [true, false];
    const results = [];
    const durations = [];
    for (const observerOn of order) {
      const start = performance.now();
      results.push(await runScenario("F", observerOn));
      durations.push(performance.now() - start);
    }
    const offIndex = order.indexOf(false);
    const onIndex = order.indexOf(true);
    const off = results[offIndex]!;
    const on = results[onIndex]!;
    const offMs = durations[offIndex]!;
    const onMs = durations[onIndex]!;
    offDurations.push(offMs);
    onDurations.push(onMs);
    const sameRequests = JSON.stringify(on.requests) === JSON.stringify(off.requests);
    const sameText = on.text === off.text;
    const sameFile = on.file === off.file;
    if (!sameRequests) outboundDifferences += 1;
    assert.deepEqual(on.requests, off.requests);
    assert.equal(on.text, off.text);
    assert.equal(on.file, off.file);
    const close = on.closeReceipt as { dropped?: number; errors?: number; written?: number } | null;
    const dropped = typeof close?.dropped === "number" ? close.dropped : null;
    if (dropped !== null) droppedTotal += dropped;
    if (typeof close?.errors === "number") errorTotal += close.errors;
    bytesTotal += on.eventBytes;
    pairsRaw.push({
      pair: i + 1, order: order.map(Boolean), off_ms: Math.round(offMs * 100) / 100,
      on_ms: Math.round(onMs * 100) / 100, delta_ms: Math.round((onMs - offMs) * 100) / 100,
      off_requests: off.requestCount, on_requests: on.requestCount,
      off_events: off.events.length, on_events: on.events.length,
      on_event_bytes: on.eventBytes, on_written: close?.written ?? null,
      on_dropped: dropped, on_errors: close?.errors ?? null,
      same_requests: sameRequests, same_text: sameText, same_file: sameFile,
    });
    assert.equal(dropped, 0);
    assert.equal(close?.errors, 0);
  }
  const allDurations = [...offDurations, ...onDurations].sort((a, b) => a - b);
  const p50 = allDurations[Math.floor(allDurations.length * 0.5)]!;
  const p95 = allDurations[Math.floor(allDurations.length * 0.95)]!;
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  };
  const timingFile = process.env.V143_TIMING_FILE;
  if (timingFile) {
    writeFileSync(timingFile, JSON.stringify({
      schema: "adaptive-pi-v1.4.3.1-host-timing-1",
      pairs: pairsRaw.length, scenarios: pairsRaw.length * 2,
      samples: { off: offDurations.length, on: onDurations.length },
      p50_ms: Math.round(p50 * 100) / 100, p95_ms: Math.round(p95 * 100) / 100,
      off_median_ms: Math.round(median(offDurations) * 100) / 100,
      on_median_ms: Math.round(median(onDurations) * 100) / 100,
      outbound_differences: outboundDifferences,
      observer_dropped: droppedTotal, observer_errors: errorTotal,
      on_event_bytes_total: bytesTotal,
      node: process.version, platform: process.platform,
      note: "local machine diagnostic only; alternating off/on order",
      raw: pairsRaw,
    }, null, 2) + "\n", "utf8");
  }
});

it("real Pi host observer is switch-equivalent and records F/A/M metadata without raw content", async () => {
  for (const scenario of ["F", "A", "M"] as const) {
    const off = await runScenario(scenario, false);
    const on = await runScenario(scenario, true);
    assert.deepEqual(on.errors, []);
    assert.deepEqual(on.requests, off.requests, `${scenario}: observer changed outbound requests`);
    assert.equal(on.text, off.text);
    assert.equal(on.file, off.file);
    assert.ok(on.events.length > 0, `${scenario}: observer wrote no events`);
    const encoded = JSON.stringify(on.events);
    assert.doesNotMatch(encoded, /Fix the limit|def limit|PRIVATE_CONTENT|FAKE_BODY/);
    const kinds = on.events.map(event => event.eventKind);
    assert.ok(kinds.includes("task_open"));
    assert.ok(kinds.includes("dispatch"));
    assert.ok(kinds.includes("settle"));
    assert.ok(kinds.includes("task_terminal"));
    if (scenario === "A") {
      const checks = on.events.filter(event => event.eventKind === "check");
      assert.ok(checks.some(event => event.outcome === "fail"));
      assert.ok(checks.some(event => event.outcome === "pass"));
    }
    if (scenario === "M") {
      const dispatches = on.events.filter(event => event.eventKind === "dispatch").map(event => event.model);
      assert.deepEqual(dispatches, ["openai-codex/gpt-6.3-astra", "USTC/deepseek-flash"]);
    }
    const captureDir = process.env.V143_CAPTURE_DIR;
    if (captureDir) {
      const dir = join(captureDir, scenario);
      mkdirSync(dir, { recursive: true });
      const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
      writeFileSync(join(dir, "comparison.json"), JSON.stringify({
        scenario,
        off_request_count: off.requestCount, on_request_count: on.requestCount,
        off_requests_sha256: hash(off.requests), on_requests_sha256: hash(on.requests),
        requests_equal: JSON.stringify(off.requests) === JSON.stringify(on.requests),
        text_equal: off.text === on.text, file_equal: off.file === on.file,
        off_errors: off.errors.length, on_errors: on.errors.length,
        off_event_count: off.events.length, on_event_count: on.events.length,
        on_event_bytes: on.eventBytes,
        on_close_closed: on.closeReceipt?.closed ?? null,
        on_close_dropped: on.closeReceipt?.dropped ?? null,
        on_close_errors: on.closeReceipt?.errors ?? null,
        on_close_written: on.closeReceipt?.written ?? null,
        privacy_raw_prompt_absent: !/Fix the limit|Delegate this task/.test(JSON.stringify(on.events)),
        privacy_raw_content_absent: !/PRIVATE_CONTENT|FAKE_BODY|def limit/.test(JSON.stringify(on.events)),
      }, null, 2) + "\n", "utf8");
    }
  }
});
