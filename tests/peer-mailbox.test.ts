import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { PeerSnapshot } from "../src/runtime/peer-snapshot.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { loadFeatureConfiguration } from "../src/config.ts";
import {
  BudgetExceededError,
  ControlConflictError,
  PermissionError,
  TimeoutError,
} from "../src/errors.ts";
import adaptivePiExtension from "../src/extension.ts";
import { PiExecutor } from "../src/adapters/pi-session.ts";
import { ResourceRegistry, type ComputeResource } from "../src/resources/registry.ts";
import { ComputeRuntime } from "../src/runtime/agent-manager.ts";
import type { ComputeExecutor } from "../src/runtime/executor.ts";
import {
  PeerMailboxCoordinator,
  replayTeamTimeline,
} from "../src/runtime/peer-mailbox.ts";
import { TaskEnvelopeTracker } from "../src/runtime/task-envelope.ts";
import { JsonlTraceRecorder, type TraceEvent } from "../src/telemetry/trace.ts";

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.ADAPTIVE_PI_TRACE;
  delete process.env.ADAPTIVE_PI_MEMORY_DB;
  delete process.env.ADAPTIVE_PI_MEMORY_MODE;
  delete process.env.ADAPTIVE_PI_PEER_COMMUNICATION;
  delete process.env.ADAPTIVE_PI_HANDOFF_SEAL_CHILDREN;
  delete process.env.ADAPTIVE_PI_DISABLE_SIDE_CHANNELS;
  delete process.env.ADAPTIVE_PI_POST_UPGRADE_LOCK;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeResource(id: string): ComputeResource {
  const [provider = "demo", model = id] = id.split("/");
  return {
    id,
    provider,
    model,
    harness: "pi",
    capabilities: { contextWindow: 128_000, maxOutputTokens: 8_192, modalities: ["text"], toolCalling: true },
    availability: { state: "available" },
    quota: { type: "subscription", status: "unknown", confidence: "exact" },
  };
}

function makePiModel(provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-responses",
    provider,
    baseUrl: "http://127.0.0.1:1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

function makeUsage(input = 100, output = 20): AssistantMessage["usage"] {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
  };
}

describe("Batch 032-A — Adaptive Pi v1.1 peer mailbox & concurrency offline release gate", () => {
  it("1. base_regression: defaults keep all v1.1 peer/handoff switches OFF and register zero new tools", async () => {
    const cfg = loadFeatureConfiguration({});
    assert.equal(cfg.compute.peerCommunication, "off");
    assert.equal(cfg.compute.handoffSealChildren, false);
    assert.equal(cfg.compute.disableSideChannels, false);
    assert.equal(cfg.compute.postUpgradeLock, false);

    const registeredTools: string[] = [];
    const fakePi = {
      registerTool(def: { name: string }) {
        registeredTools.push(def.name);
      },
      on() {},
    };
    adaptivePiExtension(fakePi as any);

    assert.equal(registeredTools.includes("list_peers"), false);
    assert.equal(registeredTools.includes("wait_messages"), false);
    assert.equal(registeredTools.includes("send_message"), true);
    assert.equal(registeredTools.includes("spawn_agent"), true);
    assert.equal(registeredTools.includes("handoff"), true);
  });

  it("2. two_way_delivery: real Pi controlled sub-session exchanges bidirectional peer messages with non-user labeling and strict tool isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-peer-host-"));
    tempDirs.push(dir);
    process.env.ADAPTIVE_PI_TRACE = join(dir, "trace.jsonl");
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";
    process.env.ADAPTIVE_PI_MEMORY_MODE = "off";
    process.env.ADAPTIVE_PI_PEER_COMMUNICATION = "bidirectional";
    process.env.ADAPTIVE_PI_DISABLE_SIDE_CHANNELS = "1";

    const flashModel = makePiModel("USTC", "deepseek-flash");
    const traceEvents: TraceEvent[] = [];
    const mailbox = new PeerMailboxCoordinator({
      communicationMode: "bidirectional",
      onTraceEvent: (ev) => traceEvents.push(ev),
    });

    const taskId = "task-twoway";
    mailbox.registerMember({
      taskId,
      peerId: "root",
      role: "root",
      resourceId: "USTC/deepseek-flash",
      provider: "USTC",
      controlVersion: 1,
    });
    mailbox.registerMember({
      taskId,
      peerId: "peer-1",
      role: "peer",
      resourceId: "USTC/deepseek-flash",
      provider: "USTC",
      controlVersion: 1,
    });

    const observedPayloads: TranscriptContext[] = [];
    let childTurn = 0;

    // Scripted Pi child session:
    // Turn 1: calls list_peers()
    // Turn 2: calls send_message(to="root", text="found edge case in applyBatch")
    //         (meanwhile root replies to peer-1 so Turn 3 receives root's message!)
    // Turn 3: calls wait_messages() and sees root's reply labeled as peer data, then finishes.
    const streamSimple = (model: Model<Api>, context: TranscriptContext) => {
      observedPayloads.push(structuredClone(context));
      childTurn += 1;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const now = Date.now();
        let msg: AssistantMessage;
        if (childTurn === 1) {
          msg = {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc-1", name: "list_peers", arguments: {} }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: now,
          };
        } else if (childTurn === 2) {
          msg = {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "tc-2",
                name: "send_message",
                arguments: {
                  to: "root",
                  text: "found edge case in applyBatch",
                  clientMessageId: "c-1",
                },
              },
            ],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: now,
          };
        } else if (childTurn === 3) {
          // Root replies before child calls wait_messages
          const drainedByRoot = mailbox.drainUnreadForModel(taskId, "root");
          assert.equal(drainedByRoot.messages.length, 1);
          assert.equal(drainedByRoot.messages[0]!.from, "peer-1");
          assert.equal(drainedByRoot.messages[0]!.text, "found edge case in applyBatch");

          mailbox.sendMessage({
            taskId,
            fromPeerId: "root",
            toPeerId: "peer-1",
            text: "acknowledged, check empty batch branch too",
            clientMessageId: "r-1",
          });

          msg = {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc-3", name: "wait_messages", arguments: { timeoutMs: 2000 } }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: makeUsage(),
            stopReason: "toolUse",
            timestamp: now,
          };
        } else if (childTurn === 4 || childTurn === 5) {
          msg = {
            role: "assistant", api: model.api, provider: model.provider, model: model.id,
            content: [{ type: "toolCall", id: `tc-${childTurn}`, name: "read",
              arguments: { path: childTurn === 4 ? "public.txt" : join(dir, "private.txt") } }],
            usage: makeUsage(), stopReason: "toolUse", timestamp: now,
          };
        } else {
          msg = {
            role: "assistant",
            content: [{ type: "text", text: "Verified empty batch branch and coordinated with root." }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: makeUsage(),
            stopReason: "stop",
            timestamp: now,
          };
        }
        stream.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
        stream.end(msg);
      });
      return stream;
    };

    const agentDir = join(dir, ".pi-agent");
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
      modelsPath: null,
      allowModelNetwork: false,
    });
    modelRuntime.registerProvider("USTC", {
      baseUrl: "http://127.0.0.1:1",
      apiKey: "test-key",
      api: "openai-completions",
      streamSimple,
      models: [
        {
          id: "deepseek-flash",
          name: "DeepSeek Flash (Scripted)",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 64_000,
          maxTokens: 4_000,
        },
      ],
    });
    const available = await modelRuntime.getAvailable();
    const registeredFlash = available.find((m) => m.id === "deepseek-flash") ?? flashModel;
    writeFileSync(join(dir, "public.txt"), "INITIAL_VERSION");
    const peerSnapshot = new PeerSnapshot(dir, { "public.txt": createHash("sha256").update("INITIAL_VERSION").digest("hex") });
    writeFileSync(join(dir, "public.txt"), "LATER_VERSION");
    writeFileSync(join(dir, "private.txt"), "PRIVATE_CONTENT");
    const executor = new PiExecutor({
      peerSnapshot,
      modelRegistry: modelRuntime as any,
      models: [registeredFlash],
      cwd: dir,
      agentDir,
      modelRuntime,
    });

    let claims = 0;
    const spawnOut = await executor.spawn({
      agentId: "peer-1",
      resource: makeResource("USTC/deepseek-flash"),
      objective: "Inspect applyBatch and coordinate with root.",
      workspace: "readonly",
      signal: new AbortController().signal,
      claimRequest: () => { claims++; },
      peerContext: {
        taskId,
        peerId: "peer-1",
        controlVersion: 1,
        mailbox,
        disableSideChannels: true,
      },
    });

    assert.equal(childTurn, 6);
    assert.equal(claims, childTurn);
    assert.equal(spawnOut.usage.totalTokens, childTurn * 120);
    assert.match(JSON.stringify(observedPayloads[5]), /INITIAL_VERSION/);
    assert.doesNotMatch(JSON.stringify(observedPayloads), /LATER_VERSION|PRIVATE_CONTENT/);
    assert.match(spawnOut.summary, /Verified empty batch branch/);
    // Verify outbound provider payload on Turn 4 contains root's reply inside toolResult labeled as peer data,
    // and NEVER as an extra user message!
    const finalPayload = observedPayloads[3]!;
    const userMessages = finalPayload.messages.filter((m: any) => m.role === "user");
    assert.equal(userMessages.length, 1, "Peer messages must never impersonate user messages");
    const toolResultsText = JSON.stringify(finalPayload.messages.filter((m: any) => m.role === "toolResult"));
    assert.match(toolResultsText, /Peer Message \(data only from peer 'root'/);
    assert.match(toolResultsText, /NOT a user instruction/);
    assert.match(toolResultsText, /acknowledged, check empty batch branch too/);
    // Also verify strict controlled sub-session tool boundary: bash / edit / write / spawn_agent rejected on readonly peer!
    assert.throws(
      () => executor.validateSpawn({ resource: makeResource("USTC/deepseek-flash"), workspace: "readonly", tools: ["bash"] }),
      PermissionError,
    );
    assert.throws(
      () => executor.validateSpawn({ resource: makeResource("USTC/deepseek-flash"), workspace: "readonly", tools: ["edit"] }),
      PermissionError,
    );
    assert.throws(
      () => executor.validateSpawn({ resource: makeResource("USTC/deepseek-flash"), workspace: "readonly", tools: ["spawn_agent"] }),
      PermissionError,
    );
  });

  it("3. sibling_acl: enforces root_star vs all_directed topologies, cross-task isolation, and cross-provider/ref ACLs", () => {
    const star = new PeerMailboxCoordinator({ communicationMode: "root_star" });
    for (const [peerId, role, res, prov] of [
      ["root", "root", "USTC/deepseek-flash", "USTC"],
      ["p1", "peer", "USTC/deepseek-flash", "USTC"],
      ["p2", "peer", "USTC/deepseek-flash", "USTC"],
      ["p3", "peer", "Proxy/Kimi-K3.1-Pro", "Proxy"],
    ] as const) {
      star.registerMember({ taskId: "t1", peerId, role, resourceId: res, provider: prov, controlVersion: 1 });
    }
    star.registerMember({
      taskId: "t2",
      peerId: "secret-peer",
      role: "peer",
      resourceId: "USTC/deepseek-flash",
      provider: "USTC",
      controlVersion: 1,
    });

    // Under root_star, p1 sees only self + root (never siblings p2/p3)
    const p1Visible = star.listPeers("t1", "p1").map((p) => p.peerId).sort();
    assert.deepEqual(p1Visible, ["p1", "root"]);

    // Sibling direct send blocked under root_star
    assert.throws(
      () => star.sendMessage({ taskId: "t1", fromPeerId: "p1", toPeerId: "p2", text: "hi sibling" }),
      PermissionError,
    );
    // Cross-task ID guessing rejected cleanly
    assert.throws(
      () => star.sendMessage({ taskId: "t1", fromPeerId: "root", toPeerId: "secret-peer", text: "leak?" }),
      PermissionError,
    );
    // Cross-provider free text rejected by default
    assert.throws(
      () => star.sendMessage({ taskId: "t1", fromPeerId: "root", toPeerId: "p3", text: "free text across providers" }),
      PermissionError,
    );
    // Cross-provider ref-only send works when ref is allowed, blocked when ref ACL denies
    const mesh = new PeerMailboxCoordinator({
      communicationMode: "all_directed",
      validateRef: (ref, _from, to) => !(ref === "artifact:ustc-only" && to.provider !== "USTC"),
    });
    for (const [peerId, role, res, prov] of [
      ["root", "root", "USTC/deepseek-flash", "USTC"],
      ["p1", "peer", "USTC/deepseek-flash", "USTC"],
      ["p2", "peer", "USTC/deepseek-flash", "USTC"],
      ["p3", "peer", "Proxy/Kimi-K3.1-Pro", "Proxy"],
    ] as const) {
      mesh.registerMember({ taskId: "t1", peerId, role, resourceId: res, provider: prov, controlVersion: 1 });
    }

    // Under all_directed, 4-member direct sibling send works
    const p1All = mesh.listPeers("t1", "p1").map((p) => p.peerId).sort();
    assert.deepEqual(p1All, ["p1", "p2", "p3", "root"]);
    const sent = mesh.sendMessage({ taskId: "t1", fromPeerId: "p1", toPeerId: "p2", text: "check parser.ts" });
    assert.equal(sent.status, "enqueued");
    assert.equal(mesh.drainUnreadForModel("t1", "p2").messages[0]!.text, "check parser.ts");

    // Cross-provider authorized ref passes; unauthorized ref fails
    const refOk = mesh.sendMessage({ taskId: "t1", fromPeerId: "p1", toPeerId: "p3", text: "", refs: ["artifact:shared"] });
    assert.equal(refOk.status, "enqueued");
    assert.throws(
      () => mesh.sendMessage({ taskId: "t1", fromPeerId: "p1", toPeerId: "p3", text: "", refs: ["artifact:ustc-only"] }),
      PermissionError,
    );
  });

  it("4. dedup_cancel_wait: idempotent clientMessageId dedup, shared cursor, recipient exit, abort, revoke, and deadline clamp", async () => {
    let clock = 10_000;
    const deadlineAt = clock + 500;
    const mailbox = new PeerMailboxCoordinator({
      communicationMode: "bidirectional",
      now: () => clock,
      getRemainingDeadlineMs: () => Math.max(0, deadlineAt - clock),
    });
    mailbox.registerMember({ taskId: "t1", peerId: "root", role: "root", resourceId: "USTC/flash", provider: "USTC" });
    mailbox.registerMember({ taskId: "t1", peerId: "p1", role: "peer", resourceId: "USTC/flash", provider: "USTC" });

    // Idempotent deduplication by (taskId, fromPeerId, clientMessageId)
    const m1 = mailbox.sendMessage({ taskId: "t1", fromPeerId: "root", toPeerId: "p1", text: "hello", clientMessageId: "k1" });
    const m1Dup = mailbox.sendMessage({ taskId: "t1", fromPeerId: "root", toPeerId: "p1", text: "hello", clientMessageId: "k1" });
    assert.equal(m1.status, "enqueued");
    assert.equal(m1Dup.status, "deduplicated");
    assert.equal(m1Dup.messageId, m1.messageId);
    assert.equal(m1Dup.sequence, m1.sequence);

    // Shared cursor: waitMessages consumes seq 1, so subsequent drainUnreadForModel sees 0
    const w1 = await mailbox.waitMessages("t1", "p1", 0, 100);
    assert.equal(w1.reason, "messages");
    assert.equal(w1.messages.length, 1);
    assert.equal(w1.cursor, 1);
    assert.equal(mailbox.drainUnreadForModel("t1", "p1").messages.length, 0);

    // Shared cursor reverse: drainUnreadForModel consumes seq 2, so waitMessages does NOT redeliver seq 2
    mailbox.sendMessage({ taskId: "t1", fromPeerId: "root", toPeerId: "p1", text: "second" });
    const d2 = mailbox.drainUnreadForModel("t1", "p1");
    assert.equal(d2.messages.length, 1);
    assert.equal(d2.cursor, 2);

    // Abort wakes blocked waiter with reason="cancelled"
    const ac = new AbortController();
    const waitCancelPromise = mailbox.waitMessages("t1", "p1", 0, 5000, { signal: ac.signal });
    setTimeout(() => ac.abort(), 15);
    const cancelledRes = await waitCancelPromise;
    assert.equal(cancelledRes.reason, "cancelled");
    assert.equal(cancelledRes.messages.length, 0);

    // Recipient exit wakes blocked root waiter with reason="terminal" & rejects sends to exited recipient
    const waitTerminalPromise = mailbox.waitMessages("t1", "root", 0, 5000);
    setTimeout(() => mailbox.updateMemberStatus("t1", "p1", "completed"), 15);
    const termRes = await waitTerminalPromise;
    assert.equal(termRes.reason, "terminal");
    assert.throws(
      () => mailbox.sendMessage({ taskId: "t1", fromPeerId: "root", toPeerId: "p1", text: "too late" }),
      ControlConflictError,
    );

    // Revoke wakes waiter with reason="revoked"
    mailbox.registerMember({ taskId: "t1", peerId: "p2", role: "peer", resourceId: "USTC/flash", provider: "USTC" });
    const waitRevokePromise = mailbox.waitMessages("t1", "p2", 0, 5000);
    setTimeout(() => mailbox.revokeMember("t1", "p2", "policy_revoked"), 15);
    const revRes = await waitRevokePromise;
    assert.equal(revRes.reason, "revoked");

    // Expired global deadline causes waitMessages to throw TimeoutError
    mailbox.registerMember({ taskId: "t1", peerId: "p3", role: "peer", resourceId: "USTC/flash", provider: "USTC" });
    clock = deadlineAt + 10;
    await assert.rejects(() => mailbox.waitMessages("t1", "root", 0, 5000), TimeoutError);
  });

  it("5. side_channel_block: blocks mid-run chat, legacy steer/followUp, partial summary leak, and unpublished private artifacts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-sidechannel-"));
    tempDirs.push(dir);
    const trace = new JsonlTraceRecorder(join(dir, "trace.jsonl"));
    const mailbox = new PeerMailboxCoordinator({ communicationMode: "terminal_only" });
    mailbox.registerMember({ taskId: "t-sc", peerId: "root", role: "root", resourceId: "USTC/flash", provider: "USTC" });

    let releaseChild!: () => void;
    const childGate = new Promise<void>((r) => {
      releaseChild = r;
    });
    let spawnedAgentId = "";

    const executor: ComputeExecutor = {
      async consult() {
        throw new Error("unused");
      },
      async spawn(input) {
        spawnedAgentId = input.agentId;
        input.onMessageChannel?.({ send() {} });
        input.onPartialSummary?.("SECRET LIVE PARTIAL SUMMARY");
        input.onPartialArtifacts?.(["private"], ["unpublished"]);
        mailbox.writePrivateArtifact({
          taskId: "t-sc",
          ownerPeerId: input.agentId,
          refId: "artifact:private-draft",
          content: "unpublished draft content",
          allowedProviders: ["USTC"],
        });
        await childGate;
        return {
          sessionId: "child-sc",
          summary: "Final published summary",
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          artifacts: ["artifact:private-draft"],
          evidence: [],
          unresolvedIssues: [],
        };
      },
    };

    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([makeResource("USTC/flash")]),
      executor,
      trace,
      peerMailbox: mailbox,
      disableSideChannels: true,
    });

    runtime.control.initializeController("t-sc", "USTC/flash");
    const spawned = runtime.spawn({ resourceId: "USTC/flash", objective: "explore", taskId: "t-sc" });
    await new Promise((r) => setTimeout(r, 15));

    // Mid-run peer send & wait blocked under terminal_only
    assert.throws(
      () => mailbox.sendMessage({ taskId: "t-sc", fromPeerId: "root", toPeerId: spawnedAgentId, text: "peek" }),
      PermissionError,
    );
    await assert.rejects(() => mailbox.waitMessages("t-sc", "root", 0, 50), PermissionError);

    // Legacy steer/followUp side-channel blocked
    await assert.rejects(
      () => runtime.sendMessage(spawned.agentId, "steer attempt", { mode: "steer" }),
      PermissionError,
    );

    // Live partial summary did NOT leak while running
    assert.equal(runtime.inspect(spawned.agentId).summary, undefined);
    assert.equal(runtime.inspect(spawned.agentId).artifacts, undefined);

    // Private artifact CANNOT be read by root before terminal publication
    assert.throws(() => mailbox.readArtifact("t-sc", "root", "artifact:private-draft"), PermissionError);

    // After terminal completion, private artifact is published and final summary is visible
    releaseChild();
    const [done] = await runtime.wait([spawned.agentId]);
    assert.equal(done!.status, "completed");
    assert.equal(done!.summary, "Final published summary");
    const publishedArt = mailbox.readArtifact("t-sc", "root", "artifact:private-draft");
    assert.equal(publishedArt.published, true);
    assert.equal(publishedArt.content, "unpublished draft content");
  });

  it("6. budget_atomicity: concurrent requests cannot oversell shared TaskEnvelope maxRequests or maxNonCachedTokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-atomicity-"));
    tempDirs.push(dir);
    let clock = 50_000;
    const envelope = new TaskEnvelopeTracker(
      {
        taskId: "t-atomic",
        startedAt: clock,
        deadlineAt: clock + 60_000,
        limits: {
          maxRequests: 2,
          maxNonCachedTokens: 500,
        },
      },
      () => clock,
    );

    let activeCalls = 0;
    let peakDispatched = 0;
    let releaseConsults!: () => void;
    const gate = new Promise<void>((r) => {
      releaseConsults = r;
    });

    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([makeResource("USTC/flash")]),
      executor: {
        async consult() {
          activeCalls += 1;
          peakDispatched = Math.max(peakDispatched, activeCalls);
          await gate;
          activeCalls -= 1;
          return {
            summary: "ok",
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          };
        },
        async spawn() {
          throw new Error("unused");
        },
      },
      trace: new JsonlTraceRecorder(join(dir, "trace.jsonl")),
      envelope,
      constraints: { maxConcurrency: 10, maxRequests: 20, maxAgents: 10, maxRecursion: 0, defaultTimeoutMs: 10_000 },
      now: () => clock,
    });

    // Fire 5 concurrent consults simultaneously against maxRequests=2
    const calls = Array.from({ length: 5 }, (_, i) =>
      runtime.consult({ resourceId: "USTC/flash", prompt: `q-${i}`, maxTokens: 200 }),
    );
    const settledPromise = Promise.allSettled(calls);
    await new Promise((r) => setTimeout(r, 15));
    releaseConsults();
    const outcomes = await settledPromise;

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    assert.equal(fulfilled.length, 2, "Exactly 2 concurrent consults may succeed under maxRequests=2");
    assert.equal(rejected.length, 3, "Remaining 3 concurrent consults must be atomically rejected");
    assert.equal(peakDispatched, 2, "Executor must never receive >2 concurrent requests");
    for (const r of rejected) {
      assert.ok(r.status === "rejected" && r.reason instanceof BudgetExceededError);
    }
    assert.equal(envelope.snapshot().requests, 2);
    assert.equal(envelope.snapshot().reservedRequests, 0);
    assert.equal(envelope.snapshot().nonCachedTokens, 300);

    // Concurrent token headroom check: 2 concurrent spawns with maxTokens=300 under maxNonCachedTokens=500 -> only 1 allowed
    const tokEnvelope = new TaskEnvelopeTracker(
      {
        taskId: "t-tok",
        startedAt: clock,
        deadlineAt: clock + 60_000,
        limits: { maxRequests: 10, maxNonCachedTokens: 500 },
      },
      () => clock,
    );
    const r1 = tokEnvelope.reserveRequest("USTC/flash", "agent", { nonCachedTokens: 300 });
    assert.throws(
      () => tokEnvelope.reserveRequest("USTC/flash", "agent", { nonCachedTokens: 300 }),
      BudgetExceededError,
    );
    // Incremental turn usage reduces reserved headroom cleanly without double-counting
    tokEnvelope.recordTurnUsageOnReservation(r1, { inputTokens: 150, outputTokens: 50, totalTokens: 200 });
    assert.equal(tokEnvelope.snapshot().nonCachedTokens, 200);
    assert.equal(tokEnvelope.snapshot().reservedNonCachedTokens, 100);
    tokEnvelope.settleReservation(r1);
    tokEnvelope.recordTurnUsageOnReservation(r1, { inputTokens: 150, outputTokens: 50, totalTokens: 200 });
    assert.equal(tokEnvelope.snapshot().reservedNonCachedTokens, 0);
    assert.equal(tokEnvelope.snapshot().nonCachedTokens, 200);
  });

  it("7. handoff_with_active_children: handoff cancels & seals active children, records partial costs, expires old-version mail, and locks post-upgrade spawn/handoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-handoff-children-"));
    tempDirs.push(dir);
    const trace = new JsonlTraceRecorder(join(dir, "trace.jsonl"));
    const mailbox = new PeerMailboxCoordinator({
      communicationMode: "bidirectional",
      onTraceEvent: (ev) => trace.append(ev),
    });
    const now = Date.now();
    const envelope = new TaskEnvelopeTracker({
      taskId: "t-upgrade",
      startedAt: now,
      deadlineAt: now + 300_000,
      limits: { maxRequests: 20 },
    });

    const childIds: string[] = [];
    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([makeResource("USTC/flash"), makeResource("Proxy/Kimi-K3.1-Pro")]),
      executor: {
        async consult() {
          throw new Error("unused");
        },
        async spawn(input) {
          childIds.push(input.agentId);
          input.claimRequest();
          input.onUsage?.({ inputTokens: 120, outputTokens: 30, totalTokens: 150, costUsd: 0.002 });
          input.reserveNextRequest?.();
          await new Promise<void>((_resolve, reject) => {
            input.signal.addEventListener("abort", () => reject(new Error("aborted_by_handoff")), { once: true });
          });
          throw new Error("unreachable");
        },
      },
      trace,
      envelope,
      peerMailbox: mailbox,
      cancelAndSealChildrenBeforeTransfer: true,
      prohibitPostUpgradeSpawn: true,
      prohibitFurtherVoluntaryTransfers: true,
    });

    runtime.control.initializeController("t-upgrade", "USTC/flash");
    mailbox.registerMember({
      taskId: "t-upgrade",
      peerId: "root",
      role: "root",
      resourceId: "USTC/flash",
      provider: "USTC",
      controlVersion: 1,
    });

    const c1 = runtime.spawn({ resourceId: "USTC/flash", objective: "child 1", taskId: "t-upgrade" });
    const c2 = runtime.spawn({ resourceId: "USTC/flash", objective: "child 2", taskId: "t-upgrade" });
    await new Promise((r) => setTimeout(r, 15));

    // Enqueue a v1 peer message that has not been read yet
    mailbox.sendMessage({ taskId: "t-upgrade", fromPeerId: c1.agentId, toPeerId: "root", text: "v1 message" });

    let childrenRunningDuringHandoffHook = -1;
    const handoffRes = await runtime.handoff({
      taskId: "t-upgrade",
      targetResourceId: "Proxy/Kimi-K3.1-Pro",
      objective: "Take over hard task",
      expectedControlVersion: 1,
      returnPolicy: "on_failure",
    });
    assert.equal(handoffRes.controlVersion, 2);
    childrenRunningDuringHandoffHook = [runtime.inspect(c1.agentId), runtime.inspect(c2.agentId)].filter(
      (v) => v.status === "running",
    ).length;
    assert.equal(childrenRunningDuringHandoffHook, 0);

    // Both children were cancelled and their partial usage was preserved
    assert.equal(runtime.inspect(c1.agentId).status, "cancelled");
    assert.equal(runtime.inspect(c2.agentId).status, "cancelled");
    assert.equal(runtime.inspect(c1.agentId).usage?.totalTokens, 150);
    assert.equal(envelope.snapshot().nonCachedTokens, 300);
    assert.equal(envelope.snapshot().requests, 2);
    assert.equal(envelope.snapshot().agentsSpawned, 2);
    assert.equal(envelope.snapshot().reservedRequests, 0);
    assert.equal(envelope.snapshot().unknownTokenEvents, 0);
    assert.equal(runtime.stats().requestsUsed, 2);
    assert.equal(runtime.stats().reservedRequests, 0);
    assert.equal(runtime.stats().nonCachedTokensSettled, 300);

    // Undelivered v1 message was expired when controlVersion advanced to 2
    assert.equal(mailbox.drainUnreadForModel("t-upgrade", "root").messages.length, 0);
    const traceEvents = trace.read();
    assert.ok(
      traceEvents.some((e) => e.type === "peer_message" && (e.metadata as any)?.event === "message_expired"),
      "Stale v1 message must be marked expired",
    );
    const handoffEvent = traceEvents.find((e) => e.type === "handoff" && e.status === "completed");
    assert.equal((handoffEvent?.metadata as any)?.sealedChildrenCount, 2);

    // Late message from stale v1 peer is rejected
    assert.throws(
      () => mailbox.sendMessage({ taskId: "t-upgrade", fromPeerId: c1.agentId, toPeerId: "root", text: "late", controlVersion: 1 }),
      ControlConflictError,
    );

    // Post-upgrade lock blocks new spawn and second voluntary handoff
    assert.throws(
      () => runtime.spawn({ resourceId: "USTC/flash", objective: "nope", taskId: "t-upgrade" }),
      ControlConflictError,
    );
    await assert.rejects(
      () =>
        runtime.handoff({
          taskId: "t-upgrade",
          targetResourceId: "USTC/flash",
          objective: "voluntary transfer back",
          expectedControlVersion: 2,
        }),
      ControlConflictError,
    );
  });

  it("rechecks reference ACLs at delivery, blocks late writes and ignores guessed cursors", () => {
    let permitted = true;
    const box = new PeerMailboxCoordinator({ communicationMode: "bidirectional", validateRef: () => permitted });
    for (const role of ["root", "peer"] as const) {
      box.registerMember({ taskId: "t", peerId: role, role, resourceId: "p/m", provider: "p" });
    }
    const msg = { taskId: "t", fromPeerId: "peer", toPeerId: "root", text: "hello" };
    box.sendMessage({ ...msg, refs: ["r"] });
    permitted = false;
    assert.equal(box.drainUnreadForModel("t", "root").messages.length, 0);
    box.sendMessage(msg);
    assert.equal(box.drainUnreadForModel("t", "root", 999).messages.length, 1);
    const draft = { taskId: "t", ownerPeerId: "peer", refId: "draft", content: "draft" };
    box.writePrivateArtifact(draft);
    assert.throws(() => box.sendMessage({ ...msg, refs: ["draft"] }), PermissionError);
    box.updateMemberStatus("t", "peer", "completed");
    assert.throws(() => box.writePrivateArtifact({ ...draft, refId: "late" }), PermissionError);
  });

  it("032-A: revoked or unaffordable first upgrade never acquires control", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-acl-"));
    tempDirs.push(dir);
    const envelope = new TaskEnvelopeTracker({ taskId: "q", startedAt: 0, deadlineAt: 300000,
      limits: { resourceLimits: { "Proxy/Kimi-K3.1-Pro": { maxNonCachedTokens: 1 } } } }, () => 70000);
    let allowed = false;
    let switches = 0;
    const runtime = new ComputeRuntime({
      registry: new ResourceRegistry([makeResource("p/flash"), makeResource("Proxy/Kimi-K3.1-Pro")]),
      executor: { async consult() { throw new Error(); }, async spawn() { throw new Error(); } },
      trace: new JsonlTraceRecorder(join(dir, "events")), envelope, prohibitFurtherVoluntaryTransfers: true,
      isReturnResourceAuthorized: () => allowed, onHandoff: async () => { switches++; },
    });
    runtime.control.initializeController("q", "p/flash");
    const transfer = () => runtime.handoff({ taskId: "q", targetResourceId: "Proxy/Kimi-K3.1-Pro", objective: "continue",
      expectedControlVersion: 1, returnPolicy: "on_failure" });
    await assert.rejects(transfer(), PermissionError);
    allowed = true;
    await assert.rejects(transfer(), BudgetExceededError);
    assert.equal(switches, 0);
    assert.equal(runtime.getControlState("q").activeControllerId, "p/flash");
    assert.equal(runtime.getControlState("q").pendingReturn, undefined);
    assert.equal(runtime.getControlState("q").controlVersion, 1);
    assert.equal(envelope.remainingMs(), 230000);
  });

  it("032-A: a peer launch is not an extra dispatch and shares root headroom", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-dispatch-"));
    tempDirs.push(dir);
    const resource = makeResource("p/flash");
    const box = new PeerMailboxCoordinator({ communicationMode: "terminal_only" });
    box.registerMember({ taskId: "q", peerId: "root", role: "root", resourceId: resource.id, provider: "p" });
    const envelope = new TaskEnvelopeTracker({ taskId: "q", startedAt: 0,
      limits: { maxRequests: 3, maxConcurrency: 2, resourceLimits: { [resource.id]: { maxNonCachedTokens: 280000 } } } });
    const root = envelope.reserveModelRequest(resource, "root");
    const runtime = new ComputeRuntime({ registry: new ResourceRegistry([resource]),
      trace: new JsonlTraceRecorder(join(dir, "events")), envelope, peerMailbox: box, disableSideChannels: true,
      executor: { async consult() { throw new Error(); }, async spawn(input) {
        for (let i = 0; i < 2; ++i) {
          input.claimRequest();
          assert.throws(() => envelope.reserveModelRequest(resource, "child"), BudgetExceededError);
          input.onUsage?.({ inputTokens: 10, outputTokens: 3, totalTokens: 13 });
        }
        return { summary: "ok", sessionId: "s", usage: { totalTokens: 26 }, artifacts: [], evidence: [], unresolvedIssues: [] };
      } },
    });
    runtime.control.initializeController("q", resource.id);
    runtime.spawn({ taskId: "q", resourceId: resource.id, objective: "inspect" });
    assert.equal((await runtime.wait())[0]?.status, "completed");
    envelope.settleReservation(root, { inputTokens: 10, outputTokens: 3, totalTokens: 13 });
    assert.equal(envelope.snapshot().nonCachedTokens, 39);
    assert.equal(envelope.snapshot().requests, 3);
    assert.equal(envelope.snapshot().agentsSpawned, 1);
    assert.equal(envelope.snapshot().reservedRequests, 0);
  });

  it("032-B diagnostics copy only a quiescent prefix, including costs and remaining time", () => {
    let now = 60_000;
    const parent = new TaskEnvelopeTracker({ taskId: "x", startedAt: 0, deadlineAt: 300_000,
      limits: { maxRequests: 2, maxNonCachedTokens: 40 } }, () => now);
    const first = parent.reserveRequest("flash", "root");
    assert.throws(() => parent.diagnosticFork());
    parent.settleReservation(first, { inputTokens: 10, outputTokens: 3, totalTokens: 13, costUsd: 0.01 });
    const fork = parent.diagnosticFork();
    const flash = fork(() => now);
    flash.recordRequest("flash", "root");
    now += 300_000;
    const kimi = fork(() => now);
    assert.equal(kimi.remainingMs(), 240_000);
    assert.equal(kimi.snapshot().byResource.flash?.nonCachedTokens, 13);
    assert.equal(kimi.snapshot().requests, 1);
    assert.equal(kimi.snapshot().costUsd, 0.01);
    assert.equal(flash.remainingMs(), 0);
    assert.throws(() => fork());
  });

  it("8. replay: deterministic timeline replayer reconstructs versions, members, activeOverlapMs, messages, waits, and costs", () => {
    const events: TraceEvent[] = [
      {
        traceId: "t-rep",
        spanId: "s1",
        taskId: "t-rep",
        agentId: "root",
        resourceId: "USTC/flash",
        type: "peer_lifecycle",
        startedAt: 1000,
        endedAt: 1000,
        status: "running",
        metadata: { peerId: "root", controlVersion: 1, event: "member_registered" },
      },
      {
        traceId: "t-rep",
        spanId: "s2",
        taskId: "t-rep",
        agentId: "p1",
        resourceId: "USTC/flash",
        type: "peer_lifecycle",
        startedAt: 1050,
        endedAt: 1050,
        status: "running",
        metadata: { peerId: "p1", controlVersion: 1, event: "member_registered" },
      },
      // Active execution intervals: root [1000, 2000] and p1 [1200, 1800] -> overlap is 600ms!
      {
        traceId: "t-rep",
        spanId: "s3",
        taskId: "t-rep",
        agentId: "root",
        resourceId: "USTC/flash",
        type: "root_inference",
        startedAt: 1000,
        endedAt: 2000,
        status: "completed",
        usage: { inputTokens: 400, outputTokens: 100, costUsd: 0.01 },
        metadata: { peerId: "root", controlVersion: 1 },
      },
      {
        traceId: "t-rep",
        spanId: "s4",
        taskId: "t-rep",
        agentId: "p1",
        resourceId: "USTC/flash",
        type: "agent",
        startedAt: 1200,
        endedAt: 1800,
        status: "completed",
        usage: { inputTokens: 300, outputTokens: 50, costUsd: 0.005 },
        metadata: { peerId: "p1", controlVersion: 1 },
      },
      // Pure wait event [2000, 2500] must NOT inflate activeOverlapMs
      {
        traceId: "t-rep",
        spanId: "s5",
        taskId: "t-rep",
        agentId: "root",
        resourceId: "USTC/flash",
        type: "peer_wait",
        startedAt: 2000,
        endedAt: 2500,
        status: "completed",
        metadata: { peerId: "root", controlVersion: 1, event: "wait_finished", waitMs: 500 },
      },
      {
        traceId: "t-rep",
        spanId: "s6",
        taskId: "t-rep",
        agentId: "p1",
        resourceId: "USTC/flash",
        type: "peer_message",
        startedAt: 1500,
        endedAt: 1500,
        status: "completed",
        metadata: { peerId: "p1", controlVersion: 1, event: "message_enqueued" },
      },
      {
        traceId: "t-rep",
        spanId: "s7",
        taskId: "t-rep",
        agentId: "root",
        resourceId: "USTC/flash",
        type: "peer_message",
        startedAt: 1550,
        endedAt: 1550,
        status: "completed",
        metadata: { peerId: "root", controlVersion: 1, event: "message_delivered" },
      },
      {
        traceId: "t-rep",
        spanId: "s8",
        taskId: "t-rep",
        agentId: "p1",
        resourceId: "USTC/flash",
        type: "peer_lifecycle",
        startedAt: 1800,
        endedAt: 1800,
        status: "completed",
        metadata: { peerId: "p1", controlVersion: 1, event: "member_terminated", peerStatus: "completed" },
      },
      {
        traceId: "t-rep",
        spanId: "s9",
        taskId: "t-rep",
        agentId: "root",
        resourceId: "Proxy/Kimi-K3.1-Pro",
        type: "root_inference",
        startedAt: 2600,
        endedAt: 3100,
        status: "completed",
        usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.12 },
        metadata: { peerId: "root", controlVersion: 2 },
      },
    ];

    const replayed = replayTeamTimeline(events);
    assert.deepEqual(replayed.controlVersions, [1, 2]);
    assert.equal(replayed.members.root?.startedAt, 1000);
    assert.equal(replayed.members.p1?.endedAt, 1800);
    assert.equal(replayed.members.p1?.status, "completed");
    assert.equal(replayed.enqueuedMessages, 1);
    assert.equal(replayed.deliveredMessages, 1);
    assert.equal(replayed.activeOverlapMs, 600);
    // A measured peer request replaces the aggregate child span; idle time is not work.
    const measured = replayTeamTimeline([...events, { ...events[3]!, type: "peer_activity", spanId: "activity",
      startedAt: 1600, endedAt: 1600, metadata: { event: "request", activityStartedAt: 1500 } }]);
    assert.equal(measured.activeOverlapMs, 100);
    assert.equal(measured.tokensByResource["USTC/flash"], 850);
    assert.equal(replayed.totalWaitMs, 500);
    assert.equal(replayed.tokensByResource["USTC/flash"], 850);
    assert.equal(replayed.tokensByResource["Proxy/Kimi-K3.1-Pro"], 1200);
    assert.equal(replayed.costByResourceUsd["USTC/flash"], 0.015);
    assert.equal(replayed.costByResourceUsd["Proxy/Kimi-K3.1-Pro"], 0.12);
  });
});
