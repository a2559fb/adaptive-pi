import assert from "node:assert/strict";
import { it } from "node:test";
import { BudgetExceededError } from "../src/errors.ts";
import { ResourceRegistry, type ComputeResource } from "../src/resources/registry.ts";
import { ComputeRuntime } from "../src/runtime/agent-manager.ts";
import type { ComputeExecutor } from "../src/runtime/executor.ts";
import { PeerMailboxCoordinator } from "../src/runtime/peer-mailbox.ts";
import { TaskEnvelopeTracker, type TaskEnvelopeLimits } from "../src/runtime/task-envelope.ts";
import { summarizeTrace, type TraceEvent } from "../src/telemetry/trace.ts";

const resource: ComputeResource = {
  id: "demo/flash", provider: "demo", model: "flash", harness: "pi",
  capabilities: { contextWindow: 8_000, maxOutputTokens: 1_000, modalities: ["text"], toolCalling: true },
  availability: { state: "available" }, quota: { type: "subscription", confidence: "unknown" },
};
const task = { taskId: "task", resourceId: resource.id, objective: "inspect" };
const usage = { inputTokens: 7, outputTokens: 2, cacheWriteTokens: 1, cacheReadTokens: 50, totalTokens: 60, costUsd: 0.01 };
const output = { summary: "done", sessionId: "s", usage, artifacts: [], evidence: [], unresolvedIssues: [] };

function setup(spawn: ComputeExecutor["spawn"], limits: TaskEnvelopeLimits, maxTokens?: number,
  options: { peerMailbox?: PeerMailboxCoordinator; maxRequests?: number } = {}) {
  const events: TraceEvent[] = [];
  let now = 0;
  const envelope = new TaskEnvelopeTracker({ taskId: task.taskId, startedAt: 0, deadlineAt: 5_000, limits }, () => now);
  const runtime = new ComputeRuntime({ envelope, registry: new ResourceRegistry([resource]),
    executor: { spawn, async consult() { return output; } },
    trace: { append: event => events.push(event), read: () => events },
    peerMailbox: options.peerMailbox,
    constraints: { maxAgents: 4, maxRequests: options.maxRequests ?? 10, maxConcurrency: 4, maxRecursion: 0,
      tokenBudgetBasis: "non_cached", defaultTimeoutMs: 10_000, maxTokens },
  });
  async function run(tokens?: number) {
    const { agentId } = runtime.spawn({ ...task, limits: { maxTokens: tokens } });
    const [view] = await runtime.wait([agentId]);
    assert.equal(runtime.stats().active, 0);
    assert.equal(runtime.stats().outstandingReservations, 0);
    assert.equal(runtime.stats().reservedRequests, 0);
    assert.equal(envelope.snapshot().reservedRequests, 0);
    assert.equal(envelope.snapshot().reservedNonCachedTokens, 0);
    assert.equal(runtime.stats().requestsUsed, envelope.snapshot().requests);
    assert.equal(runtime.stats().agentsSpawned, envelope.snapshot().agentsSpawned);
    assert.equal(runtime.stats().nonCachedTokensSettled, envelope.snapshot().nonCachedTokens);
    assert.equal(runtime.stats().tokensSettled, envelope.snapshot().totalTokens);
    assert.equal(runtime.stats().costSettled, envelope.snapshot().costUsd);
    return view!;
  }
  return { runtime, envelope, events, run, expire() { now = 5_000; } };
}

it("one ordinary child fits a single request, agent, concurrency and exact token reservation", async () => {
  const f = setup(async input => {
    input.reserveNextRequest!();
    input.claimRequest();
    return output;
  }, { maxRequests: 1, maxAgents: 1, maxConcurrency: 1, maxNonCachedTokens: 10,
    resourceLimits: { [resource.id]: { maxRequests: 1 } } }, 10, { maxRequests: 1 });
  assert.equal((await f.run(10)).status, "completed");
  assert.equal(f.envelope.snapshot().childRequests, 1);
  assert.equal(f.envelope.snapshot().nonCachedTokens, 10);
  assert.equal(f.events.at(-1)?.metadata?.requestClaims, 1);
  assert.throws(() => f.runtime.spawn(task), BudgetExceededError);
});

it("serial turns reuse the agent slot; duplicate reports and the final aggregate do not re-bill", async () => {
  const f = setup(async input => {
    for (let turn = 0; turn < 2; turn++) {
      input.claimRequest();
      input.onUsage?.(usage);
      input.onUsage?.(usage);
      assert.equal(f.runtime.stats().reservedTokens, turn === 0 ? 10 : 0);
      assert.equal(f.envelope.snapshot().reservedNonCachedTokens, turn === 0 ? 10 : 0);
    }
    return { ...output, usage: { totalTokens: 120 } };
  }, { maxRequests: 2, maxConcurrency: 1, maxAgents: 1, maxNonCachedTokens: 20 }, 20);
  const view = await f.run(20);
  assert.equal(view.status, "completed");
  assert.equal(view.usage?.totalTokens, 120);
  assert.equal(f.envelope.snapshot().childRequests, 2);
  assert.equal(f.envelope.snapshot().agentsSpawned, 1);
  assert.equal(f.envelope.snapshot().costUsd, 0.02);
  assert.equal(f.events.at(-1)?.metadata?.requestClaims, 2);
  const replay = summarizeTrace([...f.events, ...f.events]).get(resource.id);
  assert.equal(replay?.requests, 2);
  assert.equal(replay?.completed, 1); // one session, two claims
  assert.equal(replay?.usage.totalTokens, 120);
});

it("pre-dispatch failure consumes the started lifecycle but no provider request or unknown usage", async () => {
  const f = setup(async () => { throw new Error("session startup failed"); }, { maxRequests: 1, maxAgents: 1 });
  assert.equal((await f.run()).status, "failed");
  assert.equal(f.envelope.snapshot().requests, 0);
  assert.equal(f.envelope.snapshot().agentsSpawned, 1);
  assert.equal(summarizeTrace(f.events).size, 0);
  assert.equal(f.envelope.snapshot().unknownTokenEvents, 0);
  assert.throws(() => f.runtime.spawn(task), /maxAgents/);
  await f.runtime.consult({ resourceId: resource.id, prompt: "one slot left" });
  assert.equal(f.envelope.snapshot().requests, 1);
});

it("a local result is not a request; a legacy one-shot receipt still counts once", async () => {
  for (const measured of [false, true]) {
    const f = setup(async () => measured ? output : { ...output, usage: {} }, { maxRequests: 1 });
    assert.equal((await f.run()).status, "completed");
    assert.equal(f.envelope.snapshot().requests, measured ? 1 : 0);
    assert.equal(f.envelope.snapshot().nonCachedTokens, measured ? 10 : 0);
    assert.equal(f.envelope.snapshot().unknownTokenEvents, 0);
  }
});

it("the first claim rechecks a deadline that elapsed during child initialization", async () => {
  const f = setup(async input => {
    f.expire();
    input.claimRequest();
    return output;
  }, { maxRequests: 1 });
  const view = await f.run();
  assert.equal(view.failureCategory, "timeout");
  assert.equal(f.envelope.snapshot().requests, 0);
});

it("a rejected next turn does not create an unmetered tail or lose the earlier receipt", async () => {
  const f = setup(async input => {
    input.claimRequest();
    input.onUsage?.(usage);
    input.claimRequest();
    return output;
  }, { maxRequests: 1, maxConcurrency: 1 });
  const view = await f.run();
  assert.equal(view.failureCategory, "budget_exceeded");
  assert.equal(view.usage?.totalTokens, 60);
  assert.equal(view.unknownUsageRequests, undefined);
  assert.equal(f.envelope.snapshot().unknownTokenEvents, 0);
  assert.equal(f.envelope.snapshot().requests, 1);
});

it("a retry closes the unreported claim once; partial token fields never create a synthetic pair", async () => {
  const f = setup(async input => {
    input.claimRequest();
    for (const turn of [{ inputTokens: 4, totalTokens: 6 }, { outputTokens: 5 }, usage,
      { inputTokens: 1, outputTokens: 2, totalTokens: 3 }]) {
      input.claimRequest();
      input.onUsage?.(turn);
    }
    return output;
  }, { maxRequests: 5 });
  const view = await f.run();
  assert.equal(view.status, "completed");
  assert.equal(view.unknownUsageRequests, 3);
  assert.equal(f.envelope.snapshot().requests, 5);
  assert.equal(f.envelope.snapshot().unknownTokenEvents, 3);
  assert.equal(f.envelope.snapshot().totalTokens, 69);
  assert.equal(f.envelope.snapshot().nonCachedTokens, 13);
  assert.equal(view.usage?.totalTokens, 69);
  assert.equal(view.usage?.inputTokens, 8);
  assert.equal(view.usage?.outputTokens, 4);
  assert.equal(view.usage?.cacheWriteTokens, 1);
});

it("a lost tail preserves the known lower bound and blocks further calls under a runtime cap", async () => {
  const f = setup(async input => {
    input.claimRequest();
    input.onUsage?.(usage);
    input.claimRequest();
    throw new Error("lost response");
  }, { maxRequests: 4 }, 50);
  const view = await f.run(40);
  assert.equal(view.usage?.totalTokens, 60);
  assert.equal(view.unknownUsageRequests, 1);
  assert.equal(f.envelope.snapshot().requests, 2);
  assert.equal(f.envelope.snapshot().unknownTokenEvents, 1);
  assert.equal(f.runtime.stats().unknownNonCachedTokenSettlements, 1);
  await assert.rejects(f.runtime.consult({ resourceId: resource.id, prompt: "blocked" }), BudgetExceededError);
  assert.equal(f.envelope.snapshot().reservedRequests, 0);
});

it("cancellation during a tool releases only the speculative next request", async () => {
  const gate = Promise.withResolvers<void>();
  const f = setup(async input => {
    input.reserveNextRequest!();
    input.claimRequest();
    input.onUsage?.(usage);
    input.reserveNextRequest!();
    await gate.promise;
    return output;
  }, { maxRequests: 3, maxConcurrency: 1 }, 30, { maxRequests: 2 });
  const { agentId } = f.runtime.spawn(task);
  assert.equal(f.runtime.stats().requestsUsed, 1);
  assert.equal(f.runtime.stats().reservedRequests, 1);
  assert.equal(f.envelope.snapshot().requests, 1);
  assert.equal(f.envelope.snapshot().reservedRequests, 1);
  const cancelled = f.runtime.cancel(agentId);
  gate.resolve();
  const view = await cancelled;
  assert.equal(view.status, "cancelled");
  assert.equal(view.usage?.totalTokens, 60);
  assert.equal(view.unknownUsageRequests, undefined);
  assert.equal(f.runtime.stats().reservedRequests, 0);
  assert.equal(f.envelope.snapshot().reservedRequests, 0);
  assert.equal(f.envelope.snapshot().unknownTokenEvents, 0);
  assert.equal(f.events.at(-1)?.metadata?.requestClaims, 1);
  await f.runtime.consult({ resourceId: resource.id, prompt: "use released slot" });
  assert.equal(f.envelope.snapshot().requests, 2);
  assert.equal(f.runtime.stats().requestsUsed, 2);
});

it("a late single-turn aggregate settles after cancellation without publishing success", async () => {
  const gate = Promise.withResolvers<void>();
  const f = setup(async input => {
    input.claimRequest();
    await gate.promise;
    return output;
  }, { maxRequests: 1 });
  const { agentId } = f.runtime.spawn(task);
  const cancelled = f.runtime.cancel(agentId);
  gate.resolve();
  const view = await cancelled;
  assert.equal(view.status, "cancelled");
  assert.notEqual(view.summary, output.summary);
  assert.equal(view.usage?.totalTokens, 60);
  assert.equal(f.envelope.snapshot().nonCachedTokens, 10);
  assert.equal(f.runtime.stats().unknownTokenSettlements, 0);
  assert.equal(f.runtime.stats().tokensSettled, 60);
});

it("mailbox registration failure rolls back both budgets and leaves no ghost peer", async () => {
  let reject = false;
  const box = new PeerMailboxCoordinator({ communicationMode: "terminal_only", onTraceEvent() {
    if (reject) throw new Error("registration trace unavailable");
  } });
  box.registerMember({ taskId: task.taskId, role: "root", peerId: "root", resourceId: resource.id, provider: resource.provider });
  const f = setup(async input => { input.claimRequest(); return output; },
    { maxAgents: 1, maxConcurrency: 1, maxRequests: 1 }, 10, { peerMailbox: box });
  f.runtime.control.initializeController(task.taskId, resource.id);
  reject = true;
  assert.throws(() => f.runtime.spawn(task), /registration trace unavailable/);
  assert.equal(f.events.at(-1)?.status, "rejected");
  assert.equal(f.runtime.stats().agentsSpawned, 0);
  assert.equal(f.runtime.stats().active, 0);
  assert.equal(f.runtime.stats().outstandingReservations, 0);
  assert.equal(f.envelope.snapshot().reservedRequests, 0);
  assert.deepEqual(box.listPeers(task.taskId, "root").map(peer => peer.peerId), ["root"]);
  reject = false;
  assert.equal((await f.run(10)).status, "completed");
});

it("other calls cannot spend an active child's remaining runtime headroom", async () => {
  const pause = Promise.withResolvers<void>();
  const f = setup(async input => {
    input.claimRequest();
    input.onUsage?.(usage);
    await pause.promise;
    return output;
  }, { maxRequests: 3 }, 20);
  const child = f.run(20);
  assert.equal(f.runtime.stats().nonCachedTokensSettled, 10);
  assert.equal(f.runtime.stats().reservedTokens, 10);
  await assert.rejects(f.runtime.consult({ resourceId: resource.id, prompt: "must wait" }), BudgetExceededError);
  pause.resolve();
  assert.equal((await child).status, "completed");
  await f.runtime.consult({ resourceId: resource.id, prompt: "released" });
  assert.equal(f.envelope.snapshot().requests, 2);
});
