import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { MemoryStore } from "../src/memory/store.ts";
import { formatInplaceProjection, MemoryViews, type Viewer } from "../src/memory/views.ts";
import { projectMemoryPayload, semanticUpdateHash, wireUpdateHash } from "../src/adapters/memory-study.ts";

const user = { actorType: "user", projectId: "p" } as const;

function setup(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "memory-045-"));
  const store = new MemoryStore(join(dir, "db.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const views = new MemoryViews(store);
  const v: Viewer = { project: "p", session: "s", member: "root", branch: "main", provider: "local", model: "flash",
    domain: "projection-045", contextEpoch: 1, aclEpoch: 1, controlVersion: 1,
    allow: () => true, allowEvidence: () => true, discloseRetraction: () => true };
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

function responsePayload(outputs: Array<{ callId: string; text: string }>) {
  const input: Array<Record<string, unknown>> = [{ role: "user", content: "Continue." }];
  for (const out of outputs) {
    input.push({ type: "function_call", id: `fc_${out.callId}`, call_id: out.callId, name: "memory_read", arguments: `{"id":"x"}` });
    input.push({ type: "function_call_output", call_id: out.callId, output: out.text });
  }
  return { model: "flash", input };
}

it("045 hashes: semantic normalized descriptor excludes revision ID; wire hash tracks exact update bytes and M0 stays null", t => {
  const f = setup(t);
  f.store.write({ id: "r1", kind: "semantic", content: '{"key":"limit","value":3}', scope: { projectId: "p" } }, user);
  const oldText = f.readText("r1");
  f.registerRead("r1", "c1", oldText);
  const before = responsePayload([{ callId: "c1", text: oldText }]);
  const r2 = f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"limit","value":5}' }, user).replacement!;
  const change = f.views.computeInplaceSupersessionForRead(f.v, "r1", "content");
  assert.equal(change.status, "superseded");
  const expectedSemantic = semanticUpdateHash(change.change, { source: r2.source, scope: r2.scope });
  const expectedText = JSON.stringify(formatInplaceProjection(change.change, "replace_value"));
  const expectedWire = wireUpdateHash(expectedText);
  const m0 = projectMemoryPayload(before as any, { views: f.views, viewer: f.v, arm: "M0", turnIndex: 0,
    updateMetadata: { source: r2.source, scope: r2.scope } });
  assert.equal(m0.plan.semanticUpdateHash, expectedSemantic);
  assert.equal(m0.plan.frozenRevisionId, r2.id);
  assert.equal(m0.plan.wireUpdateHash, null);
  assert.equal(m0.plan.update, null);
  const hashes = new Set<string>();
  for (const arm of ["M1", "M2", "M3", "M4"] as const) {
    const result = projectMemoryPayload(before as any, { views: f.views, viewer: f.v, arm, turnIndex: 0,
      updateMetadata: { source: r2.source, scope: r2.scope } });
    assert.equal(result.plan.semanticUpdateHash, expectedSemantic);
    assert.equal(result.plan.frozenRevisionId, r2.id);
    assert.equal(result.plan.wireUpdateHash, expectedWire);
    hashes.add(result.plan.wireUpdateHash!);
    if (arm === "M2") {
      const repeat = projectMemoryPayload(before as any, { views: f.views, viewer: f.v, arm, turnIndex: 0,
        updateMetadata: { source: r2.source, scope: r2.scope } });
      assert.equal(repeat.plan.wireUpdateHash, expectedWire);
      assert.equal(repeat.plan.semanticUpdateHash, expectedSemantic);
      // Projecting the already-projected payload keeps the same bytes/plan hash visible.
      const idempotent = projectMemoryPayload(result.payload, { views: f.views, viewer: f.v, arm, turnIndex: 0 });
      assert.equal(idempotent.changed, false);
      assert.equal(idempotent.plan.wireUpdateHash, expectedWire);
    }
  }
  assert.equal(hashes.size, 1);
});

it("045 multiple changed lineages mark outOfScope instead of silently choosing one", t => {
  const f = setup(t);
  f.store.write({ id: "r1", kind: "semantic", content: '{"key":"a","value":1}', scope: { projectId: "p" } }, user);
  f.store.write({ id: "r2", kind: "semantic", content: '{"key":"b","value":1}', scope: { projectId: "p" } }, user);
  const old1 = f.readText("r1"); const old2 = f.readText("r2");
  const payload = responsePayload([{ callId: "c1", text: old1 }, { callId: "c2", text: old2 }]);
  f.registerRead("r1", "c1", old1); f.registerRead("r2", "c2", old2);
  f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"a","value":2}' }, user);
  f.store.revise({ action: "supersede", targetId: "r2", content: '{"key":"b","value":2}' }, user);
  for (const arm of ["M1", "M2", "M3", "M4"] as const) {
    const result = projectMemoryPayload(payload as any, { views: f.views, viewer: f.v, arm, turnIndex: 0 });
    assert.equal(result.plan.outOfScope, true);
    assert.deepEqual(result.plan.multipleEligibleLineages, ["r1", "r2"]);
    assert.equal(result.plan.update, null);
    assert.equal(result.plan.wireUpdateHash, null);
    assert.equal(result.plan.semanticUpdateHash, null);
    assert.equal(result.changed, false);
    assert.equal(result.payload, payload);
  }
});

it("045 active read of the new revision is untouched while the stale read is projected", t => {
  const f = setup(t);
  f.store.write({ id: "r1", kind: "semantic", content: '{"key":"limit","value":3}', scope: { projectId: "p" } }, user);
  const oldText = f.readText("r1");
  f.registerRead("r1", "c-old", oldText);
  const r2 = f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"limit","value":5}' }, user).replacement!;
  const newText = f.readText(r2.id);
  f.registerRead(r2.id, "c-new", newText);
  const payload = responsePayload([{ callId: "c-old", text: oldText }, { callId: "c-new", text: newText }]);
  const result = projectMemoryPayload(payload as any, { views: f.views, viewer: f.v, arm: "M4", turnIndex: 0 });
  assert.equal(result.plan.outOfScope, false);
  assert.equal(result.plan.wireUpdateHash, wireUpdateHash(JSON.stringify(formatInplaceProjection(
    (f.views.computeInplaceSupersessionForRead(f.v, "r1", "content") as any).change, "replace_value"))));
  const outputs = (result.payload as any).input.filter((i: any) => i.type === "function_call_output");
  assert.equal(outputs[0].call_id, "c-old");
  assert.equal(JSON.parse(outputs[0].output).status, "superseded_in_projection");
  assert.equal(outputs[1].call_id, "c-new");
  assert.equal(outputs[1].output, newText);
});

it("045 records old-read window presence and confirmed/read-only baseline status without fabricating reads", t => {
  const f = setup(t);
  f.store.write({ id: "r1", kind: "semantic", content: '{"key":"limit","value":3}', scope: { projectId: "p" } }, user);
  const oldText = f.readText("r1");
  f.registerRead("r1", "c1", oldText);
  const payload = responsePayload([{ callId: "c1", text: oldText }]);
  f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"limit","value":5}' }, user);
  const present = projectMemoryPayload(payload as any, { views: f.views, viewer: f.v, arm: "M4", turnIndex: 0 });
  assert.equal(present.plan.oldReadPresent, true);
  assert.equal(present.plan.baselineSource, "confirmed_presentation");
  const compacted = { model: "flash", input: [{ role: "user", content: "Continue after compaction." }] };
  const missing = projectMemoryPayload(compacted as any, { views: f.views, viewer: f.v, arm: "M4", turnIndex: 0 });
  assert.equal(missing.plan.oldReadPresent, false);
  assert.equal(missing.plan.baselineSource, "confirmed_presentation");
  assert.deepEqual(missing.plan.unlocatableRecordIds, ["r1"]);
  assert.equal(missing.changed, false);

  // Revised record read without a registered presentation: baseline is read_only and still projects only real bytes.
  const f2 = setup(t);
  f2.store.write({ id: "r2", kind: "semantic", content: '{"key":"other","value":1}', scope: { projectId: "p" } }, user);
  const r2old = f2.readText("r2");
  f2.store.revise({ action: "supersede", targetId: "r2", content: '{"key":"other","value":2}' }, user);
  const rawPayload = responsePayload([{ callId: "c2", text: r2old }]);
  const raw = projectMemoryPayload(rawPayload as any, { views: f2.views, viewer: f2.v, arm: "M4", turnIndex: 0 });
  assert.equal(raw.plan.oldReadPresent, true);
  assert.equal(raw.plan.baselineSource, "read_only");
  assert.equal(raw.plan.wireUpdateHash !== null, true);
});

it("045 two-arm isolation: cloned M0/M2 inputs stay isolated; stable silence and revocation cleanup precede treatment", t => {
  const f = setup(t);
  f.store.write({ id: "r1", kind: "semantic", content: '{"key":"limit","value":3}', scope: { projectId: "p" } }, user);
  const oldText = f.readText("r1");
  f.registerRead("r1", "c1", oldText);
  const frozenPayload = responsePayload([{ callId: "c1", text: oldText }]);
  const frozenClone = JSON.parse(JSON.stringify(frozenPayload));
  // Stable baseline: both arms are byte-identical and silent.
  for (const arm of ["M0", "M2"] as const) {
    for (const turn of [0, 1]) {
      const stable = projectMemoryPayload(frozenPayload as any, { views: f.views, viewer: f.v, arm, turnIndex: turn });
      assert.equal(stable.changed, false);
      assert.equal(stable.payload, frozenPayload);
      assert.equal(stable.plan.wireUpdateHash, null);
    }
  }
  const r2 = f.store.revise({ action: "supersede", targetId: "r1", content: '{"key":"limit","value":5}' }, user).replacement!;
  const m2a = projectMemoryPayload(frozenPayload as any, { views: f.views, viewer: f.v, arm: "M2", turnIndex: 0 });
  const m0 = projectMemoryPayload(frozenPayload as any, { views: f.views, viewer: f.v, arm: "M0", turnIndex: 0 });
  assert.deepEqual(frozenPayload, frozenClone);
  assert.equal(m0.changed, false);
  assert.equal(m2a.plan.placement, "append");
  const m2b = projectMemoryPayload(frozenPayload as any, { views: f.views, viewer: f.v, arm: "M2", turnIndex: 0 });
  assert.deepEqual(m2a.payload, m2b.payload);
  assert.equal(m2a.plan.wireUpdateHash, m2b.plan.wireUpdateHash);
  // Retry/next logical turn in M2 still rebuilds at most one copy from the original history.
  const m2Next = projectMemoryPayload(frozenPayload as any, { views: f.views, viewer: f.v, arm: "M2", turnIndex: 1 });
  const appended = (m2Next.payload as any).input.filter((m: any) => m.role === "developer" &&
    String(m.content).includes("superseded_in_projection"));
  assert.equal(appended.length, 1);
  assert.equal(m2Next.plan.wireUpdateHash, m2a.plan.wireUpdateHash);

  // Revocation/delete cleanup occurs before either arm's treatment (including after the first turn).
  f.store.deleteRecord(r2.id, user);
  f.store.deleteRecord("r1", user);
  for (const arm of ["M0", "M2"] as const) {
    const revoked = projectMemoryPayload(frozenPayload as any, { views: f.views, viewer: f.v, arm, turnIndex: 1 });
    assert.equal(revoked.plan.authorizationCleanup, true);
    assert.deepEqual(revoked.plan.cleanupToolCallIds, ["c1"]);
    assert.equal(revoked.plan.wireUpdateHash, null);
    assert.doesNotMatch(JSON.stringify(revoked.payload), /limit|superseded_in_projection|c1/);
  }
});
