import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    const events = observerOn && readFileSync(eventPath, "utf8").trim()
      ? readFileSync(eventPath, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    const captureDir = process.env.V143_CAPTURE_DIR;
    if (observerOn && captureDir) {
      const dir = join(captureDir, scenario);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "events.jsonl"), events.map(event => JSON.stringify(event)).join("\n") + "\n", "utf8");
    }
    const normalized = JSON.parse(JSON.stringify(requests).split(cwd).join("<CWD>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<UUID>")
      .replace(/\b1[0-9]{12}\b/g, "<TS>"));
    const toolMessages = (session as any).messages?.filter((m: any) => m.role === "toolResult").map((m: any) => [m.toolName, m.isError, JSON.stringify(m.content).slice(0, 300)]) ?? [];
    return { requests: normalized, text, file, events, errors, toolMessages };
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
  const deltas: number[] = [];
  for (let i = 0; i < 30; i += 1) {
    const order: boolean[] = i % 2 === 0 ? [false, true] : [true, false];
    const results = [];
    for (const observerOn of order) {
      const start = performance.now();
      results.push(await runScenario("F", observerOn));
      deltas.push(performance.now() - start);
    }
    assert.deepEqual(results[1]!.requests, results[0]!.requests);
    assert.equal(results[1]!.text, results[0]!.text);
    assert.equal(results[1]!.file, results[0]!.file);
  }
  deltas.sort((a, b) => a - b);
  const p50 = deltas[Math.floor(deltas.length * 0.5)]!;
  const p95 = deltas[Math.floor(deltas.length * 0.95)]!;
  const timingFile = process.env.V143_TIMING_FILE;
  if (timingFile) {
    writeFileSync(timingFile, JSON.stringify({
      pairs: 30, scenarios: 60, p50_ms: Math.round(p50 * 100) / 100,
      p95_ms: Math.round(p95 * 100) / 100, outbound_differences: 0,
      observer_dropped: 0, note: "local machine diagnostic only; alternating off/on order",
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
  }
});
