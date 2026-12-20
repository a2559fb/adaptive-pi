import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";
import { JsonlTraceRecorder, summarizeTrace } from "../src/telemetry/trace.ts";

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.ADAPTIVE_PI_TRACE;
  delete process.env.ADAPTIVE_PI_STUDY_STATE_FILE;
  delete process.env.ADAPTIVE_PI_MEMORY_DB;
  delete process.env.ADAPTIVE_PI_MEMORY_MODE;
  delete process.env.ADAPTIVE_PI_JOURNAL_MODE;
  delete process.env.ADAPTIVE_PI_MEMORY_DISCLOSURE;
  delete process.env.ADAPTIVE_PI_COMPUTE_MODE;
  delete process.env.ADAPTIVE_PI_ALLOWED_RESOURCES;
  delete process.env.ADAPTIVE_PI_DEADLINE_MS;
  delete process.env.ADAPTIVE_PI_MAX_NON_CACHED_TOKENS;
  delete process.env.ADAPTIVE_PI_MAX_TOTAL_TOKENS;
  delete process.env.ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS;
  delete process.env.ADAPTIVE_PI_RESOURCE_LIMITS;
  delete process.env.ADAPTIVE_PI_RECOVERY_LIMIT;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export interface RecordedProviderCall {
  index: number;
  resourceId: string;
  provider: string;
  model: string;
  reasoning?: string;
  messages: unknown[];
}

export type ScriptedTurnAction =
  | {
      kind: "toolCall";
      toolCallId: string;
      name: string;
      arguments: Record<string, any>;
      text?: string;
      usage?: Partial<AssistantMessage["usage"]>;
    }
  | {
      kind: "toolCalls";
      calls: Array<{ toolCallId: string; name: string; arguments: Record<string, any> }>;
      usage?: Partial<AssistantMessage["usage"]>;
    }
  | {
      kind: "text";
      text: string;
      usage?: Partial<AssistantMessage["usage"]>;
    }
  | {
      kind: "error";
      errorMessage: string;
      stopReason?: "error" | "aborted";
      usage?: Partial<AssistantMessage["usage"]>;
    };

function makeUsage(partial?: Partial<AssistantMessage["usage"]>): AssistantMessage["usage"] {
  const input = partial?.input ?? 100;
  const output = partial?.output ?? 20;
  const cacheRead = partial?.cacheRead ?? 0;
  const cacheWrite = partial?.cacheWrite ?? 0;
  const totalTokens = partial?.totalTokens ?? input + output + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: partial?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
  };
}

function makeStream(model: Model<Api>, action: ScriptedTurnAction) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    const now = Date.now();
    if (action.kind === "error") {
      const errMsg: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: makeUsage(action.usage ?? { input: 0, output: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
        stopReason: action.stopReason ?? "error",
        errorMessage: action.errorMessage,
        timestamp: now,
      };
      stream.push({ type: "error", reason: action.stopReason ?? "error", error: errMsg });
      stream.end(errMsg);
      return;
    }

    if (action.kind === "toolCalls") {
      const content: AssistantMessage["content"] = action.calls.map(call => ({ type: "toolCall" as const,
        id: call.toolCallId, name: call.name, arguments: call.arguments }));
      const msg: AssistantMessage = { role: "assistant", content, api: model.api, provider: model.provider,
        model: model.id, usage: makeUsage(action.usage), stopReason: "toolUse", timestamp: now };
      stream.push({ type: "done", reason: "toolUse", message: msg });
      stream.end(msg);
      return;
    }

    if (action.kind === "toolCall") {
      const content: AssistantMessage["content"] = [];
      if (action.text) {
        content.push({ type: "text", text: action.text });
      }
      content.push({
        type: "toolCall",
        id: action.toolCallId,
        name: action.name,
        arguments: action.arguments,
      });
      const msg: AssistantMessage = {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: makeUsage(action.usage),
        stopReason: "toolUse",
        timestamp: now,
      };
      stream.push({ type: "start", partial: msg });
      stream.push({ type: "done", reason: "toolUse", message: msg });
      stream.end(msg);
      return;
    }

    const msg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: action.text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: makeUsage(action.usage),
      stopReason: "stop",
      timestamp: now,
    };
    stream.push({ type: "start", partial: msg });
    stream.push({ type: "done", reason: "stop", message: msg });
    stream.end(msg);
  });
  return stream;
}

async function createScriptedPiHost(options: {
  cwd: string;
  mode?: ExtensionContext["mode"];
  maxRetries?: number;
  handler: (call: RecordedProviderCall, model: Model<Api>, context: TranscriptContext, opts?: SimpleStreamOptions) => ScriptedTurnAction;
}): Promise<{
  session: AgentSession;
  calls: RecordedProviderCall[];
  events: Array<{ type: string; [k: string]: unknown }>;
  tracePath: string;
  modelRuntime: ModelRuntime;
}> {
  const tracePath = join(options.cwd, "host-trace.jsonl");
  process.env.ADAPTIVE_PI_TRACE = tracePath;
  process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";

  const calls: RecordedProviderCall[] = [];
  const streamSimple = (model: Model<Api>, context: TranscriptContext, streamOpts?: SimpleStreamOptions) => {
    const call: RecordedProviderCall = {
      index: calls.length,
      resourceId: `${model.provider}/${model.id}`,
      provider: model.provider,
      model: model.id,
      ...(streamOpts?.reasoning === undefined ? {} : { reasoning: String(streamOpts.reasoning) }),
      messages: [...context.messages],
    };
    calls.push(call);
    const action = options.handler(call, model, context, streamOpts);
    return makeStream(model, action);
  };

  const agentDir = join(options.cwd, ".pi-agent");
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
    modelsPath: null,
    allowModelNetwork: false,
  });

  modelRuntime.registerProvider("scarce-prov", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "test-scarce-key",
    api: "openai-completions",
    streamSimple,
    models: [
      {
        id: "astra",
        name: "Astra (Scripted)",
        reasoning: true,
        input: ["text"],
        cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8_000,
      },
    ],
  });

  modelRuntime.registerProvider("abundant-prov", {
    baseUrl: "http://127.0.0.1:2",
    apiKey: "test-abundant-key",
    api: "openai-completions",
    streamSimple,
    models: [
      {
        id: "flash",
        name: "Flash (Scripted)",
        reasoning: true,
        input: ["text"],
        cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
        contextWindow: 64_000,
        maxTokens: 4_000,
      },
    ],
  });

  const settingsManager = SettingsManager.inMemory({
    retry: {
      enabled: true,
      maxRetries: options.maxRetries ?? 2,
      baseDelayMs: 5,
      maxAgentDelayMs: 10,
    },
  });

  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [adaptivePiExtension],
  });
  await resourceLoader.reload();

  const astra = modelRuntime.getModel("scarce-prov", "astra");
  assert.ok(astra, "scripted astra model must exist");

  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir,
    model: astra,
    thinkingLevel: "medium",
    resourceLoader,
    sessionManager: SessionManager.inMemory(options.cwd),
    settingsManager,
    modelRuntime,
  });

  const events: Array<{ type: string; [k: string]: unknown }> = [];
  session.subscribe((ev) => {
    events.push(ev as unknown as { type: string; [k: string]: unknown });
  });

  await session.bindExtensions({
    mode: options.mode ?? "print",
    onError: (err) => {
      events.push({ type: "extension_error", error: err.error, event: err.event });
    },
  });

  return { session, calls, events, tracePath, modelRuntime };
}

describe("Round 023 Pi host integration — handoff return protocol", () => {
  it("recovers control back to source model and completes inference after terminal target 503 (on_failure)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-r023-"));
    tempDirs.push(cwd);
    process.env.ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS = "5";

    let astraCalls = 0;
    let flashCalls = 0;

    const { session, calls, tracePath } = await createScriptedPiHost({
      cwd,
      maxRetries: 2,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          astraCalls += 1;
          if (astraCalls === 1) {
            return {
              kind: "toolCall",
              toolCallId: "tc-handoff-1",
              name: "handoff",
              arguments: {
                targetResourceId: "abundant-prov/flash",
                objective: "Fix the bug in app.py and verify.",
                returnPolicy: "on_failure",
                targetEffort: "low",
              },
            };
          }
          return {
            kind: "text",
            text: "Recovered after Flash 503 outage and completed the task directly on Astra.",
          };
        }
        // abundant-prov/flash persistently returns HTTP 503 until retries exhaust
        flashCalls += 1;
        return {
          kind: "error",
          errorMessage: 'API error (503): {"code":"no_available_workers"}',
        };
      },
    });

    try {
      await session.prompt("Please fix app.py.");

      // Target must have attempted initial call + 2 Pi auto-retries = 3 attempts
      assert.equal(flashCalls, 3, `expected 3 Flash attempts (1 + 2 retries), got ${flashCalls}`);
      // Source model MUST have recovered and performed a second normal inference!
      assert.equal(astraCalls, 2, `expected source Astra to recover with 2nd inference, got ${astraCalls}`);
      // Final host model and thinking level must be restored to scarce-prov/astra @ medium
      assert.equal(`${session.model?.provider}/${session.model?.id}`, "scarce-prov/astra");
      assert.equal(session.thinkingLevel, "medium");
      assert.match(session.getLastAssistantText() ?? "", /Recovered after Flash 503 outage/);

      // Trace must distinguish handoff commit -> handoff_return -> source root_inference completed
      const traceLines = readFileSync(tracePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; status: string; resourceId?: string; metadata?: Record<string, unknown> });

      const handoffCommit = traceLines.find((e) => e.type === "handoff" && e.status === "completed");
      assert.ok(handoffCommit, "expected committed handoff trace event");
      const returnEvent = traceLines.find((e) => e.type === "handoff_return" && e.status === "completed");
      assert.ok(returnEvent, "expected committed handoff_return trace event");
      assert.equal(returnEvent.resourceId, "scarce-prov/astra");
      assert.equal(returnEvent.metadata?.controlVersion, 3);

      const postReturnAstraInference = traceLines.find(
        (e) =>
          e.type === "root_inference" &&
          e.status === "completed" &&
          e.resourceId === "scarce-prov/astra" &&
          e.metadata?.controlVersion === 3,
      );
      assert.ok(postReturnAstraInference, "expected post-return Astra completed root_inference with controlVersion=3");
      const postReturnRootRequest = traceLines.find(
        (e) =>
          e.type === "root_request" &&
          e.resourceId === "scarce-prov/astra" &&
          e.metadata?.controlVersion === 3 &&
          e.metadata?.postReturnRecovery === true,
      );
      assert.ok(postReturnRootRequest, "expected distinct milestone #2 root_request trace event");
      const handoffAction = traceLines.find(e => e.type === "action" && e.metadata?.toolName === "handoff");
      assert.equal(handoffAction?.status, "completed");
      assert.equal(handoffAction?.metadata?.actorResourceId, "scarce-prov/astra");
      assert.equal(handoffAction?.metadata?.controlVersion, 1);
      assert.equal(handoffAction?.metadata?.finalControlVersion, 2);
      assert.equal(handoffAction?.metadata?.controlChanged, true);
      assert.deepEqual(handoffAction?.metadata?.writes,
        [{ kind: "control", id: "abundant-prov/flash", revision: "v2" }]);
      const events = new JsonlTraceRecorder(tracePath).read();
      const roots = events.filter(e => e.type === "root_inference");
      assert.deepEqual(roots.map(e => e.resourceId), calls.map(c => c.resourceId));
      assert.deepEqual(roots.map(e => e.metadata?.controlVersion), [1, 2, 2, 2, 3]);
      assert.equal(postReturnRootRequest.metadata?.inferenceSpanId, roots.at(-1)?.spanId);
      assert.equal(new Set(roots.map(e => e.spanId)).size, 5);
      const stats = summarizeTrace([...events, ...events]);
      assert.equal(stats.get("scarce-prov/astra")?.requests, 2);
      assert.equal(stats.get("abundant-prov/flash")?.requests, 3);
      assert.equal(stats.get("abundant-prov/flash")?.missingUsageEvents, 3);
      assert.equal(stats.get("scarce-prov/astra")?.usage.totalTokens, 240);
      assert.equal(stats.get("abundant-prov/flash")?.usage.totalTokens, undefined);
      assert.equal(calls.filter((c) => c.resourceId === "scarce-prov/astra").length, 2);
    } finally {
      session.dispose();
    }
  });

  function failingTarget(maxRetries: number, returnPolicy: "on_failure" | "explicit" = "on_failure") {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-retry-limit-"));
    tempDirs.push(cwd);
    return createScriptedPiHost({ cwd, maxRetries, handler: call => {
      if (!call.index) return { kind: "toolCall", toolCallId: "limit", name: "handoff", arguments: {
        targetResourceId: "abundant-prov/flash", objective: "Inspect once", returnPolicy,
      } };
      if (call.model === "flash") return { kind: "error", errorMessage: "API error (503): temporarily unavailable" };
      return { kind: "text", text: "recovered" };
    } });
  }

  it("blocks a handoff mixed with another tool call so the old controller cannot race a control transfer", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-mixed-batch-"));
    tempDirs.push(cwd);
    const host = await createScriptedPiHost({ cwd, maxRetries: 0, handler: call => {
      if (!call.index) return { kind: "toolCalls", calls: [
        { toolCallId: "handoff-race", name: "handoff", arguments: {
          targetResourceId: "abundant-prov/flash", objective: "Take over", returnPolicy: "on_failure",
        } },
        { toolCallId: "write-race", name: "write", arguments: { path: "race.txt", content: "old controller" } },
      ] };
      return { kind: "text", text: "stayed with source" };
    } });
    try {
      await host.session.prompt("Try a mixed batch.");
      assert.deepEqual(host.calls.map(c => c.resourceId), ["scarce-prov/astra", "scarce-prov/astra"]);
      assert.equal(host.session.model?.id, "astra");
      assert.equal(host.session.getLastAssistantText(), "stayed with source");
      const trace = new JsonlTraceRecorder(host.tracePath).read();
      assert.equal(trace.some(e => e.type === "handoff"), false);
      const actions = trace.filter(e => e.type === "action");
      const handoff = actions.find(e => e.metadata?.toolCallId === "handoff-race")!;
      assert.equal(handoff.status, "rejected");
      assert.equal(handoff.metadata?.executed, false);
      assert.ok((handoff.metadata?.missing as string[]).includes("not_executed"));
      assert.equal(handoff.metadata?.controlVersion, 1);
      assert.equal(handoff.metadata?.finalControlVersion, 1);
      const write = actions.find(e => e.metadata?.toolCallId === "write-race")!;
      assert.equal(write.status, "completed");
      assert.deepEqual(write.metadata?.writes, [{ kind: "file", id: "race.txt" }]);
    } finally { host.session.dispose(); }
  });

  for (const maxRetries of [0, 2]) it(`returns once after target-specific request exhaustion (retries=${maxRetries})`, async () => {
    process.env.ADAPTIVE_PI_RESOURCE_LIMITS = JSON.stringify({ "abundant-prov/flash": { maxRequests: 1 } });
    const host = await failingTarget(maxRetries);
    try {
      await host.session.prompt("Test retry admission.");
      assert.deepEqual(host.calls.map(call => call.model), ["astra", "flash", "astra"]);
      assert.equal(host.session.getLastAssistantText(), "recovered");
      const traces = new JsonlTraceRecorder(host.tracePath).read();
      assert.equal(traces.filter(e => e.type === "handoff_return").length, 1);
      assert.equal(traces.filter(e => e.type === "root_request" && e.metadata?.postReturnRecovery).length, 1);
      assert.ok(traces.some(e => e.type === "handoff_return" && e.status === "completed" &&
        e.metadata?.failureCategory === "budget_exceeded"));
      assert.equal(traces.filter(e => e.type === "root_inference").length, host.calls.length);
    } finally { host.session.dispose(); }
  });

  it("does not reset the source's spent request slot when the target reaches its own cap", async () => {
    process.env.ADAPTIVE_PI_RESOURCE_LIMITS = JSON.stringify({
      "scarce-prov/astra": { maxRequests: 1 }, "abundant-prov/flash": { maxRequests: 1 },
    });
    const host = await failingTarget(2);
    try {
      await host.session.prompt("Each controller has one request.");
      assert.deepEqual(host.calls.map(c => c.model), ["astra", "flash"]);
      const traces = new JsonlTraceRecorder(host.tracePath).read();
      assert.equal(traces.filter(e => e.type === "root_inference").length, 2);
      assert.ok(traces.some(e => e.type === "handoff_return" && e.metadata?.reason === "budget_exceeded"));
      assert.ok(!traces.some(e => e.metadata?.postReturnRecovery));
    } finally { host.session.dispose(); }
  });

  it("enforces a retry cap without silently upgrading an explicit return policy", async () => {
    process.env.ADAPTIVE_PI_RESOURCE_LIMITS = JSON.stringify({ "abundant-prov/flash": { maxRequests: 1 } });
    const host = await failingTarget(2, "explicit");
    try {
      await host.session.prompt("One attempt with no automatic return.");
      assert.deepEqual(host.calls.map(c => c.model), ["astra", "flash"]);
      const traces = new JsonlTraceRecorder(host.tracePath).read();
      assert.equal(traces.filter(e => e.type === "root_inference").length, 2);
      assert.ok(!traces.some(e => e.type === "handoff_return" && e.status === "completed"));
    } finally { host.session.dispose(); }
  });

  it("does not treat a target's empty failure counters as a free call under a hard task token limit", async () => {
    process.env.ADAPTIVE_PI_MAX_TOTAL_TOKENS = "2000";
    const host = await failingTarget(0);
    try {
      await host.session.prompt("Test missing receipt.");
      assert.deepEqual(host.calls.map(c => c.model), ["astra", "flash"]);
      const traces = new JsonlTraceRecorder(host.tracePath).read();
      const failed = traces.find(e => e.type === "root_inference" && e.status === "failed");
      assert.equal(failed?.usage?.totalTokens, undefined);
      assert.equal(failed?.metadata?.usageIncomplete, true);
      assert.ok(traces.some(e => e.type === "handoff_return" && e.metadata?.reason === "budget_exceeded"));
    } finally { host.session.dispose(); }
  });

  it("reports failed recovery once even when the source consumes the last global slot", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-last-slot-"));
    tempDirs.push(cwd);
    process.env.ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS = "3";
    const host = await createScriptedPiHost({ cwd, maxRetries: 2, handler: call => {
      if (!call.index) return { kind: "toolCall", toolCallId: "limit", name: "handoff", arguments: {
        targetResourceId: "abundant-prov/flash", objective: "Inspect once", returnPolicy: "on_failure",
      } };
      return { kind: "error", errorMessage: call.model === "flash" ? "Invalid request (400)" : "API error (503)" };
    } });
    try {
      await host.session.prompt("Try to recover in the last slot.");
      assert.deepEqual(host.calls.map(c => c.model), ["astra", "flash", "astra"]);
      const traces = new JsonlTraceRecorder(host.tracePath).read();
      assert.equal(traces.filter(e => e.type === "handoff_return" && e.metadata?.reason === "recovery_inference_failed").length, 1);
      assert.equal(summarizeTrace(traces).get("scarce-prov/astra")?.requests, 2);
    } finally { host.session.dispose(); }
  });

  it("does NOT auto-return on terminal 503 when returnPolicy is explicit", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-explicit-"));
    tempDirs.push(cwd);

    let astraCalls = 0;
    let flashCalls = 0;
    const { session, tracePath } = await createScriptedPiHost({
      cwd,
      maxRetries: 1,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          astraCalls += 1;
          return {
            kind: "toolCall",
            toolCallId: "tc-ho-exp",
            name: "handoff",
            arguments: {
              targetResourceId: "abundant-prov/flash",
              objective: "Do work under explicit return policy.",
              returnPolicy: "explicit",
              targetEffort: "low",
            },
          };
        }
        flashCalls += 1;
        return { kind: "error", errorMessage: "API error (503): outage" };
      },
    });

    try {
      await session.prompt("Fix bug.");
      assert.equal(flashCalls, 2);
      assert.equal(astraCalls, 1, "explicit policy must NOT auto-return to source");
      assert.equal(`${session.model?.provider}/${session.model?.id}`, "abundant-prov/flash");
      const traces = readFileSync(tracePath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; status: string });
      assert.equal(traces.some((t) => t.type === "handoff_return" && t.status === "completed"), false);
    } finally {
      session.dispose();
    }
  });

  it("does NOT trigger spurious return when transient 503 recovers on Pi auto-retry", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-retryok-"));
    tempDirs.push(cwd);

    let astraCalls = 0;
    let flashCalls = 0;
    const { session, tracePath } = await createScriptedPiHost({
      cwd,
      maxRetries: 2,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          astraCalls += 1;
          return {
            kind: "toolCall",
            toolCallId: "tc-ho-retry",
            name: "handoff",
            arguments: {
              targetResourceId: "abundant-prov/flash",
              objective: "Handle task.",
              returnPolicy: "on_failure",
              targetEffort: "low",
            },
          };
        }
        flashCalls += 1;
        if (flashCalls === 1) {
          return { kind: "error", errorMessage: "API error (503): transient blip" };
        }
        return { kind: "text", text: "Flash succeeded after transient 503 retry." };
      },
    });

    try {
      await session.prompt("Fix task.");
      assert.equal(flashCalls, 2);
      assert.equal(astraCalls, 1, "transient 503 recovered by retry must NOT return to Astra");
      assert.equal(`${session.model?.provider}/${session.model?.id}`, "abundant-prov/flash");
      assert.match(session.getLastAssistantText() ?? "", /Flash succeeded after transient 503/);
      const traces = readFileSync(tracePath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string });
      assert.equal(traces.some((t) => t.type === "handoff_return"), false);
    } finally {
      session.dispose();
    }
  });

  it("preserves verified workspace edits when target fails with 503 after editing (on_failure)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-after-edit-"));
    tempDirs.push(cwd);
    const targetFile = join(cwd, "patched.txt");

    let astraCalls = 0;
    let flashCalls = 0;
    let returnPromptSeenByAstra = "";

    const { session } = await createScriptedPiHost({
      cwd,
      maxRetries: 1,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          astraCalls += 1;
          if (astraCalls === 1) {
            return {
              kind: "toolCall",
              toolCallId: "tc-ho-edit",
              name: "handoff",
              arguments: {
                targetResourceId: "abundant-prov/flash",
                objective: "Create patched.txt and verify.",
                returnPolicy: "on_failure",
                targetEffort: "low",
              },
            };
          }
          returnPromptSeenByAstra = JSON.stringify(call.messages);
          return {
            kind: "text",
            text: "Verified preserved patched.txt and finished on Astra.",
          };
        }
        flashCalls += 1;
        if (flashCalls === 1) {
          return {
            kind: "toolCall",
            toolCallId: "tc-write-1",
            name: "write",
            arguments: { path: targetFile, content: "partial progress from flash\n" },
          };
        }
        return { kind: "error", errorMessage: "API error (503): outage after edit" };
      },
    });

    try {
      await session.prompt("Create patched.txt.");
      assert.equal(astraCalls, 2);
      assert.equal(flashCalls, 3); // 1 write turn + 2 failed 503 attempts
      assert.equal(existsSync(targetFile), true, "workspace file written by Flash MUST be preserved");
      assert.equal(readFileSync(targetFile, "utf8"), "partial progress from flash\n");
      assert.match(returnPromptSeenByAstra, /Workspace edits preserved/);
      assert.match(returnPromptSeenByAstra, /patched\.txt/);
      assert.equal(`${session.model?.provider}/${session.model?.id}`, "scarce-prov/astra");
    } finally {
      session.dispose();
    }
  });

  it("does NOT trigger on_failure return on normal tool error or failing test command", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-toolerr-"));
    tempDirs.push(cwd);

    let astraCalls = 0;
    let flashCalls = 0;
    const { session } = await createScriptedPiHost({
      cwd,
      maxRetries: 1,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          astraCalls += 1;
          return {
            kind: "toolCall",
            toolCallId: "tc-ho-toolerr",
            name: "handoff",
            arguments: {
              targetResourceId: "abundant-prov/flash",
              objective: "Run tests and fix.",
              returnPolicy: "on_failure",
              targetEffort: "low",
            },
          };
        }
        flashCalls += 1;
        if (flashCalls === 1) {
          return {
            kind: "toolCall",
            toolCallId: "tc-bash-fail",
            name: "bash",
            arguments: { command: "python3 -c 'assert False'" },
          };
        }
        return { kind: "text", text: "Flash saw failing test and resolved it independently." };
      },
    });

    try {
      await session.prompt("Run test.");
      assert.equal(astraCalls, 1, "failing test/tool error must NOT trigger on_failure return");
      assert.equal(flashCalls, 2);
      assert.equal(`${session.model?.provider}/${session.model?.id}`, "abundant-prov/flash");
    } finally {
      session.dispose();
    }
  });

  it("supports on_completion in print mode (returning final answer to source) and rejects it in TUI mode", async () => {
    const cwdPrint = mkdtempSync(join(tmpdir(), "adaptive-pi-host-oncomp-print-"));
    tempDirs.push(cwdPrint);

    let astraCalls = 0;
    let flashCalls = 0;
    const printHost = await createScriptedPiHost({
      cwd: cwdPrint,
      mode: "print",
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          astraCalls += 1;
          if (astraCalls === 1) {
            return {
              kind: "toolCall",
              toolCallId: "tc-ho-comp",
              name: "handoff",
              arguments: {
                targetResourceId: "abundant-prov/flash",
                objective: "Draft implementation and return on completion.",
                returnPolicy: "on_completion",
                targetEffort: "low",
              },
            };
          }
          return { kind: "text", text: "Final reviewed answer delivered by Astra." };
        }
        flashCalls += 1;
        return { kind: "text", text: "Flash completed draft implementation." };
      },
    });

    try {
      await printHost.session.prompt("Implement feature.");
      assert.equal(flashCalls, 1);
      assert.equal(astraCalls, 2);
      assert.equal(`${printHost.session.model?.provider}/${printHost.session.model?.id}`, "scarce-prov/astra");
      assert.equal(printHost.session.thinkingLevel, "medium");
      assert.equal(printHost.session.getLastAssistantText(), "Final reviewed answer delivered by Astra.");
    } finally {
      printHost.session.dispose();
    }

    // In interactive TUI mode, on_completion must be rejected BEFORE switching models, whereas on_failure works!
    const cwdTui = mkdtempSync(join(tmpdir(), "adaptive-pi-host-oncomp-tui-"));
    tempDirs.push(cwdTui);
    let tuiAstraCalls = 0;
    let tuiFlashCalls = 0;
    let toolResultSeen = "";
    const tuiHost = await createScriptedPiHost({
      cwd: cwdTui,
      mode: "tui",
      maxRetries: 1,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          tuiAstraCalls += 1;
          if (tuiAstraCalls === 1) {
            return {
              kind: "toolCall",
              toolCallId: "tc-ho-tui-bad",
              name: "handoff",
              arguments: {
                targetResourceId: "abundant-prov/flash",
                objective: "Should reject on_completion in TUI.",
                returnPolicy: "on_completion",
                targetEffort: "low",
              },
            };
          }
          if (tuiAstraCalls === 2) {
            toolResultSeen = JSON.stringify(call.messages);
            // Retry with supported on_failure policy in TUI
            return {
              kind: "toolCall",
              toolCallId: "tc-ho-tui-ok",
              name: "handoff",
              arguments: {
                targetResourceId: "abundant-prov/flash",
                objective: "Fallback to on_failure in TUI.",
                returnPolicy: "on_failure",
                targetEffort: "low",
              },
            };
          }
          return { kind: "text", text: "TUI recovered cleanly under on_failure." };
        }
        tuiFlashCalls += 1;
        return { kind: "error", errorMessage: "API error (503): tui outage" };
      },
    });

    try {
      await tuiHost.session.prompt("Test TUI policies.");
      assert.match(toolResultSeen, /not supported in interactive TUI mode/);
      assert.equal(tuiFlashCalls, 2);
      assert.equal(tuiAstraCalls, 3);
      assert.equal(`${tuiHost.session.model?.provider}/${tuiHost.session.model?.id}`, "scarce-prov/astra");
    } finally {
      tuiHost.session.dispose();
    }
  });

  it("supports explicit return via handoff tool from target back to source", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-expret-"));
    tempDirs.push(cwd);

    let astraCalls = 0;
    let flashCalls = 0;
    const { session } = await createScriptedPiHost({
      cwd,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          astraCalls += 1;
          if (astraCalls === 1) {
            return {
              kind: "toolCall",
              toolCallId: "tc-ho-1",
              name: "handoff",
              arguments: {
                targetResourceId: "abundant-prov/flash",
                objective: "Inspect and explicitly hand back.",
                returnPolicy: "explicit",
                targetEffort: "low",
              },
            };
          }
          return { kind: "text", text: "Astra accepted explicit handoff return." };
        }
        flashCalls += 1;
        return {
          kind: "toolCall",
          toolCallId: "tc-ho-back",
          name: "handoff",
          arguments: {
            targetResourceId: "scarce-prov/astra",
            objective: "Explicitly returning control to Astra.",
            returnPolicy: "explicit",
            targetEffort: "medium",
          },
        };
      },
    });

    try {
      await session.prompt("Round trip.");
      assert.equal(flashCalls, 1);
      assert.equal(astraCalls, 2);
      assert.equal(`${session.model?.provider}/${session.model?.id}`, "scarce-prov/astra");
      assert.equal(session.getLastAssistantText(), "Astra accepted explicit handoff return.");
    } finally {
      session.dispose();
    }
  });

  for (const failWrite of [false, true]) it(`publishes only committed controllers outside the switch transaction (write failure=${failWrite})`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-study-switch-"));
    tempDirs.push(cwd);
    const file = join(cwd, "state.json");
    process.env.ADAPTIVE_PI_STUDY_STATE_FILE = file;
    process.env.ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS = "4";
    const observed: unknown[] = [];
    const host = await createScriptedPiHost({ cwd, maxRetries: 0, handler(call) {
      if (failWrite && call.index === 1) rmSync(file, { recursive: true, force: true });
      else {
        const { control, envelope } = JSON.parse(readFileSync(file, "utf8"));
        observed.push([control.activeControllerId, control.controlVersion, control.inTransition, envelope.requests]);
      }
      if (call.index === 0) return { kind: "toolCall", toolCallId: "study", name: "handoff", arguments: {
        targetResourceId: "abundant-prov/flash", objective: "inspect", returnPolicy: "on_failure", targetEffort: "low",
      } };
      if (call.model === "flash") return { kind: "error", errorMessage: "API error (503)" };
      return { kind: "text", text: "recovered" };
    } });
    const original = host.session.setThinkingLevel.bind(host.session);
    host.session.setThinkingLevel = (...args) => {
      const result = original(...args);
      if (failWrite && args[0] === "low" && host.calls.length === 1 && host.session.model?.id === "flash") {
        // Force the atomic rename to fail after the host has switched models.
        rmSync(file, { force: true });
        mkdirSync(file);
      }
      return result;
    };
    try {
      await host.session.prompt("Test study observers.");
      assert.deepEqual(host.calls.map(c => c.model), ["astra", "flash", "astra"]);
      assert.equal(host.session.model?.id, "astra");
      assert.equal(host.session.getLastAssistantText(), "recovered");
      assert.deepEqual(readdirSync(cwd).filter(name => name.endsWith(".tmp")), []);
      assert.deepEqual(observed, [["scarce-prov/astra", 1, false, 0],
        ...(failWrite ? [] : [["abundant-prov/flash", 2, false, 1]]), ["scarce-prov/astra", 3, false, 2]]);
      assert.equal(host.events.some(e => e.type === "extension_error"), failWrite);
      const final = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(final.envelope.requests, 3);
      assert.equal(final.control.recoveryCount, 1);
    } finally { host.session.dispose(); }
  });

  it("rolls back host model & control version when setThinkingLevel throws after setModel succeeded", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-rollback-"));
    tempDirs.push(cwd);

    let astraCalls = 0;
    let flashCalls = 0;
    let observedToolError = "";
    const { session } = await createScriptedPiHost({
      cwd,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          astraCalls += 1;
          if (astraCalls === 1) {
            return {
              kind: "toolCall",
              toolCallId: "tc-ho-boom",
              name: "handoff",
              arguments: {
                targetResourceId: "abundant-prov/flash",
                objective: "Will fail during effort switch.",
                returnPolicy: "on_failure",
                targetEffort: "high",
              },
            };
          }
          observedToolError = JSON.stringify(call.messages);
          return { kind: "text", text: "Astra stayed in control after failed switch." };
        }
        flashCalls += 1;
        return { kind: "text", text: "Flash should never run." };
      },
    });

    // Inject a failure specifically when setting effort to 'high' during handoff
    const origSetThinking = session.setThinkingLevel.bind(session);
    session.setThinkingLevel = ((level: any, opts?: any) => {
      if (level === "high") throw new Error("simulated thinkingLevel failure");
      return origSetThinking(level, opts);
    }) as typeof session.setThinkingLevel;

    try {
      await session.prompt("Test rollback.");
      assert.equal(flashCalls, 0, "target model must never execute after failed partial switch");
      assert.equal(astraCalls, 2);
      assert.equal(`${session.model?.provider}/${session.model?.id}`, "scarce-prov/astra");
      assert.equal(session.thinkingLevel, "medium");
      assert.match(observedToolError, /simulated thinkingLevel failure/);
    } finally {
      session.dispose();
    }
  });

  it("returns control on target-specific resource limit while stopping cleanly on global budget exhaustion", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-host-reslim-"));
    tempDirs.push(cwd);
    const outFile = join(cwd, "step1.txt");
    process.env.ADAPTIVE_PI_RESOURCE_LIMITS = JSON.stringify({
      "abundant-prov/flash": { maxRequests: 1 },
    });
    process.env.ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS = "10";

    let astraCalls = 0;
    let flashCalls = 0;
    const { session, tracePath } = await createScriptedPiHost({
      cwd,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          astraCalls += 1;
          if (astraCalls === 1) {
            return {
              kind: "toolCall",
              toolCallId: "tc-ho-lim",
              name: "handoff",
              arguments: {
                targetResourceId: "abundant-prov/flash",
                objective: "Try with 1-request Flash quota.",
                returnPolicy: "on_failure",
                targetEffort: "low",
              },
            };
          }
          return { kind: "text", text: "Astra took over after Flash hit its 1-request cap." };
        }
        flashCalls += 1;
        return {
          kind: "toolCall",
          toolCallId: "tc-w-lim",
          name: "write",
          arguments: { path: outFile, content: "from flash turn 1\n" },
        };
      },
    });

    try {
      await session.prompt("Test target limit.");
      assert.equal(flashCalls, 1, "Flash must NOT execute past its 1-request resource limit");
      assert.equal(astraCalls, 2, "Astra must recover and finish under shared global budget");
      assert.equal(existsSync(outFile), true);
      assert.equal(`${session.model?.provider}/${session.model?.id}`, "scarce-prov/astra");
      const traces = readFileSync(tracePath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; status: string; metadata?: Record<string, unknown> });
      const ret = traces.find((t) => t.type === "handoff_return" && t.status === "completed");
      assert.ok(ret);
      assert.equal(ret.metadata?.failureCategory, "budget_exceeded");
    } finally {
      session.dispose();
    }

    // Now test GLOBAL budget exhaustion: must NOT return to Astra!
    const cwdGlobal = mkdtempSync(join(tmpdir(), "adaptive-pi-host-globlim-"));
    tempDirs.push(cwdGlobal);
    delete process.env.ADAPTIVE_PI_RESOURCE_LIMITS;
    process.env.ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS = "2"; // 1 Astra + 1 Flash = exhausted!

    let gAstra = 0;
    let gFlash = 0;
    const gHost = await createScriptedPiHost({
      cwd: cwdGlobal,
      maxRetries: 0,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          gAstra += 1;
          return {
            kind: "toolCall",
            toolCallId: "tc-ho-g",
            name: "handoff",
            arguments: {
              targetResourceId: "abundant-prov/flash",
              objective: "Exhaust global budget.",
              returnPolicy: "on_failure",
              targetEffort: "low",
            },
          };
        }
        gFlash += 1;
        return { kind: "error", errorMessage: "API error (503): fail at global limit" };
      },
    });

    try {
      await gHost.session.prompt("Test global budget.");
      assert.equal(gFlash, 1);
      assert.equal(gAstra, 1, "global budget exhaustion MUST stop without returning to Astra");
      const traces = readFileSync(gHost.tracePath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; status: string; metadata?: Record<string, unknown> });
      const blocked = traces.find((t) => t.type === "handoff_return" && t.status === "rejected");
      assert.ok(blocked, "expected rejected handoff_return trace on global budget exhaustion");
      assert.equal(blocked.metadata?.reason, "budget_exceeded");
    } finally {
      gHost.session.dispose();
    }
  });

  it("stops cleanly on explicit cancellation, revoked return permission, nested auto-return, and failing return target", async () => {
    // A. Permission revoked mid-run blocks return with permission_denied
    const cwdRevoke = mkdtempSync(join(tmpdir(), "adaptive-pi-host-revoke-"));
    tempDirs.push(cwdRevoke);
    process.env.ADAPTIVE_PI_ALLOWED_RESOURCES = "scarce-prov/astra,abundant-prov/flash";
    let rAstra = 0;
    let rFlash = 0;
    const rHost = await createScriptedPiHost({
      cwd: cwdRevoke,
      maxRetries: 0,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          rAstra += 1;
          return {
            kind: "toolCall",
            toolCallId: "tc-ho-rev",
            name: "handoff",
            arguments: {
              targetResourceId: "abundant-prov/flash",
              objective: "Will fail after astra revoked.",
              returnPolicy: "on_failure",
              targetEffort: "low",
            },
          };
        }
        rFlash += 1;
        // Revoke scarce-prov/astra from live allowlist BEFORE target fails
        process.env.ADAPTIVE_PI_ALLOWED_RESOURCES = "abundant-prov/flash";
        return { kind: "error", errorMessage: "API error (503): flash down" };
      },
    });

    try {
      await rHost.session.prompt("Test revocation.");
      assert.equal(rFlash, 1);
      assert.equal(rAstra, 1, "revoked return target MUST NOT receive inference");
      const traces = readFileSync(rHost.tracePath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; status: string; metadata?: Record<string, unknown> });
      const blocked = traces.find((t) => t.type === "handoff_return" && t.status === "rejected");
      assert.equal(blocked?.metadata?.reason, "permission_denied");
    } finally {
      rHost.session.dispose();
    }
    delete process.env.ADAPTIVE_PI_ALLOWED_RESOURCES;

    // B. Nested auto-return is rejected before execution AND does not overwrite pending return target;
    //    AND when the returning source itself fails terminally, it records recovery_inference_failed and stops!
    const cwdNested = mkdtempSync(join(tmpdir(), "adaptive-pi-host-nested-"));
    tempDirs.push(cwdNested);
    let nAstra = 0;
    let nFlash = 0;
    const nHost = await createScriptedPiHost({
      cwd: cwdNested,
      maxRetries: 0,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          nAstra += 1;
          if (nAstra === 1) {
            return {
              kind: "toolCall",
              toolCallId: "tc-ho-n1",
              name: "handoff",
              arguments: {
                targetResourceId: "abundant-prov/flash",
                objective: "Work with on_failure.",
                returnPolicy: "on_failure",
                targetEffort: "low",
              },
            };
          }
          // Return target ITSELF fails terminally!
          return { kind: "error", errorMessage: "API error (503): astra also down" };
        }
        nFlash += 1;
        if (nFlash === 1) {
          // Attempt nested auto-return -> must be rejected cleanly
          return {
            kind: "toolCall",
            toolCallId: "tc-ho-nested",
            name: "handoff",
            arguments: {
              targetResourceId: "abundant-prov/flash",
              objective: "Illegal nested auto-return",
              returnPolicy: "on_failure",
            },
          };
        }
        return { kind: "error", errorMessage: "API error (503): flash failed after nested reject" };
      },
    });

    try {
      await nHost.session.prompt("Test nested & double failure.");
      assert.equal(nFlash, 2);
      assert.equal(nAstra, 2, "Astra must recover once and stop without looping when Astra itself fails");
      const traces = readFileSync(nHost.tracePath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; status: string; metadata?: Record<string, unknown> });
      assert.ok(traces.some((t) => t.type === "handoff_return" && t.status === "completed"));
      const recFail = traces.find(
        (t) => t.type === "handoff_return" && t.status === "failed" && t.metadata?.reason === "recovery_inference_failed",
      );
      assert.ok(recFail, "expected recovery_inference_failed trace when return controller also fails");
      assert.ok(recFail.metadata?.checkpointId, "expected resumable checkpointId on recovery failure");
    } finally {
      nHost.session.dispose();
    }

    // C. Explicit cancellation (session.abort()) suppresses recovery and records 'cancelled'
    const cwdCancel = mkdtempSync(join(tmpdir(), "adaptive-pi-host-cancel-"));
    tempDirs.push(cwdCancel);
    let cAstra = 0;
    let cFlash = 0;
    const cHost = await createScriptedPiHost({
      cwd: cwdCancel,
      maxRetries: 0,
      handler: (call) => {
        if (call.resourceId === "scarce-prov/astra") {
          cAstra += 1;
          return {
            kind: "toolCall",
            toolCallId: "tc-ho-cancel",
            name: "handoff",
            arguments: {
              targetResourceId: "abundant-prov/flash",
              objective: "Will be cancelled.",
              returnPolicy: "on_failure",
              targetEffort: "low",
            },
          };
        }
        cFlash += 1;
        return { kind: "error", stopReason: "aborted", errorMessage: "Aborted by user" };
      },
    });

    try {
      await cHost.session.prompt("Test cancel.");
      assert.equal(cFlash, 1);
      assert.equal(cAstra, 1, "cancelled run MUST NOT trigger automatic recovery");
      const traces = readFileSync(cHost.tracePath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; status: string; metadata?: Record<string, unknown> });
      const cancelled = traces.find((t) => t.type === "handoff_return" && t.metadata?.reason === "cancelled");
      assert.ok(cancelled, "expected cancelled handoff_return trace record");
    } finally {
      cHost.session.dispose();
    }

    // D. Real mid-flight session.abort() suppresses recovery via agent_settled(aborted=true)
    const cwdAbort = mkdtempSync(join(tmpdir(), "adaptive-pi-host-realabort-"));
    tempDirs.push(cwdAbort);
    let aAstra = 0;
    let aFlash = 0;
    let abortSessionRef: AgentSession | undefined;
    const aHost = await createScriptedPiHost({
      cwd: cwdAbort,
      maxRetries: 0,
      handler: (call, _model, _ctx, streamOpts) => {
        if (call.resourceId === "scarce-prov/astra") {
          aAstra += 1;
          return {
            kind: "toolCall",
            toolCallId: "tc-ho-abort",
            name: "handoff",
            arguments: {
              targetResourceId: "abundant-prov/flash",
              objective: "Will be aborted via session.abort().",
              returnPolicy: "on_failure",
              targetEffort: "low",
            },
          };
        }
        aFlash += 1;
        // Trigger real session.abort() while target is executing
        void abortSessionRef?.abort();
        return {
          kind: "error",
          stopReason: streamOpts?.signal?.aborted ? "aborted" : "error",
          errorMessage: "Aborted mid-request",
        };
      },
    });
    abortSessionRef = aHost.session;

    try {
      await aHost.session.prompt("Test real abort.");
      assert.equal(aFlash, 1);
      assert.equal(aAstra, 1, "real session.abort() MUST NOT restart or return to Astra");
      const traces = readFileSync(aHost.tracePath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; metadata?: Record<string, unknown> });
      const cancelled = traces.find((t) => t.type === "handoff_return" && t.metadata?.reason === "cancelled");
      assert.ok(cancelled, "expected cancelled handoff_return trace on real session.abort()");
    } finally {
      aHost.session.dispose();
    }
  });
});
