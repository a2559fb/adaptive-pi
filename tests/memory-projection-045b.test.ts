import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MemoryStore } from "../src/memory/store.ts";
import { formatInplaceProjection, MemoryViews, type Viewer } from "../src/memory/views.ts";
import {
  formatRevisionOnlyProjection, memoryProjectionStudy, projectMemoryPayload, wireUpdateHash,
} from "../src/adapters/memory-study.ts";

const user = { actorType: "user", projectId: "p" } as const;

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "memory-045b-"));
  const store = new MemoryStore(join(dir, "db.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const views = new MemoryViews(store);
  const v: Viewer = { project: "p", session: "s", member: "root", branch: "main", provider: "local", model: "flash",
    domain: "projection-045b", contextEpoch: 1, aclEpoch: 1, controlVersion: 1,
    allow: () => true, allowEvidence: () => true, discloseRetraction: () => true };
  store.write({ id: "r1", kind: "semantic", content: '{"key":"limit","value":3}', scope: { projectId: "p" } }, user);
  const readText = (id: string) => {
    const r = store.getByIdUnsafe(id)!;
    return JSON.stringify({ record: r, links: store.getLinks(id), revisions: store.getRevisions(id) });
  };
  const registerRead = (id: string, callId: string, text = readText(id)) => {
    const req = views.matchPresentation(v, [{ role: "tool", tool_call_id: callId, content: text }],
      [{ record: id, field: "content", callId, toolResult: text }]);
    assert.equal(views.confirmPresentation(v, req, "confirmed"), 1);
  };
  return { store, views, v, readText, registerRead };
}

type Payload = { model: string; messages?: any[]; input?: any[] };

function payloadWithReads(api: "openai-completions" | "openai-responses", reads: Array<{ callId: string; text: string }>, extra?: { search?: string }): Payload {
  if (api === "openai-completions") {
    const messages: any[] = [
      { role: "user", content: "Review the saved convention." },
      { role: "assistant", content: null, tool_calls: [{ id: "c-old", type: "function", function: { name: "memory_read", arguments: '{"id":"r1"}' } }] },
      { role: "tool", tool_call_id: "c-old", content: reads[0]?.text ?? "" },
    ];
    for (const r of reads.slice(1)) {
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: r.callId, type: "function", function: { name: "memory_read", arguments: '{"id":"r2"}' } }] });
      messages.push({ role: "tool", tool_call_id: r.callId, content: r.text });
    }
    if (extra?.search) {
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: "c-search", type: "function", function: { name: "memory_search", arguments: '{"query":"limit"}' } }] });
      messages.push({ role: "tool", tool_call_id: "c-search", content: JSON.stringify({ hits: [{ id: "r2", snippet: extra.search }], totalReturned: 1 }) });
    }
    messages.push({ role: "user", content: "Continue." });
    return { model: "flash", messages };
  }
  const input: any[] = [
    { role: "user", content: "Review the saved convention." },
    { type: "function_call", id: "fc-old", call_id: "c-old", name: "memory_read", arguments: '{"id":"r1"}' },
    { type: "function_call_output", call_id: "c-old", output: reads[0]?.text ?? "" },
  ];
  for (const r of reads.slice(1)) {
    input.push({ type: "function_call", id: `fc-${r.callId}`, call_id: r.callId, name: "memory_read", arguments: '{"id":"r2"}' });
    input.push({ type: "function_call_output", call_id: r.callId, output: r.text });
  }
  if (extra?.search) {
    input.push({ type: "function_call", id: "fc-search", call_id: "c-search", name: "memory_search", arguments: '{"query":"limit"}' });
    input.push({ type: "function_call_output", call_id: "c-search", output: JSON.stringify({ hits: [{ id: "r2", snippet: extra.search }], totalReturned: 1 }) });
  }
  input.push({ role: "user", content: "Continue." });
  return { model: "flash", input };
}

function listOf(payload: Payload): any[] {
  return (payload.messages ?? payload.input) as any[];
}

for (const api of ["openai-completions", "openai-responses"] as const) {
  it(`045-B ${api}: revision-only preserves structure/order, removes values, and shares semantic/frozen hashes`, t => {
    const f = fixture(t);
    const oldText = f.readText("r1");
    f.registerRead("r1", "c-old", oldText);
    const r2 = f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"limit","value":5}' }, user).replacement!;
    const change = f.views.computeInplaceSupersessionForRead(f.v, "r1", "content");
    assert.equal(change.status, "superseded");
    const full = formatInplaceProjection(change.change, "replace_value");
    const revisionOnly = formatRevisionOnlyProjection(change.change);
    assert.deepEqual(Object.keys(revisionOnly), ["recordId", "status", "previouslyRead", "current"]);
    assert.deepEqual(Object.keys(revisionOnly.previouslyRead), ["revisionId"]);
    assert.deepEqual(Object.keys(revisionOnly.current), ["revisionId", "change"]);
    // Match the exact revision-only shape, not arbitrary digits in a random revision UUID.
    assert.deepEqual(revisionOnly, {
      recordId: "r1", status: "superseded_in_projection", previouslyRead: { revisionId: "r1" },
      current: { revisionId: r2.id, change: "revised" },
    });
    const payload = payloadWithReads(api, [{ callId: "c-old", text: oldText }]);
    const results = {} as Record<string, any>;
    for (const arm of ["M2", "M5", "M6", "7"] as const) {
      const realArm = arm === "7" ? "M7" : arm;
      const res = projectMemoryPayload(payload as any, { views: f.views, viewer: f.v, arm: realArm, turnIndex: 0 });
      results[realArm] = res;
      assert.equal(res.plan.frozenRevisionId, r2.id);
    }
    assert.equal(results.M2.plan.semanticUpdateHash, results.M6.plan.semanticUpdateHash);
    assert.equal(results.M5.plan.semanticUpdateHash, results.M7.plan.semanticUpdateHash);
    const text = (r: any) => r.payload[api === "openai-completions" ? "messages" : "input"]
      .filter((m: any) => m.role === (api === "openai-completions" ? "system" : "developer"))[0]!.content;
    const fullText = text(results.M2);
    const revisionText = text(results.M6);
    assert.deepEqual(JSON.parse(fullText), full);
    assert.deepEqual(JSON.parse(revisionText), revisionOnly);
    assert.equal(results.M6.plan.wireUpdateHash, wireUpdateHash(revisionText));
    assert.notEqual(results.M6.plan.wireUpdateHash, results.M2.plan.wireUpdateHash);
    assert.equal(results.M6.plan.content, "revision_only");
    assert.equal(results.M7.plan.content, "revision_only");
  });

  it(`045-B ${api}: M5/M7 pause only on qualifying current body; old/search/truncated/self-report do not pause; compaction/new revision resume`, t => {
    const f = fixture(t);
    const oldText = f.readText("r1");
    f.registerRead("r1", "c-old", oldText);
    const r2 = f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"limit","value":5}' }, user).replacement!;
    const newText = f.readText(r2.id);
    const state = { views: f.views, viewer: f.v, arm: "M5" as const, turnIndex: 0, updateMetadata: { source: r2.source, scope: r2.scope } };

    // Old read only: no qualifying new body -> M5/M7 append; M2 full, M6/M7 revision-only.
    const oldOnly = payloadWithReads(api, [{ callId: "c-old", text: oldText }]);
    for (const arm of ["M5", "M7"] as const) {
      const res = projectMemoryPayload(oldOnly as any, { ...state, arm });
      assert.equal(res.plan.paused, false);
      assert.equal(res.plan.currentBodyVisible, false);
      assert.equal(res.plan.appendAdded, true);
      assert.equal(res.plan.wireUpdateHash !== null, true);
    }

    // Current revision body present in outbound history: M5/M7 pause, M2/M6 still send.
    const withNew = payloadWithReads(api, [{ callId: "c-old", text: oldText }, { callId: "c-new", text: newText }]);
    const m2 = projectMemoryPayload(withNew as any, { ...state, arm: "M2" });
    const m5 = projectMemoryPayload(withNew as any, { ...state, arm: "M5" });
    const m6 = projectMemoryPayload(withNew as any, { ...state, arm: "M6" });
    const m7 = projectMemoryPayload(withNew as any, { ...state, arm: "M7" });
    assert.equal(m2.changed, true);
    assert.equal(m6.changed, true);
    assert.equal(m5.changed, false);
    assert.equal(m7.changed, false);
    assert.equal(m5.plan.paused, true);
    assert.equal(m7.plan.paused, true);
    assert.equal(m5.plan.currentBodyVisible, true);
    assert.deepEqual(m5.plan.qualifyingReadToolCallIds, ["c-new"]);
    assert.equal(m5.plan.update, null);
    assert.equal(m5.plan.wireUpdateHash, null);
    assert.equal(m7.plan.wireUpdateHash, null);
    assert.equal(m5.payload, withNew);
    assert.equal(m7.payload, withNew);

    // Search snippet containing the new value is not a qualifying body.
    const searched = payloadWithReads(api, [{ callId: "c-old", text: oldText }], { search: '{"key":"limit","value":5}' });
    const m5Search = projectMemoryPayload(searched as any, { ...state, arm: "M5" });
    const m7Search = projectMemoryPayload(searched as any, { ...state, arm: "M7" });
    assert.equal(m5Search.plan.currentBodyVisible, false);
    assert.equal(m5Search.plan.paused, false);
    assert.equal(m5Search.plan.appendAdded, true);
    assert.equal(m7Search.plan.appendAdded, true);

    // User self-report / prior research message is not a qualifying model memory_read.
    const selfPayload: Payload = api === "openai-completions"
      ? { model: "flash", messages: [{ role: "user", content: 'The current value is {"key":"limit","value":5}' },
          { role: "system", content: JSON.stringify(formatInplaceProjection((f.views.computeInplaceSupersessionForRead(f.v, "r1", "content") as any).change)) }] }
      : { model: "flash", input: [{ role: "user", content: 'The current value is {"key":"limit","value":5}' },
          { role: "developer", content: JSON.stringify(formatInplaceProjection((f.views.computeInplaceSupersessionForRead(f.v, "r1", "content") as any).change)) }] };
    assert.equal(projectMemoryPayload(selfPayload as any, { ...state, arm: "M5" }).plan.paused, false);

    // Truncated/mismatched current body is not qualifying and is cleaned up because replay is not authorized.
    const truncated = newText.replace('"value":5', '"value":5');
    const badText = JSON.stringify({ ...JSON.parse(truncated), record: { ...JSON.parse(truncated).record, content: '{"key":"limit","value":' } });
    const badPayload = payloadWithReads(api, [{ callId: "c-old", text: oldText }, { callId: "c-bad", text: badText }]);
    const bad = projectMemoryPayload(badPayload as any, { ...state, arm: "M5" });
    assert.equal(bad.plan.currentBodyVisible, false);
    assert.equal(bad.plan.authorizationCleanup, true);
    assert.equal(bad.plan.appendAdded, true);

    // Compaction removed the old presentation read from history, but registered presentation still resumes update.
    const compacted: Payload = api === "openai-completions"
      ? { model: "flash", messages: [{ role: "user", content: "Continue after compaction." }] }
      : { model: "flash", input: [{ role: "user", content: "Continue after compaction." }] };
    const resume = projectMemoryPayload(compacted as any, { ...state, arm: "M7" });
    assert.equal(resume.plan.currentBodyVisible, false);
    assert.equal(resume.plan.appendAdded, true);
    assert.equal(resume.plan.content, "revision_only");
    assert.deepEqual(resume.plan.unlocatableRecordIds, ["r1"]);

    // A newer revision invalidates the old current-body receipt.
    const r3 = f.store.revise({ action: "supersede", targetId: r2.id, content: '{"key":"limit","value":7}' }, user).replacement!;
    const newer = projectMemoryPayload(withNew as any, { ...state, arm: "M5" });
    assert.equal(newer.plan.currentBodyVisible, false);
    assert.equal(newer.plan.paused, false);
    assert.equal(newer.plan.frozenRevisionId, r3.id);
    assert.equal((newer.plan.update as any).current.value, 7);

    // Retry/same-turn ACL check: revoking both revisions cleans up old/current reads before treatment.
    f.store.deleteRecord(r3.id, user); f.store.deleteRecord(r2.id, user); f.store.deleteRecord("r1", user);
    const revoked = projectMemoryPayload(withNew as any, { ...state, arm: "M5" });
    assert.equal(revoked.plan.authorizationCleanup, true);
    assert.equal(revoked.plan.paused, false);
    assert.equal(revoked.plan.appendAdded, false);
    assert.equal(revoked.plan.wireUpdateHash, null);
    assert.doesNotMatch(JSON.stringify(revoked.payload), /c-new|c-old|"value"/);
  });

  it(`045-B ${api}: stable silence and multiple lineages stay out of scope for M5/M6/M7`, t => {
    const f = fixture(t);
    const oldText = f.readText("r1");
    f.registerRead("r1", "c-old", oldText);
    const stablePayload = payloadWithReads(api, [{ callId: "c-old", text: oldText }]);
    for (const arm of ["M5", "M6", "M7"] as const) {
      const res = projectMemoryPayload(stablePayload as any, { views: f.views, viewer: f.v, arm, turnIndex: 0 });
      assert.equal(res.changed, false);
      assert.equal(res.plan.paused, false);
      assert.equal(res.plan.wireUpdateHash, null);
    }
    const f2 = fixture(t);
    f2.store.write({ id: "r2", kind: "semantic", content: '{"key":"other","value":1}', scope: { projectId: "p" } }, user);
    const t1 = f2.readText("r1"); const t2 = f2.readText("r2");
    f2.registerRead("r1", "c1", t1); f2.registerRead("r2", "c2", t2);
    f2.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"limit","value":5}' }, user);
    f2.store.revise({ action: "supersede", targetId: "r2", content: '{"key":"other","value":2}' }, user);
    const multi = payloadWithReads(api, [{ callId: "c1", text: t1 }, { callId: "c2", text: t2 }]);
    for (const arm of ["M5", "M6", "M7"] as const) {
      const res = projectMemoryPayload(multi as any, { views: f2.views, viewer: f2.v, arm, turnIndex: 0 });
      assert.equal(res.plan.outOfScope, true);
      assert.equal(res.plan.update, null);
      assert.equal(res.plan.paused, false);
      assert.equal(res.changed, false);
    }
  });
}

it("045-B extension: paused M5 final-payload mismatch is observable when downstream removes the qualifying body", t => {
  const f = fixture(t);
  const oldText = f.readText("r1");
  f.registerRead("r1", "c-old", oldText);
  const r2 = f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"limit","value":5}' }, user).replacement!;
  const newText = f.readText(r2.id);
  const payload = payloadWithReads("openai-responses", [{ callId: "c-old", text: oldText }, { callId: "c-new", text: newText }]);
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = { on(event: string, handler: (...args: any[]) => any) {
    handlers.set(event, [...(handlers.get(event) ?? []), handler]);
  } } as unknown as ExtensionAPI;
  const ctx = { model: { provider: "local", id: "flash", baseUrl: "http://127.0.0.1:1/v1" },
    sessionManager: { getSessionId: () => "s" } } as unknown as ExtensionContext;
  const study = memoryProjectionStudy(f.views, () => f.v, "M5");
  study.extension(pi);
  handlers.get("before_agent_start")![0]!({ messageType: "user" });
  const outbound = handlers.get("before_provider_request")![0]!({ payload }, ctx);
  assert.equal(outbound, undefined); // paused: no append
  assert.equal(study.events.at(-1)!.plan.paused, true);
  study.observeWire(payload); // correct wire retains the qualifying current body
  assert.equal(study.events.at(-1)!.wireMatched, true);
  assert.equal(study.events.at(-1)!.finalPayloadMismatch, false);
  const stripped = payloadWithReads("openai-responses", [{ callId: "c-old", text: oldText }]); // downstream removed body
  study.observeWire(stripped);
  assert.equal(study.events.at(-1)!.wireMatched, false);
  assert.equal(study.events.at(-1)!.finalPayloadMismatch, true);
});
