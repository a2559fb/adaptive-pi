import assert from "node:assert/strict";
import { it } from "node:test";
import { ActionObserver, actionTraceEvent } from "../src/action/receipt.ts";

const cwd = "/workspace/demo";
const context = { cwd, actor: { resourceId: "local/flash", provider: "local" },
  controllerId: "local/flash", controlVersion: 2 };

it("action receipts track local path and memory references without content or host paths", () => {
  const observer = new ActionObserver(() => 100);
  observer.observeCall({ toolCallId: "w1", toolName: "write", input: {
    path: "src/app.ts", content: "TOP_SECRET_SOURCE",
  } }, context);
  observer.noteResult({ toolCallId: "w1", toolName: "write", details: { path: "src/app.ts" },
    usage: { input: 6, output: 2, cacheRead: 5, cacheWrite: 1, totalTokens: 14, cost: { total: 0.012 } } });
  const write = observer.observeEnd({ toolCallId: "w1", toolName: "write", isError: false, durationMs: 12 },
    context);
  assert.equal(write.status, "completed");
  assert.equal(write.executed, true);
  assert.deepEqual(write.reads, []);
  assert.deepEqual(write.writes, [{ kind: "file", id: "src/app.ts" }]);
  assert.deepEqual(write.usage, { inputTokens: 6, outputTokens: 2, cacheReadTokens: 5,
    cacheWriteTokens: 1, totalTokens: 14, costUsd: 0.012 });
  assert.equal(write.properties?.tracked, true);
  assert.equal(write.properties?.complete, true);
  const trace = actionTraceEvent(write, "task", "session");
  const encoded = JSON.stringify(trace);
  assert.doesNotMatch(encoded, /TOP_SECRET_SOURCE|\/workspace\/demo/);
  assert.equal(trace.resourceId, "local/flash");
  assert.equal(trace.type, "action");

  observer.observeCall({ toolCallId: "r1", toolName: "read", input: { path: "../../etc/passwd" } }, context);
  const external = observer.observeEnd({ toolCallId: "r1", toolName: "read", isError: false, durationMs: 1 }, context);
  assert.match(external.reads[0]?.id ?? "", /^external:/);
  assert.doesNotMatch(JSON.stringify(external), /etc\/passwd/);
});

it("memory and agent writes use result references; unexecuted calls are rejected, not failed tests", () => {
  const observer = new ActionObserver(() => 200);
  observer.observeCall({ toolCallId: "m1", toolName: "memory_write", input: {
    kind: "semantic", content: "SECRET MEMORY",
  } }, context);
  observer.noteResult({ toolCallId: "m1", toolName: "memory_write", details: {
    id: "mem-42", content: "SECRET MEMORY", status: "active",
  } });
  const memory = observer.observeEnd({ toolCallId: "m1", toolName: "memory_write", isError: false, durationMs: 4 }, context);
  assert.deepEqual(memory.writes, [{ kind: "memory", id: "mem-42" }]);
  assert.equal(memory.properties?.tracked, true);
  assert.doesNotMatch(JSON.stringify(memory), /SECRET MEMORY/);

  observer.observeCall({ toolCallId: "m2", toolName: "memory_revise", input: {
    targetId: "mem-42", action: "retract", reason: "SECRET REASON",
  } }, context);
  observer.noteResult({ toolCallId: "m2", toolName: "memory_revise", details: { target: { id: "mem-42" } } });
  const retract = observer.observeEnd({ toolCallId: "m2", toolName: "memory_revise", isError: false, durationMs: 2 }, context);
  assert.deepEqual(retract.writes, [{ kind: "memory", id: "mem-42" }]);
  assert.equal(retract.missing.includes("result_ref_missing"), false);

  observer.observeCall({ toolCallId: "s1", toolName: "spawn_agent", input: {
    resourceId: "local/flash", objective: "SECRET PROMPT",
  } }, context);
  observer.noteResult({ toolCallId: "s1", toolName: "spawn_agent", details: {
    agentId: "agent-9", spanId: "span-9", summary: "SECRET OUTPUT",
  } });
  const spawn = observer.observeEnd({ toolCallId: "s1", toolName: "spawn_agent", isError: false, durationMs: 7 }, context);
  assert.deepEqual(spawn.writes, [{ kind: "agent", id: "agent-9" }]);
  assert.deepEqual(spawn.evidenceRefs, ["span:span-9"]);
  assert.deepEqual(spawn.missing, ["usage_not_reported"]);
  assert.doesNotMatch(JSON.stringify(spawn), /SECRET PROMPT|SECRET OUTPUT/);

  observer.observeCall({ toolCallId: "b1", toolName: "bash", input: {
    command: "python3 ci_gate.py --SECRET_COMMAND",
  } }, context);
  const blocked = observer.observeEnd({ toolCallId: "b1", toolName: "bash", isError: true,
    result: { content: [{ type: "text", text: "Workspace guard denied SECRET_COMMAND" }] } }, context);
  assert.equal(blocked.status, "rejected");
  assert.equal(blocked.executed, false);
  assert.equal(blocked.errorCategory, "rejected");
  assert.ok(blocked.missing.includes("not_executed"));
  assert.ok(blocked.missing.includes("untracked_side_effects"));
  assert.equal(blocked.properties?.complete, false);
  assert.doesNotMatch(JSON.stringify(blocked), /SECRET_COMMAND/);
});

it("shell effects remain partial, verified checks attach evidence, and handoff records the new control generation", () => {
  const observer = new ActionObserver(() => 300);
  observer.observeCall({ toolCallId: "c1", toolName: "bash", input: {
    command: "python3 ci_gate.py",
  } }, context);
  observer.addEvidence("c1", "check:check-1");
  const failed = observer.observeEnd({ toolCallId: "c1", toolName: "bash", isError: true, durationMs: 15,
    result: { content: [{ type: "text", text: "AssertionError: output body\n\nCommand exited with code 1" }] } }, context);
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorCategory, "tool_error");
  assert.deepEqual(failed.evidenceRefs, ["check:check-1"]);
  assert.deepEqual(failed.missing, ["untracked_side_effects"]);
  assert.equal(failed.properties?.tracked, false);
  assert.equal(failed.properties?.complete, false);
  assert.doesNotMatch(JSON.stringify(failed), /AssertionError|output body/);

  observer.observeCall({ toolCallId: "h1", toolName: "handoff", input: {
    targetResourceId: "local/strong", objective: "SECRET OBJECTIVE",
  } }, context);
  observer.noteResult({ toolCallId: "h1", toolName: "handoff", details: {
    handoffId: "handoff-7", controlVersion: 3, activeController: "local/strong",
  } });
  const handoff = observer.observeEnd({ toolCallId: "h1", toolName: "handoff", isError: false, durationMs: 8 }, {
    ...context, controllerId: "local/strong", controlVersion: 3,
    actor: { resourceId: "local/flash", provider: "local" },
  });
  assert.equal(handoff.actor.resourceId, "local/flash");
  assert.equal(handoff.controlVersion, 2);
  assert.equal(handoff.finalControlVersion, 3);
  assert.equal(handoff.controlChanged, true);
  assert.deepEqual(handoff.writes, [{ kind: "control", id: "local/strong", revision: "v3" }]);
  assert.deepEqual(handoff.evidenceRefs, ["handoff:handoff-7"]);
  assert.doesNotMatch(JSON.stringify(handoff), /SECRET OBJECTIVE/);

  observer.observeCall({ toolCallId: "lost", toolName: "write", input: { path: "a.txt" } }, context);
  const flushed = observer.flush(context);
  assert.equal(flushed[0]?.status, "unknown");
  assert.equal(flushed[0]?.executed, false);
  assert.equal(flushed[0]?.errorCategory, undefined);
  assert.ok(flushed[0]?.missing.includes("result_unobserved"));
});
