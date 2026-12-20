import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Model } from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions, type ExtensionToolContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { PiExecutor, modelsToResources } from "../src/adapters/pi-session.ts";
import { PermissionError } from "../src/errors.ts";
import adaptivePiExtension, { ARCHIVAL_HINT_PROMPT, DEFAULT_ADDITIVE_PROMPT, summarizeShellCriterionRef } from "../src/extension.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { evaluateWorkspaceGuard, isVerificationCommand } from "../src/runtime/workspace-guard.ts";

const extensionPath = fileURLToPath(new URL("../src/extension.ts", import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.ADAPTIVE_PI_TRACE;
  delete process.env.ADAPTIVE_PI_MEMORY_DB;
  delete process.env.ADAPTIVE_PI_MEMORY_MODE;
  delete process.env.ADAPTIVE_PI_MEMORY_ARCHIVAL;
  delete process.env.ADAPTIVE_PI_RECALL_DELIVERY;
  delete process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE;
  delete process.env.ADAPTIVE_PI_DISCLOSURE_MAX_CHARS;
  delete process.env.ADAPTIVE_PI_SNIPPET_MAX_CHARS;
  delete process.env.ADAPTIVE_PI_RESOURCE_DESCRIPTIONS;
  delete process.env.ADAPTIVE_PI_RESOURCE_METADATA;
  delete process.env.ADAPTIVE_PI_RESOURCE_LIMITS;
  delete process.env.ADAPTIVE_PI_COMPUTE_MODE;
  delete process.env.ADAPTIVE_PI_TELEMETRY_MODE;
  delete process.env.ADAPTIVE_PI_TELEMETRY_INDEX;
  delete process.env.ADAPTIVE_PI_JOURNAL_MODE;
  delete process.env.ADAPTIVE_PI_ALLOWED_RESOURCES;
  delete process.env.ADAPTIVE_PI_PROMPT_MODE;
  delete process.env.ADAPTIVE_PI_PROJECT_ID;
  delete process.env.ADAPTIVE_PI_WORKSPACE_GUARD;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const flashModel = {
  id: "flash",
  name: "Flash",
  provider: "demo",
  api: "openai-completions",
  baseUrl: "http://localhost",
  input: ["text"],
  reasoning: true,
  contextWindow: 32_000,
  maxTokens: 2_000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as unknown as Model<any>;

const proModel = {
  id: "pro",
  name: "Pro",
  provider: "demo",
  api: "openai-completions",
  baseUrl: "http://localhost",
  input: ["text"],
  reasoning: true,
  contextWindow: 128_000,
  maxTokens: 8_000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as unknown as Model<any>;

const textOf = (toolResult: { content: Array<{ type: string; text?: string }> }) =>
  toolResult.content.map((block) => block.text ?? "").join("");

describe("Pi extension", () => {
  it("loads with Pi's extension loader and registers Phase 2 + Phase 3 tools by default", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-ext-"));
    tempDirs.push(cwd);
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
    const names = [...(loaded.extensions[0]?.tools.keys() ?? [])].sort();
    assert.deepEqual(names, [
      "cancel_agent",
      "consult_model",
      "get_resources",
      "handoff",
      "inspect_agent",
      "list_models",
      "memory_aggregate",
      "memory_read",
      "memory_revise",
      "memory_search",
      "memory_write",
      "send_message",
      "set_next_effort",
      "spawn_agent",
      "wait_agents",
    ]);
  });

  it("preserves the ce1d0a1 default tool schemas, capability prompt and outbound sample", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-baseline-"));
    tempDirs.push(cwd);
    process.env.ADAPTIVE_PI_TRACE = join(cwd, "trace.jsonl");
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";
    const { extensions } = await discoverAndLoadExtensions([extensionPath], cwd);
    const ext = extensions[0]!;
    const tools = [...ext.tools.values()].map(({ definition }) => {
      const { name, description, promptSnippet, promptGuidelines, parameters } = definition;
      return { name, description, promptSnippet, promptGuidelines, parameters };
    });
    const snapshot = JSON.stringify({ prompt: DEFAULT_ADDITIVE_PROMPT, tools });
    assert.equal(createHash("sha256").update(snapshot).digest("hex"),
      "52382890c38c4c6d6ddae67c0c9835c26abd074e9ffd08501c0609e4d29af33e");
    const ctx = { cwd, model: flashModel, scopedModels: [], modelRegistry: { getAvailable: () => [flashModel] },
      sessionManager: { getSessionId: () => "baseline" } } as unknown as ExtensionToolContext;
    const start = { type: "before_agent_start", messageType: "user", prompt: "Fix bug", systemPrompt: "BASE" } as const;
    const systemPrompt = `BASE\n\n${DEFAULT_ADDITIVE_PROMPT}`;
    assert.deepEqual(await ext.handlers.get("before_agent_start")![0]!(start, ctx), { systemPrompt });
    const payload = { messages: [{ role: "system", content: systemPrompt }, { role: "user", content: start.prompt }], tools };
    const before = structuredClone(payload);
    for (const handler of ext.handlers.get("before_provider_request") ?? []) {
      assert.equal(await handler({ type: "before_provider_request", payload }, ctx), undefined);
    }
    assert.deepEqual(payload, before);
  });

  it("gates memory tool registration cleanly across M0–M4 ablation modes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-modes-"));
    tempDirs.push(cwd);

    // M0: memory off -> no memory_* tools registered
    process.env.ADAPTIVE_PI_MEMORY_MODE = "off";
    const m0 = await discoverAndLoadExtensions([extensionPath], cwd);
    const m0Tools = [...m0.extensions[0]!.tools.keys()];
    assert.equal(m0Tools.some((t) => t.startsWith("memory_")), false);

    // M1/M2: knowledge / observations -> memory_search/read/write/revise, no memory_aggregate
    process.env.ADAPTIVE_PI_MEMORY_MODE = "knowledge";
    const m1 = await discoverAndLoadExtensions([extensionPath], cwd);
    const m1Tools = [...m1.extensions[0]!.tools.keys()];
    assert.equal(m1Tools.includes("memory_search"), true);
    assert.equal(m1Tools.includes("memory_aggregate"), false);
  });

  it("advertises child workspace limits including isolated worktree before spawn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-ext-"));
    tempDirs.push(cwd);
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    const description = loaded.extensions[0]!.tools.get("spawn_agent")!.definition.description;
    assert.match(description, /readonly.*isolated.*shared.*edit\/write/);
    assert.match(description, /No bash or allowNetwork:true/);

    // Verify compact enum JSON schema (no verbose anyOf/const expansion) to control Turn-1 schema tax.
    const aggSchema = JSON.stringify(loaded.extensions[0]!.tools.get("memory_aggregate")!.definition.parameters);
    assert.equal(aggSchema.includes("anyOf"), false);
    assert.match(aggSchema, /"enum":\[/);
  });

  it("wires resource allowlist, compute tools, memory tools, and telemetry end-to-end", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-ext-"));
    tempDirs.push(cwd);
    const tracePath = join(cwd, "custom-trace.jsonl");
    process.env.ADAPTIVE_PI_TRACE = tracePath;
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";
    process.env.ADAPTIVE_PI_ALLOWED_RESOURCES = "demo/flash";
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    assert.deepEqual(loaded.errors, []);
    const extension = loaded.extensions[0]!;

    let receivedPrompt = "";
    let receivedReasoning: string | undefined;
    const fakeRegistry = {
      getAvailable: () => [flashModel, proModel],
      streamSimple: (_model: unknown, context: { messages: Array<{ content: unknown }> }, options: { reasoning?: string }) => {
        receivedPrompt = String(context.messages[0]?.content ?? "");
        receivedReasoning = options.reasoning;
        return {
          result: async () => ({
            role: "assistant",
            content: [{ type: "text", text: "consult answer" }],
            api: "openai-completions",
            provider: "demo",
            model: "flash",
            usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { total: 0.002 } },
            stopReason: "stop",
            timestamp: Date.now(),
            durationMs: 4,
          }),
        };
      },
    } as unknown as ModelRegistry;
    const ctx = {
      cwd,
      signal: undefined,
      model: flashModel,
      scopedModels: [],
      modelRegistry: fakeRegistry,
      sessionManager: { getSessionId: () => "session-1" },
    } as unknown as ExtensionToolContext;

    // Allowlist filtered out demo/pro automatically.
    const list = extension.tools.get("list_models")!.definition;
    for (const params of [{}, { verbose: false }]) {
      const compact = await list.execute("t1", params, undefined, undefined, ctx);
      assert.deepEqual(JSON.parse(textOf(compact)), [{ id: "demo/flash" }]);
    }
    const verbose = await list.execute("t1-full", { verbose: true }, undefined, undefined, ctx);
    const expectedFlash = modelsToResources([flashModel])[0]!;
    assert.deepEqual(JSON.parse(textOf(verbose)), [{
      id: "demo/flash",
      provider: "demo",
      model: "flash",
      capabilities: expectedFlash.capabilities,
      supportedEfforts: expectedFlash.supportedEfforts,
      toolCapabilities: expectedFlash.toolCapabilities,
      quota: expectedFlash.quota,
      cost: expectedFlash.cost,
    }]);

    const resources = await extension.tools.get("get_resources")!.definition.execute("t2", {}, undefined, undefined, ctx);
    const resourcePayload = JSON.parse(textOf(resources)) as {
      resources: Array<{ id: string }>;
      budget: { maxConcurrency: number; availableConcurrency: number };
      control: { activeControllerId: string; controlVersion: number };
    };
    assert.equal(resourcePayload.resources[0]?.id, "demo/flash");
    assert.equal(resourcePayload.budget.maxConcurrency, 4);
    assert.equal(resourcePayload.control.activeControllerId, "demo/flash");

    const secret = "SECRET_TOOL_PROMPT";
    const consulted = await extension.tools.get("consult_model")!.definition.execute(
      "t3",
      { resourceId: "demo/flash", prompt: secret, effort: "high" },
      undefined,
      undefined,
      ctx,
    );
    const payload = JSON.parse(textOf(consulted)) as { summary: string; usage: { totalTokens: number } };
    assert.equal(payload.summary, "consult answer");
    assert.equal(payload.usage.totalTokens, 5);
    assert.equal(receivedPrompt, secret);
    assert.equal(receivedReasoning, "high");

    // Memory write, search, read, and aggregate work on top of indexed runtime telemetry.
    const written = await extension.tools.get("memory_write")!.definition.execute(
      "m1",
      { kind: "semantic", content: "Parser requires UTF-8 BOM stripping", evidenceRefs: ["file:parser.ts:10"] },
      undefined,
      undefined,
      ctx,
    );
    const rec = JSON.parse(textOf(written)) as { id: string; source: { type: string } };
    assert.equal(rec.source.type, "model");

    const searched = await extension.tools.get("memory_search")!.definition.execute(
      "m2",
      { query: "UTF-8 BOM" },
      undefined,
      undefined,
      ctx,
    );
    const searchPayload = JSON.parse(textOf(searched)) as { totalReturned: number; hits: Array<{ id: string }> };
    assert.equal(searchPayload.totalReturned, 1);
    assert.equal(searchPayload.hits[0]?.id, rec.id);

    const agg = await extension.tools.get("memory_aggregate")!.definition.execute(
      "m3",
      { dataset: "events", groupBy: "resourceId" },
      undefined,
      undefined,
      ctx,
    );
    const aggPayload = JSON.parse(textOf(agg)) as { denominator: number; buckets: Array<{ groupKey: string; completed: number }> };
    assert.equal(aggPayload.denominator, 1);
    assert.equal(aggPayload.buckets[0]?.groupKey, "demo/flash");
    assert.equal(aggPayload.buckets[0]?.completed, 1);

    const trace = readFileSync(tracePath, "utf8");
    assert.match(trace, /"status":"completed"/);
    assert.equal(trace.includes(secret), false);
    const finished = trace
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; status: string; metadata?: { sessionId?: string } })
      .find((event) => event.type === "inference" && event.status === "completed");
    assert.equal(finished?.metadata?.sessionId, "session-1");
  });

  it("keeps workspace and network permission checks in the Pi adapter", async () => {
    const nonGitDir = mkdtempSync(join(tmpdir(), "adaptive-pi-nongit-"));
    tempDirs.push(nonGitDir);
    const executor = new PiExecutor({
      modelRegistry: {} as ModelRegistry,
      models: [flashModel],
      cwd: nonGitDir,
    });
    const signal = new AbortController().signal;
    const base = {
      agentId: "agent-1",
      resource: modelsToResources([flashModel])[0]!,
      objective: "test",
      workspace: "readonly" as const,
      signal,
      claimRequest: () => {},
    };
    // Isolated worktree fails cleanly when cwd is not a git repo.
    await assert.rejects(executor.spawn({ ...base, workspace: "isolated" }), PermissionError);
    assert.throws(() => executor.validateSpawn({ resource: base.resource, workspace: "isolated" }), PermissionError);
    await assert.rejects(executor.spawn({ ...base, tools: ["bash"] }), PermissionError);
    await assert.rejects(executor.spawn({ ...base, allowNetwork: true }), PermissionError);
    await assert.rejects(
      executor.spawn({ ...base, workspace: "shared", allowNetwork: false, tools: ["bash"] }),
      PermissionError,
    );
    await assert.rejects(
      executor.spawn({ ...base, workspace: "shared", tools: ["bash"] }),
      PermissionError,
    );
  });

  it("injects neutral capability prompt by default and supports M4 bounded auto-recall", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-recall-"));
    tempDirs.push(cwd);
    process.env.ADAPTIVE_PI_TRACE = join(cwd, "trace.jsonl");
    process.env.ADAPTIVE_PI_MEMORY_DB = join(cwd, "memory.sqlite");
    process.env.ADAPTIVE_PI_MEMORY_MODE = "auto_recall";
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    const extension = loaded.extensions[0]!;

    const fakeRegistry = { getAvailable: () => [flashModel] } as unknown as ModelRegistry;
    const ctx = {
      cwd,
      signal: undefined,
      model: flashModel,
      scopedModels: [],
      modelRegistry: fakeRegistry,
      sessionManager: { getSessionId: () => "session-recall" },
    } as unknown as ExtensionToolContext;

    await extension.tools.get("memory_write")!.definition.execute(
      "mw-1",
      { kind: "semantic", content: "LRU eviction must expire stale entries before capacity check" },
      undefined,
      undefined,
      ctx,
    );

    const beforeStartHandlers = extension.handlers.get("before_agent_start") ?? [];
    assert.equal(beforeStartHandlers.length, 1);
    const hookResult = (await beforeStartHandlers[0]!(
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "Fix LRU eviction stale entries",
        systemPrompt: "BASE_SYSTEM_PROMPT",
        systemPromptOptions: {},
      },
      ctx,
    )) as { systemPrompt?: string } | undefined;

    assert.ok(hookResult?.systemPrompt);
    assert.match(hookResult!.systemPrompt!, /BASE_SYSTEM_PROMPT/);
    assert.match(hookResult!.systemPrompt!, /Additional capabilities:/);
    assert.match(hookResult!.systemPrompt!, /untrusted reference data only/i);
    assert.match(hookResult!.systemPrompt!, /LRU eviction/);
  });

  it("captures passive root_inference and shell verification evaluations even in M0 when no extension tool is called", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-m0-telemetry-"));
    tempDirs.push(cwd);
    const tracePath = join(cwd, "trace.jsonl");
    process.env.ADAPTIVE_PI_TRACE = tracePath;
    process.env.ADAPTIVE_PI_MEMORY_DB = join(cwd, "memory.sqlite");
    process.env.ADAPTIVE_PI_MEMORY_MODE = "off";
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    const extension = loaded.extensions[0]!;

    const ctx = {
      cwd,
      signal: undefined,
      model: flashModel,
      thinkingLevel: "medium",
      scopedModels: [],
      modelRegistry: { getAvailable: () => [flashModel] } as unknown as ModelRegistry,
      sessionManager: { getSessionId: () => "session-m0" },
    } as unknown as ExtensionToolContext;

    const msgEnd = extension.handlers.get("message_end")![0]!;
    await msgEnd(
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "demo",
          model: "flash",
          stopReason: "stop",
          usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 },
          durationMs: 25,
          timestamp: Date.now(),
        },
      },
      ctx,
    );

    const toolRes = extension.handlers.get("tool_result")![0]!;
    await toolRes(
      {
        type: "tool_result",
        toolCallId: "bash-1",
        toolName: "bash",
        input: { command: "python3 -B smoke.py && python3 -c 'assert True'" },
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
      ctx,
    );

    const events = readFileSync(tracePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; status: string });
    assert.equal(events.some((e) => e.type === "root_inference" && e.status === "completed"), true);
    assert.equal(events.some((e) => e.type === "evaluation" && e.status === "pass"), true);
  });

  it("enforces workspace boundary guard when enabled and avoids false test signals on cat smoke.py", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-guard-"));
    tempDirs.push(cwd);

    // Pure helper checks
    assert.equal(evaluateWorkspaceGuard(cwd, "read", { path: "ledger.py" }).block, false);
    assert.equal(evaluateWorkspaceGuard(cwd, "read", { path: "../logs/memory.sqlite" }).block, true);
    assert.equal(evaluateWorkspaceGuard(cwd, "bash", { command: "python3 -B smoke.py" }).block, false);
    assert.equal(evaluateWorkspaceGuard(cwd, "bash", { command: "ls -la .." }).block, true);
    assert.equal(evaluateWorkspaceGuard(cwd, "bash", { command: "find /home/tzx/Documents -maxdepth 2" }).block, true);
    assert.equal(evaluateWorkspaceGuard(cwd, "bash", { command: "python3 -c 'import sqlite3'" }).block, true);
    assert.equal(evaluateWorkspaceGuard(cwd, "bash", { command: "env | grep MEM" }).block, true);

    // Verification command detector ignores passive reads like `cat smoke.py`.
    assert.equal(isVerificationCommand("cat ledger.py && cat smoke.py"), false);
    assert.equal(isVerificationCommand("python3 -B smoke.py"), true);
    assert.equal(isVerificationCommand("python3 -c 'from ledger import settle_batch; assert True'"), true);

    // Extension hook integration when ADAPTIVE_PI_WORKSPACE_GUARD=1.
    const tracePath = join(cwd, "guard-trace.jsonl");
    process.env.ADAPTIVE_PI_TRACE = tracePath;
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";
    process.env.ADAPTIVE_PI_WORKSPACE_GUARD = "1";
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    const extension = loaded.extensions[0]!;
    const toolCall = extension.handlers.get("tool_call")?.[0];
    assert.ok(toolCall);

    const ctx = {
      cwd,
      signal: undefined,
      model: flashModel,
      scopedModels: [],
      modelRegistry: { getAvailable: () => [flashModel] } as unknown as ModelRegistry,
      sessionManager: { getSessionId: () => "session-guard" },
    } as unknown as ExtensionToolContext;

    const blocked = (await toolCall!(
      { type: "tool_call", toolCallId: "tc-1", toolName: "bash", input: { command: "ls -la ../logs" } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /parent directory/i);

    const allowed = await toolCall!(
      { type: "tool_call", toolCallId: "tc-2", toolName: "bash", input: { command: "python3 -B smoke.py" } },
      ctx,
    );
    assert.equal(allowed, undefined);
  });

  it("supports opt-in ADAPTIVE_PI_MEMORY_ARCHIVAL=hint and normalizes shell criterionRef cleanly", async () => {
    assert.equal(
      summarizeShellCriterionRef("python3 smoke.py && python3 - <<'PY'\nfrom refunds import settle_refunds\nassert True\nPY"),
      "shell:python3 smoke.py && python3 -",
    );
    assert.equal(
      summarizeShellCriterionRef("python3 -c 'from ledger import settle_batch; assert 1 == 1'"),
      "shell:python3 -c <inline>",
    );

    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-archival-"));
    tempDirs.push(cwd);
    const ctx = {
      cwd,
      signal: undefined,
      model: flashModel,
      scopedModels: [],
      modelRegistry: { getAvailable: () => [flashModel] } as unknown as ModelRegistry,
      sessionManager: { getSessionId: () => "session-arch" },
    } as unknown as ExtensionToolContext;

    // Default (archival=off): no archival hint injected.
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";
    process.env.ADAPTIVE_PI_MEMORY_MODE = "full";
    const offExt = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const offRes = (await offExt.handlers.get("before_agent_start")![0]!(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Fix module", messageType: "user" },
      ctx,
    )) as { systemPrompt?: string } | undefined;
    assert.equal(offRes?.systemPrompt?.includes(ARCHIVAL_HINT_PROMPT), false);

    // Opt-in (archival=hint) with memory enabled: appends non-forced archival cue.
    process.env.ADAPTIVE_PI_MEMORY_ARCHIVAL = "hint";
    const hintExt = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const hintRes = (await hintExt.handlers.get("before_agent_start")![0]!(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Fix module", messageType: "user" },
      ctx,
    )) as { systemPrompt?: string } | undefined;
    assert.equal(hintRes?.systemPrompt?.includes(ARCHIVAL_HINT_PROMPT), true);

    // When memory is off, archival=hint stays inactive.
    process.env.ADAPTIVE_PI_MEMORY_MODE = "off";
    const offMemExt = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const offMemRes = (await offMemExt.handlers.get("before_agent_start")![0]!(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Fix module", messageType: "user" },
      ctx,
    )) as { systemPrompt?: string } | undefined;
    assert.equal(offMemRes?.systemPrompt?.includes(ARCHIVAL_HINT_PROMPT), false);
  });

  it("decouples telemetry, compute, memory, and prompt dimensions cleanly for H1–H5 ablation", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-h1-"));
    tempDirs.push(cwd);
    const tracePath = join(cwd, "h1-trace.jsonl");

    // H1: telemetry ONLY (compute=off, memory=off, prompt=off) -> 0 tools registered, no prompt mutation, telemetry still active.
    process.env.ADAPTIVE_PI_TRACE = tracePath;
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";
    process.env.ADAPTIVE_PI_COMPUTE_MODE = "off";
    process.env.ADAPTIVE_PI_MEMORY_MODE = "off";
    process.env.ADAPTIVE_PI_PROMPT_MODE = "off";
    const h1 = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    assert.equal(h1.tools.size, 0);

    const ctx = {
      cwd,
      signal: undefined,
      model: flashModel,
      thinkingLevel: "medium",
      scopedModels: [],
      modelRegistry: { getAvailable: () => [flashModel] } as unknown as ModelRegistry,
      sessionManager: { getSessionId: () => "session-h1" },
    } as unknown as ExtensionToolContext;
    const beforeRes = await h1.handlers.get("before_agent_start")![0]!(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "hello", messageType: "user" },
      ctx,
    );
    assert.equal(beforeRes, undefined);
    await h1.handlers.get("message_end")![0]!(
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "demo",
          model: "flash",
          stopReason: "stop",
          usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60 },
          durationMs: 12,
          timestamp: Date.now(),
        },
      },
      ctx,
    );
    const trace = readFileSync(tracePath, "utf8");
    assert.match(trace, /"type":"root_inference"/);

    // H2: compute=full, memory=off, prompt=off -> 10 compute tools, 0 memory tools, no prompt mutation.
    process.env.ADAPTIVE_PI_COMPUTE_MODE = "full";
    const h2 = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    assert.equal(h2.tools.size, 10);
    assert.equal([...h2.tools.keys()].some((k) => k.startsWith("memory_")), false);

    // Compact exposure keeps all 10 tools with strictly shorter serialized schema.
    const fullSize = JSON.stringify([...h2.tools.values()].map((t) => ({ d: t.definition.description, p: t.definition.parameters }))).length;
    process.env.ADAPTIVE_PI_COMPUTE_MODE = "compact";
    const h2Compact = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    assert.equal(h2Compact.tools.size, 10);
    const compactSize = JSON.stringify([...h2Compact.tools.values()].map((t) => ({ d: t.definition.description, p: t.definition.parameters }))).length;
    assert.ok(compactSize < fullSize, `Expected compact (${compactSize}) < full (${fullSize})`);
  });

  it("captures user prompts into Session Journal AFTER auto-recall so current session never self-recalls", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-journal-ext-"));
    tempDirs.push(cwd);
    const dbPath = join(cwd, "journal-ext.sqlite");
    process.env.ADAPTIVE_PI_MEMORY_DB = dbPath;
    process.env.ADAPTIVE_PI_PROJECT_ID = "proj-jext";
    process.env.ADAPTIVE_PI_MEMORY_MODE = "auto_recall";
    process.env.ADAPTIVE_PI_JOURNAL_MODE = "indexed";

    const ext = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const beforeStart = ext.handlers.get("before_agent_start")![0]!;
    const makeCtx = (sessionId: string) =>
      ({
        cwd,
        signal: undefined,
        model: flashModel,
        scopedModels: [],
        modelRegistry: { getAvailable: () => [flashModel] } as unknown as ModelRegistry,
        sessionManager: { getSessionId: () => sessionId },
      }) as unknown as ExtensionToolContext;

    // Session 1: empty DB -> recall must NOT self-recall S1's prompt, then S1 prompt gets captured.
    const s1Res = (await beforeStart(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Establish Gateway v2 protocol gw.v2 with GW_KEY_BETA", messageType: "user" },
      makeCtx("sess-1"),
    )) as { systemPrompt?: string } | undefined;
    assert.equal(s1Res?.systemPrompt?.includes("GW_KEY_BETA"), false);

    // Session 2: auto-recall surfaces S1's captured user prompt automatically!
    const s2Res = (await beforeStart(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Implement new Gateway module using latest gw.v2 protocol", messageType: "user" },
      makeCtx("sess-2"),
    )) as { systemPrompt?: string; message?: { customType: string; content: string } } | undefined;
    assert.equal(s2Res?.systemPrompt?.includes("GW_KEY_BETA"), true);
    assert.match(s2Res?.systemPrompt ?? "", /source=user, status=reported,.*evidence=journal:/);

    // v0.7 ADAPTIVE_PI_RECALL_DELIVERY=message isolates recalled history out of systemPrompt into a CustomMessage.
    process.env.ADAPTIVE_PI_RECALL_DELIVERY = "message";
    const msgExt = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const msgBeforeStart = msgExt.handlers.get("before_agent_start")![0]!;
    const s3Res = (await msgBeforeStart(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Verify gw.v2 protocol contract", messageType: "user" },
      makeCtx("sess-3"),
    )) as { systemPrompt?: string; message?: { customType: string; content: string } } | undefined;
    assert.equal(s3Res?.systemPrompt?.includes("GW_KEY_BETA"), false);
    assert.equal(s3Res?.message?.customType, "adaptive-pi-memory-recall");
    assert.equal(s3Res?.message?.content.includes("GW_KEY_BETA"), true);
  });

  it("exposes v0.8 ResourceDescription with overrides, envelope limits, observed latency, and minimal ablation mode", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-ext-v08-"));
    tempDirs.push(cwd);
    const dbPath = join(cwd, "memory.sqlite");
    process.env.ADAPTIVE_PI_MEMORY_DB = dbPath;
    process.env.ADAPTIVE_PI_PROJECT_ID = "proj-v08";
    process.env.ADAPTIVE_PI_RESOURCE_METADATA = JSON.stringify({
      "demo/flash": {
        quota: { type: "subscription", status: "abundant", confidence: "estimated" },
        cost: { basis: "relative_tier", estimated: true, inputPer1MUsd: 0.14, outputPer1MUsd: 0.28 },
      },
      "demo/pro": {
        quota: { type: "subscription", status: "scarce", confidence: "estimated" },
        cost: { basis: "relative_tier", estimated: true, inputPer1MUsd: 3.0, outputPer1MUsd: 12.0 },
      },
    });
    process.env.ADAPTIVE_PI_RESOURCE_LIMITS = JSON.stringify({
      "demo/pro": { maxRequests: 4, maxNonCachedTokens: 20_000 },
    });

    const ext = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const ctx = {
      cwd,
      signal: undefined,
      model: proModel,
      scopedModels: [],
      modelRegistry: { getAvailable: () => [flashModel, proModel] } as unknown as ModelRegistry,
      sessionManager: { getSessionId: () => "sess-v08-1" },
    } as unknown as ExtensionToolContext;

    // Simulate a completed root_inference to populate live observed latency & envelope usage.
    const onMessageEnd = ext.handlers.get("message_end")![0]!;
    await onMessageEnd(
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "demo",
          model: "pro",
          stopReason: "stop",
          durationMs: 1450,
          usage: { input: 3000, output: 1000, totalTokens: 4000 },
          timestamp: Date.now(),
        },
      },
      ctx,
    );

    const resFull = JSON.parse(
      textOf(await ext.tools.get("get_resources")!.definition.execute("g1", {}, undefined, undefined, ctx)),
    ) as {
      resources: Array<{
        id: string;
        supportedEfforts?: string[];
        toolCapabilities?: string[];
        quota: { status?: string; remaining?: number; confidence: string };
        cost?: { basis: string; inputPer1MUsd?: number };
        latency?: { p50Ms?: number; p90Ms?: number; sampleSize: number; source?: string };
      }>;
      envelope?: { limits: { resourceLimits?: Record<string, { maxNonCachedTokens?: number }> } };
    };
    const proDesc = resFull.resources.find((r) => r.id === "demo/pro")!;
    const flashDesc = resFull.resources.find((r) => r.id === "demo/flash")!;
    assert.equal(flashDesc.quota.status, "abundant");
    assert.equal(flashDesc.cost?.inputPer1MUsd, 0.14);
    assert.equal(proDesc.quota.remaining, 16_000);
    assert.equal(proDesc.quota.confidence, "exact");
    assert.equal(proDesc.latency?.p50Ms, 1450);
    assert.equal(proDesc.latency?.sampleSize, 1);
    assert.equal(proDesc.latency?.source, "observed");
    assert.equal(proDesc.toolCapabilities?.includes("bash"), false);
    assert.equal(resFull.envelope?.limits.resourceLimits?.["demo/pro"]?.maxNonCachedTokens, 20_000);

    // Minimal mode (R2 ablation) hides cost, latency, quota status/remaining, and envelope snapshot.
    process.env.ADAPTIVE_PI_RESOURCE_DESCRIPTIONS = "minimal";
    const minExt = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const resMin = JSON.parse(
      textOf(await minExt.tools.get("get_resources")!.definition.execute("g2", {}, undefined, undefined, ctx)),
    ) as {
      resources: Array<{ id: string; cost?: unknown; latency?: unknown; quota: { status?: string; confidence: string } }>;
      envelope?: unknown;
    };
    assert.equal(resMin.envelope, undefined);
    assert.equal(resMin.resources[0]?.cost, undefined);
    assert.equal(resMin.resources[0]?.latency, undefined);
    assert.equal(resMin.resources[0]?.quota.confidence, "unknown");
  });

  it("preserves byte-identical D0 requests and delivers D1/D2/D3 at most once without duplicating M4 (v0.9 §3.3)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-ext-v09-"));
    tempDirs.push(cwd);
    const dbPath = join(cwd, "memory.sqlite");
    process.env.ADAPTIVE_PI_MEMORY_DB = dbPath;
    process.env.ADAPTIVE_PI_PROJECT_ID = "proj-v09-disc";
    process.env.ADAPTIVE_PI_MEMORY_MODE = "full";
    process.env.ADAPTIVE_PI_JOURNAL_MODE = "indexed";

    const makeCtx = (sessionId: string) =>
      ({
        cwd,
        signal: undefined,
        model: flashModel,
        scopedModels: [],
        modelRegistry: { getAvailable: () => [flashModel] } as unknown as ModelRegistry,
        sessionManager: { getSessionId: () => sessionId },
      }) as unknown as ExtensionToolContext;

    // Seed one historical session (s1) using D0 (default disclosure=off)
    const extBase = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const s1Start = extBase.handlers.get("before_agent_start")![0]!;
    const s1Out = (await s1Start(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Establish token rule SECRET_CONV_99", messageType: "user" },
      makeCtx("s1_tokens"),
    )) as { systemPrompt?: string; message?: unknown } | undefined;
    assert.equal(s1Out?.message, undefined);

    // Compare D0 (explicit off) vs default (unset) on session s2 -> byte-identical output and zero disclosure message!
    delete process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE;
    const extUnset = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const unsetRes = await extUnset.handlers.get("before_agent_start")![0]!(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Implement batch handler", messageType: "user" },
      makeCtx("s2_unset"),
    );
    process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = "off";
    const extD0 = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const d0Res = await extD0.handlers.get("before_agent_start")![0]!(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Implement batch handler", messageType: "user" },
      makeCtx("s2_d0"),
    );
    assert.deepEqual(d0Res, unsetRes);

    // D2 ("directory"): delivers once on first user turn with journal ref & zero rule leakage, NOT repeated on turn 2!
    process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = "directory";
    process.env.ADAPTIVE_PI_DISCLOSURE_MAX_CHARS = "480";
    // Even if auto_recall mode is also set, disclosure must NOT double-trigger M4 into systemPrompt!
    process.env.ADAPTIVE_PI_MEMORY_MODE = "auto_recall";
    const extD2 = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const d2Start = extD2.handlers.get("before_agent_start")![0]!;
    const d2Turn1 = (await d2Start(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Implement batch handler TURN1_MARKER", messageType: "user" },
      makeCtx("s3_d2"),
    )) as { systemPrompt?: string; message?: { customType: string; content: string } } | undefined;
    assert.equal(d2Turn1?.systemPrompt?.includes("SECRET_CONV_99"), false);
    assert.equal(d2Turn1?.message?.customType, "adaptive-pi-memory-disclosure");
    assert.equal(d2Turn1?.message?.content.includes("journal:"), true);
    assert.equal(d2Turn1?.message?.content.includes("SECRET_CONV_99"), false);
    assert.equal(d2Turn1?.message?.content.includes("TURN1_MARKER"), false);
    assert.equal([...(d2Turn1?.message?.content ?? "")].length <= 480, true);

    // Turn 2 of the SAME session must NOT re-deliver disclosure OR fall through into legacy M4!
    const d2Turn2 = (await d2Start(
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "Follow-up about SECRET_CONV_99", messageType: "user" },
      makeCtx("s3_d2"),
    )) as { systemPrompt?: string; message?: unknown } | undefined;
    assert.equal(d2Turn2?.message, undefined);
    assert.equal(d2Turn2?.systemPrompt?.includes("SECRET_CONV_99"), false);

    // Cross-provider switching via `context` hook: seed a Proxy-only entry, start D2 & D3 on Proxy,
    // then switch model to USTC -> D2 re-filters out Proxy-only entry, D3 fails closed and drops message!
    const directStore = new MemoryStore(dbPath);
    directStore.journal.append(
      {
        id: "j-proxy-secret-ext",
        projectId: "proj-v09-disc",
        sessionId: "s_proxy_only",
        messageRef: "mp-ext",
        sourceActor: "user",
        capturedAt: Date.now() + 10_000,
        rawText: "PROXY_EXCLUSIVE_DIRECTIVE alpha99",
        allowedProviders: ["Proxy"],
        artifactRefs: ["secret_proxy.py"],
      },
      "indexed",
    );
    directStore.close();

    const proxyModel = { ...flashModel, provider: "Proxy", id: "kimi" };
    const ustcModel = { ...flashModel, provider: "USTC", id: "deepseek-flash" };
    const makeModelCtx = (sessionId: string, model: typeof flashModel) =>
      ({
        cwd,
        signal: undefined,
        model,
        scopedModels: [],
        modelRegistry: { getAvailable: () => [model] } as unknown as ModelRegistry,
        sessionManager: { getSessionId: () => sessionId },
      }) as unknown as ExtensionToolContext;

    process.env.ADAPTIVE_PI_MEMORY_MODE = "full";
    process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = "directory";
    const extCrossD2 = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const crossD2Msg = (
      (await extCrossD2.handlers.get("before_agent_start")![0]!(
        { type: "before_agent_start", systemPrompt: "BASE", prompt: "Implement endpoint", messageType: "user" },
        makeModelCtx("s4_cross_d2", proxyModel),
      )) as { message?: { customType: string; content: string; details?: unknown } }
    ).message!;
    assert.equal(crossD2Msg.content.includes("journal:j-proxy-secret-ext"), true);
    const refilteredD2 = (await extCrossD2.handlers.get("context")![0]!(
      { type: "context", messages: [{ role: "custom", ...crossD2Msg }] },
      makeModelCtx("s4_cross_d2", ustcModel),
    )) as { messages?: Array<{ content?: string }> } | undefined;
    assert.equal(refilteredD2?.messages?.length, 1);
    assert.equal(refilteredD2?.messages?.[0]?.content?.includes("journal:j-proxy-secret-ext"), false);
    assert.equal(refilteredD2?.messages?.[0]?.content?.includes("secret_proxy.py"), false);

    // D3 on Proxy -> switching to USTC fails closed and drops the snippet message completely!
    process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = "recall";
    const extCrossD3 = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const crossD3Msg = (
      (await extCrossD3.handlers.get("before_agent_start")![0]!(
        { type: "before_agent_start", systemPrompt: "BASE", prompt: "PROXY_EXCLUSIVE_DIRECTIVE alpha99", messageType: "user" },
        makeModelCtx("s5_cross_d3", proxyModel),
      )) as { message?: { customType: string; content: string; details?: unknown } }
    ).message!;
    assert.equal(crossD3Msg.content.includes("PROXY_EXCLUSIVE_DIRECTIVE"), true);
    const refilteredD3 = (await extCrossD3.handlers.get("context")![0]!(
      { type: "context", messages: [{ role: "custom", ...crossD3Msg }] },
      makeModelCtx("s5_cross_d3", ustcModel),
    )) as { messages?: unknown[] } | undefined;
    assert.deepEqual(refilteredD3?.messages, []);

    // Confirm D0 returns undefined (byte-identical no-op) on non-handoff context calls,
    // and registers zero context handlers when compute is also off!
    process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = "off";
    const extD0Clean = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const d0CtxHandler = extD0Clean.handlers.get("context")?.[0];
    if (d0CtxHandler) {
      const d0CtxRes = await d0CtxHandler(
        { type: "context", messages: [{ role: "user", content: "hello" }] },
        makeModelCtx("s5_d0_noop", ustcModel),
      );
      assert.equal(d0CtxRes, undefined);
    }
    process.env.ADAPTIVE_PI_COMPUTE_MODE = "off";
    const extD0NoCompute = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    assert.equal(extD0NoCompute.handlers.get("context")?.length ?? 0, 0);
    delete process.env.ADAPTIVE_PI_COMPUTE_MODE;
  });

  it("includes explicit controller-transition note in handoff result and supports ADAPTIVE_PI_SNIPPET_MAX_CHARS=320 vs 520", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-ext-r19-"));
    tempDirs.push(cwd);
    const dbPath = join(cwd, "memory.sqlite");
    process.env.ADAPTIVE_PI_MEMORY_DB = dbPath;
    process.env.ADAPTIVE_PI_PROJECT_ID = "proj-r19";
    process.env.ADAPTIVE_PI_MEMORY_MODE = "full";

    const store = new MemoryStore(dbPath);
    const longContent = `compute_obs alpha ${"x".repeat(360)} TRAILING_TAIL_MARKER`;
    store.write(
      {
        kind: "semantic",
        content: longContent,
        scope: { projectId: "proj-r19", sessionId: "s-prev" },
      },
      { actorType: "user", actorId: "u", projectId: "proj-r19" },
    );
    store.close();

    const targetModel = { ...flashModel, provider: "demo", id: "worker" };
    let switchedTo: unknown;
    const makeCtx = (sid: string) =>
      ({
        cwd,
        signal: undefined,
        model: flashModel,
        scopedModels: [],
        modelRegistry: { getAvailable: () => [flashModel, targetModel] } as unknown as ModelRegistry,
        sessionManager: { getSessionId: () => sid },
      }) as unknown as ExtensionToolContext;

    // 320-char cap clips TRAILING_TAIL_MARKER; default 520 preserves it
    process.env.ADAPTIVE_PI_SNIPPET_MAX_CHARS = "320";
    const ext320 = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const res320 = JSON.parse(
      textOf(await ext320.tools.get("memory_search")!.definition.execute("s320", { query: "compute_obs" }, undefined, undefined, makeCtx("s-320"))),
    ) as { hits: Array<{ snippet: string }> };
    assert.equal(res320.hits[0]!.snippet.length <= 320, true);
    assert.equal(res320.hits[0]!.snippet.includes("TRAILING_TAIL_MARKER"), false);

    delete process.env.ADAPTIVE_PI_SNIPPET_MAX_CHARS;
    const ext520 = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const res520 = JSON.parse(
      textOf(await ext520.tools.get("memory_search")!.definition.execute("s520", { query: "compute_obs" }, undefined, undefined, makeCtx("s-520"))),
    ) as { hits: Array<{ snippet: string }> };
    assert.equal(res520.hits[0]!.snippet.includes("TRAILING_TAIL_MARKER"), true);

    // Handoff returns activeController & explicit controlNote preventing wait_agents(handoffId) confusion
    const registered = new Map<string, { execute: Function }>();
    const mockPi = {
      registerTool(def: { name: string; execute: Function }) {
        registered.set(def.name, def);
      },
      on() {},
      async setModel(m: unknown) {
        switchedTo = m;
        return true;
      },
      getThinkingLevel() {
        return "medium";
      },
      setThinkingLevel() {},
      appendUsage() {},
    };
    adaptivePiExtension(mockPi as never);
    const hOut = JSON.parse(
      textOf(
        await registered.get("handoff")!.execute(
          "h1",
          { targetResourceId: "demo/worker", objective: "Repair module directly" },
          undefined,
          undefined,
          makeCtx("s-handoff"),
        ),
      ),
    ) as { toResourceId: string; activeController: string; controlNote: string };
    assert.equal(switchedTo, targetModel);
    assert.equal(hOut.activeController, "demo/worker");
    assert.match(hOut.controlNote, /do not call wait_agents or inspect_agent on handoffId/i);
  });

  it("validates clean empty-env defaults, compact compute mode, and D0/D1 empty-history behavior (Round 022 §3 #4)", async () => {
    const { loadFeatureConfiguration } = await import("../src/config.ts");
    const emptyCfg = loadFeatureConfiguration({});
    assert.equal(emptyCfg.memory.mode, "full");
    assert.equal(emptyCfg.memory.journal, "off");
    assert.equal(emptyCfg.memory.disclosure, "off");
    assert.equal(emptyCfg.compute.enabled, true);
    assert.equal(emptyCfg.compute.exposure, "full");
    assert.equal(emptyCfg.telemetry.enabled, true);
    assert.equal(emptyCfg.telemetry.verificationEvidence, "off");
    assert.equal(emptyCfg.memory.inplaceSupersession, false);
    assert.equal(emptyCfg.compute.peerCommunication, "off");
    assert.equal(emptyCfg.compute.inferenceFrames, false);
    assert.equal(emptyCfg.review.preDelivery, "off");

    const compactCfg = loadFeatureConfiguration({ ADAPTIVE_PI_COMPUTE_MODE: "compact" });
    assert.equal(compactCfg.compute.exposure, "compact");

    // Empty history DB with D1 (counts) produces zero extra user/custom messages because readable history is empty.
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-empty-cfg-"));
    tempDirs.push(cwd);
    process.env.ADAPTIVE_PI_TRACE = join(cwd, "trace.jsonl");
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";
    process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE = "counts";
    const loaded = await discoverAndLoadExtensions([extensionPath], cwd);
    const ext = loaded.extensions[0]!;
    const beforeHandlers = ext.handlers.get("before_agent_start") ?? [];
    const ctx = {
      cwd,
      signal: undefined,
      model: flashModel,
      scopedModels: [],
      modelRegistry: { getAvailable: () => [flashModel] } as unknown as ModelRegistry,
      sessionManager: { getSessionId: () => "empty-d1-session" },
    } as unknown as ExtensionToolContext;
    const res = (await beforeHandlers[0]!(
      { type: "before_agent_start", messageType: "user", prompt: "Fix bug", systemPrompt: "BASE" },
      ctx,
    )) as { message?: unknown } | undefined;
    assert.equal(res?.message, undefined, "D1 with no readable history must not inject a history message");
  });
});
