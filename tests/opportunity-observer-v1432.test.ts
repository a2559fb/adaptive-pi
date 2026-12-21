import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { OpportunityObserver } from "../src/telemetry/opportunity.ts";

it("v1.4.3.2: legacy path is exclusive; second instance never appends or overwrites receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "obs1432-legacy-"));
  try {
    const path = join(dir, "events.jsonl");
    const receipt = `${path}.close.json`;
    const first = new OpportunityObserver({ path, runId: "run1" });
    first.record({ taskId: "t1", eventKind: "task_open", seq: 1, source: "mock", project: "p" });
    first.record({ taskId: "t1", eventKind: "task_terminal", seq: 2, status: "pass" });
    assert.equal(first.close(receipt), true);
    const second = new OpportunityObserver({ path, runId: "run2" });
    second.record({ taskId: "t2", eventKind: "task_open", seq: 1, source: "mock", project: "p" });
    second.record({ taskId: "t2", eventKind: "task_terminal", seq: 2, status: "pass" });
    assert.equal(second.close(receipt), false);
    const events = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const proof = JSON.parse(readFileSync(receipt, "utf8"));
    assert.equal(events.length, 2);
    assert.ok(events.every(event => event.runId === "run1"));
    assert.equal(proof.closed, true);
    assert.equal(proof.event_count, 2);
    assert.equal(proof.runId, "run1");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("v1.4.3.2: cycle directory separates runs and refuses conflicts/unsafe reuse", () => {
  const cycle = mkdtempSync(join(tmpdir(), "obs1432-cycle-"));
  try {
    for (const runId of ["runA", "runB"]) {
      const observer = new OpportunityObserver({ cycleDir: cycle, runId });
      observer.record({ taskId: "t", eventKind: "task_open", seq: 1, source: "mock", project: "p" });
      observer.record({ taskId: "t", eventKind: "task_terminal", seq: 2, status: "pass" });
      assert.equal(observer.close(), true);
      assert.equal(existsSync(join(cycle, "runs", runId, "events.jsonl")), true);
      assert.equal(existsSync(join(cycle, "runs", runId, "close.json")), true);
    }
    // Same runId cannot reuse existing exclusive files.
    const conflict = new OpportunityObserver({ cycleDir: cycle, runId: "runA" });
    conflict.record({ taskId: "x", eventKind: "task_open", seq: 1, source: "mock", project: "p" });
    assert.equal(conflict.close(), false);
    const eventsA = readFileSync(join(cycle, "runs", "runA", "events.jsonl"), "utf8");
    assert.match(eventsA, /"runId":"runA"/);
    assert.doesNotMatch(eventsA, /"taskId":"x"/);
  } finally { rmSync(cycle, { recursive: true, force: true }); }
});

it("v1.4.3.2: revoke clears pending and marks published run non-complete", () => {
  const dir = mkdtempSync(join(tmpdir(), "obs1432-revoke-"));
  try {
    const path = join(dir, "events.jsonl");
    const observer = new OpportunityObserver({ path, runId: "run1" });
    observer.record({ taskId: "t", eventKind: "task_open", seq: 1, source: "mock", project: "p" });
    assert.equal(observer.flush(), true);
    observer.revoke("t");
    observer.record({ taskId: "t", eventKind: "task_terminal", seq: 2, status: "pass" });
    assert.equal(observer.close(), true);
    const proof = JSON.parse(readFileSync(`${path}.close.json`, "utf8"));
    assert.equal(proof.closed, false);
    assert.equal(proof.revoked_after_write, true);
    assert.equal(proof.revoked_tasks, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
