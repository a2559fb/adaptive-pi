import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { MemoryRetrieval } from "../src/memory/retrieval.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { MemoryViews, type Viewer } from "../src/memory/views.ts";
import { assessEvidence } from "../src/state/evidence.ts";
import { computeWorkspaceIdentity, VerificationLedger } from "../src/telemetry/verification.ts";

const user = { actorType: "user", actorId: "author", projectId: "p" } as const;
function memory(t: TestContext) {
  const store = new MemoryStore(":memory:", { now: () => 100 });
  t.after(() => store.close());
  const viewer: Viewer = { project: "p", session: "s", member: "root", branch: "main", provider: "local",
    model: "demo", domain: "read", contextEpoch: 0, aclEpoch: 0, controlVersion: 1,
    allow: () => true, allowEvidence: () => true, discloseRetraction: () => true };
  const record = store.write({ kind: "semantic", content: "userId", scope: { allowedProviders: ["local"] } }, user);
  const read = (id: string) => new MemoryRetrieval(store).read(id, { actorType: "model", projectId: "p", provider: "local" });
  const revise = (targetId: string) => store.revise({ action: "supersede", targetId, content: "accountId",
    evidenceRefs: ["private"] }, user).replacement!.id;
  const query = { kind: "memory", read: read(record.id), viewer, store, observedAt: 101, now: 102 } as const;
  return { store, query, viewer, read, revise, id: record.id };
}

it("pins the actual read across unrelated writes and multiple revisions without installing views or writing", t => {
  const { store, query, read, revise, id } = memory(t);
  const original = assessEvidence(query)!;
  assert.equal(original.validity, "current");
  assert.deepEqual(original.subject, { kind: "memory", scope: "p", id, revision: id });
  assert.deepEqual(original.source, { type: "user", actorId: "author" });
  for (const projectId of ["p", "another"]) store.write({ kind: "semantic", content: "userId" }, { ...user, projectId });
  assert.deepEqual(assessEvidence(query), original);
  const r2 = revise(id);
  const second = { ...query, read: read(r2) };
  const r3 = revise(r2);
  const changes = () => store.db.prepare("SELECT total_changes() AS n").get()!.n;
  const before = changes();
  store.db.exec("PRAGMA query_only=ON; BEGIN");
  const changed = assessEvidence(second)!;
  assert.equal(changed.validity, "changed");
  assert.equal(changed.reason, "superseded");
  assert.equal(changed.currentRevision, r3);
  assert.deepEqual(changed.subject, { ...original.subject, revision: r2 });
  assert.doesNotMatch(JSON.stringify(changed), /userId|accountId|private/);
  assert.equal(assessEvidence(query)?.currentRevision, r3);
  assert.equal(assessEvidence({ ...query, read: read(r3) })?.validity, "current");
  store.db.exec("ROLLBACK");
  assert.equal(changes(), before);
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_viewers'").get(), undefined);
});

it("does not disclose a read after revocation, viewer epoch change, expiry, deletion or id reuse", t => {
  const { store, query, viewer, revise, id } = memory(t);
  const head = revise(id);
  for (const denied of [{ project: "q" }, { provider: "other" }, { allowEvidence: () => false },
    { allow: (r: { id: string }) => r.id !== head }]) {
    assert.equal(assessEvidence({ ...query, viewer: { ...viewer, ...denied } }), undefined);
  }
  const views = new MemoryViews(store, () => 102);
  views.prepareDelta({ ...viewer, aclEpoch: 1 });
  assert.equal(assessEvidence(query), undefined);
  const renewed = { ...query, viewer: { ...viewer, aclEpoch: 1 } };
  assert.equal(assessEvidence(renewed)?.validity, "changed");
  store.deleteRecord(head, user);
  assert.equal(assessEvidence(renewed), undefined);
  store.deleteRecord(id, user);
  assert.equal(assessEvidence(renewed), undefined);
  store.write({ id, kind: "semantic", content: "replacement", validUntil: 103 }, user);
  assert.equal(assessEvidence(renewed), undefined);
  const read = new MemoryRetrieval(store).read(id, user);
  assert.equal(assessEvidence({ ...renewed, read, now: 103 }), undefined);
});

it("never picks a fork by timestamp or discloses a suppressed retraction", t => {
  const { store, query, viewer, revise, id } = memory(t);
  store.revise({ action: "retract", targetId: id }, user);
  assert.equal(assessEvidence(query)?.reason, "retracted");
  assert.equal(assessEvidence({ ...query, viewer: { ...viewer, discloseRetraction: () => false } }), undefined);
  revise(id);
  revise(id);
  assert.equal(assessEvidence(query), undefined);
});

function verification(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "state-check-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "app.py"), "x=1");
  writeFileSync(join(cwd, "ci_gate.py"), "assert True");
  const current = computeWorkspaceIdentity(cwd);
  const ledger = new VerificationLedger();
  const record = ledger.record({ source: "project_public_test", criterionRef: "ci", commandSummary: "python ci_gate.py",
    checkerVersion: current.testDigest, workingDirLabel: "work", gitRevision: current.gitRevision,
    preWorktreeDigest: current.worktreeDigest, postWorktreeDigest: current.worktreeDigest,
    preCheckerDigest: current.testDigest, postCheckerDigest: current.testDigest, executed: true,
    exitCode: 0, outcome: "pass", coverageScope: "unknown", evidenceRefs: [], observedAt: 100, digestComplete: true });
  const query = { kind: "check", ledger, scope: "p/session", checkId: record.checkId, current,
    allow: (scope: string) => scope === "p/session" } as const;
  return { cwd, query, record, ledger };
}

it("keeps the historical outcome and versions while only the affected evidence changes", t => {
  const { cwd, query, ledger, record } = verification(t);
  const m = memory(t);
  const original = assessEvidence(query)!;
  assert.equal(original.validity, "current");
  assert.equal(original.check?.coverageScope, "unknown");
  assert.deepEqual(original.dependencies?.map(r => r.revision), [record.postWorktreeDigest, record.postCheckerDigest]);
  m.revise(m.id);
  assert.equal(assessEvidence(m.query)?.validity, "changed");
  assert.deepEqual(assessEvidence(query), original);
  writeFileSync(join(cwd, "app.py"), "x=2");
  const changed = assessEvidence({ ...query, current: computeWorkspaceIdentity(cwd) })!;
  assert.equal(changed.validity, "changed");
  assert.equal(changed.reason, "artifact_changed_after_check");
  assert.equal(changed.check?.outcome, "pass");
  assert.deepEqual(changed.dependencies, original.dependencies);
  writeFileSync(join(cwd, "ci_gate.py"), "assert False");
  assert.equal(assessEvidence({ ...query, current: computeWorkspaceIdentity(cwd) })?.reason, "checker_changed");
  assert.deepEqual(ledger.listAll(), [record]);
});

it("denies before ledger lookup and fails closed for incomplete, missing or unstable dependencies", t => {
  const { cwd, query, ledger, record } = verification(t);
  const truncated = assessEvidence({ ...query, current: computeWorkspaceIdentity(cwd, { maxFiles: 1 }) })!;
  assert.equal(truncated.validity, "unknown");
  assert.equal(truncated.coverage, "partial");
  for (const patch of [{ digestComplete: undefined }, { preCheckerDigest: "unknown" }, { executed: false },
    { preWorktreeDigest: "different" }, { digestComplete: false }]) {
    ledger.restore([{ ...record, ...patch }]);
    assert.equal(assessEvidence(query)?.validity, "unknown");
  }
  ledger.restore([record, record]);
  assert.equal(assessEvidence(query), undefined);
  ledger.assess = () => assert.fail("must authorize first");
  assert.equal(assessEvidence({ ...query, scope: "other/session" }), undefined);
});
