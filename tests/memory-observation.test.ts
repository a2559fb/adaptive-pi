import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { auditMemoryObservation, projectMemoryPayload } from "../src/adapters/memory-study.ts";
import { MemoryRetrieval } from "../src/memory/retrieval.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { MemoryViews, type Viewer } from "../src/memory/views.ts";
import { captureMemoryRead, type ReadToken } from "../src/observation/memory-wire.ts";

const user = { actorType: "user", projectId: "p" } as const;
const lineage = "private-record";
function fixture(t: TestContext, api: "messages" | "input") {
  const store = new MemoryStore(":memory:");
  t.after(() => store.close());
  const views = new MemoryViews(store);
  const viewer: Viewer = { project: "p", session: "s", member: "root", branch: "main", model: "local",
    provider: "test", domain: "read", contextEpoch: 1, aclEpoch: 1, controlVersion: 1,
    allow: () => true, allowEvidence: () => true, discloseRetraction: () => true };
  store.write({ id: lineage, kind: "semantic", content: "private-old-value" }, user);
  const read = (id: string, callId: string) => {
    const text = JSON.stringify(new MemoryRetrieval(store).read(id, user));
    const args = JSON.stringify({ id });
    const event = { toolName: "memory_read", toolCallId: api === "input" ? `${callId}|fc_1` : callId,
      isError: false, input: { id }, content: [{ type: "text", text }] };
    const pair = api === "input" ? [
      { type: "function_call", call_id: callId, name: "memory_read", arguments: args },
      { type: "function_call_output", call_id: callId, output: text },
    ] : [
      { role: "assistant", tool_calls: [{ id: callId, function: { name: "memory_read", arguments: args } }] },
      { role: "tool", tool_call_id: callId, content: text },
    ];
    return { text, pair, event, token: captureMemoryRead(viewer, event)! };
  };
  const old = read(lineage, "private-call-old");
  const present = (receipt: "confirmed" | "unknown") => {
    const request = views.matchPresentation(viewer, [{ role: "tool", tool_call_id: "old", content: old.text }],
      [{ record: lineage, field: "content", callId: "old", toolResult: old.text }]);
    return views.confirmPresentation(viewer, request, receipt);
  };
  const revise = () => store.revise({ action: "supersede", targetId: lineage,
    content: '{"key":"private-setting","value":false}', evidenceRefs: ["private-source"] }, user).replacement!.id;
  const payload = (...items: unknown[]) => ({ model: viewer.model, [api]: items });
  const audit = (wire: unknown, reads: ReadToken[] = [], arm: "M2" | "M5" | "M6" | "M7" = "M5", v = viewer) =>
    auditMemoryObservation({ views, viewer: v, lineage, arm, reads, wire });
  const project = (arm: "M2" | "M5" | "M6" | "M7") => projectMemoryPayload(
    { [api]: old.pair }, { views, viewer, arm, turnIndex: 0 }).payload[api]!;
  return { store, viewer, read, old, present, revise, audit, payload, project };
}

for (const api of ["messages", "input"] as const) {
  it(`${api}: shadow compares the actual append channel, not the arm label or a search hit`, t => {
    const f = fixture(t, api);
    assert.equal(f.present("confirmed"), 1);
    assert.equal(f.audit(f.payload(...f.old.pair), [f.old.token])?.expectedUpdate, false);
    f.revise();
    const full = f.project("M2");
    const hint = f.project("M6");
    const wire = f.payload(...full);
    const before = structuredClone(wire);
    f.store.db.exec("PRAGMA query_only=ON");
    const result = f.audit(wire, [f.old.token])!;
    assert.deepEqual(result, { baselineBodyVisible: true, currentBodyVisible: false, paused: false,
      expectedUpdate: true, sent: 1, withCurrentValue: 1, revisionOnly: 0, unmatched: 0, difference: "match" });
    assert.doesNotMatch(JSON.stringify(result), /private-|local|recordId|digest|callId/);
    assert.deepEqual(f.audit(wire, [f.old.token]), result); // retry cannot append or advance a receipt
    assert.deepEqual(wire, before);
    const cue = f.audit(f.payload(...hint), [f.old.token], "M7")!;
    assert.equal(cue.revisionOnly, 1);
    assert.equal(cue.withCurrentValue, 0);
    assert.equal(cue.difference, "match");
    assert.equal(f.audit(f.payload(...hint))?.difference, "content_mismatch");
    assert.equal(f.audit(f.payload(...full, full.at(-1)))?.difference, "duplicate");
    assert.equal(f.audit(f.payload(...full, { role: "user", content: "continue" }))?.difference, "misplaced");
    const altered = { ...full.at(-1), content: String(full.at(-1)!.content).replace('"value":false', '"value":true') };
    assert.equal(f.audit(f.payload(altered))?.unmatched, 1);
    assert.equal(f.audit(f.payload({ ...full.at(-1), role: "user" }))?.difference, "missing");
    assert.equal(f.audit({ ...wire, model: "other" }), undefined);
    assert.equal(f.audit({ messages: [], input: [] }), undefined);
  });

  it(`${api}: pause requires the authorized actor's exact successful current read and unique ordered pairing`, t => {
    const f = fixture(t, api);
    f.present("confirmed");
    const current = f.read(f.revise(), "private-call-current");
    const wire = f.payload(...current.pair);
    const reads = [current.token];
    assert.equal(f.audit(wire, reads)?.paused, true);
    assert.equal(f.audit(wire, reads, "M7")?.difference, "match");
    assert.equal(f.audit(wire, reads, "M2")?.difference, "missing");
    const hint = f.project("M6").at(-1)!;
    const combined = f.audit(f.payload(...current.pair, hint), reads, "M6")!;
    assert.equal(combined.currentBodyVisible, true);
    assert.equal(combined.revisionOnly, 1);
    assert.equal(combined.withCurrentValue, 0);
    assert.equal(f.audit(f.payload(...current.pair, hint), reads, "M7")?.difference, "unexpected");
    assert.equal(f.audit(wire)?.paused, false);
    assert.equal(captureMemoryRead(f.viewer, { ...current.event, isError: true }), undefined);
    assert.equal(captureMemoryRead(f.viewer, { ...current.event, toolName: "memory_search" }), undefined);
    const peer = captureMemoryRead({ ...f.viewer, member: "peer" }, current.event)!;
    assert.equal(f.audit(wire, [peer])?.paused, false);
    assert.equal(f.audit(wire, [current.token, current.token])?.paused, true);
    const conflicting = captureMemoryRead(f.viewer, { ...current.event, content: [{ type: "text", text: f.old.text }] })!;
    assert.equal(f.audit(wire, [current.token, conflicting])?.paused, false);
    for (const invalid of [[], [current.pair[1]], [...current.pair].reverse(), [...current.pair, current.pair[1]],
      [current.pair[0], ...current.pair], [{ role: "user", content: current.text }],
      JSON.parse(JSON.stringify(current.pair).replace("memory_read", "memory_search")),
      JSON.parse(JSON.stringify(current.pair).replace("private-setting", "other-setting"))]) {
      const result = f.audit(f.payload(...invalid), reads)!;
      assert.equal(result.paused, false);
      assert.equal(result.difference, "missing");
    }
    // After compaction the confirmed baseline still exists, not a synthetic tool message.
    const compacted = f.payload();
    assert.equal(f.audit(compacted, reads)?.expectedUpdate, true);
    assert.deepEqual(compacted, f.payload());
  });

  it(`${api}: a disclosed withdrawal is not a current body or an update with a new value`, t => {
    const f = fixture(t, api);
    f.present("confirmed");
    f.store.revise({ action: "retract", targetId: lineage }, user);
    const wire = f.payload(...f.project("M2"));
    const audit = f.audit(wire, [f.old.token])!;
    assert.equal(audit.difference, "match");
    assert.equal(audit.currentBodyVisible, false);
    assert.equal(audit.withCurrentValue, 0);
    assert.equal(audit.revisionOnly, 0);
    assert.equal(f.audit(wire, [], "M2", { ...f.viewer, discloseRetraction: () => false }), undefined);
  });

  it(`${api}: unknown delivery, other epochs, revoked rights and hard deletion disclose no comparison`, t => {
    const f = fixture(t, api);
    const wire = f.payload(...f.old.pair);
    assert.equal(f.present("unknown"), 0);
    assert.equal(f.audit(wire), undefined);
    assert.equal(f.present("confirmed"), 1);
    const id = f.revise();
    for (const change of [{ session: "other" }, { member: "peer" }, { branch: "other" }, { aclEpoch: 2 },
      { controlVersion: 2 }, { contextEpoch: 2 }, { allow: () => false }, { allowEvidence: () => false }]) {
      assert.equal(f.audit(wire, [f.old.token], "M5", { ...f.viewer, ...change }), undefined);
    }
    assert.equal(f.audit(wire)?.difference, "missing");
    f.store.deleteRecord(id, user);
    assert.equal(f.audit(wire), undefined);
    f.store.deleteRecord(lineage, user);
    assert.equal(f.audit(wire), undefined);
  });
}
