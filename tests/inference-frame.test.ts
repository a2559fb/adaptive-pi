import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { Type } from "typebox";
import { loadFeatureConfiguration } from "../src/config.ts";
import { ArtifactStore } from "../src/context/context-pack.ts";
import { MemoryAggregation } from "../src/memory/aggregation.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { replayTeamTimeline } from "../src/runtime/peer-mailbox.ts";
import { PermissionError } from "../src/errors.ts";
import { ResourceRegistry, type ComputeResource } from "../src/resources/registry.ts";
import { ComputeRuntime } from "../src/runtime/agent-manager.ts";
import type { ComputeExecutor, ConsultInput, SpawnInput } from "../src/runtime/executor.ts";
import {
  DEFAULT_FRAME_MAX_TOKENS,
  DEFAULT_FRAME_TIMEOUT_MS,
  InferenceFrameRunner,
  MAX_FRAME_FILES,
  MAX_FRAME_TIMEOUT_MS,
  loadFrameFiles,
  validateFrameOutput,
  type FrameConsultInput,
  type InferenceFrameRequest,
  type InferenceFrameRuntime,
} from "../src/runtime/inference-frame.ts";
import { TaskEnvelopeTracker } from "../src/runtime/task-envelope.ts";
import { JsonlTraceRecorder, summarizeTrace } from "../src/telemetry/trace.ts";
import { CancelledError } from "../src/errors.ts";

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "frame-test-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.ts"), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"), "utf8");
  writeFileSync(join(dir, "secret.txt"), "SECRET\n", "utf8");
  return dir;
}

function request(overrides: Partial<InferenceFrameRequest> = {}): InferenceFrameRequest {
  return {
    resourceId: "demo/flash",
    files: [{ path: "src/a.ts", startLine: 2, endLine: 5 }],
    objective: "Extract invariants",
    contract: "invariants",
    maxTokens: 512,
    timeoutMs: 5_000,
    ...overrides,
  };
}

it("043: config default-off flag and frame path/symlink boundaries", t => {
  assert.equal(loadFeatureConfiguration({}).compute.inferenceFrames, false);
  assert.equal(loadFeatureConfiguration({ ADAPTIVE_PI_INFERENCE_FRAMES: "1" }).compute.inferenceFrames, true);
  assert.throws(() => loadFeatureConfiguration({ ADAPTIVE_PI_INFERENCE_FRAMES: "yes" }));
  const cwd = workspace();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const loaded = loadFrameFiles(cwd, [{ path: "src/a.ts", startLine: 2, endLine: 4 }]);
  assert.equal(loaded.files[0]?.content, "line 2\nline 3\nline 4");
  assert.equal(loaded.files[0]?.startLine, 2);
  assert.equal(loaded.files[0]?.endLine, 4);
  assert.throws(() => loadFrameFiles(cwd, [{ path: "../outside.ts" }]), (e: unknown) => e instanceof PermissionError);
  assert.throws(() => loadFrameFiles(cwd, [{ path: "/etc/passwd" }]), (e: unknown) => e instanceof PermissionError);
  assert.throws(() => loadFrameFiles(cwd, [{ path: ".git/config" }]), (e: unknown) => e instanceof PermissionError);
  symlinkSync(join(cwd, "src", "a.ts"), join(cwd, "link.ts"));
  assert.throws(() => loadFrameFiles(cwd, [{ path: "link.ts" }]), (e: unknown) => e instanceof PermissionError);
  assert.throws(() => loadFrameFiles(cwd, []));
  const truncated = loadFrameFiles(cwd, [{ path: "src/a.ts", startLine: 1, endLine: 999 }]);
  assert.ok(truncated.files[0]!.endLine <= 20);
  assert.equal(validateFrameOutput("invariants", { findings: [{ claim: "x", evidenceRefs: ["src/a.ts:2"] }] }).valid, true);
  assert.equal(validateFrameOutput("invariants", { findings: [] }).valid, false);
  assert.equal(MAX_FRAME_FILES, 8);
  assert.equal(MAX_FRAME_TIMEOUT_MS, 90_000);
  assert.equal(DEFAULT_FRAME_TIMEOUT_MS, 75_000);
  assert.equal(DEFAULT_FRAME_MAX_TOKENS, 6_000);
  assert.equal(validateFrameOutput("custom_schema", { value: 3 }, Type.Object({ value: Type.Integer() })).valid, true);
  assert.equal(validateFrameOutput("custom_schema", { value: "x" }, Type.Object({ value: Type.Integer() })).valid, false);
});

it("043: bounded frame returns TypeBox-validated ContextPack, meteredIO and contract status", async t => {
  const cwd = workspace();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const seen: FrameConsultInput[] = [];
  const runtime: InferenceFrameRuntime = {
    async consult(input: FrameConsultInput) {
      seen.push(input);
      return {
        summary: JSON.stringify({
          verdict: undefined,
          findings: [{ claim: "value never negated", evidenceRefs: ["src/a.ts:2"], epistemicStatus: "observed" }],
          constraints: ["limit >= 0"],
          unknowns: ["callers not shown"],
        }),
        usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 700, cacheWriteTokens: 0, totalTokens: 950, costUsd: 0.003 },
      };
    },
  };
  const artifactsDir = mkdtempSync(join(tmpdir(), "frame-artifacts-"));
  t.after(() => rmSync(artifactsDir, { recursive: true, force: true }));
  const runner = new InferenceFrameRunner({
    cwd,
    runtime,
    now: (() => { let n = 1000; return () => (n += 25); })(),
  });
  const result = await runner.run(request());
  assert.equal(result.contractStatus, "valid");
  assert.equal(result.callsUsed, 1);
  assert.equal(result.pack.findings.length, 1);
  assert.deepEqual(result.pack.constraints, ["limit >= 0"]);
  assert.equal(result.pack.relevantFiles[0]?.path, "src/a.ts");
  assert.equal(result.meteredIO.nonCachedTokens, 250);
  assert.equal(result.meteredIO.cacheReadTokens, 700);
  assert.match(result.brief, /ContextPack/);
  assert.equal(seen[0]?.maxTokens, 512);
  assert.equal(seen[0]?.timeoutMs, 5_000);
  const capped = await new InferenceFrameRunner({ cwd, runtime }).run(request({ timeoutMs: 999_999 }));
  assert.equal(capped.timeoutMs, 90_000);
  assert.equal(seen.at(-1)?.timeoutMs, 90_000);
  assert.match(seen[0]?.prompt ?? "", /line 2/);
  assert.doesNotMatch(seen[0]?.prompt ?? "", /line 10/);
  assert.equal(seen[0]?.systemPrompt?.includes("no tools"), true);

  // Invalid contract is explicit, never thrown away as success.
  const invalidRuntime: InferenceFrameRuntime = {
    async consult() {
      return { summary: JSON.stringify({ nope: true }),
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
    },
  };
  const invalid = await new InferenceFrameRunner({ cwd, runtime: invalidRuntime }).run(request());
  assert.equal(invalid.contractStatus, "invalid");
  assert.ok(invalid.contractErrors?.length);
  assert.ok(invalid.pack.unknowns.some((u) => u.startsWith("contract_invalid:")));

  // Save ContextPack into ArtifactStore when runtime provides one.
  const store = new ArtifactStore(artifactsDir);
  const withArtifacts = await new InferenceFrameRunner({
    cwd,
    runtime: { ...runtime, artifacts: store },
  }).run(request());
  assert.ok(withArtifacts.artifactRef?.startsWith("ctxpack:"));
  assert.ok(store.getContextPack(withArtifacts.pack.id));
});

it("043: concurrent cancellation settles shared TaskEnvelope with explicit unknown metering", async t => {
  const cwd = workspace();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const traceDir = mkdtempSync(join(tmpdir(), "frame-trace-"));
  t.after(() => rmSync(traceDir, { recursive: true, force: true }));
  const resource: ComputeResource = {
    id: "demo/flash", provider: "demo", model: "flash", harness: "pi",
    capabilities: { contextWindow: 8000, maxOutputTokens: 1000, modalities: ["text"], toolCalling: true },
    availability: { state: "available" }, quota: { type: "subscription", confidence: "unknown" },
  };
  let started = 0;
  const executor: ComputeExecutor = {
    consult(input: ConsultInput) {
      started += 1;
      return new Promise((_, reject) => {
        input.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    async spawn(_input: SpawnInput) { throw new Error("unused"); },
  };
  const envelope = new TaskEnvelopeTracker({
    taskId: "task-frame", startedAt: Date.now(), deadlineAt: Date.now() + 300_000,
    limits: { maxRequests: 8, maxConcurrency: 4, maxNonCachedTokens: 10_000 },
  });
  const trace = new JsonlTraceRecorder(join(traceDir, "trace.jsonl"));
  const runtime = new ComputeRuntime({
    registry: new ResourceRegistry([resource]),
    executor,
    trace,
    envelope,
    constraints: { maxConcurrency: 4, maxRequests: 8, maxAgents: 4, maxRecursion: 0, defaultTimeoutMs: 5_000 },
  });
  const runner = new InferenceFrameRunner({ cwd, runtime });
  const controller = new AbortController();
  const promises = Array.from({ length: 4 }, (_, i) =>
    runner.run(request({ objective: `frame ${i}` }), { taskId: "task-frame", sessionId: "task-frame", signal: controller.signal }));
  while (started < 4) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(envelope.snapshot().reservedRequests, 4);
  controller.abort();
  const settled = await Promise.allSettled(promises);
  assert.ok(settled.every((item) => item.status === "rejected" && item.reason instanceof CancelledError));
  const snap = envelope.snapshot();
  assert.equal(snap.reservedRequests, 0);
  assert.equal(snap.reservedNonCachedTokens, 0);
  assert.equal(snap.requests, 4);
  assert.equal(snap.childRequests, 4);
  assert.equal(snap.unknownTokenEvents, 4);
  const events = trace.read();
  const frameEvents = events.filter(e => e.type === "inference_frame");
  assert.equal(frameEvents.length, 4);
  assert.equal(new Set(frameEvents.map(e => e.metadata?.inferenceSpanId)).size, 4);
  for (const e of frameEvents) {
    assert.equal(e.status, "cancelled");
    assert.equal(e.metadata?.failureCategory, "cancelled");
    assert.equal(e.metadata?.usageUnknown, true);
    assert.equal(e.metadata?.callsUsed, 1);
    const dispatch = events.find(d => d.status === "cancelled" && d.spanId === e.metadata?.inferenceSpanId);
    assert.equal(dispatch?.parentSpanId, e.spanId);
    assert.equal(dispatch?.traceId, e.traceId);
  }
  assert.equal(runtime.stats().unknownTokenSettlements, 4);
  assert.equal(runtime.stats().unknownCostSettlements, 4);
  assert.equal(summarizeTrace(events).get(resource.id)?.missingUsageEvents, 4);
  assert.equal(replayTeamTimeline(events).missingUsageEvents, 4);
});

it("043: successful frame charges shared envelope atomically and settles usage", async t => {
  const cwd = workspace();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const traceDir = mkdtempSync(join(tmpdir(), "frame-trace-ok-"));
  t.after(() => rmSync(traceDir, { recursive: true, force: true }));
  const resource: ComputeResource = {
    id: "demo/flash", provider: "demo", model: "flash", harness: "pi",
    capabilities: { contextWindow: 8000, maxOutputTokens: 1000, modalities: ["text"], toolCalling: true },
    availability: { state: "available" }, quota: { type: "subscription", confidence: "unknown" },
  };
  const envelope = new TaskEnvelopeTracker({
    taskId: "t-ok", startedAt: Date.now(), deadlineAt: Date.now() + 300_000,
    limits: { maxRequests: 3, maxNonCachedTokens: 5_000 },
  });
  const trace = new JsonlTraceRecorder(join(traceDir, "trace.jsonl"));
  const store = new MemoryStore(":memory:");
  t.after(() => store.close());
  const runtime = new ComputeRuntime({
    registry: new ResourceRegistry([resource]),
    executor: {
      async consult() {
        return { summary: JSON.stringify({ findings: [{ claim: "inv", evidenceRefs: ["src/a.ts:2"] }] }),
          usage: { inputTokens: 300, outputTokens: 100, cacheReadTokens: 900, totalTokens: 1300, costUsd: 0.004 } };
      },
      async spawn() { throw new Error("unused"); },
    },
    trace,
    onTraceEvent: event => store.upsertEventIndex(event, { projectId: "p" }),
    envelope,
    constraints: { maxConcurrency: 2, maxRequests: 4, maxAgents: 2, maxRecursion: 0, defaultTimeoutMs: 5_000 },
  });
  const runner = new InferenceFrameRunner({ cwd, runtime });
  const result = await runner.run(request(), { taskId: "t-ok" });
  assert.equal(result.contractStatus, "valid");
  assert.equal(result.meteredIO.nonCachedTokens, 400);
  const snap = envelope.snapshot();
  assert.equal(snap.reservedRequests, 0);
  assert.equal(snap.requests, 1);
  assert.equal(snap.nonCachedTokens, 400);
  assert.equal(snap.totalTokens, 1300);
  const events = trace.read();
  const summary = events.find(e => e.type === "inference_frame")!;
  const dispatch = events.find(e => e.type === "inference" && e.status === "completed")!;
  assert.equal(summary.spanId, result.frameId);
  assert.equal(summary.metadata?.inferenceSpanId, dispatch.spanId);
  assert.equal(summary.metadata?.usageAccounting, "summary");
  assert.deepEqual(summary.usage, dispatch.usage); // still available for 043-style diagnostics
  const replayed = [...events, dispatch, summary];
  const stats = summarizeTrace(replayed).get(resource.id)!;
  assert.equal(stats.requests, snap.requests);
  assert.equal(stats.usage.totalTokens, snap.totalTokens);
  assert.equal(stats.usage.costUsd, snap.costUsd);
  const timeline = replayTeamTimeline(replayed);
  assert.equal(timeline.tokensByResource[resource.id], 400);
  assert.equal(timeline.costByResourceUsd[resource.id], snap.costUsd);
  const aggregate = new MemoryAggregation(store);
  const access = { actorType: "model", projectId: "p" } as const;
  const totals = aggregate.aggregate({}, access);
  assert.equal(totals.denominator, 1);
  assert.ok("totalTokensSum" in totals.buckets[0]! && totals.buckets[0].totalTokensSum === 1300);
  assert.equal(aggregate.resourceLatencySamples({ projectId: "p" }).get(resource.id)?.length, 1);
  assert.equal(aggregate.aggregate({ filters: { type: "inference_frame" } }, access).denominator, 1);
  // Fourth request exceeds the cap: a preflight rejection is not a dispatch.
  await runner.run(request(), { taskId: "t-ok" });
  await runner.run(request(), { taskId: "t-ok" });
  await assert.rejects(() => runner.run(request(), { taskId: "t-ok" }), /maxRequests/);
  assert.equal(envelope.snapshot().requests, 3);
  const last = trace.read().at(-1)!;
  assert.equal(last.status, "rejected");
  assert.equal(last.metadata?.failureCategory, "budget_exceeded");
  assert.equal(last.metadata?.callsUsed, 0);
  assert.equal(last.metadata?.usageUnknown, false);
  assert.equal(last.metadata?.inferenceSpanId, undefined);
  assert.equal(summarizeTrace(trace.read()).get(resource.id)?.requests, 3);
  assert.equal(runtime.stats().unknownTokenSettlements, 0);
});
