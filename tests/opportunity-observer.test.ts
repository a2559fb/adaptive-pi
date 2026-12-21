import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { OpportunityObserver } from "../src/telemetry/opportunity.ts";

it("observer strips raw content, stays bounded and never throws on overflow", () => {
  const observer = new OpportunityObserver({ maxEvents: 2 });
  observer.record({ taskId: "t", eventKind: "task_open", project: "p", content: "SECRET_PROMPT",
    prompt: "SECRET", usage: { inputTokens: 5, outputTokens: 2, rawUsage: { secret: true } } });
  observer.record({ taskId: "t", eventKind: "dispatch", attemptId: "a1" });
  observer.record({ taskId: "t", eventKind: "settle", attemptId: "a1" });
  observer.record({ bad: true });
  const stats = observer.stats();
  assert.equal(stats.buffered, 2);
  assert.equal(stats.dropped, 1);
  assert.equal(stats.errors, 1);
  const drained = observer.drain();
  assert.equal(drained.length, 2);
  const encoded = JSON.stringify(drained);
  assert.doesNotMatch(encoded, /SECRET_PROMPT|SECRET|secret/);
  assert.deepEqual(drained[0]?.usage, { inputTokens: 5, outputTokens: 2 });
  assert.deepEqual(observer.drain(), []);
});

it("observer flush is atomic best-effort and leaves no model-visible behavior", () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-"));
  try {
    const path = join(dir, "events.jsonl");
    const observer = new OpportunityObserver({ path });
    observer.record({ taskId: "t", eventKind: "task_open" });
    assert.equal(observer.flush(), true);
    assert.match(readFileSync(path, "utf8"), /"eventKind":"task_open"/);
    assert.equal(observer.stats().written, 1);
    // A path that is a directory makes the observer fail closed without throwing.
    const badPath = join(dir, "as-dir");
    writeFileSync(badPath, "x");
    const failing = new OpportunityObserver({ path: join(badPath, "events.jsonl") });
    failing.record({ taskId: "t", eventKind: "task_terminal" });
    assert.equal(failing.flush(), false);
    assert.equal(failing.stats().errors, 1);
    assert.equal(failing.drain().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("v1.4.3.1: project-scoped aliases, enum projection and close receipt", () => {
  const observer = new OpportunityObserver();
  observer.record({ taskId: "t1", eventKind: "task_open", project: "/private/projA",
    declaredChecks: ["private/check"] });
  observer.record({ taskId: "t1", eventKind: "action_end", path: "/private/projA/a.py",
    reason: "SECRET_REASON_VALUE", sourceRef: "/private/projA/leak", target: "secret-target",
    writes: [{ kind: "file", id: "/private/projA/a.py", content: "RAW_BODY" }] });
  observer.record({ taskId: "t2", eventKind: "task_open", project: "/private/projB",
    declaredChecks: ["private/check"] });
  observer.record({ taskId: "t2", eventKind: "action_end", path: "/private/projA/a.py" });
  const events = observer.drain();
  const t1Open = events.find(e => e.taskId === "t1" && e.eventKind === "task_open")!;
  const t2Open = events.find(e => e.taskId === "t2" && e.eventKind === "task_open")!;
  const t1End = events.find(e => e.taskId === "t1" && e.eventKind === "action_end")!;
  const t2End = events.find(e => e.taskId === "t2" && e.eventKind === "action_end")!;
  assert.notDeepEqual(t1Open.declaredChecks, t2Open.declaredChecks);
  assert.notEqual(t1End.path, t2End.path);
  const t1Writes = t1End.writes as Array<Record<string, unknown>>;
  assert.equal(t1Writes[0]?.id, t1End.path);
  const encoded = JSON.stringify(events);
  assert.doesNotMatch(encoded, /private\/proj|SECRET_REASON|RAW_BODY|secret-target/);
  assert.match(String(t1End.reason), /^h:/);
  assert.match(String(t1End.sourceRef), /^h:/);
});

it("v1.4.3.1: close receipt is atomic and marks lossy batches incomplete", () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-close-"));
  try {
    const path = join(dir, "events.jsonl");
    const receipt = join(dir, "close.json");
    const ok = new OpportunityObserver({ path });
    ok.record({ taskId: "t", eventKind: "task_open" });
    assert.equal(ok.close(receipt), true);
    const proof = JSON.parse(readFileSync(receipt, "utf8"));
    assert.equal(proof.closed, true);
    assert.equal(proof.dropped, 0);
    assert.equal(proof.event_count, 1);
    const lossy = new OpportunityObserver({ path: join(dir, "lossy.jsonl"), maxEvents: 1 });
    lossy.record({ taskId: "t", eventKind: "task_open" });
    lossy.record({ taskId: "t", eventKind: "action_end" });
    assert.equal(lossy.close(join(dir, "lossy-close.json")), true);
    const lossyProof = JSON.parse(readFileSync(join(dir, "lossy-close.json"), "utf8"));
    assert.equal(lossyProof.closed, false);
    assert.equal(lossyProof.dropped, 1);
    assert.equal(lossy.stats().pending, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
