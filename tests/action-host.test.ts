import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";
import { JsonlTraceRecorder } from "../src/telemetry/trace.ts";

it("records host action receipts for files, memory, checks and blocked commands without exposing content", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "action-host-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "T"], { cwd });
  writeFileSync(join(cwd, "app.py"), "def limit():\n    return 3\n", "utf8");
  writeFileSync(join(cwd, "ci_gate.py"), "from app import limit\nassert limit() == 5\n", "utf8");
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd });
  const agentDir = join(cwd, "agent");
  const tracePath = join(cwd, "trace.jsonl");
  const env = {
    ADAPTIVE_PI_WORKSPACE_GUARD: "1", ADAPTIVE_PI_MEMORY_MODE: "full",
    ADAPTIVE_PI_JOURNAL_MODE: "off", ADAPTIVE_PI_COMPUTE_MODE: "off", ADAPTIVE_PI_PROMPT_MODE: "off",
    ADAPTIVE_PI_TELEMETRY_MODE: "on", ADAPTIVE_PI_TELEMETRY_INDEX: "1",
    ADAPTIVE_PI_TRACE: tracePath, ADAPTIVE_PI_MEMORY_DB: ":memory:",
  };
  const original = { ...process.env };
  Object.assign(process.env, env);
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const n = requests.length + 1;
    let delta: Record<string, unknown>;
    if (n === 1) {
      delta = { role: "assistant", tool_calls: [
        { index: 0, id: "write_one", type: "function", function: { name: "write",
          arguments: JSON.stringify({ path: "app.py", content: "def limit():\n    return 5  # SECRET_WRITE_BODY\n" }) } },
        { index: 1, id: "memory_one", type: "function", function: { name: "memory_write",
          arguments: JSON.stringify({ kind: "semantic", content: "SECRET_MEMORY_BODY" }) } },
      ] };
    } else if (n === 2) {
      delta = { role: "assistant", tool_calls: [{ index: 0, id: "check_one", type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command: "python3 ci_gate.py" }) } }] };
    } else if (n === 3) {
      delta = { role: "assistant", tool_calls: [{ index: 0, id: "blocked_one", type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command: "python3 -c 'import sqlite3; assert True'" }) } }] };
    } else {
      delta = { role: "assistant", content: "done" };
    }
    requests.push(payload);
    const finish = delta.tool_calls ? "tool_calls" : "stop";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ]) res.write(`data: ${JSON.stringify({ id: `a-${n}`, object: "chat.completion.chunk", model: payload.model, created: 1, ...chunk })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const requests: unknown[] = [];
  t.after(() => {
    server.closeAllConnections();
    server.close();
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerProvider("local", { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test",
    api: "openai-completions", models: [{ id: "flash", name: "flash", reasoning: false,
      input: ["text"], contextWindow: 32_000, maxTokens: 1024, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] });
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
  await session.prompt("Update the limit and verify it.");
  assert.deepEqual(errors, []);
  assert.equal(session.getLastAssistantText(), "done");
  assert.equal(requests.length, 4);
  assert.match(readFileSync(join(cwd, "app.py"), "utf8"), /SECRET_WRITE_BODY/);

  const trace = new JsonlTraceRecorder(tracePath).read();
  const actions = trace.filter(event => event.type === "action");
  assert.equal(actions.length, 4);
  const meta = (event: { metadata?: Record<string, unknown> }) => event.metadata as any;
  const write = actions.find(event => event.metadata?.toolCallId === "write_one")!;
  assert.equal(write.status, "completed");
  assert.equal(meta(write).executed, true);
  assert.equal(meta(write).actorResourceId, "local/flash");
  assert.equal(meta(write).controlVersion, 1);
  assert.deepEqual(meta(write).writes, [{ kind: "file", id: "app.py" }]);
  assert.equal(meta(write).properties.tracked, true);

  const memory = actions.find(event => event.metadata?.toolCallId === "memory_one")!;
  assert.equal(memory.status, "completed");
  assert.equal(meta(memory).writes.length, 1);
  assert.equal(meta(memory).writes[0].kind, "memory");
  assert.equal(meta(memory).properties.tracked, true);

  const check = actions.find(event => event.metadata?.toolCallId === "check_one")!;
  assert.equal(check.status, "completed");
  assert.deepEqual(meta(check).missing, ["untracked_side_effects"]);
  assert.equal(meta(check).properties.complete, false);
  assert.equal(meta(check).evidenceRefs.length, 1);
  assert.match(meta(check).evidenceRefs[0], /^check:/);
  const evaluation = trace.find(event => event.type === "evaluation")!;
  assert.ok(evaluation.artifactRefs?.includes(meta(check).evidenceRefs[0]));
  assert.equal(trace.filter(event => event.type === "evaluation").length, 1);

  const blocked = actions.find(event => event.metadata?.toolCallId === "blocked_one")!;
  assert.equal(blocked.status, "rejected");
  assert.equal(meta(blocked).executed, false);
  assert.equal(meta(blocked).errorCategory, "rejected");
  assert.ok(meta(blocked).missing.includes("not_executed"));
  assert.equal(meta(blocked).evidenceRefs.length, 0);

  const encoded = JSON.stringify(actions);
  assert.doesNotMatch(encoded, /SECRET_WRITE_BODY|SECRET_MEMORY_BODY|sqlite3|ci_gate\.py|AssertionError/);
});
