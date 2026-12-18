import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { parse } from "yaml";
import { MemoryStore } from "../src/memory/store.ts";
import { MemoryViews, type Viewer, type PendingDelta } from "../src/memory/views.ts";

const manifest = parse(readFileSync(new URL("../experiments/manifests/adaptive-pi-v1.1-memory-cases.yaml", import.meta.url), "utf8"));
const cases = manifest.cases.filter((c: {stage: string}) => c.stage === "036");
assert.equal(manifest.execute, false);
assert.equal(cases.length, 20);
const user = { actorType: "user", projectId: "p" } as const;
const fact = (n: number, key = "k") => JSON.stringify({ key, value: n });
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "view-036-"));
  const file = join(dir, "db.sqlite");
  let now = 100;
  let allowed = true;
  const a: Viewer = { project: "p", session: "s", member: "a", branch: "main", provider: "local", model: "flash",
    domain: "p:read", contextEpoch: 1, aclEpoch: 1, controlVersion: 1, allow: () => allowed,
    allowEvidence: () => true, discloseRetraction: () => true };
  const b = { ...a, member: "b" };
  const open = () => new MemoryStore(file, { now: () => now });
  let store = open();
  let views = new MemoryViews(store, () => now);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const seed = (key: string, timed = false) => store.write({ id: key, kind: "semantic", content: fact(3, key),
    metadata: { title: "policy" }, scope: { allowedProviders: ["local"] },
    ...(timed ? { applicability: { effectiveUntil: 110 } } : {}) }, user).id;
  const read = (id: string, v = a, field: "title" | "content" = "content") => {
    const record = store.getByIdUnsafe(id)!;
    const text = JSON.stringify({ id, [field]: field === "title" ? record.metadata?.title : record.content });
    const request = views.matchPresentation(v, [{ role: "tool", tool_call_id: "r", content: text }], [{ callId: "r", record: id, field }]);
    return views.confirmPresentation(v, request, "confirmed");
  };
  const revise = (id = "k", n = 5, key = "k") => store.revise({ action: "supersede", targetId: id, content: fact(n, key) }, user).replacement!.id;
  const count = (table: string) => store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n;
  const send = (delta: PendingDelta) => views.matchPresentation(a, [{ role: "system", content: delta.text }], [], delta);
  const delta = (v = a) => views.prepareDelta(v);
  return { a, b, get store() { return store; }, get views() { return views; }, seed, read, revise, send, delta, count,
    restart() { store.close(); store = open(); views = new MemoryViews(store, () => now); },
    revoke() { allowed = false; }, tick() { now = 111; },
    baseline() { return store.db.prepare("SELECT record FROM memory_presentations WHERE field='content' AND lineage='k'").get()?.record; },
  };
}

type Fixture = ReturnType<typeof fixture>;
it("036: concurrent connections, a revision during flight, and an expired authorization", t => {
  const f = fixture(t);
  f.read(f.seed("k"));
  const r2 = f.revise(); const staged = f.send(f.delta());
  const second = new MemoryStore(f.store.dbPath);
  t.after(() => second.close());
  const r3 = second.revise({ action: "supersede", targetId: r2, content: fact(7) }, user).replacement!.id;
  assert.equal(f.views.confirmPresentation(f.a, staged, "confirmed"), 1);
  assert.equal(f.baseline(), r2); assert.equal(f.delta().changes[0]?.record, r3);
  const next = f.send(f.delta());
  const other = new MemoryViews(second, () => 100);
  assert.equal(other.prepareDelta({ ...f.a, aclEpoch: 2 }).text, undefined);
  assert.equal(f.views.confirmPresentation(f.a, next, "confirmed"), 0);
  assert.equal(f.count("memory_presentations"), 0);
});

it("036: CUR and MD2 share the trigger but only MD2 shows the previous value; evidence denial purges both", t => {
  const f = fixture(t); f.read(f.seed("k"));
  assert.equal(f.views.prepareDelta(f.a, "current_only").text, undefined);
  f.store.revise({ action: "supersede", targetId: "k", content: fact(5), evidenceRefs: ["authorized"] }, user);
  const cur = JSON.parse(f.views.prepareDelta(f.a, "current_only").text!).items[0];
  const md2 = JSON.parse(f.delta().text!).items[0];
  assert.equal(cur.from, undefined); assert.equal(md2.from.value, 3); assert.deepEqual(cur.to, md2.to);
  const denied = { ...f.a, allowEvidence: () => false };
  assert.equal(f.delta(denied).text, undefined); assert.equal(f.count("memory_presentations"), 0);
});

it("036: an oversized item is not cut, counted as delivered, or allowed to starve shorter items", t => {
  const f = fixture(t); f.read(f.seed("k")); f.read(f.seed("other"));
  f.store.revise({ action: "supersede", targetId: "k", content: JSON.stringify({ key: "k", value: "🌐".repeat(961) }) }, user);
  f.revise("other", 8, "other"); const d = f.delta(); assert.equal(d.changes.length, 1);
  assert.equal(d.changes[0]?.lineage, "other"); f.views.confirmPresentation(f.a, f.send(d), "confirmed");
  assert.equal(f.baseline(), "k"); assert.equal(f.delta().text, undefined);
});

const scenarios: Record<string, (f: Fixture) => void> = {
  V01(f) {
    f.store.write({ kind: "observation", content: "unrelated" }, { ...user, actorType: "runtime" });
    assert.equal(f.delta().text, undefined); assert.equal(f.baseline(), "k");
  },
  V02(f) {
    const next = f.revise(); const d = f.delta(); assert.equal(d.changes[0]!.record, next);
    assert.equal(f.views.confirmPresentation(f.a, f.send(d), "confirmed"), 1);
    assert.equal(f.delta(f.b).text, undefined); assert.equal(f.baseline(), next); assert.equal(f.count("memory_presentations"), 1);
  },
  V03(f) {
    const r = f.views.matchPresentation(f.b, [{ role: "tool", tool_call_id: "x", content: '{"count":1,"id":"k"}' }],
      [{ record: "k", field: "content", callId: "x" }]);
    assert.equal(f.views.confirmPresentation(f.b, r, "confirmed"), 0); f.revise(); assert.equal(f.delta(f.b).text, undefined);
  },
  V04(f) {
    const next = f.revise(); assert.ok(f.delta().text); assert.equal(f.baseline(), "k");
    assert.equal(f.views.confirmPresentation(f.a, f.send(f.delta()), "confirmed"), 1);
    assert.equal(f.baseline(), next); assert.equal(f.delta().text, undefined);
  },
  V05(f) {
    const next = f.revise(); const d = f.delta();
    const dropped = f.views.matchPresentation(f.a, [{ role: "user", content: d.text }], [], d);
    assert.equal(f.views.confirmPresentation(f.a, dropped, "confirmed"), 0);
    assert.equal(f.views.confirmPresentation(f.a, f.send(d), "unknown"), 0);
    assert.equal(f.baseline(), "k"); assert.equal(f.delta().changes[0]!.record, next);
  },
  V06(f) {
    const r2 = f.revise(); const seq2 = f.send(f.delta()); const r3 = f.revise(r2, 7); const seq3 = f.send(f.delta());
    f.restart(); assert.equal(f.views.confirmPresentation(f.a, seq3, "confirmed"), 1);
    assert.equal(f.views.confirmPresentation(f.a, seq2, "confirmed"), 0); assert.equal(f.baseline(), r3);
  },
  V07(f) {
    f.revise(); const first = f.delta(); assert.deepEqual(first, f.delta()); assert.equal(first.changes.length, 1);
    const id = f.send(first); assert.equal(f.views.confirmPresentation(f.a, id, "confirmed"), 1);
    assert.equal(f.views.confirmPresentation(f.a, id, "confirmed"), 0);
  },
  V08(f) {
    const current = f.revise(); const stale = f.delta(); assert.equal(f.read(current), 1);
    assert.equal(f.views.recheck(f.a, stale), undefined); assert.equal(f.delta().text, undefined); assert.equal(f.baseline(), current);
  },
  V09(f) {
    const r2 = f.revise(); const r3 = f.revise(r2, 7); const d = f.delta();
    assert.deepEqual(JSON.parse(d.text!).items[0].from, { revision: "k", value: 3 });
    assert.deepEqual(JSON.parse(d.text!).items[0].to, { revision: r3, value: 7 });
    assert.equal(f.views.confirmPresentation(f.a, f.send(d), "confirmed"), 1);
    assert.equal(f.store.getByIdUnsafe(r3)?.revisionOf, r2); assert.equal(f.store.getByIdUnsafe(r2)?.revisionOf, "k");
  },
  V10(f) {
    const r3 = f.revise(f.revise(), 3); assert.equal(f.delta().text, undefined); assert.equal(f.count("memory_records"), 3);
    f.store.revise({ action: "supersede", targetId: r3, content: fact(3) }, { ...user, actorType: "model" });
    assert.equal(JSON.parse(f.delta().text!).items[0].source, "model");
  },
  V11(f) {
    f.store.revise({ action: "retract", targetId: "k" }, user); const d = f.delta();
    assert.equal(JSON.parse(d.text!).items[0].change, "retracted"); assert.doesNotMatch(d.text!, /false|opposite/);
    assert.equal(f.views.confirmPresentation(f.a, f.send(d), "confirmed"), 1); assert.equal(f.delta().text, undefined);
  },
  V12(f) {
    f.tick(); assert.equal(JSON.parse(f.delta().text!).items[0].change, "invalidated");
    assert.equal(f.store.getByIdUnsafe("k")?.status, "active");
  },
  V13(f) {
    f.revise(); const d = f.delta(); const req = f.send(d); f.revoke();
    assert.equal(f.views.recheck(f.a, d), undefined); assert.equal(f.delta().text, undefined);
    assert.equal(f.count("memory_presentations"), 0); assert.equal(f.count("memory_delivery_items"), 0);
    assert.equal(f.views.confirmPresentation(f.a, req, "confirmed"), 0);
  },
  V14(f) {
    const r2 = f.revise(); const req = f.send(f.delta()); f.store.deleteRecord(r2, user); f.store.deleteRecord("k", user);
    f.restart(); assert.equal(f.delta().text, undefined); assert.equal(f.views.confirmPresentation(f.a, req, "confirmed"), 0);
    for (const table of ["memory_records_fts", "memory_presentations", "memory_delivery_items", "memory_links", "memory_revisions"]) assert.equal(f.count(table), 0);
  },
  V15(f) {
    const v = { ...f.a, provider: "other" }; f.revise(); assert.equal(f.delta(v).text, undefined);
    assert.equal(f.read("k", v), 0); assert.equal(f.count("memory_presentations"), 1);
  },
  V16(f) {
    for (const key of ["l", "m", "n", "o"]) f.read(f.seed(key));
    for (const key of ["k", "l", "m", "n", "o"]) f.revise(key, 5, key);
    const a = f.delta(); assert.equal(a.changes.length, 4); assert.ok(Array.from(a.text!).length <= 960);
    f.views.confirmPresentation(f.a, f.send(a), "confirmed"); const b = f.delta(); assert.equal(b.changes.length, 1);
    assert.equal(new Set([...a.changes, ...b.changes].map(c => c.lineage)).size, 5);
    f.views.confirmPresentation(f.a, f.send(b), "confirmed"); assert.equal(f.delta().text, undefined);
  },
  V17(f) {
    assert.equal(f.read("k", f.b, "title"), 1); f.revise(); assert.equal(f.delta(f.b).text, undefined);
  },
  V18(f) {
    f.revise(); const d = f.views.prepareDelta(f.a, "none"); assert.equal(d.text, undefined);
    assert.equal(d.changes.length, 0); assert.equal(f.count("memory_delivery_items"), 0);
  },
  V19(f) {
    for (const relation of ["conflicts", "supports"]) {
      f.store.revise({ action: "link", targetId: "k", linkToId: f.seed(relation), linkRelation: relation }, user);
    }
    const d = f.delta(); assert.equal(d.text, undefined); assert.deepEqual(d.shadow.sort(), ["conflicted", "evidence_added"]);
    assert.equal(f.store.getByIdUnsafe("k")?.status, "active");
  },
  V20(f) {
    f.views.evict(f.a); f.revise(); f.restart(); assert.equal(f.delta().text, undefined); assert.equal(f.baseline(), undefined);
  },
};
for (const c of cases) {
  it(`036 ${c.id}: ${c.name}`, t => {
    const f = fixture(t); assert.equal(f.read(f.seed("k", c.id === "V12")), 1);
    scenarios[c.id]!(f);
  });
}

it("036: stale control versions, ACL epochs and ambiguous revision branches fail closed", t => {
  const f = fixture(t); f.read(f.seed("k")); f.revise(); const id = f.send(f.delta());
  const newer = { ...f.a, controlVersion: 2 }; assert.ok(f.delta(newer).text);
  assert.equal(f.views.confirmPresentation(f.a, id, "confirmed"), 0);
  f.revise("k", 8); assert.equal(f.delta(newer).text, undefined);
  assert.equal(f.delta({ ...newer, aclEpoch: 2 }).text, undefined);
  assert.equal(f.read("k", f.a), 0);
});
