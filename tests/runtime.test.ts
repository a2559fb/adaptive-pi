import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BudgetExceededError,
  CancelledError,
  ConcurrencyLimitError,
  ControlConflictError,
  PermissionError,
  ProviderError,
  ResourceUnavailableError,
  TimeoutError,
  UnknownResourceError,
} from "../src/errors.ts";
import { ArtifactStore } from "../src/context/context-pack.ts";
import { ResourceRegistry, type ComputeResource } from "../src/resources/registry.ts";
import { ComputeRuntime } from "../src/runtime/agent-manager.ts";
import type { ComputeExecutor, ConsultInput, SpawnInput } from "../src/runtime/executor.ts";
import { TaskEnvelopeTracker } from "../src/runtime/task-envelope.ts";
import type { InferenceReceipt } from "../src/telemetry/inference.ts";
import { JsonlTraceRecorder, summarizeTrace } from "../src/telemetry/trace.ts";
import { nonCachedTokens, normalizeUsage, type UsageRecord } from "../src/telemetry/usage.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function resource(id = "demo/flash", state: ComputeResource["availability"]["state"] = "available"): ComputeResource {
  const [provider = "demo", model = "flash"] = id.split("/");
  return {
    id,
    provider,
    model,
    harness: "pi",
    capabilities: { contextWindow: 32_000, maxOutputTokens: 2_000, modalities: ["text"], toolCalling: true },
    availability: { state },
    quota: { type: "subscription", confidence: "unknown" },
  };
}

function usage(tokens = 10): UsageRecord {
  return {
    inputTokens: 4,
    outputTokens: 6,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: tokens,
    costUsd: 0.01,
    rawUsage: { providerField: "kept" },
  };
}

function setup(
  executorOverrides: Partial<ComputeExecutor>,
  constraints: Partial<{ maxConcurrency: number; maxRequests: number; maxAgents: number; maxTokens: number; defaultTimeoutMs: number }> = {},
  resources: ComputeResource[] = [resource()],
) {
  const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-test-"));
  tempDirs.push(dir);
  const trace = new JsonlTraceRecorder(join(dir, "trace.jsonl"));
  let calls = 0;
  const executor: ComputeExecutor = {
    async consult(_input: ConsultInput) {
      calls += 1;
      return { summary: "ok", usage: usage() };
    },
    async spawn(input: SpawnInput) {
      calls += 1;
      input.claimRequest();
      return { sessionId: "child", summary: "done", usage: usage(), artifacts: [], evidence: [], unresolvedIssues: [] };
    },
    ...executorOverrides,
  };
  const runtime = new ComputeRuntime({
    registry: new ResourceRegistry(resources),
    executor,
    trace,
    constraints: {
      maxConcurrency: 2,
      maxRequests: 10,
      maxAgents: 4,
      maxRecursion: 0,
      defaultTimeoutMs: 1_000,
      ...constraints,
    },
  });
  return { runtime, trace, dir, executor, calls: () => calls };
}

describe("resource registry and consult", () => {
  it("rejects unknown resources before the executor runs", async () => {
    const { runtime, calls } = setup({});
    await assert.rejects(
      runtime.consult({ resourceId: "demo/not-authorized", prompt: "hi" }),
      (error: unknown) => error instanceof UnknownResourceError && error.code === "unknown_resource",
    );
    assert.equal(calls(), 0);
  });

  it("rejects offline resources before the executor runs", async () => {
    const { runtime, calls } = setup({}, {}, [resource("demo/off", "offline")]);
    await assert.rejects(runtime.consult({ resourceId: "demo/off", prompt: "hi" }), /offline/i);
    assert.equal(calls(), 0);
  });

  it("records start and finish events without logging prompt text", async () => {
    const { runtime, trace } = setup({});
    const secretPrompt = "SECRET_PROMPT_BODY_123";
    const result = await runtime.consult({
      resourceId: "demo/flash",
      prompt: secretPrompt,
      taskId: "task-1",
      sessionId: "session-1",
      effort: "high",
    });
    assert.equal(result.summary, "ok");
    const events = trace.read();
    assert.equal(events.length, 2);
    assert.equal(events[0]?.status, "running");
    assert.equal(events[1]?.status, "completed");
    assert.equal(events[1]?.usage?.totalTokens, 10);
    assert.equal(events[1]?.traceId, events[0]?.traceId);
    assert.equal(events[1]?.taskId, "task-1");
    assert.deepEqual(events[1]?.metadata, {
      provider: "demo",
      model: "flash",
      harness: "pi",
      effort: "high",
      timeoutMs: 1_000,
      sessionId: "session-1",
    });
    assert.equal(readFileSync(trace.path, "utf8").includes(secretPrompt), false);
    const stats = summarizeTrace(events);
    assert.equal(stats.get("demo/flash")?.completed, 1);
    assert.equal(stats.get("demo/flash")?.usage.totalTokens, 10);
  });

  it("records failed calls and releases the slot", async () => {
    let shouldFail = true;
    const { runtime, trace } = setup({
      async consult() {
        if (shouldFail) throw new Error("provider down");
        return { summary: "recovered", usage: usage() };
      },
    }, { maxConcurrency: 1 });
    await assert.rejects(runtime.consult({ resourceId: "demo/flash", prompt: "hi" }), /provider down/);
    assert.equal(runtime.budget.active, 0);
    shouldFail = false;
    assert.equal((await runtime.consult({ resourceId: "demo/flash", prompt: "again" })).summary, "recovered");
    const events = trace.read();
    assert.equal(events[1]?.status, "failed");
    assert.equal(events[1]?.metadata?.errorName, "Error");
  });

  it("issues one host receipt per attempt, even on retry, without exposing it to tools or executors", async () => {
    const receipts: InferenceReceipt[] = [];
    let calls = 0;
    const { runtime, trace } = setup({
      async consult(input) {
        assert.equal("onReceipt" in input, false);
        if (++calls === 1) throw new ProviderError("private-provider-error", { statusCode: 503 });
        return { summary: "private-answer", usage: usage() };
      },
    });
    const request = { resourceId: "demo/flash", prompt: "private-prompt", parentSpanId: "logical-1",
      onReceipt: (receipt: InferenceReceipt) => { receipts.push(receipt); throw Error("observer"); } };
    await assert.rejects(runtime.consult(request), /private-provider-error/);
    const result = await runtime.consult(request);
    assert.deepEqual(Object.keys(result).sort(), ["resourceId", "spanId", "summary", "traceId", "usage"]);
    assert.deepEqual(receipts.map(r => r.status), ["failed", "completed"]);
    assert.ok(receipts.every(r => r.parentSpanId === "logical-1"));
    assert.notEqual(receipts[0]!.spanId, receipts[1]!.spanId);
    assert.equal(receipts[0]!.statusCode, 503);
    assert.equal(receipts[0]!.usage, undefined);
    assert.equal(receipts[1]!.spanId, result.spanId);
    assert.equal(receipts[1]!.usage?.totalTokens, result.usage.totalTokens);
    assert.doesNotMatch(JSON.stringify(receipts), /private-|rawUsage|providerField/);
    const events = trace.read();
    const stats = summarizeTrace([...events, ...events]).get(request.resourceId)!;
    assert.equal(stats.requests, 2);
    assert.equal(stats.missingUsageEvents, 1);
    assert.equal(stats.usage.totalTokens, 10);
    assert.equal(runtime.stats().unknownTokenSettlements, 1);
    assert.equal(runtime.stats().tokensSettled, 10);
  });

  it("fails closed on missing dispatch usage under a hard cap, without charging rejected attempts", async () => {
    const { runtime } = setup({ async consult() { throw new Error("no usage"); } }, { maxTokens: 100 });
    const request = { resourceId: "demo/flash", prompt: "test" };
    await assert.rejects(runtime.consult(request), /no usage/);
    await assert.rejects(runtime.consult(request), BudgetExceededError);
    assert.equal(runtime.stats().unknownTokenSettlements, 1);
    assert.equal(runtime.stats().unknownNonCachedTokenSettlements, 1);
    assert.equal(runtime.stats().requestsUsed, 1);
    assert.equal(runtime.stats().outstandingReservations, 0);
  });

  it("retains late usage on cancellation, and runtime reservation settlement is single use", async () => {
    const { runtime, trace } = setup({
      async consult(input) {
        await new Promise(resolve => input.signal.addEventListener("abort", resolve, { once: true }));
        return { summary: "late", usage: usage() };
      },
    });
    const controller = new AbortController();
    const promise = runtime.consult({ resourceId: "demo/flash", prompt: "test", signal: controller.signal });
    controller.abort();
    await assert.rejects(promise, CancelledError);
    assert.equal(trace.read().at(-1)?.status, "cancelled");
    assert.equal(trace.read().at(-1)?.usage?.totalTokens, 10);
    assert.equal(runtime.stats().tokensSettled, 10);
    assert.equal(runtime.stats().active, 0);
    const reservation = runtime.budget.reserve({ tokens: 10 });
    runtime.budget.settleReservation(reservation, usage());
    runtime.budget.settleReservation(reservation, usage());
    assert.equal(runtime.stats().tokensSettled, 20);
    assert.equal(runtime.stats().costSettled, 0.02);
  });

  it("maps timeout to a timeout status and TimeoutError", async () => {
    const { runtime, trace } = setup({
      consult(input) {
        return new Promise((_, reject) => {
          input.signal.addEventListener("abort", () => reject(new Error("aborted by test")));
        });
      },
    });
    await assert.rejects(
      runtime.consult({ resourceId: "demo/flash", prompt: "slow", timeoutMs: 15 }),
      (error: unknown) => error instanceof TimeoutError && error.code === "timeout",
    );
    const completed = trace.read().find((event) => event.status !== "running");
    assert.equal(completed?.status, "timeout");
    assert.equal(runtime.budget.active, 0);
  });

  it("maps external cancellation to cancelled status", async () => {
    const { runtime, trace } = setup({
      consult(input) {
        return new Promise((_, reject) => {
          input.signal.addEventListener("abort", () => reject(new Error("aborted by test")));
        });
      },
    });
    const controller = new AbortController();
    const pending = runtime.consult({ resourceId: "demo/flash", prompt: "cancel me", signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, /cancelled/i);
    assert.equal(trace.read().find((event) => event.status !== "running")?.status, "cancelled");
  });
});

describe("hard constraints", () => {
  it("preserves unknown usage fields and conservatively blocks under a token budget", async () => {
    const normalized = normalizeUsage({ input: 3 });
    assert.equal(normalized.inputTokens, 3);
    assert.equal(normalized.outputTokens, undefined);
    assert.equal(normalized.totalTokens, undefined);
    assert.equal(normalized.costUsd, undefined);
    assert.equal("outputTokens" in normalized, false);
    assert.deepEqual(normalized.rawUsage, { input: 3 });

    let attempts = 0;
    const { runtime } = setup({
      async consult() {
        attempts += 1;
        return { summary: "partial data", usage: normalized };
      },
    }, { maxTokens: 100 });
    const first = await runtime.consult({ resourceId: "demo/flash", prompt: "one" });
    assert.equal(first.usage.totalTokens, undefined);
    assert.equal(runtime.budget.tokensSettled, 0);
    assert.equal(runtime.stats().unknownTokenSettlements, 1);
    assert.equal(runtime.stats().unknownCostSettlements, 1);
    await assert.rejects(
      runtime.consult({ resourceId: "demo/flash", prompt: "two" }),
      (error: unknown) => error instanceof BudgetExceededError && error.message.includes("maxTokens"),
    );
    assert.equal(attempts, 1);
  });

  it("rolls back the slot and request count if trace start cannot be written", async () => {
    let failStart = true;
    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([resource()]),
      executor: {
        async consult() {
          return { summary: "ok", usage: usage() };
        },
        async spawn() {
          throw new Error("unused");
        },
      },
      trace: {
        append(event) {
          if (failStart && event.status === "running") {
            failStart = false;
            throw new Error("disk full");
          }
        },
        read: () => [],
      },
      constraints: {
        maxConcurrency: 1,
        maxRequests: 1,
        maxAgents: 1,
        maxRecursion: 0,
        defaultTimeoutMs: 1_000,
      },
    });
    await assert.rejects(runtime.consult({ resourceId: "demo/flash", prompt: "one" }), /disk full/);
    assert.equal(runtime.budget.active, 0);
    assert.equal(runtime.budget.requestsUsed, 0);
    assert.equal((await runtime.consult({ resourceId: "demo/flash", prompt: "two" })).summary, "ok");
  });

  it("prevents requests past maxRequests", async () => {
    const { runtime, calls } = setup({}, { maxRequests: 1 });
    await runtime.consult({ resourceId: "demo/flash", prompt: "one" });
    await assert.rejects(
      runtime.consult({ resourceId: "demo/flash", prompt: "two" }),
      (error: unknown) => error instanceof BudgetExceededError && error.message.includes("maxRequests"),
    );
    assert.equal(calls(), 1);
  });

  it("stops later calls once settled tokens exceed maxTokens", async () => {
    const { runtime, calls } = setup({}, { maxTokens: 5 });
    await runtime.consult({ resourceId: "demo/flash", prompt: "one" });
    await assert.rejects(
      runtime.consult({ resourceId: "demo/flash", prompt: "two" }),
      (error: unknown) => error instanceof BudgetExceededError && error.message.includes("maxTokens"),
    );
    assert.equal(calls(), 1);
  });

  it("rejects a concurrent call past maxConcurrency", async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const { runtime } = setup({
      async consult() {
        entered.resolve();
        await gate.promise;
        return { summary: "first", usage: usage() };
      },
    }, { maxConcurrency: 1 });
    const first = runtime.consult({ resourceId: "demo/flash", prompt: "hold slot" });
    await entered.promise;
    await assert.rejects(
      runtime.consult({ resourceId: "demo/flash", prompt: "second" }),
      (error: unknown) => error instanceof ConcurrencyLimitError,
    );
    gate.resolve();
    assert.equal((await first).summary, "first");
    assert.equal(runtime.budget.active, 0);
  });
});

describe("agent lifecycle", () => {
  it("spawns asynchronously, supports inspect and wait", async () => {
    const gate = Promise.withResolvers<void>();
    const { runtime, trace } = setup({
      async spawn(input) {
        input.claimRequest();
        await gate.promise;
        return { sessionId: "sess-1", summary: "result", usage: usage(), artifacts: ["a.txt"], evidence: ["e1"], unresolvedIssues: [] };
      },
    });
    const created = runtime.spawn({
      resourceId: "demo/flash",
      objective: "work",
      taskId: "task-a",
      sessionId: "parent-1",
      workspace: "shared",
      tools: ["read"],
    });
    assert.equal(created.status, "running");
    assert.equal(runtime.inspect(created.agentId).status, "running");
    const early = await runtime.wait([created.agentId], { timeoutMs: 5 });
    assert.equal(early[0]?.status, "running");
    gate.resolve();
    const settled = await runtime.wait([created.agentId]);
    assert.equal(settled[0]?.status, "completed");
    assert.equal(settled[0]?.summary, "result");
    assert.equal(settled[0]?.sessionId, "sess-1");
    assert.deepEqual(settled[0]?.artifacts, ["a.txt"]);
    const events = trace.read();
    assert.equal(events.at(-1)?.status, "completed");
    assert.equal(events.at(-1)?.metadata?.parentSessionId, "parent-1");
    assert.equal(events.at(-1)?.metadata?.sessionId, "sess-1");
    assert.equal(events.at(-1)?.metadata?.workspace, "shared");
    assert.deepEqual(events.at(-1)?.metadata?.tools, ["read"]);
    assert.equal("errorName" in (events.at(-1)?.metadata ?? {}), false);
    assert.equal(runtime.budget.active, 0);
  });

  it("reports child session id from onSession and maps failure", async () => {
    const { runtime, trace } = setup({
      async spawn(input) {
        input.claimRequest();
        input.onSession?.("live-session");
        await new Promise((resolve) => setImmediate(resolve));
        throw new Error("child failed");
      },
    });
    const agent = runtime.spawn({ resourceId: "demo/flash", objective: "fail" });
    await runtime.wait([agent.agentId]);
    const view = runtime.inspect(agent.agentId);
    assert.equal(view.status, "failed");
    assert.equal(view.sessionId, "live-session");
    assert.equal(view.errorCode, "executor_error");
    assert.match(view.unresolvedIssues?.[0] ?? "", /child failed/);
    assert.equal(trace.read().at(-1)?.status, "failed");
    assert.equal(trace.read().at(-1)?.usage, undefined);
    assert.equal(trace.read().at(-1)?.metadata?.sessionId, "live-session");
    assert.equal(runtime.budget.active, 0);
  });

  it("cancels a running agent and releases concurrency", async () => {
    const started = Promise.withResolvers<void>();
    const { runtime, trace } = setup({
      spawn(input) {
        input.claimRequest();
        started.resolve();
        return new Promise((_, reject) => {
          input.signal.addEventListener("abort", () => reject(new Error("aborted by test")));
        });
      },
    }, { maxConcurrency: 1 });
    const agent = runtime.spawn({ resourceId: "demo/flash", objective: "long" });
    await started.promise;
    const cancelled = await runtime.cancel(agent.agentId);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(trace.read().at(-1)?.status, "cancelled");
    assert.equal(runtime.budget.active, 0);
    const next = runtime.spawn({ resourceId: "demo/flash", objective: "long again" });
    assert.equal(next.status, "running");
    await runtime.cancel(next.agentId);
  });

  it("enforces maxAgents and marks spawn timeout", async () => {
    const { runtime, trace } = setup({
      spawn(input) {
        input.claimRequest();
        return new Promise((_, reject) => {
          input.signal.addEventListener("abort", () => reject(new Error("aborted by test")));
        });
      },
    }, { maxAgents: 1, defaultTimeoutMs: 20 });
    const agent = runtime.spawn({ resourceId: "demo/flash", objective: "slow" });
    assert.throws(() => runtime.spawn({ resourceId: "demo/flash", objective: "extra" }), BudgetExceededError);
    await runtime.wait([agent.agentId]);
    assert.equal(runtime.inspect(agent.agentId).status, "timeout");
    assert.equal(trace.read().at(-1)?.status, "timeout");
  });

  it("tracks additional child requests through claimRequest", async () => {
    const { runtime } = setup({
      async spawn(input) {
        input.claimRequest();
        input.claimRequest();
        return { sessionId: "s", summary: "ok", usage: {}, artifacts: [], evidence: [], unresolvedIssues: [] };
      },
    }, { maxRequests: 2 });
    const agent = runtime.spawn({ resourceId: "demo/flash", objective: "one" });
    await runtime.wait([agent.agentId]);
    assert.equal(runtime.budget.requestsUsed, 2);
    assert.throws(() => runtime.spawn({ resourceId: "demo/flash", objective: "over" }), BudgetExceededError);
  });
});

describe("Phase 2 observable runtime, control, and experiment-driven fixes", () => {
  it("fails fast on sync permission validation without charging maxAgents or emitting a running span", () => {
    const { runtime, trace, calls } = setup(
      {
        validateSpawn(input) {
          if (input.tools?.includes("bash")) {
            throw new PermissionError("bash denied");
          }
        },
      },
      { maxAgents: 1 },
    );

    assert.throws(
      () => runtime.spawn({ resourceId: "demo/flash", objective: "bad", tools: ["bash"] }),
      PermissionError,
    );
    assert.equal(calls(), 0);
    assert.equal(runtime.budget.agentsSpawned, 0);
    assert.equal(runtime.budget.active, 0);
    const events = trace.read();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "agent_rejected");
    assert.equal(events[0]?.status, "rejected");

    // Agent slot is still available for a valid spawn.
    const valid = runtime.spawn({ resourceId: "demo/flash", objective: "good", tools: ["read"] });
    assert.equal(valid.status, "running");
  });

  it("preserves partial settled usage and partial summary when a spawned agent times out or fails mid-run", async () => {
    const { runtime, trace } = setup(
      {
        spawn(input) {
          input.claimRequest();
          input.onUsage?.({ inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.02 });
          input.onPartialSummary?.("Found root cause in discounts.py:25 before timing out.");
          input.onPartialArtifacts?.(["discounts.py", "/tmp/agent.patch"], ["artifact:patch:1"]);
          return new Promise((_, reject) => {
            input.signal.addEventListener("abort", () => reject(new Error("aborted on timeout")));
          });
        },
      },
      { defaultTimeoutMs: 25 },
    );

    const agent = runtime.spawn({ resourceId: "demo/flash", objective: "slow multi-turn" });
    const [settled] = await runtime.wait([agent.agentId]);
    assert.equal(settled?.status, "timeout");
    assert.equal(settled?.usage?.totalTokens, 150);
    assert.equal(settled?.usageIncomplete, true);
    assert.equal(settled?.summary, "Found root cause in discounts.py:25 before timing out.");
    assert.deepEqual(settled?.artifacts, ["discounts.py", "/tmp/agent.patch"]);
    assert.deepEqual(settled?.evidence, ["artifact:patch:1"]);
    assert.equal(runtime.budget.tokensSettled, 150);
    const last = trace.read().at(-1);
    assert.equal(last?.usage?.totalTokens, 150);
    assert.equal(last?.metadata?.usageIncomplete, true);
    assert.equal(last?.metadata?.failureCategory, "timeout");
  });

  it("reserves concurrent token budgets ahead of settlement and releases on completion", async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const { runtime } = setup(
      {
        async consult() {
          entered.resolve();
          await gate.promise;
          return { summary: "ok", usage: usage(30) };
        },
      },
      { maxConcurrency: 2, maxTokens: 100 },
    );

    const first = runtime.consult({ resourceId: "demo/flash", prompt: "a", maxTokens: 70 });
    await entered.promise;
    assert.equal(runtime.stats().reservedTokens, 70);
    assert.equal(runtime.stats().availableTokens, 30);

    // Second concurrent call wants 50 tokens -> exceeds remaining 30 reserved-adjusted budget.
    await assert.rejects(
      runtime.consult({ resourceId: "demo/flash", prompt: "b", maxTokens: 50 }),
      BudgetExceededError,
    );

    gate.resolve();
    await first;
    assert.equal(runtime.stats().reservedTokens, 0);
    assert.equal(runtime.stats().tokensSettled, 30);
    assert.equal(runtime.stats().availableTokens, 70);
  });

  it("classifies provider protocol/rate-limit failures and updates resource availability", async () => {
    const { runtime, trace } = setup(
      {
        async consult(input) {
          if (input.prompt === "429") throw new ProviderError("HTTP 429 Too Many Requests", { statusCode: 429 });
          if (input.prompt === "404") throw new ProviderError("HTTP 404 protocol not supported", { statusCode: 404 });
          return { summary: "ok", usage: usage() };
        },
      },
      {},
      [resource("demo/flash"), resource("demo/kimi")],
    );

    await assert.rejects(runtime.consult({ resourceId: "demo/flash", prompt: "429" }), ProviderError);
    assert.equal(runtime.listResources().find((r) => r.id === "demo/flash")?.availability.state, "degraded");
    assert.equal(trace.read().at(-1)?.metadata?.failureCategory, "rate_limit");

    // Success restores degraded resource back to available.
    await runtime.consult({ resourceId: "demo/flash", prompt: "ok" });
    assert.equal(runtime.listResources().find((r) => r.id === "demo/flash")?.availability.state, "available");

    // HTTP 404 protocol error marks resource offline until cleared.
    await assert.rejects(runtime.consult({ resourceId: "demo/kimi", prompt: "404" }), ProviderError);
    assert.equal(runtime.listResources().find((r) => r.id === "demo/kimi")?.availability.state, "offline");
    await assert.rejects(runtime.consult({ resourceId: "demo/kimi", prompt: "ok" }), ResourceUnavailableError);
  });

  it("supports send_message to running agents and rejects messages to completed agents", async () => {
    const gate = Promise.withResolvers<void>();
    const received: Array<{ msg: string; mode: string }> = [];
    const { runtime } = setup({
      async spawn(input) {
        input.claimRequest();
        input.onMessageChannel?.({
          send(msg, mode = "followUp") {
            received.push({ msg, mode });
          },
        });
        await gate.promise;
        return { sessionId: "s", summary: "done", usage: usage(), artifacts: [], evidence: [], unresolvedIssues: [] };
      },
    });

    const agent = runtime.spawn({ resourceId: "demo/flash", objective: "work" });
    await new Promise((r) => setImmediate(r));
    const sent = await runtime.sendMessage(agent.agentId, "focus on edge cases", { mode: "steer" });
    assert.equal(sent.delivered, true);
    assert.deepEqual(received, [{ msg: "focus on edge cases", mode: "steer" }]);

    gate.resolve();
    await runtime.wait([agent.agentId]);
    await assert.rejects(runtime.sendMessage(agent.agentId, "too late"), ControlConflictError);
  });

  it("executes transactional handoffs with checkpointing, version checks, and rollback on failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-ho-"));
    tempDirs.push(dir);
    let failSwitch = false;
    const switchedTo: string[] = [];

    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([resource("demo/flash"), resource("demo/kimi")]),
      executor: {
        async consult() {
          return { summary: "ok", usage: usage() };
        },
        async spawn() {
          throw new Error("unused");
        },
      },
      trace: new JsonlTraceRecorder(join(dir, "trace.jsonl")),
      artifacts: new ArtifactStore(join(dir, "artifacts")),
      onHandoff: async (target) => {
        if (failSwitch) throw new Error("provider auth missing");
        switchedTo.push(target.id);
      },
    });

    runtime.control.initializeController("task-1", "demo/flash");
    const first = await runtime.handoff({
      taskId: "task-1",
      targetResourceId: "demo/kimi",
      objective: "Resolve remaining concurrency bug",
      verifiedFacts: ["unit test A passes"],
      unresolvedIssues: ["race on shutdown"],
      returnPolicy: "on_completion",
    });
    assert.equal(first.fromResourceId, "demo/flash");
    assert.equal(first.toResourceId, "demo/kimi");
    assert.equal(first.controlVersion, 2);
    assert.equal(runtime.getControlState("task-1").activeControllerId, "demo/kimi");
    assert.deepEqual(switchedTo, ["demo/kimi"]);

    // Stale expectedControlVersion is rejected.
    await assert.rejects(
      runtime.handoff({
        taskId: "task-1",
        targetResourceId: "demo/flash",
        objective: "stale",
        expectedControlVersion: 1,
      }),
      ControlConflictError,
    );

    // Failed transfer rolls back cleanly to demo/kimi at version 2.
    failSwitch = true;
    await assert.rejects(
      runtime.handoff({
        taskId: "task-1",
        targetResourceId: "demo/flash",
        objective: "rollback test",
      }),
      /provider auth missing/,
    );
    assert.equal(runtime.getControlState("task-1").activeControllerId, "demo/kimi");
    assert.equal(runtime.getControlState("task-1").controlVersion, 2);
    assert.equal(runtime.getControlState("task-1").inTransition, false);
  });

  it("supports setNextEffort and preserves independent conflicting evaluations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-eff-"));
    tempDirs.push(dir);
    let current = "medium";
    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([resource("demo/flash")]),
      executor: {
        async consult() {
          return { summary: "ok", usage: usage() };
        },
        async spawn() {
          throw new Error("unused");
        },
      },
      trace: new JsonlTraceRecorder(join(dir, "trace.jsonl")),
      onSetEffort: (effort) => {
        const prev = current;
        current = effort;
        return prev as any;
      },
    });

    const changed = await runtime.setNextEffort("low", { taskId: "t1", resourceId: "demo/flash" });
    assert.equal(changed.previousEffort, "medium");
    assert.equal(changed.effort, "low");

    runtime.recordEvaluation({ targetId: "t1", outcome: "pass", source: "test", evidenceRefs: ["e1"] });
    runtime.recordEvaluation({ targetId: "t1", outcome: "fail", source: "human", evidenceRefs: ["e2"] });
    const evals = runtime.listEvaluations("t1");
    assert.equal(evals.length, 2);
    assert.equal(evals[0]?.outcome, "pass");
    assert.equal(evals[1]?.outcome, "fail");
  });

  it("supports non_cached token budget basis excluding cacheRead inflation while keeping totalTokens visible", async () => {
    assert.equal(nonCachedTokens({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 10_000, totalTokens: 10_150 }), 150);
    assert.equal(nonCachedTokens({ inputTokens: 100, outputTokens: 50, cacheWriteTokens: 25, cacheReadTokens: 10_000, totalTokens: 10_175 }), 175);
    assert.equal(nonCachedTokens({ inputTokens: 100 }), undefined);

    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-nc-"));
    tempDirs.push(dir);
    let calls = 0;
    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([resource("demo/flash")]),
      executor: {
        async consult() {
          calls += 1;
          return {
            summary: "ok",
            usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 20_000, cacheWriteTokens: 0, totalTokens: 20_150 },
          };
        },
        async spawn() {
          throw new Error("unused");
        },
      },
      trace: new JsonlTraceRecorder(join(dir, "trace.jsonl")),
      constraints: {
        maxConcurrency: 2,
        maxRequests: 10,
        maxAgents: 4,
        maxRecursion: 0,
        maxTokens: 250,
        tokenBudgetBasis: "non_cached",
        defaultTimeoutMs: 1_000,
      },
    });

    // First call uses 150 non-cached tokens (20,150 totalTokens) -> STILL under 250 non_cached cap!
    await runtime.consult({ resourceId: "demo/flash", prompt: "turn 1" });
    assert.equal(runtime.stats().tokensSettled, 20_150);
    assert.equal(runtime.stats().nonCachedTokensSettled, 150);
    assert.equal(runtime.stats().availableTokens, 100);

    // Second call succeeds (total non-cached becomes 300 >= 250), third call is rejected.
    await runtime.consult({ resourceId: "demo/flash", prompt: "turn 2" });
    await assert.rejects(runtime.consult({ resourceId: "demo/flash", prompt: "turn 3" }), BudgetExceededError);
    assert.equal(calls, 2);
  });

  it("shares a single TaskEnvelope across root turns, consults, spawns, and handoffs without resetting budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-env-"));
    tempDirs.push(dir);
    let clock = 10_000;
    const envelope = new TaskEnvelopeTracker(
      {
        taskId: "task-global",
        startedAt: clock,
        deadlineAt: clock + 500,
        limits: {
          maxRequests: 5,
          maxNonCachedTokens: 300,
          resourceLimits: { "demo/pro": { maxRequests: 1 } },
        },
      },
      () => clock,
    );

    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([resource("demo/flash"), resource("demo/pro")]),
      executor: {
        async consult({ resource: res }) {
          return {
            summary: `from ${res.id}`,
            usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 5_000, cacheWriteTokens: 0, totalTokens: 5_100 },
          };
        },
        async spawn() {
          throw new Error("unused");
        },
      },
      trace: new JsonlTraceRecorder(join(dir, "trace.jsonl")),
      envelope,
      now: () => clock,
    });

    // Root turn consumes 100 non-cached tokens.
    envelope.recordRequest("demo/flash", "root");
    envelope.recordUsage("demo/flash", { inputTokens: 70, outputTokens: 30, cacheReadTokens: 1000, totalTokens: 1100 });
    // Consult on scarce demo/pro consumes 100 non-cached tokens (total 200) and uses demo/pro's 1 request cap.
    await runtime.consult({ resourceId: "demo/pro", prompt: "check" });
    assert.equal(envelope.snapshot().requests, 2);
    assert.equal(envelope.snapshot().nonCachedTokens, 200);
    // Second consult on demo/pro hits per-resource cap.
    await assert.rejects(runtime.consult({ resourceId: "demo/pro", prompt: "again" }), BudgetExceededError);

    // Handoff succeeds while under global cap and NEVER resets accumulated envelope consumption.
    runtime.control.initializeController("task-global", "demo/flash");
    await runtime.handoff({
      taskId: "task-global",
      targetResourceId: "demo/flash",
      objective: "continue work",
      expectedControlVersion: 1,
    });
    assert.equal(envelope.snapshot().nonCachedTokens, 200);

    // Next consult on demo/flash brings nonCachedTokens to 300 -> subsequent call blocked.
    await runtime.consult({ resourceId: "demo/flash", prompt: "step 2" });
    await assert.rejects(runtime.consult({ resourceId: "demo/flash", prompt: "step 3" }), BudgetExceededError);

    // Deadline expiry rejects via TimeoutError.
    const timedEnvelope = new TaskEnvelopeTracker(
      { taskId: "task-dl", startedAt: clock, deadlineAt: clock + 100, limits: {} },
      () => clock,
    );
    assert.equal(timedEnvelope.capTimeoutMs(500), 100);
    clock += 120;
    assert.throws(() => timedEnvelope.capTimeoutMs(500), TimeoutError);
  });

  it("enforces allowedProviders on ContextPack and ArtifactRef across spawn_agent and handoff (v0.7 §10.2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-xprov-"));
    tempDirs.push(dir);
    const artifacts = new ArtifactStore(join(dir, "artifacts"));
    const { pack } = artifacts.saveContextPack({
      repositoryRevision: "abc123",
      relevantFiles: [{ path: "secret.py" }],
      relevantSymbols: [],
      findings: [{ claim: "Proprietary logic", evidenceRefs: ["file:secret.py"] }],
      constraints: [],
      hypotheses: [],
      unknowns: [],
      omittedAreas: [],
      allowedProviders: ["Proxy"],
    });
    const restrictedArtifact = artifacts.writeTextArtifact({
      id: "art-proxy-only",
      kind: "report",
      filename: "restricted.txt",
      content: "proxy-only notes",
      allowedProviders: ["Proxy"],
    });

    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([resource("USTC/flash"), resource("Proxy/pro")]),
      executor: {
        async consult() {
          throw new Error("unused");
        },
        async spawn({ resource: res }) {
          return { sessionId: "s", summary: `ok ${res.id}`, artifacts: [], evidence: [], unresolvedIssues: [], usage: usage(10) };
        },
      },
      trace: new JsonlTraceRecorder(join(dir, "trace.jsonl")),
      artifacts,
    });

    // Disallowed provider USTC is blocked on spawn (contextPackId AND artifactRefs) AND handoff!
    assert.throws(
      () => runtime.spawn({ resourceId: "USTC/flash", objective: "read", context: { contextPackId: pack.id } }),
      PermissionError,
    );
    assert.throws(
      () => runtime.spawn({ resourceId: "USTC/flash", objective: "read", context: { artifactRefs: [restrictedArtifact.id] } }),
      PermissionError,
    );
    runtime.control.initializeController("task-xprov", "Proxy/pro");
    await assert.rejects(
      runtime.handoff({
        taskId: "task-xprov",
        targetResourceId: "USTC/flash",
        objective: "leak pack",
        contextPackId: pack.id,
      }),
      PermissionError,
    );
    await assert.rejects(
      runtime.handoff({
        taskId: "task-xprov",
        targetResourceId: "USTC/flash",
        objective: "leak art",
        artifactRefs: [restrictedArtifact.id],
      }),
      PermissionError,
    );

    // Authorized provider Proxy succeeds cleanly.
    const okAgent = runtime.spawn({
      resourceId: "Proxy/pro",
      objective: "allowed",
      context: { contextPackId: pack.id, artifactRefs: [restrictedArtifact.id] },
    });
    const [done] = await runtime.wait([okAgent.agentId]);
    assert.equal(done?.status, "completed");
  });

  it("tracks observed p50/p90 latency and preserves simulated latency overrides on ResourceRegistry (v0.8 §11.2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-v08-lat-"));
    tempDirs.push(dir);
    const base = [resource("USTC/flash"), resource("Proxy/pro")];
    base[1]!.latency = { p50Ms: 9000, p90Ms: 15000, sampleSize: 10, source: "configured", simulated: true };
    const registry = new ResourceRegistry(base);
    registry.hydrateLatencies(new Map([["USTC/flash", [400, 500, 600, 700, 1200]]]));
    registry.recordLatency("USTC/flash", 800);
    registry.recordLatency("Proxy/pro", 100);

    const flash = registry.get("USTC/flash");
    const pro = registry.get("Proxy/pro");
    assert.equal(flash.latency?.sampleSize, 6);
    assert.equal(flash.latency?.p50Ms, 600);
    assert.equal(flash.latency?.p90Ms, 1200);
    assert.equal(flash.latency?.source, "observed");
    // Simulated experimental latency is preserved rather than silently overwritten.
    assert.equal(pro.latency?.simulated, true);
    assert.equal(pro.latency?.p50Ms, 9000);
  });

  it("enforces v1.0 handoff return contracts, single pending return, deduplication, and stale writer checks (Round 023)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-r023-state-"));
    tempDirs.push(dir);
    const trace = new JsonlTraceRecorder(join(dir, "trace.jsonl"));
    const artifacts = new ArtifactStore(join(dir, "artifacts"));
    let nowMs = 1_000;
    const envelope = new TaskEnvelopeTracker(
      {
        taskId: "t-r023",
        startedAt: nowMs,
        deadlineAt: nowMs + 60_000,
        limits: {
          maxRequests: 10,
          resourceLimits: {
            "demo/flash": { maxRequests: 1 },
          },
        },
      },
      () => nowMs,
    );
    const switches: Array<{ to: string; effort?: string }> = [];
    let rejectReturnHost = false;

    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([resource("demo/astra"), resource("demo/flash"), resource("demo/other")]),
      executor: {
        async consult() {
          return { summary: "ok", usage: usage(10) };
        },
        async spawn() {
          throw new Error("unused");
        },
      },
      trace,
      artifacts,
      envelope,
      recoveryLimit: 1,
      now: () => nowMs,
      onHandoff: async (target, _cp, req) => {
        switches.push({ to: target.id, ...(req.targetEffort ? { effort: req.targetEffort } : {}) });
      },
      onHandoffReturn: async (target, pending) => {
        if (rejectReturnHost) throw new Error("host refused setModel");
        switches.push({ to: target.id, ...(pending.returnToEffort ? { effort: pending.returnToEffort } : {}) });
      },
    });

    runtime.control.initializeController("t-r023", "demo/astra");

    // 1. Commit handoff astra -> flash with on_failure returnPolicy
    const ho = await runtime.handoff({
      taskId: "t-r023",
      targetResourceId: "demo/flash",
      objective: "fix module",
      fromEffort: "medium",
      targetEffort: "low",
      returnPolicy: "on_failure",
    });
    assert.equal(ho.controlVersion, 2);
    assert.equal(runtime.getControlState("t-r023").pendingReturn?.returnToResourceId, "demo/astra");
    assert.equal(runtime.getControlState("t-r023").pendingReturn?.returnToEffort, "medium");

    // 2. Stale controller/version write rejected
    assert.throws(() => runtime.control.assertActiveController("t-r023", 1, "demo/astra"), ControlConflictError);
    assert.throws(() => runtime.control.assertActiveController("t-r023", 2, "demo/astra"), ControlConflictError);
    runtime.control.assertActiveController("t-r023", 2, "demo/flash");

    // 3. Nested auto-return or redirecting to a third resource is rejected BEFORE execution without overwriting pendingReturn
    await assert.rejects(
      runtime.handoff({
        taskId: "t-r023",
        targetResourceId: "demo/other",
        objective: "nested",
        returnPolicy: "on_failure",
      }),
      ControlConflictError,
    );
    assert.equal(runtime.getControlState("t-r023").activeControllerId, "demo/flash");
    assert.equal(runtime.getControlState("t-r023").controlVersion, 2);
    assert.equal(runtime.getControlState("t-r023").pendingReturn?.returnToResourceId, "demo/astra");

    // 4. Target-specific resource limit hit on flash still allows return to astra (which still has budget!)
    envelope.recordRequest("demo/flash", "root");
    assert.equal(envelope.canResourceProceed("demo/flash", "root").ok, false);
    assert.equal(
      TaskEnvelopeTracker.classifyLimitError(
        new BudgetExceededError("envelope.resource.demo/flash.maxRequests"),
        "demo/flash",
      ),
      "resource_budget",
    );
    assert.equal(envelope.canResourceProceed("demo/astra", "root").ok, true);

    // 5. Wrong trigger (on_completion) does not trigger on_failure policy
    const wrongTrigger = await runtime.returnHandoff({
      taskId: "t-r023",
      trigger: "on_completion",
      terminalEventKey: "ev-complete-1",
    });
    assert.equal(wrongTrigger.returned, false);
    if (!wrongTrigger.returned) assert.equal(wrongTrigger.reason, "policy_not_triggered");

    // 6. Cancelled terminal failure MUST suppress return and record 'cancelled'
    const cancelledRet = await runtime.returnHandoff({
      taskId: "t-r023",
      trigger: "on_failure",
      terminalEventKey: "ev-cancel-1",
      cancelled: true,
    });
    assert.equal(cancelledRet.returned, false);
    if (!cancelledRet.returned) assert.equal(cancelledRet.reason, "cancelled");

    // 7. Duplicate terminalEventKey is deduplicated
    const dupCancel = await runtime.returnHandoff({
      taskId: "t-r023",
      trigger: "on_failure",
      terminalEventKey: "ev-cancel-1",
      cancelled: false,
    });
    assert.equal(dupCancel.returned, false);
    if (!dupCancel.returned) assert.equal(dupCancel.reason, "duplicate_terminal_event");

    // 8. Host rejection rolls back control state cleanly and leaves a checkpoint
    rejectReturnHost = true;
    const hostFail = await runtime.returnHandoff({
      taskId: "t-r023",
      trigger: "on_failure",
      terminalEventKey: "ev-host-fail",
      failureReason: "HTTP 503 exhausted",
    });
    assert.equal(hostFail.returned, false);
    if (!hostFail.returned) {
      assert.equal(hostFail.reason, "host_rejected");
      assert.ok(hostFail.checkpointId);
    }
    assert.equal(runtime.getControlState("t-r023").controlVersion, 2);
    assert.equal(runtime.getControlState("t-r023").activeControllerId, "demo/flash");

    // 9. Successful automatic return commits version 3, restores effort, clears pendingReturn, and does not reset envelope
    rejectReturnHost = false;
    const okRet = await runtime.returnHandoff({
      taskId: "t-r023",
      trigger: "on_failure",
      terminalEventKey: "ev-503-terminal",
      failureReason: "API error (503)",
      failureCategory: "provider_error",
    });
    assert.equal(okRet.returned, true);
    if (okRet.returned) {
      assert.equal(okRet.fromControlVersion, 2);
      assert.equal(okRet.controlVersion, 3);
      assert.equal(okRet.toResourceId, "demo/astra");
      assert.equal(okRet.restoredEffort, "medium");
      assert.equal(okRet.recoveryCount, 1);
    }
    const postState = runtime.getControlState("t-r023");
    assert.equal(postState.activeControllerId, "demo/astra");
    assert.equal(postState.pendingReturn, undefined);
    assert.equal(postState.recoveryCount, 1);
    assert.equal(envelope.snapshot().requests, 1); // Envelope was NOT reset!

    // 10. Second automatic recovery on same task hits recovery_limit_reached (limit=1)
    const ho2 = await runtime.handoff({
      taskId: "t-r023",
      targetResourceId: "demo/other",
      objective: "second attempt",
      returnPolicy: "on_failure",
    });
    assert.equal(ho2.controlVersion, 4);
    const secondRecovery = await runtime.returnHandoff({
      taskId: "t-r023",
      trigger: "on_failure",
      terminalEventKey: "ev-second-fail",
    });
    assert.equal(secondRecovery.returned, false);
    if (!secondRecovery.returned) assert.equal(secondRecovery.reason, "recovery_limit_reached");

    // 11. Revocation blocks return with permission_denied; deadline blocks with deadline_exceeded
    const rt2 = new ComputeRuntime({
      registry: new ResourceRegistry([resource("demo/astra"), resource("demo/flash")]),
      executor: {
        async consult() {
          return { summary: "ok", usage: usage(10) };
        },
        async spawn() {
          throw new Error("unused");
        },
      },
      trace,
      envelope: new TaskEnvelopeTracker(
        { taskId: "t-revoke", startedAt: 1_000, deadlineAt: 2_000, limits: {} },
        () => nowMs,
      ),
      now: () => nowMs,
    });
    rt2.control.initializeController("t-revoke", "demo/astra");
    await rt2.handoff({ taskId: "t-revoke", targetResourceId: "demo/flash", objective: "work", returnPolicy: "on_failure" });
    rt2.revokeResource("demo/astra");
    const revokedRet = await rt2.returnHandoff({
      taskId: "t-revoke",
      trigger: "on_failure",
      terminalEventKey: "ev-revoked",
    });
    assert.equal(revokedRet.returned, false);
    if (!revokedRet.returned) assert.equal(revokedRet.reason, "permission_denied");

    // Deadline check on fresh task
    const rt3 = new ComputeRuntime({
      registry: new ResourceRegistry([resource("demo/astra"), resource("demo/flash")]),
      executor: {
        async consult() {
          return { summary: "ok", usage: usage(10) };
        },
        async spawn() {
          throw new Error("unused");
        },
      },
      trace,
      envelope: new TaskEnvelopeTracker(
        { taskId: "t-deadline", startedAt: 1_000, deadlineAt: 2_000, limits: {} },
        () => nowMs,
      ),
      now: () => nowMs,
    });
    rt3.control.initializeController("t-deadline", "demo/astra");
    await rt3.handoff({ taskId: "t-deadline", targetResourceId: "demo/flash", objective: "work", returnPolicy: "on_failure" });
    nowMs = 5_000; // Past global deadline
    const expiredRet = await rt3.returnHandoff({
      taskId: "t-deadline",
      trigger: "on_failure",
      terminalEventKey: "ev-deadline",
    });
    assert.equal(expiredRet.returned, false);
    if (!expiredRet.returned) assert.equal(expiredRet.reason, "deadline_exceeded");
  });
});
