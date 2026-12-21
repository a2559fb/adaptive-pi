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
