import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ArtifactStore } from "../src/context/context-pack.ts";
import { BestOfNPolicy } from "../src/policies/best-of-n.ts";
import { CascadePolicy } from "../src/policies/cascade.ts";
import { ContextDistillationPolicy } from "../src/policies/context-distillation.ts";
import { ResourceRegistry, type ComputeResource } from "../src/resources/registry.ts";
import { ComputeRuntime } from "../src/runtime/agent-manager.ts";
import type { ComputeExecutor } from "../src/runtime/executor.ts";
import { JsonlTraceRecorder } from "../src/telemetry/trace.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function res(id: string): ComputeResource {
  const [provider, model] = id.split("/");
  return {
    id,
    provider: provider!,
    model: model!,
    harness: "pi",
    capabilities: { contextWindow: 64_000, maxOutputTokens: 4_000, modalities: ["text"], toolCalling: true },
    availability: { state: "available" },
    quota: { type: "subscription", confidence: "unknown" },
  };
}

function makeRuntime(executor: ComputeExecutor) {
  const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-policy-"));
  tempDirs.push(dir);
  const trace = new JsonlTraceRecorder(join(dir, "trace.jsonl"));
  const artifacts = new ArtifactStore(join(dir, "artifacts"));
  const runtime = new ComputeRuntime({
    registry: new ResourceRegistry([res("USTC/deepseek-flash"), res("Proxy/Kimi-K3.1-Pro")]),
    executor,
    trace,
    artifacts,
    constraints: {
      maxConcurrency: 4,
      maxRequests: 20,
      maxAgents: 10,
      maxRecursion: 0,
      defaultTimeoutMs: 5_000,
    },
  });
  return { runtime, trace, artifacts };
}

describe("Optional Policies", () => {
  it("CascadePolicy delivers on gate pass without escalating, and escalates on fail or high risk", async () => {
    const seenResources: string[] = [];
    const { runtime } = makeRuntime({
      async consult() {
        return { summary: "unused", usage: { totalTokens: 1 } };
      },
      async spawn(input) {
        input.claimRequest();
        seenResources.push(input.resource.id);
        return {
          sessionId: `s-${seenResources.length}`,
          summary: `attempt by ${input.resource.id}`,
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          artifacts: [],
          evidence: ["ev:run"],
          unresolvedIssues: [],
        };
      },
    });

    // Pass + acceptable risk -> stays on Flash.
    const fastCascade = new CascadePolicy({
      primaryResourceId: "USTC/deepseek-flash",
      escalationResourceId: "Proxy/Kimi-K3.1-Pro",
      gate: () => ({ outcome: "pass", acceptableRisk: true }),
    });
    const r1 = await fastCascade.run(runtime, { taskId: "t-fast", objective: "simple fix" });
    assert.equal(r1.accepted, true);
    assert.equal(r1.escalated, false);
    assert.deepEqual(seenResources, ["USTC/deepseek-flash"]);

    // Pass but unacceptable risk -> escalates to Kimi.
    seenResources.length = 0;
    const riskCascade = new CascadePolicy({
      primaryResourceId: "USTC/deepseek-flash",
      escalationResourceId: "Proxy/Kimi-K3.1-Pro",
      gate: (agent) =>
        agent.resourceId === "USTC/deepseek-flash"
          ? { outcome: "pass", acceptableRisk: false, note: "insufficient test coverage" }
          : { outcome: "pass", acceptableRisk: true },
    });
    const r2 = await riskCascade.run(runtime, { taskId: "t-hard", objective: "complex fix" });
    assert.equal(r2.accepted, true);
    assert.equal(r2.escalated, true);
    assert.deepEqual(seenResources, ["USTC/deepseek-flash", "Proxy/Kimi-K3.1-Pro"]);
    assert.equal(r2.evaluations.length, 2);
  });

  it("ContextDistillationPolicy saves a ContextPack from readonly explorer and passes it to implementer", async () => {
    let implementerContext: string | undefined;
    const { runtime } = makeRuntime({
      async consult() {
        return { summary: "unused", usage: { totalTokens: 1 } };
      },
      async spawn(input) {
        input.claimRequest();
        if (input.resource.id === "USTC/deepseek-flash") {
          assert.equal(input.workspace, "readonly");
          return {
            sessionId: "s-exp",
            summary: "Bug is in replay.py:88 where expired lots are pruned too late.",
            usage: { totalTokens: 50 },
            artifacts: ["replay.py"],
            evidence: ["file:replay.py:88"],
            unresolvedIssues: [],
          };
        }
        implementerContext = input.resolvedContextText;
        return {
          sessionId: "s-imp",
          summary: "Fixed replay.py",
          usage: { totalTokens: 80 },
          artifacts: ["replay.py"],
          evidence: ["test:ok"],
          unresolvedIssues: [],
        };
      },
    });

    const policy = new ContextDistillationPolicy({
      explorerResourceId: "USTC/deepseek-flash",
      implementerResourceId: "Proxy/Kimi-K3.1-Pro",
      repositoryRevision: "abc123",
    });
    const res = await policy.run(runtime, { taskId: "t-distill", objective: "Fix expiry order" });
    assert.equal(res.accepted, true);
    assert.equal(res.attempts.length, 2);
    assert.ok(implementerContext);
    assert.match(implementerContext!, /ContextPack/);
    assert.match(implementerContext!, /replay\.py:88/);
  });

  it("BestOfNPolicy filters deterministically and invokes judge only when multiple candidates pass", async () => {
    let candidateIdx = 0;
    let judgeCalled = false;
    const { runtime } = makeRuntime({
      async consult(input) {
        judgeCalled = true;
        assert.match(input.prompt, /Candidate 1/);
        return { summary: "1", usage: { totalTokens: 15 } };
      },
      async spawn(input) {
        input.claimRequest();
        const idx = candidateIdx++;
        return {
          sessionId: `s-${idx}`,
          summary: `candidate-${idx}`,
          usage: { totalTokens: 30 },
          artifacts: [`patch-${idx}.diff`],
          evidence: [],
          unresolvedIssues: [],
        };
      },
    });

    const policy = new BestOfNPolicy({
      candidateResourceId: "USTC/deepseek-flash",
      n: 3,
      judgeResourceId: "Proxy/Kimi-K3.1-Pro",
      gate: (agent) => ({
        outcome: agent.summary === "candidate-0" ? "fail" : "pass",
        acceptableRisk: agent.summary !== "candidate-0",
      }),
    });
    const result = await policy.run(runtime, { taskId: "t-bon", objective: "optimize solver" });
    assert.equal(result.accepted, true);
    assert.equal(judgeCalled, true);
    assert.equal(result.finalAgent.summary, "candidate-2");
    assert.equal(result.metadata?.passingCount, 2);
  });
});
