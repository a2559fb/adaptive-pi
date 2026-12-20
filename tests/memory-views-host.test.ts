import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionContext } from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { MemoryViews, type Viewer, type StudyMessage } from "../src/memory/views.ts";
import { auditMemoryObservation, memoryStudyProbe } from "../src/adapters/memory-study.ts";
import { captureMemoryRead, type ReadToken } from "../src/observation/memory-wire.ts";

for (const api of ["openai-completions", "openai-responses"] as const) {
it(`036 Pi host ${api}: real memory_read, dropped projection, exact wire receipt, resume once, no changes when silent`, async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-view-"));
  const agentDir = join(cwd, "agent");
  const db = join(cwd, "study.sqlite");
  const env = { ADAPTIVE_PI_MEMORY_MODE: "knowledge", ADAPTIVE_PI_COMPUTE_MODE: "off", ADAPTIVE_PI_PROJECT_ID: "p",
    ADAPTIVE_PI_MEMORY_DB: db, ADAPTIVE_PI_TELEMETRY_INDEX: "0", ADAPTIVE_PI_JOURNAL_MODE: "off",
    ADAPTIVE_PI_MEMORY_DISCLOSURE: "off", ADAPTIVE_PI_PROMPT_MODE: "off" };
  const original = { ...process.env };
  Object.assign(process.env, env);
  const store = new MemoryStore(db);
  const user = { actorType: "user", projectId: "p" } as const;
  store.write({ id: "r1", kind: "semantic", content: '{"key":"api.retry.limit","value":3}' }, user);
  const viewer = (ctx: ExtensionContext): Viewer => ({ project: "p", session: ctx.sessionManager.getSessionId(),
    member: "root", branch: "main", provider: ctx.model!.provider, model: ctx.model!.id, domain: "local-test",
    contextEpoch: 1, aclEpoch: 1, controlVersion: 1, allow: () => true, allowEvidence: () => false,
    discloseRetraction: () => true });
  const views = new MemoryViews(store);
  const probe = memoryStudyProbe(views, viewer, "semantic_delta");
  const reads: ReadToken[] = [];
  let owner: Viewer | undefined;
  const shadow: Array<ReturnType<typeof auditMemoryObservation>> = [];
  const requests: Array<{ messages: StudyMessage[]; tools: unknown[] }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    requests.push({ ...payload, messages: payload.messages ?? payload.input });
    probe.observeWire(payload);
    shadow.push(owner && auditMemoryObservation({ views, viewer: owner, lineage: "r1", reads, arm: "M5", wire: payload }));
    const n = requests.length;
    const tool = n === 2;
    if (api === "openai-responses") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const item = tool ? { type: "function_call", id: "fc_test", call_id: "read_one", name: "memory_read", arguments: '{"id":"r1"}' }
        : { type: "message", id: `msg_${n}`, role: "assistant", content: [{ type: "output_text", text: "done" }] };
      const response = { id: `resp_${n}`, model: payload.model, status: "completed", output: [item],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
      for (const chunk of [{ type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response }]) {
        res.write(`event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`);
      }
      res.end(); return;
    }
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: "read_one", type: "function",
      function: { name: "memory_read", arguments: '{"id":"r1"}' } }] } : { role: "assistant", content: "done" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of [ { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } ]) {
      res.write(`data: ${JSON.stringify({ id: `result-${n}`, object: "chat.completion.chunk", model: payload.model, created: 1, ...chunk })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  t.after(() => {
    server.close(); store.close();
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
    api, models: [{ id: "flash", name: "flash", reasoning: false,
      input: ["text"], contextWindow: 32000, maxTokens: 1024, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] });
  const errors: string[] = [];
  for (const enabled of [false, true]) {
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
      noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: enabled ? [adaptivePiExtension, probe.extension, pi => {
        pi.on("tool_result", (event, ctx) => {
          if (event.toolName !== "memory_read") return;
          owner = viewer(ctx);
          const token = captureMemoryRead(owner, { ...event, input: { id: event.input.id } });
          if (token) reads.push(token);
        });
        // A downstream adapter drops the first delta despite a valid model response.
        pi.on("before_provider_request", event => {
          if (requests.length !== 3) return;
          const p = event.payload as Record<string, StudyMessage[]>;
          const key = api === "openai-responses" ? "input" : "messages";
          return { ...p, [key]: p[key]!.filter(m => !String(m.content).includes('"memory_delta"')) };
        });
      }] : [adaptivePiExtension] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(cwd), model: modelRuntime.getModel("local", "flash")! });
    try {
      await session.bindExtensions({ mode: "print", onError: e => errors.push(e.error) });
      await session.prompt("Use the project convention.");
      assert.deepEqual(errors, []);
      if (!enabled) continue;
      // Responses adds a per-session cache key; independently created sessions have different IDs.
      const comparable = (r: object) => ({ ...r, prompt_cache_key: undefined });
      assert.deepEqual(comparable(requests[1]!), comparable(requests[0]!));
      assert.equal(requests.length, 3);
      assert.deepEqual(probe.outcomes.map(o => o.confirmed), [0, 1]);
      const r2 = store.revise({ action: "supersede", targetId: "r1", content: '{"key":"api.retry.limit","value":5}' }, user).replacement!;
      await session.prompt("Continue.");
      assert.deepEqual(probe.outcomes.at(-1), { matched: false, confirmed: 0 });
      assert.equal(shadow[2], undefined); // read in flight: no confirmed baseline yet
      assert.equal(shadow[3]?.baselineBodyVisible, true);
      assert.equal(shadow[3]?.currentBodyVisible, false);
      assert.equal(shadow[3]?.difference, "missing"); // no candidate sent by the observer
      await session.prompt("Continue again.");
      assert.deepEqual(probe.outcomes.at(-1), { matched: true, confirmed: 1 });
      await session.prompt("Finish.");
      assert.deepEqual(errors, []);
      const deltas = requests.map(p => p.messages.filter(m => (m.role === "system" || m.role === "developer") && String(m.content).includes('"memory_delta"')));
      assert.deepEqual(deltas.map(d => d.length), [0, 0, 0, 0, 1, 0]);
      assert.deepEqual(JSON.parse(String(deltas[4]![0]!.content)).items[0].to, { revision: r2.id, value: 5 });
      assert.match(JSON.stringify(requests[5]!.messages), /api\.retry\.limit/);
      store.deleteRecord(r2.id, user); store.deleteRecord("r1", user);
      await session.prompt("Resume after deletion.");
      assert.equal(requests.length, 7);
      assert.equal(shadow[6], undefined);
      assert.doesNotMatch(JSON.stringify(requests[6]!.messages), /api\.retry\.limit|read_one|memory_delta/);
      assert.deepEqual(errors, []);
    } finally { session.dispose(); }
  }
});
}
