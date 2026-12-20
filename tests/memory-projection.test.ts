import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MemoryStore } from "../src/memory/store.ts";
import { formatInplaceProjection, MemoryViews, viewerIdentity, type Viewer } from "../src/memory/views.ts";
import { memoryProjectionStudy, projectMemoryPayload, type MemoryProjectionArm } from "../src/adapters/memory-study.ts";

const user = { actorType: "user", projectId: "p" } as const;
const ARMS: MemoryProjectionArm[] = ["M0", "M1", "M2", "M3", "M4"];

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "memory-proj-"));
  const store = new MemoryStore(join(dir, "db.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const views = new MemoryViews(store);
  const v: Viewer = { project: "p", session: "s", member: "root", branch: "main", provider: "local", model: "flash",
    domain: "projection", contextEpoch: 1, aclEpoch: 1, controlVersion: 1,
    allow: () => true, allowEvidence: () => true, discloseRetraction: () => true };
  store.write({ id: "r1", kind: "semantic", content: '{"key":"api.retry.limit","value":3}', scope: { projectId: "p" } }, user);
  const read = (id: string, callId = "read_one") => {
    const r = store.getByIdUnsafe(id)!;
    const text = JSON.stringify({ record: r, links: store.getLinks(id), revisions: store.getRevisions(id) });
    const req = views.matchPresentation(v, [{ role: "tool", tool_call_id: callId, content: text }],
      [{ record: id, field: "content", callId, toolResult: text }]);
    assert.equal(views.confirmPresentation(v, req, "confirmed"), 1);
    return text;
  };
  return { store, views, v, read };
}

function payloads(readText: string) {
  return {
    "openai-completions": {
      model: "flash",
      messages: [
        { role: "user", content: "Review the saved convention." },
        { role: "assistant", content: null, tool_calls: [{ id: "read_one", type: "function", function: { name: "memory_read", arguments: '{"id":"r1"}' } }] },
        { role: "tool", tool_call_id: "read_one", content: readText },
        { role: "assistant", content: "Noted." },
        { role: "user", content: "Continue." },
      ],
    },
    "openai-responses": {
      model: "flash",
      input: [
        { role: "user", content: "Review the saved convention." },
        { type: "function_call", id: "fc1", call_id: "read_one", name: "memory_read", arguments: '{"id":"r1"}' },
        { type: "function_call_output", call_id: "read_one", output: readText },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Noted." }] },
        { role: "user", content: "Continue." },
      ],
    },
  };
}

function projectedOutputs(api: keyof ReturnType<typeof payloads>, payload: any): string[] {
  if (api === "openai-completions") {
    return payload.messages.filter((m: any) => m.role === "tool" && m.tool_call_id === "read_one").map((m: any) => m.content);
  }
  return payload.input.filter((m: any) => m.type === "function_call_output" && m.call_id === "read_one").map((m: any) => m.output);
}

function appended(payload: any): Array<{ role: string; content: string }> {
  if (!payload) return [];
  const list = payload.messages ?? payload.input;
  return list.filter((m: any) => (m.role === "system" || m.role === "developer") &&
    typeof m.content === "string" && m.content.includes('"superseded_in_projection"'));
}

for (const api of ["openai-completions", "openai-responses"] as const) {
  it(`044 pure ${api}: stable unchanged, M0–M4 placement/persistence, shared update JSON, original immutable`, t => {
    const f = fixture(t);
    const text = f.read("r1");
    const before = payloads(text)[api];
    for (const arm of ARMS) {
      const result = projectMemoryPayload(before as any, { views: f.views, viewer: f.v, arm, turnIndex: 0 });
      assert.equal(result.changed, false, arm);
      assert.equal(result.payload, before);
    }
    const r2 = f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"api.retry.limit","value":5}' }, user).replacement!;
    const change = f.views.computeInplaceSupersessionForRead(f.v, "r1", "content");
    assert.equal(change.status, "superseded");
    const expected = JSON.stringify(formatInplaceProjection(change.change, "replace_value"));
    const snapshot = JSON.parse(JSON.stringify(before));
    const outputs: Record<string, string> = {};
    let appendJson = "";
    for (const arm of ARMS) {
      for (const turn of [0, 1]) {
        const result = projectMemoryPayload(before as any, { views: f.views, viewer: f.v, arm, turnIndex: turn });
        const snapshotAfter = JSON.parse(JSON.stringify(before));
        assert.deepEqual(snapshotAfter, snapshot, `${arm} mutated input`);
        const out = projectedOutputs(api, result.payload);
        const app = appended(result.payload);
        if (arm === "M0") {
          assert.equal(result.changed, false);
          assert.equal(out[0], text);
          assert.equal(app.length, 0);
        } else if (arm === "M1") {
          assert.equal(app.length, turn === 0 ? 1 : 0);
          assert.equal(out[0], text);
          if (turn === 0) { assert.equal(app[0]!.content, expected); appendJson = app[0]!.content; }
        } else if (arm === "M2") {
          assert.equal(app.length, 1);
          assert.equal(app[0]!.content, expected);
          assert.equal(out[0], text);
          appendJson = app[0]!.content;
        } else if (arm === "M3") {
          assert.equal(app.length, 0);
          assert.equal(out[0], turn === 0 ? expected : text);
          if (turn === 0) outputs.M3 = out[0]!;
        } else {
          assert.equal(app.length, 0);
          assert.equal(out[0], expected);
          outputs.M4 = out[0]!;
        }
        assert.equal(result.plan.unlocatableRecordIds.length, 0);
        // Idempotence: projecting the already projected payload never stacks a second copy.
        if (result.changed) {
          const again = projectMemoryPayload(result.payload, { views: f.views, viewer: f.v, arm, turnIndex: turn });
          assert.equal(again.changed, false, `${arm} turn ${turn} stacked`);
          assert.equal(appended(again.payload).length, app.length);
          assert.deepEqual(projectedOutputs(api, again.payload), out);
        }
      }
    }
    assert.equal(appendJson, expected);
    assert.equal(outputs.M3, expected);
    assert.equal(outputs.M4, expected);
    assert.equal(f.store.getByIdUnsafe(r2.id)?.status, "active");
    assert.equal(String(f.store.getByIdUnsafe("r1")?.content), '{"key":"api.retry.limit","value":3}');
  });

  it(`044 pure ${api}: authorization cleanup before treatment, after first turn, and compaction never recreates reads`, t => {
    const f = fixture(t);
    const text = f.read("r1");
    const before = payloads(text)[api];
    const r2 = f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"api.retry.limit","value":5}' }, user).replacement!;
    f.store.deleteRecord(r2.id, user);
    f.store.deleteRecord("r1", user);
    for (const arm of ARMS) {
      for (const turn of [0, 1]) {
        const result = projectMemoryPayload(before as any, { views: f.views, viewer: f.v, arm, turnIndex: turn });
        assert.equal(result.plan.authorizationCleanup, true);
        assert.deepEqual(result.plan.cleanupToolCallIds, ["read_one"]);
        assert.deepEqual(projectedOutputs(api, result.payload), []);
        assert.doesNotMatch(JSON.stringify(result.payload), /read_one|api\.retry\.limit|superseded_in_projection/);
      }
    }

    // Compaction removes the old read from the window, but the presentation still points to r1.
    const f2 = fixture(t);
    const oldText = f2.read("r1");
    const full = payloads(oldText)[api];
    const r2b = f2.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"api.retry.limit","value":7}' }, user).replacement!;
    const change = f2.views.computeInplaceSupersessionForRead(f2.v, "r1", "content");
    assert.equal(change.status, "superseded");
    const expected = JSON.stringify(formatInplaceProjection(change.change, "replace_value"));
    const compacted = api === "openai-completions"
      ? { model: "flash", messages: [{ role: "user", content: "Continue after compaction." }] }
      : { model: "flash", input: [{ role: "user", content: "Continue after compaction." }] };
    for (const arm of ["M3", "M4"] as const) {
      const result = projectMemoryPayload(compacted as any, { views: f2.views, viewer: f2.v, arm, turnIndex: 0 });
      assert.equal(result.changed, false);
      assert.equal(result.plan.update, null);
      assert.deepEqual(result.plan.unlocatableRecordIds, ["r1"]);
      assert.doesNotMatch(JSON.stringify(result.payload), /memory_read|read_one|api\.retry\.limit|superseded_in_projection/);
    }
    const appendResult = projectMemoryPayload(compacted as any, { views: f2.views, viewer: f2.v, arm: "M2", turnIndex: 0 });
    assert.equal(appendResult.changed, true);
    assert.equal(appended(appendResult.payload)[0]!.content, expected);
    assert.doesNotMatch(JSON.stringify(appendResult.payload), /read_one/);
    assert.equal(f2.store.getByIdUnsafe(r2b.id)?.status, "active");
  });

  it(`044 pure ${api}: retracted value hides current value and multiple revisions project latest only`, t => {
    const f = fixture(t);
    const text = f.read("r1");
    const before = payloads(text)[api];
    const r2 = f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"api.retry.limit","value":5}' }, user).replacement!;
    const r3 = f.store.revise({ action: "supersede", targetId: r2.id, content: '{"key":"api.retry.limit","value":7}' }, user).replacement!;
    const latest = projectMemoryPayload(before as any, { views: f.views, viewer: f.v, arm: "M4", turnIndex: 0 });
    const latestOut = JSON.parse(projectedOutputs(api, latest.payload)[0]!);
    assert.equal(latestOut.current.value, 7);
    assert.equal(latestOut.current.revisionId, r3.id);
    assert.equal(latestOut.previouslyRead.value, 3);
    f.store.revise({ action: "retract", targetId: r3.id }, user);
    const retracted = projectMemoryPayload(before as any, { views: f.views, viewer: f.v, arm: "M4", turnIndex: 0 });
    const retractedOut = JSON.parse(projectedOutputs(api, retracted.payload)[0]!);
    assert.equal(retractedOut.current.change, "retracted");
    assert.equal(retractedOut.current.value, undefined);
    assert.equal(f.store.getByIdUnsafe(r2.id)?.status, "superseded");
  });
}

it("044 extension: logical turn retry does not stack, wire digest conflicts are observable, and prefix identity is stable", t => {
  const f = fixture(t);
  const text = f.read("r1");
  const before = payloads(text)["openai-responses"];
  f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"api.retry.limit","value":5}' }, user);
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = { on(event: string, handler: (...args: any[]) => any) {
    handlers.set(event, [...(handlers.get(event) ?? []), handler]);
  } } as unknown as ExtensionAPI;
  const ctx = { model: { provider: "local", id: "flash", baseUrl: "http://127.0.0.1:1/v1" },
    sessionManager: { getSessionId: () => "s" } } as unknown as ExtensionContext;
  const study = memoryProjectionStudy(f.views, () => f.v, "M2");
  study.extension(pi);
  handlers.get("before_agent_start")![0]!({ messageType: "user" });
  const r1 = handlers.get("before_provider_request")![0]!({ payload: before }, ctx);
  const r2 = handlers.get("before_provider_request")![0]!({ payload: before }, ctx); // transport retry, same logical turn
  assert.equal(appended(r1).length, 1);
  assert.equal(appended(r2).length, 1);
  assert.deepEqual(r1, r2);
  assert.equal(study.events.length, 2);
  study.observeWire(r2);
  assert.equal(study.events.at(-1)!.wireMatched, true);
  study.observeWire(before as any); // a wire that dropped the projection is detected
  assert.equal(study.events.at(-1)!.wireMatched, false);
  // After a confirmed assistant response the logical turn advances; M2 still projects once.
  handlers.get("message_end")![0]!({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }, ctx);
  const m2Next = handlers.get("before_provider_request")![0]!({ payload: before }, ctx);
  assert.equal(appended(m2Next).length, 1);
  // M1 projects on the first logical request and not after the confirmed turn.
  const handlersM1 = new Map<string, Array<(...args: any[]) => any>>();
  const piM1 = { on(event: string, handler: (...args: any[]) => any) {
    handlersM1.set(event, [...(handlersM1.get(event) ?? []), handler]);
  } } as unknown as ExtensionAPI;
  const studyM1 = memoryProjectionStudy(f.views, () => f.v, "M1");
  studyM1.extension(piM1);
  handlersM1.get("before_agent_start")![0]!({ messageType: "user" });
  assert.equal(appended(handlersM1.get("before_provider_request")![0]!({ payload: before }, ctx)).length, 1);
  handlersM1.get("message_end")![0]!({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }, ctx);
  assert.equal(appended(handlersM1.get("before_provider_request")![0]!({ payload: before }, ctx)).length, 0);
  // viewerIdentity value is generated from host identity, not conversation content.
  assert.equal(viewerIdentity(f.v).length, 64);
});
