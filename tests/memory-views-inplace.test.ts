import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import adaptivePiExtension from "../src/extension.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { formatInplaceProjection, MemoryViews, viewerIdentity, type StudyMessage, type Viewer } from "../src/memory/views.ts";

const user = { actorType: "user", projectId: "p" } as const;

function viewFixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "inplace-view-"));
  const store = new MemoryStore(join(dir, "db.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const views = new MemoryViews(store);
  const v: Viewer = { project: "p", session: "s", member: "root", branch: "main", provider: "local", model: "flash",
    domain: "inplace-projection", contextEpoch: 1, aclEpoch: 1, controlVersion: 1,
    allow: () => true, allowEvidence: () => true, discloseRetraction: () => true };
  const read = (id: string) => {
    const r = store.getByIdUnsafe(id)!;
    const text = JSON.stringify({ record: r, links: store.getLinks(id), revisions: store.getRevisions(id) });
    const req = views.matchPresentation(v, [{ role: "tool", tool_call_id: "c1", content: text }],
      [{ record: id, field: "content", callId: "c1", toolResult: text }]);
    assert.equal(views.confirmPresentation(v, req, "confirmed"), 1);
  };
  return { store, views, v, read };
}

it("041: computeInplaceSupersessions reports structured revised value and deletion", t => {
  const f = viewFixture(t);
  f.store.write({ id: "conv.retry", kind: "semantic", content: '{"key":"retry","value":3}', scope: { projectId: "p" } }, user);
  f.read("conv.retry");
  assert.deepEqual(f.views.computeInplaceSupersessions(f.v), []);
  assert.deepEqual(f.views.computeInplaceSupersessions(viewerIdentity(f.v)), []);
  const r2 = f.store.revise({ action: "supersede", targetId: "conv.retry", content: '{"key":"retry","value":5}' }, user).replacement!;
  const changes = f.views.computeInplaceSupersessions(viewerIdentity(f.v));
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.recordId, "conv.retry");
  assert.equal(changes[0]?.previousRevisionId, "conv.retry");
  assert.equal(changes[0]?.currentRevisionId, r2.id);
  assert.equal(changes[0]?.previousValue, 3);
  assert.equal(changes[0]?.currentValue, 5);
  assert.equal(changes[0]?.changeKind, "revised");
  assert.deepEqual(formatInplaceProjection(changes[0]!, "mark_only"), {
    recordId: "conv.retry", status: "superseded_in_projection",
    previouslyRead: { revisionId: "conv.retry", value: 3 },
    current: { revisionId: r2.id, change: "revised" },
  });
  assert.deepEqual(formatInplaceProjection(changes[0]!), {
    recordId: "conv.retry", status: "superseded_in_projection",
    previouslyRead: { revisionId: "conv.retry", value: 3 },
    current: { revisionId: r2.id, value: 5, change: "revised" },
  });
  // Read the replacement, then retract it: baseline now points at the new revision.
  f.read(r2.id);
  f.store.revise({ action: "retract", targetId: r2.id }, user);
  const retracted = f.views.computeInplaceSupersessions(f.v);
  assert.equal(retracted[0]?.changeKind, "retracted");
  assert.equal(retracted[0]?.currentValue, undefined);
  const forRead = f.views.computeInplaceSupersessionForRead(f.v, r2.id, "content");
  assert.equal(forRead.status, "superseded");
  assert.equal(f.views.computeInplaceSupersessionForRead(f.v, "missing", "content").status, "deleted");
});

for (const api of ["openai-completions", "openai-responses"] as const) {
  it(`041 Pi host ${api}: stable byte-identical, changed in-place output, delete cleanup, immutable store`, async t => {
    const cwd = mkdtempSync(join(tmpdir(), "inplace-host-"));
    const agentDir = join(cwd, "agent");
    const db = join(cwd, "study.sqlite");
    const tracePath = join(cwd, "trace.jsonl");
    const env = {
      ADAPTIVE_PI_MEMORY_MODE: "knowledge", ADAPTIVE_PI_COMPUTE_MODE: "off", ADAPTIVE_PI_PROJECT_ID: "p",
      ADAPTIVE_PI_MEMORY_DB: db, ADAPTIVE_PI_TRACE: tracePath, ADAPTIVE_PI_TELEMETRY_INDEX: "0",
      ADAPTIVE_PI_JOURNAL_MODE: "off", ADAPTIVE_PI_MEMORY_DISCLOSURE: "off", ADAPTIVE_PI_PROMPT_MODE: "off",
      ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION: "1", ADAPTIVE_PI_TELEMETRY_MODE: "off",
    };
    const original = { ...process.env };
    Object.assign(process.env, env);
    const store = new MemoryStore(db);
    store.write({ id: "conv.retry_limit", kind: "semantic", content: '{"key":"api.retry.limit","value":3}', scope: { projectId: "p" } }, user);
    const requests: Array<{ messages: StudyMessage[]; input?: unknown[] }> = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      requests.push(payload);
      const n = requests.length;
      const read = n === 2;
      if (api === "openai-responses") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const item = read
          ? { type: "function_call", id: "fc_test", call_id: "read_one", name: "memory_read", arguments: '{"id":"conv.retry_limit"}' }
          : { type: "message", id: `msg_${n}`, role: "assistant", content: [{ type: "output_text", text: "done" }] };
        const response = { id: `resp_${n}`, model: payload.model, status: "completed", output: [item],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
        for (const chunk of [{ type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response }]) {
          res.write(`event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`);
        }
        res.end(); return;
      }
      const delta = read
        ? { role: "assistant", tool_calls: [{ index: 0, id: "read_one", type: "function",
            function: { name: "memory_read", arguments: '{"id":"conv.retry_limit"}' } }] }
        : { role: "assistant", content: "done" };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const chunk of [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: read ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ]) res.write(`data: ${JSON.stringify({ id: `r-${n}`, object: "chat.completion.chunk", model: payload.model, created: 1, ...chunk })}\n\n`);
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
    await session.prompt("Read the convention.");
    // Stable continuation: the memory_read result remains byte-identical to its original payload.
    await session.prompt("Continue stable.");
    const wireToolOutputs = (req: { messages?: StudyMessage[]; input?: unknown[] }): string[] => {
      if (Array.isArray(req.messages)) {
        return req.messages.filter(m => m.role === "tool" && m.tool_call_id === "read_one").map(m => String(m.content));
      }
      return (req.input ?? []).flatMap((item) => {
        const raw = item as { type?: string; call_id?: string; output?: unknown };
        return raw.type === "function_call_output" && raw.call_id === "read_one" ? [String(raw.output)] : [];
      });
    };
    const stableOut = wireToolOutputs(requests[2]!);
    assert.equal(stableOut.length, 1);
    assert.equal(JSON.parse(stableOut[0]!).record.content, '{"key":"api.retry.limit","value":3}');
    assert.doesNotMatch(stableOut[0]!, /superseded_in_projection/);

    // Explicit supersede: only outbound projection changes; SQLite keeps original immutable revision.
    const r2 = store.revise({ action: "supersede", targetId: "conv.retry_limit", content: '{"key":"api.retry.limit","value":5}' }, user).replacement!;
    await session.prompt("Continue changed.");
    const changedOut = wireToolOutputs(requests[3]!);
    assert.equal(changedOut.length, 1);
    assert.deepEqual(JSON.parse(changedOut[0]!), {
      recordId: "conv.retry_limit",
      status: "superseded_in_projection",
      previouslyRead: { revisionId: "conv.retry_limit", value: 3 },
      current: { revisionId: r2.id, value: 5, change: "revised" },
    });
    assert.equal(store.getByIdUnsafe("conv.retry_limit")?.content, '{"key":"api.retry.limit","value":3}');
    assert.equal(store.getByIdUnsafe(r2.id)?.content, '{"key":"api.retry.limit","value":5}');
    const trace = readFileSync(tracePath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const rewriteEvents = trace.filter(e => e.type === "memory_inplace_rewrite");
    assert.ok(rewriteEvents.length >= 1);
    assert.equal(rewriteEvents.at(-1)!.metadata.memoryInplaceRewrites, 1);
    assert.ok(String(rewriteEvents.at(-1)!.metadata.toolCallIds).includes("read_one"));

    // Hard delete: stale tool output and its assistant tool call disappear from projection.
    store.deleteRecord(r2.id, user);
    store.deleteRecord("conv.retry_limit", user);
    const beforeDeleteReqs = requests.length;
    await session.prompt("Continue after deletion.");
    assert.ok(requests.length > beforeDeleteReqs);
    const deletedWire = JSON.stringify(requests.at(-1)!.messages ?? requests.at(-1)!.input);
    assert.doesNotMatch(deletedWire, /api\.retry\.limit|superseded_in_projection/);
    assert.equal(wireToolOutputs(requests.at(-1)!).length, 0);
    assert.deepEqual(errors, []);
  });
}
