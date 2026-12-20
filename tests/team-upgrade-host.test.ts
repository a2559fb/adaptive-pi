import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";
import { auditProviderPayload } from "../src/telemetry/provider-audit.ts";
import { TaskEnvelopeTracker } from "../src/runtime/task-envelope.ts";
import { TaskControlManager } from "../src/runtime/handoff.ts";
import { VerificationLedger } from "../src/telemetry/verification.ts";

it("032-A: first root upgrade, adapted requests 1–3, and compacted context (local HTTP only)", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "team-upgrade-host-"));
  const agentDir = join(cwd, ".pi-agent");
  const tracePath = join(cwd, "trace.jsonl");
  const intake = Date.now() - 60_000;
  const env = {
    ADAPTIVE_PI_ALLOWED_RESOURCES: "abundant/flash,Proxy/Kimi-K3.1-Pro",
    ADAPTIVE_PI_UPGRADE_TARGET: "Proxy/Kimi-K3.1-Pro", ADAPTIVE_PI_UPGRADE_EFFORT: "low",
    ADAPTIVE_PI_REQUEST_CLOCK: "1",
    ADAPTIVE_PI_DEADLINE_MS: "300000", ADAPTIVE_PI_INTAKE_EPOCH_MS: String(intake),
    ADAPTIVE_PI_MEMORY_MODE: "off", ADAPTIVE_PI_JOURNAL_MODE: "off",
    ADAPTIVE_PI_TRACE: tracePath, ADAPTIVE_PI_MEMORY_DB: ":memory:",
    ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS: "5",
  };
  const original = { ...process.env };
  Object.assign(process.env, env);
  const requests: Array<{ model: string; messages: Array<{ role: string; content: string }>; tools: unknown[] }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    const n = requests.length;
    const tool = ["write", "handoff", "read", "get_resources"][n - 1];
    const args = [{ path: "partial.txt", content: "partial work" },
      { targetResourceId: "Proxy/Kimi-K3.1-Pro", objective: "Continue the original task" }, { path: "partial.txt" }, {}][n - 1];
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${n}`, type: "function",
      function: { name: tool, arguments: JSON.stringify(args) } }] } : { role: "assistant", content: "delivered" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const base = { id: `reply-${n}`, object: "chat.completion.chunk", model: request.model, created: 1 };
    for (const chunk of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ]) res.write(`data: ${JSON.stringify({ ...base, ...chunk })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  t.after(() => {
    server.close();
    for (const k of Object.keys(env)) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  for (const [provider, id] of [["abundant", "flash"], ["Proxy", "Kimi-K3.1-Pro"]] as const) {
    modelRuntime.registerProvider(provider, {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test", api: "openai-completions",
      models: [{ id, name: id, reasoning: true, thinkingLevelMap: { low: "low", medium: null },
        input: ["text"], contextWindow: 64000, maxTokens: 4000,
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
    });
  }
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [pi => {
      // Deterministic compaction projection before the extension's context hook. No summarizer call.
      pi.on("context", event => {
        if (requests.length !== 4) return;
        return { messages: event.messages.filter(m => m.role === "system" || m.role === "user") };
      });
    }, adaptivePiExtension],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), model: modelRuntime.getModel("abundant", "flash")!, thinkingLevel: "low" });
  t.after(() => session.dispose());
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: e => errors.push(e.error) });
  await session.prompt("ORIGINAL TASK");
  assert.deepEqual(errors, []);
  assert.deepEqual(requests.map(r => r.model), ["flash", "flash", "Kimi-K3.1-Pro", "Kimi-K3.1-Pro", "Kimi-K3.1-Pro"]);
  assert.equal(session.thinkingLevel, "low");
  assert.match(JSON.stringify(requests[0]!.tools), /Kimi-K3.1-Pro \(low, on_failure\)/);
  assert.equal(session.getLastAssistantText(), "delivered");
  assert.equal(readFileSync(join(cwd, "partial.txt"), "utf8"), "partial work");
  assert.doesNotMatch(JSON.stringify(requests[0]!.tools), /consult_model|spawn_agent|set_next_effort/);
  const events = readFileSync(tracePath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const audit = events.filter(e => e.type === "root_request").map(e => e.metadata);
  assert.deepEqual(audit.map(a => a.controlVersion), [1, 1, 2, 2, 2]);
  assert.deepEqual(audit.map(a => a.budget.requests), [0, 1, 2, 3, 4]);
  const roots = events.filter(e => e.type === "root_inference");
  assert.equal(roots.length, requests.length);
  assert.deepEqual(audit.map(a => a.inferenceSpanId), roots.map(e => e.spanId));
  assert.deepEqual(audit.map(a => a.budget.reservedRequests), [1, 1, 1, 1, 1]);
  assert.equal(events.filter(e => e.type === "handoff" && e.status === "completed").length, 1);
  assert.equal(events.some(e => e.type === "handoff_return" && e.status === "completed"), false);
  for (const [i, r] of requests.entries()) {
    const a = audit[i];
    assert.equal(a.budget.startedAt, intake);
    assert.equal(a.budget.deadlineAt, intake + 300000);
    assert.ok(a.clockSentMs > 0 && a.clockSentMs <= 240000);
    assert.match(JSON.stringify(r.messages), /ORIGINAL TASK/);
    assert.equal(r.messages.at(-1)?.role, "system");
    assert.equal(r.messages.filter(m => String(m.content).includes("[Runtime Host Clock]")).length, 1);
    assert.ok(r.messages.at(-1)?.content.includes(`remainingMs=${a.clockSentMs};`));
    assert.deepEqual(a.messageRoles, r.messages.map(m => m.role));
    assert.equal(a.transitionPositions.length, i === 2 ? 1 : 0);
    if (i === 2) assert.equal(r.messages[a.transitionPositions[0]]?.role, "tool");
    assert.ok(a.handoffVisible && a.targetAuthorized && a.targetResolvable);
  }
});

it("032-A: audit alone does not change requests; unrecognized clock shapes are not reported sent", () => {
  const raw = { input: [{ role: "user", content: "task" }] };
  const clock = { remainingMs: 45, deadlineMs: 300000 };
  assert.equal(auditProviderPayload(raw).replacement, undefined);
  assert.equal(auditProviderPayload({}, clock).metadata.clockSentMs, null);
  assert.deepEqual(auditProviderPayload(raw, clock).metadata.messageRoles, ["user", "developer"]);
  assert.equal(raw.input.length, 1);
});

it("restores a quiescent study snapshot without resetting elapsed time or spent budget", () => {
  const parent = new TaskEnvelopeTracker({ taskId: "t", startedAt: 1000, deadlineAt: 301000,
    limits: { maxRequests: 8, maxNonCachedTokens: 1000 } }, () => 61000);
  const r = parent.reserveRequest("USTC/deepseek-flash", "root");
  parent.settleReservation(r, { inputTokens: 30, outputTokens: 10, totalTokens: 40, costUsd: 0.002 });
  const snap = parent.snapshot(61000);
  const restored = TaskEnvelopeTracker.restore(snap, 200000, () => 200500);
  const out = restored.snapshot();
  assert.equal(out.startedAt, 140000);
  assert.equal(out.deadlineAt, 440000);
  assert.equal(out.remainingMs, 239500);
  assert.equal(out.requests, 1);
  assert.equal(out.nonCachedTokens, 40);
  assert.equal(out.costUsd, 0.002);
  assert.throws(() => TaskEnvelopeTracker.restore({ ...snap, reservedRequests: 1 }, 200000));
  const manager = new TaskControlManager();
  manager.initializeController("t", "USTC/deepseek-flash");
  const control = manager.getState("t");
  assert.equal(control.controlVersion, 1);
  assert.throws(() => manager.restoreState({ ...control, inTransition: true }));
  assert.equal(manager.restoreState(control).controlVersion, 1);
  const ledger = new VerificationLedger();
  ledger.restore([{ checkId: "c1", source: "smoke", criterionRef: "shell:x", commandSummary: "x",
    checkerVersion: "v", workingDirLabel: "w", gitRevision: "unknown", preWorktreeDigest: "a",
    postWorktreeDigest: "a", shortPostDigest: "a", preCheckerDigest: "b", postCheckerDigest: "b",
    executed: true, exitCode: 0, outcome: "pass", coverageScope: "unknown", evidenceRefs: [], observedAt: 1 }]);
  assert.equal(ledger.listAll().length, 1);
});
