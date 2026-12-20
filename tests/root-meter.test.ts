import assert from "node:assert/strict";
import { it } from "node:test";
import { BudgetExceededError } from "../src/errors.ts";
import { RootMeter } from "../src/runtime/root-meter.ts";
import { TaskEnvelopeTracker, type TaskEnvelopeLimits } from "../src/runtime/task-envelope.ts";

const taskId = "root-test";
const source = "example/a", target = "example/b";
const delegated = { taskId, activeControllerId: target, activeHandoffId: "out", controlVersion: 2,
  updatedAt: 0, recoveryCount: 0, recoveryLimit: 1, inTransition: false };
const returned = { ...delegated, activeControllerId: source, activeHandoffId: "back", controlVersion: 3 };
const known = { inputTokens: 8, outputTokens: 2, totalTokens: 10, costUsd: 0.01 };
const placeholder = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };
const terminal = { usage: { prompt_tokens: 8, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } } };

function setup(limits: TaskEnvelopeLimits) {
  const envelope = new TaskEnvelopeTracker({ taskId, startedAt: 0, limits });
  return { envelope, meter: new RootMeter(envelope) };
}

it("a root holds the shared slot until one matching controller receipt; rejection and replay cost nothing", () => {
  const { meter, envelope } = setup({ maxConcurrency: 1, maxRequests: 1 });
  meter.begin(target, delegated);
  assert.throws(() => envelope.reserveRequest(source, "child"), BudgetExceededError);
  meter.rejectPayload();
  assert.equal(meter.finish(target, delegated, placeholder), undefined);
  assert.equal(envelope.snapshot().requests, 0);
  assert.equal(envelope.snapshot().reservedRequests, 0);
  meter.begin(target, delegated);
  const id = meter.spanId;
  assert.equal(meter.finish(source, returned, known), undefined);
  assert.equal(meter.finish(target, returned, known), undefined);
  assert.equal(envelope.snapshot().reservedRequests, 1);
  const receipt = meter.finish(target, delegated, known);
  assert.equal(receipt?.spanId, id);
  assert.equal(receipt?.metadata.handoffId, "out");
  assert.equal(receipt?.metadata.usageSource, "message_end");
  assert.equal(meter.finish(target, delegated, known), undefined);
  assert.throws(() => meter.begin(source, returned), BudgetExceededError);
  assert.equal(meter.finish(source, returned, placeholder), undefined);
  assert.equal(envelope.snapshot().requests, 1);
  assert.equal(envelope.snapshot().nonCachedTokens, 10);
  assert.equal(envelope.snapshot().unknownTokenEvents, 0);
  assert.equal(envelope.snapshot().reservedRequests, 0);
});

it("a header-only retry and shutdown close separate claims without reusing a receipt across controllers", () => {
  const { meter, envelope } = setup({ maxRequests: 2 });
  meter.begin(target, delegated);
  meter.observeStream(source, "openai-completions", terminal);
  const lost = meter.interrupt(taskId, "retry");
  assert.equal(lost?.metadata?.controlVersion, 2);
  assert.equal(lost?.metadata?.usageSource, "unknown");
  assert.equal(lost?.usage, undefined);
  assert.equal(lost?.status, "failed");
  meter.begin(source, returned);
  meter.observeStream(source, "openai-responses", { type: "response.completed", response: { status: "completed",
    output: "private", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
  const recovered = meter.interrupt(taskId, "shutdown");
  assert.notEqual(lost?.spanId, recovered?.spanId);
  assert.equal(recovered?.metadata?.controlVersion, 3);
  assert.equal(recovered?.metadata?.usageSource, "terminal_receipt");
  assert.equal(recovered?.usage?.totalTokens, 15);
  assert.equal(recovered?.usage?.costUsd, undefined);
  assert.doesNotMatch(JSON.stringify(recovered), /private/);
  assert.equal(meter.interrupt(taskId, "settled"), undefined);
  const snapshot = envelope.snapshot();
  assert.equal(snapshot.rootRequests, 2);
  assert.equal(snapshot.reservedRequests, 0);
  assert.equal(snapshot.unknownCostEvents, 2);
  assert.equal(snapshot.byResource[target]?.unknownTokenEvents, 1);
  assert.equal(snapshot.byResource[source]?.totalTokens, 15);
});

it("a terminal receipt rescues zero placeholders, not price; it expires before the next request", () => {
  const { meter, envelope } = setup({ maxTotalTokens: 100 });
  meter.begin(target, delegated);
  meter.observeStream(target, "openai-completions", terminal);
  const first = meter.finish(target, delegated, placeholder);
  assert.equal(first?.metadata.usageSource, "terminal_receipt");
  assert.equal(first?.usage?.costUsd, undefined);
  assert.equal(envelope.snapshot().nonCachedTokens, 7);
  meter.begin(target, delegated);
  const second = meter.finish(target, delegated, placeholder);
  assert.equal(second?.metadata.usageIncomplete, true);
  assert.equal(second?.usage, undefined);
  assert.equal(envelope.snapshot().totalTokens, 10);
  assert.equal(envelope.snapshot().unknownTokenEvents, 1);
  assert.throws(() => meter.begin(source, returned), BudgetExceededError);
});
