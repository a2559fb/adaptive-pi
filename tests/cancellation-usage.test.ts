import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PiExecutor } from "../src/adapters/pi-session.ts";
import { BudgetExceededError, CancelledError } from "../src/errors.ts";
import { ResourceRegistry, type ComputeResource } from "../src/resources/registry.ts";
import { ComputeRuntime } from "../src/runtime/agent-manager.ts";
import type { ComputeExecutor } from "../src/runtime/executor.ts";
import { PeerMailboxCoordinator } from "../src/runtime/peer-mailbox.ts";
import { PeerSnapshot } from "../src/runtime/peer-snapshot.ts";
import { TaskEnvelopeTracker } from "../src/runtime/task-envelope.ts";
import { hasMeteredTokens, terminalCompletionsUsage, terminalResponsesUsage, type UsageRecord } from "../src/telemetry/usage.ts";
import { JsonlTraceRecorder } from "../src/telemetry/trace.ts";

const resource: ComputeResource = {
  id: "USTC/flash", provider: "USTC", model: "flash", harness: "pi",
  capabilities: { contextWindow: 128_000, maxOutputTokens: 8_192, modalities: ["text"], toolCalling: true },
  availability: { state: "available" }, quota: { type: "subscription", status: "unknown", confidence: "exact" },
};

it("cancellation receipts validate counters rather than treating missing or zero usage as measured", () => {
  const r = terminalResponsesUsage({ type: "response.completed", response: { status: "completed", usage: {
    input_tokens: 12, output_tokens: 3, total_tokens: 15,
    input_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 },
  } } });
  assert.equal(r?.inputTokens, 9); assert.equal(r?.cacheReadTokens, 2); assert.equal(r?.cacheWriteTokens, 1);
  assert.equal(r?.totalTokens, 15); assert.equal(r?.costUsd, undefined); assert.equal(hasMeteredTokens(r!), true);
  assert.equal(terminalResponsesUsage({ type: "response.incomplete", response: { status: "incomplete", usage: {} } }), undefined);
  assert.equal(terminalResponsesUsage({ type: "response.completed", response: { status: "completed", usage: {
    input_tokens: 2, output_tokens: 3, total_tokens: 9,
  } } }), undefined);
  assert.equal(terminalResponsesUsage({ type: "response.completed", response: { status: "completed", usage: {
    input_tokens: 0, output_tokens: 0, total_tokens: 0,
  } } }), undefined);
  const c = terminalCompletionsUsage({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3,
    prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 } } });
  assert.deepEqual({ ...c, rawUsage: undefined }, { inputTokens: 9, outputTokens: 3, cacheReadTokens: 2,
    cacheWriteTokens: 1, totalTokens: 15, rawUsage: undefined });
  assert.equal(terminalCompletionsUsage({ usage: { prompt_tokens: 2, completion_tokens: 0,
    prompt_tokens_details: { cached_tokens: 3 } } }), undefined);
  assert.equal(hasMeteredTokens({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }), false);
  assert.equal(hasMeteredTokens({ inputTokens: 2, outputTokens: 0, totalTokens: 2 }), true);
  assert.equal(hasMeteredTokens({ inputTokens: 2, outputTokens: 0, totalTokens: 9 }), false);
});

async function localExecutor(dir: string, port: number, api: Api, peerSnapshot?: PeerSnapshot) {
  const agentDir = join(dir, "agent");
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  const model: Model<Api> = { id: "flash", name: "flash", api, provider: "USTC",
    baseUrl: `http://127.0.0.1:${port}/v1`, reasoning: true, input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 8_192 };
  modelRuntime.registerProvider("USTC", { baseUrl: model.baseUrl, apiKey: "local-test", api,
    models: [{ ...model, thinkingLevelMap: { low: "low" } } as never] });
  return new PiExecutor({ peerSnapshot, modelRegistry: modelRuntime as never,
    models: [model], cwd: dir, agentDir, modelRuntime });
}

it("ordinary Pi tool loop: failed admission sends nothing; two admitted turns settle exactly twice", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-tool-loop-"));
  writeFileSync(join(dir, "public.txt"), "LOCAL_TEST_VALUE");
  const payloads: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    payloads.push(body);
    const tool = payloads.length === 1;
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: "read_one", type: "function",
      function: { name: "read", arguments: '{"path":"public.txt"}' } }] } : { role: "assistant", content: "done" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }]) {
      res.write(`data: ${JSON.stringify({ id: `chat_${payloads.length}`, object: "chat.completion.chunk", model: "flash", created: 1, ...chunk })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const executor = await localExecutor(dir, address.port, "openai-completions");
  await assert.rejects(executor.spawn({ agentId: "denied", resource, objective: "inspect", workspace: "readonly",
    signal: new AbortController().signal, claimRequest() { throw new BudgetExceededError("denied"); } }), BudgetExceededError);
  assert.equal(payloads.length, 0);
  const envelope = new TaskEnvelopeTracker({ taskId: "loop", startedAt: Date.now(), limits: {
    maxRequests: 2, maxAgents: 1, maxConcurrency: 1, maxNonCachedTokens: 24,
  } });
  const trace = new JsonlTraceRecorder(join(dir, "trace.jsonl"));
  const runtime = new ComputeRuntime({ executor, envelope, trace, registry: new ResourceRegistry([resource]) });
  const child = runtime.spawn({ taskId: "loop", resourceId: resource.id, objective: "Inspect public.txt.",
    workspace: "readonly", limits: { maxRequests: 2, maxTokens: 24, timeoutMs: 5000 } });
  const [view] = await runtime.wait([child.agentId]);
  assert.equal(view?.status, "completed", JSON.stringify(view?.unresolvedIssues));
  assert.equal(payloads.length, 2);
  assert.match(payloads[1]!, /LOCAL_TEST_VALUE/);
  assert.equal(view?.usage?.totalTokens, 24);
  assert.equal(runtime.stats().requestsUsed, 2);
  assert.equal(runtime.stats().tokensSettled, 24);
  assert.equal(envelope.snapshot().requests, 2);
  assert.equal(envelope.snapshot().nonCachedTokens, 24);
  assert.equal(envelope.snapshot().reservedRequests, 0);
  assert.equal(trace.read().at(-1)?.metadata?.requestClaims, 2);
});

for (const restricted of [false, true]) for (const scenario of ["responses", "completions", "unknown"] as const) {
  it(`${restricted ? "restricted" : "ordinary"} Pi child on abort (${scenario}): records the receipt when available, otherwise explicit unknown`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "pi-cancel-usage-"));
    const publicText = "PUBLIC\n";
    writeFileSync(join(dir, "public.txt"), publicText);
    const peerSnapshot = new PeerSnapshot(dir, { "public.txt": createHash("sha256").update(publicText).digest("hex") });
    // Correct the resource API to match the local provider below.
    const api: Api = scenario === "completions" ? "openai-completions" : "openai-responses";
    const responseUsage = { input_tokens: 12, output_tokens: 2, total_tokens: 14,
      input_tokens_details: { cached_tokens: 3, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
    const item = { type: "message", id: "msg_1", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "partial", annotations: [] }] };
    const response = { id: "resp_1", object: "response", created_at: 1, status: "completed", model: "flash",
      output: [item], usage: responseUsage };
    let count = 0;
    let written!: () => void;
    const flushed = new Promise<void>(resolve => { written = resolve; });
    const held: ServerResponse[] = [];
    const server = createServer(async (req, res) => {
      for await (const _ of req) { /* consume request */ }
      count += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      held.push(res);
      if (scenario === "responses") {
        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done",
          output_index: 0, item })}\n\n`);
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
      } else if (scenario === "completions") {
        const base = { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "flash" };
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 12, completion_tokens: 2,
          total_tokens: 14, prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 0 } } })}\n\n`);
      } else {
        const base = { id: "chat_1", object: "chat.completion.chunk", created: 1, model: "flash" };
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }] })}\n\n`);
      }
      written();
      // Deliberately keep the response open until cancellation; do not send [DONE].
    });
    t.after(() => { for (const res of held) res.destroy(); server.closeAllConnections(); server.close();
      rmSync(dir, { recursive: true, force: true }); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address === "object");
    const executor = await localExecutor(dir, address.port, api, peerSnapshot);
    const mailbox = new PeerMailboxCoordinator({ communicationMode: "terminal_only" });
    mailbox.registerMember({ taskId: "t", peerId: "root", role: "root", resourceId: resource.id, provider: "USTC" });
    mailbox.registerMember({ taskId: "t", peerId: "peer", role: "peer", resourceId: resource.id, provider: "USTC" });
    const reports: Array<{ usage: UsageRecord; source?: string }> = [];
    const controller = new AbortController();
    const calls: string[] = [];
    const spawn = executor.spawn({ agentId: "peer", resource, objective: "Inspect public.txt.",
      workspace: "readonly", signal: controller.signal, claimRequest: () => calls.push("claim"),
      reserveNextRequest: () => calls.push("reserve"),
      onUsage: (usage, source) => reports.push({ usage, source }),
      ...(restricted ? { peerContext: { taskId: "t", peerId: "peer", controlVersion: 1, mailbox, disableSideChannels: true } } : {}) });
    const result = spawn.then(() => "completed", error => error);
    await flushed;
    await new Promise(resolve => setTimeout(resolve, 60));
    controller.abort();
    const settled = await result;
    assert.ok(settled instanceof CancelledError, String(settled));
    assert.equal(count, 1);
    assert.deepEqual(calls, restricted ? ["claim"] : ["reserve", "claim"]);
    assert.equal(reports.length, 1);
    if (scenario === "unknown") {
      assert.equal(reports[0]!.source, "unknown");
      assert.deepEqual(reports[0]!.usage, {});
    } else {
      assert.equal(reports[0]!.source, "terminal_receipt");
      assert.deepEqual(reports[0]!.usage.inputTokens, 9);
      assert.deepEqual(reports[0]!.usage.outputTokens, 2);
      assert.deepEqual(reports[0]!.usage.cacheReadTokens, 3);
      assert.deepEqual(reports[0]!.usage.totalTokens, 14);
      assert.equal(reports[0]!.usage.costUsd, undefined);
    }
  });
}

function setup(spawnExecutor: ComputeExecutor["spawn"], tokenLimit = true) {
  const traceDir = mkdtempSync(join(tmpdir(), "restricted-usage-"));
  const trace = new JsonlTraceRecorder(join(traceDir, "trace.jsonl"));
  const box = new PeerMailboxCoordinator({ communicationMode: "terminal_only" });
  box.registerMember({ taskId: "q", peerId: "root", role: "root", resourceId: resource.id, provider: "USTC" });
  const now = Date.now();
  const envelope = new TaskEnvelopeTracker({ taskId: "q", startedAt: now, deadlineAt: now + 300_000,
    limits: { maxRequests: 10, maxConcurrency: 2, ...(tokenLimit ? { maxNonCachedTokens: 400_000 } : {}) } });
  const runtime = new ComputeRuntime({ registry: new ResourceRegistry([resource]),
    executor: { async consult() { throw new Error("unused"); }, spawn: spawnExecutor }, trace, envelope, peerMailbox: box,
    disableSideChannels: true });
  runtime.control.initializeController("q", resource.id);
  return { runtime, envelope, trace, traceDir };
}

it("restricted runtime keeps known turns after an unknown dispatch and marks the total incomplete", async t => {
  const { runtime, envelope, trace, traceDir } = setup(async input => {
    input.claimRequest();
    input.onUsage?.({}, "unknown");
    input.claimRequest();
    input.onUsage?.({ inputTokens: 10, outputTokens: 3, totalTokens: 13, costUsd: 0.001 }, "message_end");
    return { summary: "done", sessionId: "s", usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13, costUsd: 0.001 },
      artifacts: [], evidence: [], unresolvedIssues: [] };
  }, false);
  t.after(() => rmSync(traceDir, { recursive: true, force: true }));
  const agent = runtime.spawn({ taskId: "q", resourceId: resource.id, objective: "inspect" });
  const [settled] = await runtime.wait([agent.agentId]);
  assert.equal(settled?.status, "completed");
  assert.equal(settled?.usage?.totalTokens, 13);
  assert.equal(settled?.usageIncomplete, true);
  assert.equal(settled?.unknownUsageRequests, 1);
  assert.equal(runtime.budget.requestsUsed, 2);
  assert.equal(envelope.snapshot().requests, 2);
  assert.equal(envelope.snapshot().reservedRequests, 0);
  assert.equal(envelope.snapshot().nonCachedTokens, 13);
  assert.equal(envelope.snapshot().unknownTokenEvents, 1);
  assert.equal(envelope.snapshot().unknownCostEvents, 1);
  const last = trace.read().at(-1);
  assert.equal(last?.metadata?.usageIncomplete, true);
  assert.equal((last?.metadata as Record<string, unknown>)?.unknownUsageRequests, 1);
});

it("restricted runtime records unknown even when the executor fails without reporting a turn", async t => {
  const { runtime, envelope, traceDir } = setup(async input => { input.claimRequest(); throw new Error("lost response"); });
  t.after(() => rmSync(traceDir, { recursive: true, force: true }));
  const agent = runtime.spawn({ taskId: "q", resourceId: resource.id, objective: "inspect" });
  const [settled] = await runtime.wait([agent.agentId]);
  assert.equal(settled?.status, "failed"); assert.equal(settled?.usageIncomplete, true);
  assert.equal(settled?.unknownUsageRequests, 1); assert.equal(settled?.usage, undefined);
  assert.equal(envelope.snapshot().requests, 1); assert.equal(envelope.snapshot().unknownTokenEvents, 1);
  assert.equal(envelope.snapshot().reservedRequests, 0);
});

it("restricted runtime distinguishes a fully metered cancellation receipt from an unknown tail", async t => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { runtime, envelope, trace, traceDir } = setup(async input => {
    input.claimRequest();
    started.resolve();
    await gate.promise;
    input.onUsage?.({ inputTokens: 9, outputTokens: 2, cacheReadTokens: 3, totalTokens: 14 }, "terminal_receipt");
    throw new CancelledError();
  });
  t.after(() => rmSync(traceDir, { recursive: true, force: true }));
  const controller = new AbortController();
  const agent = runtime.spawn({ taskId: "q", resourceId: resource.id, objective: "inspect", signal: controller.signal });
  await started.promise; controller.abort(); gate.resolve();
  const [settled] = await runtime.wait([agent.agentId]);
  assert.equal(settled?.status, "cancelled");
  assert.equal(settled?.usage?.totalTokens, 14);
  assert.notEqual(settled?.usageIncomplete, true);
  assert.equal(settled?.unknownUsageRequests, undefined);
  assert.equal(envelope.snapshot().unknownTokenEvents, 0);
  assert.equal(envelope.snapshot().unknownCostEvents, 1);
  assert.equal(envelope.snapshot().nonCachedTokens, 11);
  assert.equal(trace.read().at(-1)?.metadata?.usageIncomplete, undefined);
});
