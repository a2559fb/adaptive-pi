import assert from "node:assert/strict";
import { it } from "node:test";
import { StudyMonotonicClock, studyPrefixDigest, verifyFinalRequestDigest } from "../src/adapters/study-hooks.ts";

it("v1.3 study clock measures one monotonic timeline and separates phases/marks", () => {
  let now = 1000;
  const clock = new StudyMonotonicClock({ now: () => now, deadlineMs: 300 });
  clock.mark("accepted");
  clock.startPhase("root_inference", { requests: 1 });
  now = 1100;
  assert.equal(clock.endPhase("root_inference")?.elapsedMs, 100);
  clock.startPhase("frame");
  now = 1250;
  clock.endPhase("frame");
  assert.equal(clock.elapsedMs(), 250);
  assert.equal(clock.remainingMs(), 50);
  assert.equal(clock.expired(), false);
  now = 1350;
  assert.equal(clock.expired(), true);
  clock.deliver(now);
  const snap = clock.snapshot();
  assert.equal(snap.elapsedMs, 350);
  assert.equal(snap.delivered, true);
  assert.equal(snap.phases.length, 2);
  assert.equal(snap.marks[0]!.name, "accepted");
  // A second deliver call cannot reset the finalized end time.
  now = 5000;
  clock.deliver(now);
  assert.equal(clock.snapshot().elapsedMs, 350);
});

it("v1.3 prefix digest and final request verification distinguish planned vs actual", () => {
  const prefix = [{ role: "user", content: "prefix" }, { role: "tool", tool_call_id: "c1", content: "old" }];
  const digest = studyPrefixDigest(prefix);
  const payload = { input: prefix };
  assert.equal(verifyFinalRequestDigest(digest, payload).ok, true);
  const dropped = { input: prefix.slice(0, 1) };
  const check = verifyFinalRequestDigest(digest, dropped);
  assert.equal(check.ok, false);
  assert.notEqual(check.actualDigest, digest);
});
