import assert from "node:assert/strict";
import { it } from "node:test";
import { registerOpportunityHost } from "../src/adapters/opportunity-host.ts";
import { OpportunityObserver } from "../src/telemetry/opportunity.ts";

it("v1.4.3.1: field observation requires an explicit project allowlist and skips other projects", async () => {
  const hooks: Record<string, Array<(event: any, ctx: any) => unknown>> = {};
  const pi = { on: (name: string, fn: (event: any, ctx: any) => unknown) => { (hooks[name] ??= []).push(fn); } };
  const observer = new OpportunityObserver();
  const state = { sessionId: "s1", projectId: "project-a", runtime: {
    getControlState: () => ({ controlVersion: 1, inTransition: false }),
  } };
  const ctx = { cwd: "/nonexistent-not-read", sessionManager: { getSessionId: () => "s1" },
    model: { provider: "openai-codex", id: "gpt-6.3-astra" } };
  // No allowlist: field observation must remain disabled (no project content read).
  registerOpportunityHost(pi as any, { observer, source: "field_observation",
    getState: () => state as any, getEffort: () => "low" });
  for (const fn of hooks.before_agent_start ?? []) await fn({ messageType: "user", prompt: "x" }, ctx);
  assert.equal(observer.drain().length, 0);
  // Allowlist mismatch: skipped.
  const hooks2: Record<string, Array<(event: any, ctx: any) => unknown>> = {};
  const pi2 = { on: (name: string, fn: (event: any, ctx: any) => unknown) => { (hooks2[name] ??= []).push(fn); } };
  const observer2 = new OpportunityObserver();
  registerOpportunityHost(pi2 as any, { observer: observer2, source: "field_observation",
    allowedProjects: ["project-b"], getState: () => state as any, getEffort: () => "low" });
  for (const fn of hooks2.before_agent_start ?? []) await fn({ messageType: "user", prompt: "x" }, ctx);
  assert.equal(observer2.drain().length, 0);
  // Matching allowlist: task opens with field_observation source and no raw project path.
  const hooks3: Record<string, Array<(event: any, ctx: any) => unknown>> = {};
  const pi3 = { on: (name: string, fn: (event: any, ctx: any) => unknown) => { (hooks3[name] ??= []).push(fn); } };
  const observer3 = new OpportunityObserver();
  registerOpportunityHost(pi3 as any, { observer: observer3, source: "field_observation",
    allowedProjects: ["project-a"], getState: () => state as any, getEffort: () => "low" });
  for (const fn of hooks3.before_agent_start ?? []) await fn({ messageType: "user", prompt: "x" }, ctx);
  const events = observer3.drain();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.eventKind, "task_open");
  assert.equal(events[0]?.source, "field_observation");
  assert.doesNotMatch(JSON.stringify(events), /project-a/);
});
