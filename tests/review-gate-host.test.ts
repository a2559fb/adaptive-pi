import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";

it("042 Pi host gate: public check + no-tool finish triggers one review, feeds root, never loops", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "review-host-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "T"], { cwd });
  writeFileSync(join(cwd, "app.py"), "def limit():\n    return 3\n", "utf8");
  writeFileSync(join(cwd, "ci_gate.py"), "from app import limit\nassert limit() == 5\n", "utf8");
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd });
  writeFileSync(join(cwd, "app.py"), "def limit():\n    return 5\n", "utf8");
  const agentDir = join(cwd, "agent");
  const tracePath = join(cwd, ".adaptive-pi", "trace.jsonl");
  const env = {
    ADAPTIVE_PI_PREDELIVERY_REVIEW: "gate", ADAPTIVE_PI_MEMORY_MODE: "off",
    ADAPTIVE_PI_JOURNAL_MODE: "off", ADAPTIVE_PI_COMPUTE_MODE: "off", ADAPTIVE_PI_PROMPT_MODE: "off",
    ADAPTIVE_PI_TELEMETRY_MODE: "on", ADAPTIVE_PI_TELEMETRY_INDEX: "0",
    ADAPTIVE_PI_TRACE: tracePath, ADAPTIVE_PI_MEMORY_DB: ":memory:",
    ADAPTIVE_PI_DEADLINE_MS: "300000", ADAPTIVE_PI_INTAKE_EPOCH_MS: String(Date.now()),
  };
  const original = { ...process.env };
  Object.assign(process.env, env);
  const requests: Array<{ messages: Array<{ role: string; content?: unknown; tool_calls?: unknown }>; tools?: unknown }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    const raw = JSON.stringify(payload);
    const isReview = raw.includes("pre-delivery adversarial") || raw.includes("Return ONLY a JSON object matching");
    const hasReviewFeedback = raw.includes("adaptive_pi_predelivery_review");
    const hasToolResult = payload.messages.some((m: { role: string }) => m.role === "tool");
    const n = requests.length;
    let delta: Record<string, unknown>;
    if (isReview) {
      delta = { role: "assistant", content: JSON.stringify({ verdict: "risks_found", findings: [{
        claim: "zero limit falls through instead of rejecting", evidenceRefs: ["app.py:2"], epistemicStatus: "observed",
        path: "app.py", line: 2, boundaryCondition: "limit()==0 returns 5 instead of rejecting",
      }] }) };
    } else if (!hasToolResult && !hasReviewFeedback) {
      delta = { role: "assistant", tool_calls: [{ index: 0, id: "run_check", type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command: "python3 ci_gate.py" }) } }] };
    } else if (hasReviewFeedback) {
      delta = { role: "assistant", content: "patched after review" };
    } else {
      delta = { role: "assistant", content: "delivery attempt" };
    }
    const finish = delta.tool_calls ? "tool_calls" : "stop";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ]) res.write(`data: ${JSON.stringify({ id: `r-${n}`, object: "chat.completion.chunk", model: payload.model, created: 1, ...chunk })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  t.after(() => {
    server.close();
    for (const k of Object.keys(env)) {
      if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k];
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerProvider("local", { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test",
    api: "openai-completions", models: [{ id: "flash", name: "flash", reasoning: false,
      input: ["text"], contextWindow: 32000, maxTokens: 1024, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [adaptivePiExtension] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), model: modelRuntime.getModel("local", "flash")! });
  t.after(() => session.dispose());
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: e => errors.push(e.error) });
  await session.prompt("Fix the limit boundary.");
  assert.deepEqual(errors, []);
  assert.equal(session.getLastAssistantText(), "patched after review");
  // Root bash check + root delivery attempt + one review consult + root post-review reply.
  assert.equal(requests.length, 4);
  const reviewRequests = requests.filter((r) => JSON.stringify(r).includes("pre-delivery adversarial"));
  assert.equal(reviewRequests.length, 1);
  const postReview = requests[3]!;
  assert.match(JSON.stringify(postReview.messages), /adaptive_pi_predelivery_review/);
  assert.match(JSON.stringify(postReview.messages), /zero limit falls through/);
  const trace = readFileSync(tracePath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const reviews = trace.filter((e) => e.type === "pre_delivery_review");
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]!.metadata.verdict, "risks_found");
  assert.equal(reviews[0]!.metadata.requestsUsed, 1);
  assert.equal(reviews[0]!.metadata.usageAccounting, "summary");
  const dispatch = trace.find(e => e.type === "inference" && e.status === "completed");
  assert.equal(dispatch.parentSpanId, reviews[0]!.spanId);
  assert.equal(dispatch.spanId, reviews[0]!.metadata.inferenceSpanId);
  assert.equal(dispatch.traceId, reviews[0]!.traceId);
  // No review_diff tool is registered in gate mode.
  assert.doesNotMatch(JSON.stringify(requests[0]!.tools ?? []), /review_diff/);
});

it("042 Pi host tool_only: registers read-only review_diff and executes one bounded review on demand", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "review-host-tool-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "T"], { cwd });
  writeFileSync(join(cwd, "app.py"), "def limit():\n    return 5\n", "utf8");
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd });
  writeFileSync(join(cwd, "app.py"), "def limit():\n    return 5  # changed\n", "utf8");
  const agentDir = join(cwd, "agent");
  const env = {
    ADAPTIVE_PI_PREDELIVERY_REVIEW: "tool_only", ADAPTIVE_PI_MEMORY_MODE: "off",
    ADAPTIVE_PI_JOURNAL_MODE: "off", ADAPTIVE_PI_COMPUTE_MODE: "off", ADAPTIVE_PI_PROMPT_MODE: "off",
    ADAPTIVE_PI_TELEMETRY_MODE: "off", ADAPTIVE_PI_TRACE: join(cwd, ".adaptive-pi", "trace.jsonl"),
    ADAPTIVE_PI_MEMORY_DB: ":memory:", ADAPTIVE_PI_DEADLINE_MS: "300000",
    ADAPTIVE_PI_INTAKE_EPOCH_MS: String(Date.now()),
  };
  const original = { ...process.env };
  Object.assign(process.env, env);
  const requests: Array<{ messages: Array<{ role: string; content?: unknown }>; tools?: unknown }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    const isReview = payload.messages.some((m: { role: string; content?: unknown }) =>
      m.role === "system" && String(m.content ?? "").includes("strictly read-only pre-delivery adversarial"));
    const hasTool = payload.messages.some((m: { role: string }) => m.role === "tool");
    const n = requests.length;
    let delta: Record<string, unknown>;
    if (isReview) {
      delta = { role: "assistant", content: JSON.stringify({ verdict: "clear", findings: [] }) };
    } else if (!hasTool) {
      delta = { role: "assistant", tool_calls: [{ index: 0, id: "review_one", type: "function",
        function: { name: "review_diff", arguments: "{}" } }] };
    } else {
      delta = { role: "assistant", content: "finished" };
    }
    const finish = delta.tool_calls ? "tool_calls" : "stop";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ]) res.write(`data: ${JSON.stringify({ id: `t-${n}`, object: "chat.completion.chunk", model: payload.model, created: 1, ...chunk })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  t.after(() => {
    server.close();
    for (const k of Object.keys(env)) {
      if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k];
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerProvider("local", { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test",
    api: "openai-completions", models: [{ id: "flash", name: "flash", reasoning: false,
      input: ["text"], contextWindow: 32000, maxTokens: 1024, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [adaptivePiExtension] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), model: modelRuntime.getModel("local", "flash")! });
  t.after(() => session.dispose());
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: e => errors.push(e.error) });
  await session.prompt("Check the boundary.");
  assert.deepEqual(errors, []);
  assert.equal(session.getLastAssistantText(), "finished");
  assert.match(JSON.stringify(requests[0]!.tools ?? []), /review_diff/);
  assert.equal(requests.filter((r) => r.messages.some((m) => m.role === "system" &&
    String(m.content ?? "").includes("strictly read-only pre-delivery adversarial"))).length, 1);
  const toolMsg = requests[2]!.messages.find((m) => m.role === "tool");
  assert.match(JSON.stringify(toolMsg), /adaptive_pi_predelivery_review/);
});
