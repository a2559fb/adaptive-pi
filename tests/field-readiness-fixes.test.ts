import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  discoverAndLoadExtensions,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";
import { registerOpportunityHost } from "../src/adapters/opportunity-host.ts";
import { PiExecutor } from "../src/adapters/pi-session.ts";
import { FieldRuntime, type FieldRuntimeContext } from "../src/field/runtime.ts";
import { parseFieldTemplate, validateFieldTemplate } from "../src/field/store.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { ResourceRegistry } from "../src/resources/registry.ts";
import { ComputeRuntime } from "../src/runtime/agent-manager.ts";
import { TaskControlManager } from "../src/runtime/handoff.ts";
import { readUserFeedbackEnabled } from "../src/runtime/paths.ts";
import { classifyInvocation } from "../src/runtime/workspace-guard.ts";
import { OpportunityObserver } from "../src/telemetry/opportunity.ts";
import { NullTraceRecorder } from "../src/telemetry/trace.ts";
import { loadDeclaredProjectChecks, matchDeclaredProjectCheck } from "../src/telemetry/verification.ts";

const REPO = resolve(import.meta.dirname, "..");

it("syncExternalController updates active controller on manual switch and preserves inTransition", () => {
  const control = new TaskControlManager(() => 100);
  control.initializeController("t1", "openai-codex/gpt-6.3-astra");
  const s1 = control.syncExternalController("t1", "ustc/deepseek-flash");
  assert.equal(s1.changed, true);
  assert.equal(s1.previousControllerId, "openai-codex/gpt-6.3-astra");
  assert.equal(s1.state.activeControllerId, "ustc/deepseek-flash");
  assert.equal(s1.state.controlVersion, 2);
  assert.equal(s1.state.pendingReturn, undefined);

  const noop = control.syncExternalController("t1", "ustc/deepseek-flash");
  assert.equal(noop.changed, false);
  assert.equal(noop.state.controlVersion, 2);
});

it("model_select handler syncs controller so tools are not blocked with Stale controller", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ap-model-select-"));
  const prevTrace = process.env.ADAPTIVE_PI_TRACE;
  const prevDb = process.env.ADAPTIVE_PI_MEMORY_DB;
  try {
    process.env.ADAPTIVE_PI_TRACE = join(cwd, "trace.jsonl");
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";
    const loaded = await discoverAndLoadExtensions([join(REPO, "src/extension.ts")], cwd);
    assert.deepEqual(loaded.errors, []);
    const ext = loaded.extensions[0]!;
    const astra = { provider: "openai-codex", id: "gpt-6.3-astra", api: "openai-responses", baseUrl: "http://localhost", input: ["text"], reasoning: true, contextWindow: 128_000, maxTokens: 8_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const flash = { provider: "ustc", id: "deepseek-flash", api: "openai-completions", baseUrl: "http://localhost", input: ["text"], reasoning: true, contextWindow: 128_000, maxTokens: 8_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    let activeModel = astra;
    const ctx = {
      cwd,
      get model() { return activeModel; },
      scopedModels: [],
      modelRegistry: { getAvailable: () => [astra, flash] },
      sessionManager: { getSessionId: () => "sess-manual" },
    } as unknown as ExtensionToolContext;

    // Trigger session initialization with Astra via message_end
    for (const h of ext.handlers.get("message_end") ?? []) {
      await h({ type: "message_end", message: { role: "assistant", provider: "openai-codex", model: "gpt-6.3-astra", stopReason: "error", content: [] } } as any, ctx);
    }
    // User manually switches model to ustc/deepseek-flash
    activeModel = flash;
    for (const h of ext.handlers.get("model_select") ?? []) {
      await h({ type: "model_select", model: flash, previousModel: astra, source: "set" } as any, ctx);
    }
    // Subsequent tool call by flash must NOT be blocked as Stale controller
    for (const h of ext.handlers.get("tool_call") ?? []) {
      const res = await h({ type: "tool_call", toolCallId: "tc1", toolName: "bash", input: { command: "echo ok" } } as any, ctx);
      assert.equal((res as any)?.block, undefined);
    }
  } finally {
    if (prevTrace === undefined) delete process.env.ADAPTIVE_PI_TRACE; else process.env.ADAPTIVE_PI_TRACE = prevTrace;
    if (prevDb === undefined) delete process.env.ADAPTIVE_PI_MEMORY_DB; else process.env.ADAPTIVE_PI_MEMORY_DB = prevDb;
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("spawn_agent bridges extension-registered provider without loading host extensions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ap-bridge-"));
  let requests = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of [
      { choices: [{ index: 0, delta: { role: "assistant", content: "bridged ok" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ]) {
      res.write(`data: ${JSON.stringify({ id: `r-${requests}`, object: "chat.completion.chunk", model: payload.model, created: 1, ...chunk })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address() as { port: number };
  try {
    const agentDir = join(dir, "agent");
    const parentRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    parentRuntime.registerProvider("ustc", {
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: "dynamic-ext-key",
      api: "openai-completions",
      models: [{
        id: "deepseek-flash-test",
        name: "Flash Test",
        reasoning: false,
        input: ["text"],
        contextWindow: 32_000,
        maxTokens: 2_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    });
    const loader = new DefaultResourceLoader({
      cwd: dir,
      agentDir,
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noContextFiles: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    await loader.reload();
    const model = parentRuntime.getModel("ustc", "deepseek-flash-test")!;
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir,
      modelRuntime: parentRuntime,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(dir),
      settingsManager: SettingsManager.inMemory(),
      model,
    });
    const registry = new ModelRegistry(parentRuntime);
    const executor = new PiExecutor({ modelRegistry: registry, models: [model], cwd: dir, agentDir });
    const output = await executor.spawn({
      agentId: "a-bridge",
      resource: {
        id: "ustc/deepseek-flash-test",
        provider: "ustc",
        model: "deepseek-flash-test",
        harness: "pi",
        capabilities: { contextWindow: 32_000, maxOutputTokens: 2_000, modalities: ["text"], toolCalling: true },
        availability: { state: "available" },
        quota: { type: "subscription", confidence: "unknown" },
      },
      objective: "Reply immediately without calling tools.",
      workspace: "readonly",
      tools: ["read"],
      signal: new AbortController().signal,
      claimRequest: () => {},
    });
    assert.equal(output.summary, "bridged ok");
    assert.equal(requests, 1);
    session.dispose();
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("ComputeRuntime honors maxTimeoutMs above defaultTimeoutMs and warns on reasoning-only empty consult", async () => {
  const seenTimeouts: number[] = [];
  const runtime = new ComputeRuntime({
    registry: new ResourceRegistry([{
      id: "Proxy/Kimi-K3.1-Pro",
      provider: "Proxy",
      model: "Kimi-K3.1-Pro",
      harness: "pi",
      capabilities: { contextWindow: 128_000, maxOutputTokens: 32_000, modalities: ["text"], toolCalling: true },
      availability: { state: "available" },
      quota: { type: "subscription", confidence: "unknown" },
    }]),
    executor: {
      async consult() {
        return { summary: "", usage: { inputTokens: 100, outputTokens: 6000, reasoningTokens: 6000, totalTokens: 6100 } };
      },
      async spawn(input) {
        seenTimeouts.push(input.limits?.timeoutMs ?? 0);
        return { sessionId: "s", summary: "ok", usage: {}, artifacts: [], evidence: [], unresolvedIssues: [] };
      },
      validateSpawn() {},
    },
    trace: new NullTraceRecorder(),
    constraints: { maxConcurrency: 2, maxRequests: 16, maxAgents: 4, maxRecursion: 0, defaultTimeoutMs: 50, maxTimeoutMs: 500 },
  });

  // Consult returning empty text with reasoningTokens > 0 surfaces explicit warning.
  const consulted = await runtime.consult({ resourceId: "Proxy/Kimi-K3.1-Pro", prompt: "think hard", timeoutMs: 250 });
  assert.equal(consulted.truncatedInReasoning, true);
  assert.equal(consulted.warning, "empty_text_output_exhausted_in_reasoning");

  // Spawn honors timeoutMs above defaultTimeoutMs up to maxTimeoutMs.
  const agent = runtime.spawn({ resourceId: "Proxy/Kimi-K3.1-Pro", objective: "test timeout", limits: { timeoutMs: 300 } });
  await runtime.wait([agent.agentId]);
  assert.deepEqual(seenTimeouts, [300]);

  // Bare model id gives helpful suggestion while preserving prefix.
  await assert.rejects(
    runtime.consult({ resourceId: "Kimi-K3.1-Pro", prompt: "x" }),
    /Unknown or unauthorized resource: Kimi-K3\.1-Pro \(did you mean 'Proxy\/Kimi-K3\.1-Pro'\?\)/,
  );
});

it("classifyInvocation supports cargo fmt --check and leading cd && verification", () => {
  assert.equal(classifyInvocation("cargo fmt --all -- --check").classification, "verification");
  assert.equal(classifyInvocation("cargo fmt --all -- --check && cargo check --workspace").classification, "verification");
  assert.equal(classifyInvocation("cd crates/app && cargo test").classification, "verification");
  assert.equal(classifyInvocation("cargo fmt --all").classification, "non_verification");
  assert.equal(classifyInvocation("cat smoke.py && npm test").classification, "unknown");
  assert.equal(classifyInvocation("npm test | cat").classification, "unknown");
});

it("matchDeclaredProjectCheck matches unique commandPattern and returns undefined on ambiguity", () => {
  const checks = [
    { id: "fmt", label: "fmt", commandPattern: "cargo\\s+fmt\\b.*--check" },
    { id: "gate", label: "gate", commandPattern: "run_quality_gate\\.sh" },
  ];
  assert.equal(matchDeclaredProjectCheck("./tests/acceptance/run_quality_gate.sh", checks)?.id, "gate");
  assert.equal(matchDeclaredProjectCheck("cargo fmt --all -- --check", checks)?.id, "fmt");
  assert.equal(matchDeclaredProjectCheck("cargo fmt --check && ./tests/acceptance/run_quality_gate.sh", checks), undefined);
  assert.equal(matchDeclaredProjectCheck("echo hello", checks), undefined);
});

it("opportunity-host settles superseded retry dispatches and records child_usage events", () => {
  const observer = new OpportunityObserver({ autoFlush: false });
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    on(name: string, fn: (...args: any[]) => any) {
      const arr = handlers.get(name) ?? [];
      arr.push(fn);
      handlers.set(name, arr);
    },
  } as any;
  const ctx = {
    cwd: REPO,
    model: { provider: "Proxy", id: "Kimi-K3.1-Pro" },
    sessionManager: { getSessionId: () => "s-obs" },
    thinkingLevel: "high",
  } as any;
  const state = {
    sessionId: "s-obs",
    projectId: "proj-test",
    runtime: { getControlState: () => ({ controlVersion: 1, activeControllerId: "Proxy/Kimi-K3.1-Pro", inTransition: false }) },
    rootMeter: {},
  };
  const handle = registerOpportunityHost(pi, {
    observer,
    source: "mock",
    getState: () => state,
    getEffort: () => "high",
  });
  for (const h of handlers.get("before_agent_start") ?? []) h({ messageType: "user", prompt: "hi" }, ctx);
  for (const h of handlers.get("before_provider_headers") ?? []) h({}, ctx);
  // Retry fires before_provider_headers again without message_end:
  for (const h of handlers.get("before_provider_headers") ?? []) h({}, ctx);
  handle.recordChildUsage(ctx, { id: "ustc/deepseek-flash", provider: "ustc" }, { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, "consult");
  for (const h of handlers.get("message_end") ?? []) {
    h({ message: { role: "assistant", stopReason: "stop", usage: { input: 20, output: 10, totalTokens: 30 }, content: [] } }, ctx);
  }
  const events = observer.drain();
  const retrySettle = events.find((e) => e.eventKind === "settle" && e.status === "retry_interrupted");
  assert.ok(retrySettle, "expected superseded retry settle event");
  assert.equal(retrySettle.missingReason, "superseded_by_retry");
  const childDispatch = events.find((e) => e.eventKind === "dispatch" && e.child === true);
  const childSettle = events.find((e) => e.eventKind === "settle" && e.child === true);
  assert.ok(childDispatch && childSettle);
  assert.equal(childSettle.usageSource, "child_usage");
});

it("new MemoryStore does not create spurious .v05.bak", () => {
  const dir = mkdtempSync(join(tmpdir(), "ap-new-db-"));
  const dbPath = join(dir, "memory.sqlite");
  let store: MemoryStore | undefined;
  try {
    store = new MemoryStore(dbPath);
    assert.equal(existsSync(`${dbPath}.v05.bak`), false);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("FieldRuntime.staleCycleHint detects active cycle with dead owner PID and ignores live owner", () => {
  const base = mkdtempSync(join(tmpdir(), "ap-stale-hint-"));
  const project = join(base, "project");
  mkdirSync(project);
  const studiesRoot = join(base, "studies");
  const ctx: FieldRuntimeContext = { studiesRoot, projectBinding: "proj", projectRoot: project };
  const tpl = parseFieldTemplate(readFileSync(join(REPO, "experiments/manifests/adaptive-pi-v1.5-field.yaml"), "utf8"));
  tpl.scope.project_allowlist = ["proj"];
  tpl.analysis.strong_resources = ["Proxy/Kimi-K3.1-Pro"];
  tpl.analysis.cheap_resources = ["ustc/deepseek-flash"];
  assert.equal(validateFieldTemplate(tpl as unknown as Record<string, unknown>).valid, true);
  const tplPath = join(base, "tpl.json");
  writeFileSync(tplPath, JSON.stringify(tpl));
  const rt1 = new FieldRuntime({ now: () => new Date("2026-12-25T00:00:00Z") });
  const rt2 = new FieldRuntime({ now: () => new Date("2026-12-25T00:05:00Z") });
  try {
    assert.equal(rt1.prepare(ctx, tplPath).prepared, true);
    const started = rt1.start(ctx);
    assert.equal(started.started, true);
    const cycleId = started.cycle_id as string;
    const manifest = JSON.parse(readFileSync(join(started.cycle_dir as string, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.analysis, {
      strong_resources: ["Proxy/Kimi-K3.1-Pro"],
      cheap_resources: ["ustc/deepseek-flash"],
    });
    // Live owner PID -> no hint
    assert.equal(rt2.staleCycleHint(ctx), undefined);
    // Dead owner PID -> returns hint
    const db = new DatabaseSync(join(studiesRoot, "control.sqlite"));
    db.prepare("UPDATE cycles SET owner = ? WHERE cycle_id = ?").run("owner:999999:dead", cycleId);
    db.close();
    const hint = rt2.staleCycleHint(ctx);
    assert.ok(hint);
    assert.equal(hint.cycleId, cycleId);
    assert.equal(hint.state, "active");
  } finally {
    rt1.close();
    rt2.close();
    rmSync(base, { recursive: true, force: true });
  }
});

it("readUserFeedbackEnabled respects env overrides and config.json feedback.enabled", () => {
  const home = mkdtempSync(join(tmpdir(), "ap-fb-cfg-"));
  try {
    mkdirSync(join(home, ".config", "adaptive-pi"), { recursive: true });
    writeFileSync(join(home, ".config", "adaptive-pi", "config.json"), JSON.stringify({ mode: "daily", feedback: { enabled: true } }));
    assert.equal(readUserFeedbackEnabled({ HOME: home } as NodeJS.ProcessEnv), true);
    assert.equal(readUserFeedbackEnabled({ HOME: home, ADAPTIVE_PI_FEEDBACK_ENABLED: "0" } as NodeJS.ProcessEnv), false);
    assert.equal(readUserFeedbackEnabled({ HOME: home, NODE_TEST_CONTEXT: "child" } as NodeJS.ProcessEnv), false);
    assert.equal(readUserFeedbackEnabled({ HOME: home, NODE_TEST_CONTEXT: "child", ADAPTIVE_PI_FEEDBACK_ENABLED: "1" } as NodeJS.ProcessEnv), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("loadDeclaredProjectChecks supports external XDG manifests, precedence, symlink/traversal guards, and NODE_TEST_CONTEXT isolation", () => {
  const base = mkdtempSync(join(tmpdir(), "ap-ext-checks-"));
  const repo = join(base, "repo");
  const home = join(base, "home");
  const xdg = join(base, "xdg");
  const configRoot = join(xdg, "adaptive-pi");
  const projectId = "repo-123456789abc";
  const extDir = join(configRoot, "projects", projectId);
  const extChecks = join(extDir, "checks.json");
  const explicitFile = join(base, "explicit-checks.json");
  const secretTarget = join(base, "secret.json");
  try {
    mkdirSync(repo, { recursive: true });
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      extChecks,
      JSON.stringify({
        checks: [{ id: "workspace_gate", label: "External Gate", commandPattern: "cargo\\s+test\\b" }],
      }),
      "utf8",
    );
    writeFileSync(
      explicitFile,
      JSON.stringify({
        checks: [{ id: "explicit_gate", label: "Explicit Gate", commandPattern: "explicit\\.sh" }],
      }),
      "utf8",
    );
    writeFileSync(
      secretTarget,
      JSON.stringify({
        checks: [{ id: "leaked", label: "Leaked" }],
      }),
      "utf8",
    );

    // (a) Loads external checks via { env: { HOME, XDG_CONFIG_HOME }, projectId }, { configRoot, projectId }, and ADAPTIVE_PI_CHECKS_FILE.
    assert.deepEqual(
      loadDeclaredProjectChecks(repo, { env: { HOME: home, XDG_CONFIG_HOME: xdg } as NodeJS.ProcessEnv, projectId }),
      [{ id: "workspace_gate", label: "External Gate", commandPattern: "cargo\\s+test\\b" }],
    );
    assert.deepEqual(
      loadDeclaredProjectChecks(repo, { configRoot, projectId }),
      [{ id: "workspace_gate", label: "External Gate", commandPattern: "cargo\\s+test\\b" }],
    );
    assert.deepEqual(
      loadDeclaredProjectChecks(repo, { env: { ADAPTIVE_PI_CHECKS_FILE: explicitFile } as NodeJS.ProcessEnv }),
      [{ id: "explicit_gate", label: "Explicit Gate", commandPattern: "explicit\\.sh" }],
    );
    assert.deepEqual(
      loadDeclaredProjectChecks(repo, { env: { ADAPTIVE_PI_CHECKS_FILE: "relative-checks.json" } as NodeJS.ProcessEnv }),
      [],
    );

    // (b) External takes precedence over repo-local; repo-local works as fallback when external is absent.
    writeFileSync(
      join(repo, ".adaptive-pi-checks.json"),
      JSON.stringify({
        checks: [{ id: "local_gate", label: "Local Gate", commandPattern: "local\\.sh" }],
      }),
      "utf8",
    );
    assert.deepEqual(
      loadDeclaredProjectChecks(repo, { configRoot, projectId }).map((c) => c.id),
      ["workspace_gate"],
    );
    assert.deepEqual(
      loadDeclaredProjectChecks(repo, { configRoot, projectId: "missing-proj" }).map((c) => c.id),
      ["local_gate"],
    );

    // (c) Symlinked external checks.json and traversal projectId are rejected without leaking external files.
    const symlinkDir = join(configRoot, "projects", "sym-proj");
    mkdirSync(symlinkDir, { recursive: true });
    symlinkSync(secretTarget, join(symlinkDir, "checks.json"));
    assert.deepEqual(
      loadDeclaredProjectChecks(repo, { configRoot, projectId: "sym-proj" }).map((c) => c.id),
      ["local_gate"],
    );
    const escapedChecks = join(configRoot, "escape", "checks.json");
    mkdirSync(join(configRoot, "escape"), { recursive: true });
    writeFileSync(escapedChecks, JSON.stringify({ checks: [{ id: "escaped", label: "Escaped" }] }), "utf8");
    assert.deepEqual(
      loadDeclaredProjectChecks(repo, { configRoot, projectId: "../escape" }).map((c) => c.id),
      ["local_gate"],
    );

    // (d) Under NODE_TEST_CONTEXT with default options, external host config is not read.
    const cleanRepo = join(base, "clean-repo");
    mkdirSync(cleanRepo, { recursive: true });
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevFile = process.env.ADAPTIVE_PI_CHECKS_FILE;
    const prevCtx = process.env.NODE_TEST_CONTEXT;
    try {
      process.env.XDG_CONFIG_HOME = xdg;
      delete process.env.ADAPTIVE_PI_CHECKS_FILE;
      process.env.NODE_TEST_CONTEXT = "child";
      assert.deepEqual(loadDeclaredProjectChecks(cleanRepo, { projectId }), []);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      if (prevFile === undefined) delete process.env.ADAPTIVE_PI_CHECKS_FILE;
      else process.env.ADAPTIVE_PI_CHECKS_FILE = prevFile;
      if (prevCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = prevCtx;
    }

    // (e) registerOpportunityHost with configRoot loads external checks into task_open and matches check events.
    const observer = new OpportunityObserver({ autoFlush: false });
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const pi = {
      on(name: string, fn: (...args: any[]) => any) {
        const arr = handlers.get(name) ?? [];
        arr.push(fn);
        handlers.set(name, arr);
      },
    } as any;
    const ctx = {
      cwd: cleanRepo,
      model: { provider: "Proxy", id: "Kimi-K3.1-Pro" },
      sessionManager: { getSessionId: () => "s-ext-checks" },
      thinkingLevel: "high",
    } as any;
    const state = {
      sessionId: "s-ext-checks",
      projectId,
      runtime: { getControlState: () => ({ controlVersion: 1, activeControllerId: "Proxy/Kimi-K3.1-Pro", inTransition: false }) },
      rootMeter: {},
    };
    registerOpportunityHost(pi, {
      observer,
      source: "mock",
      configRoot,
      getState: () => state,
      getEffort: () => "high",
    });
    for (const h of handlers.get("before_agent_start") ?? []) h({ messageType: "user", prompt: "run tests" }, ctx);
    for (const h of handlers.get("tool_result") ?? []) {
      h({ toolCallId: "tc-ext-1", toolName: "bash", input: { command: "cargo test --workspace" }, isError: false, content: [] }, ctx);
    }
    const events = observer.drain();
    const openEvt = events.find((e) => e.eventKind === "task_open");
    const checkEvt = events.find((e) => e.eventKind === "check");
    assert.ok(openEvt);
    const declaredAliases = openEvt.declaredChecks as string[];
    assert.equal(declaredAliases.length, 1);
    assert.match(declaredAliases[0]!, /^check:[0-9a-f]{16}$/);
    assert.ok(checkEvt);
    assert.equal(checkEvt.criterion, declaredAliases[0]);
    assert.equal(checkEvt.declaredRequired, true);
    assert.equal(existsSync(join(cleanRepo, ".adaptive-pi-checks.json")), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
