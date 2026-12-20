import assert from "node:assert/strict";
import { it } from "node:test";
import { StudyCausalWriteLinker } from "../src/adapters/study-hooks.ts";

it("045 causal link: direct edit links the producing request, not the immediately following request", () => {
  const files: Record<string, string> = { "solution.py": "value = 3\n" };
  const linker = new StudyCausalWriteLinker({
    cellId: "cell-1", relevantPaths: ["solution.py"], readFile: p => files[p],
    satisfiesTarget: (_p, _before, after) => after.includes("value = 5"),
  });
  linker.recordRequest({ logicalRequestId: "req-1", attemptId: 1, originalDigest: "o1", finalDigest: "f1", updatePresent: true });
  linker.recordResponse({ logicalRequestId: "req-1", assistantMessageId: "msg-1", toolCallIds: ["tc-edit"] });
  linker.recordToolStart({ toolCallId: "tc-edit", toolName: "edit" });
  files["solution.py"] = "value = 5\n";
  linker.recordToolEnd({ toolCallId: "tc-edit" });
  // The next logical request is sent immediately after the write; it must not steal attribution.
  linker.recordRequest({ logicalRequestId: "req-2", attemptId: 1, originalDigest: "o2", finalDigest: "f2", updatePresent: true });
  const first = linker.firstRelevantChange()!;
  assert.equal(first.attributionStatus, "linked");
  assert.equal(first.confidence, "unique");
  assert.equal(first.toolCallId, "tc-edit");
  assert.equal(first.logicalRequestId, "req-1");
  assert.equal(first.attemptId, 1);
  assert.equal(first.assistantMessageId, "msg-1");
  assert.equal(first.satisfiesTarget, true);
  assert.equal(first.source, "tool");
  assert.equal(linker.firstAdoption()?.logicalRequestId, "req-1");
  assert.equal(linker.firstAdoption()?.satisfiesTarget, true);
  const snap = linker.snapshot();
  assert.equal(snap.requests.length, 2);
  assert.equal(snap.events.filter(e => e.type === "file_change").length, 1);
  assert.equal((snap.events.find(e => e.type === "file_change") as any).logicalRequestId, "req-1");
});

it("045 causal link: bash indirect write and multi-file edits produce per-file rows", () => {
  const files: Record<string, string> = { "solution.py": "a = 1\n", "helper.py": "b = 1\n" };
  const linker = new StudyCausalWriteLinker({
    cellId: "cell-bash", relevantPaths: ["solution.py", "helper.py"], readFile: p => files[p],
    satisfiesTarget: (_p, _before, after) => after.includes("= 2"),
  });
  linker.recordRequest({ logicalRequestId: "req-bash", attemptId: 1, originalDigest: "o", finalDigest: "f", updatePresent: false });
  linker.recordResponse({ logicalRequestId: "req-bash", assistantMessageId: "msg-bash", toolCallIds: ["tc-bash"] });
  linker.recordToolStart({ toolCallId: "tc-bash", toolName: "bash" });
  files["solution.py"] = "a = 2\n";
  files["helper.py"] = "b = 2\n";
  linker.recordToolEnd({ toolCallId: "tc-bash", files: { "solution.py": files["solution.py"], "helper.py": files["helper.py"] } });
  const first = linker.firstRelevantChange()!;
  assert.equal(first.attributionStatus, "linked");
  assert.equal(first.toolCallId, "tc-bash");
  assert.equal(first.logicalRequestId, "req-bash");
  const rows = linker.allFileChanges();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => r.path).sort(), ["helper.py", "solution.py"]);
  assert.ok(rows.every(r => r.logicalRequestId === "req-bash" && r.satisfiesTarget));
});

it("045 causal link: retry resolves the successful attempt and links to its logical request", () => {
  const files: Record<string, string> = { "solution.py": "old\n" };
  const linker = new StudyCausalWriteLinker({
    cellId: "cell-retry", relevantPaths: ["solution.py"], readFile: p => files[p],
    satisfiesTarget: (_p, _b, after) => after === "new\n",
  });
  linker.recordRequest({ logicalRequestId: "logical-1", attemptId: 1, originalDigest: "o1", finalDigest: "f1", updatePresent: true });
  linker.recordRequest({ logicalRequestId: "logical-1", attemptId: 2, originalDigest: "o2", finalDigest: "f2", updatePresent: true });
  linker.recordResponse({ logicalRequestId: "logical-1", assistantMessageId: "msg-retry", toolCallIds: ["tc-retry"] });
  linker.recordToolStart({ toolCallId: "tc-retry", toolName: "write" });
  files["solution.py"] = "new\n";
  linker.recordToolEnd({ toolCallId: "tc-retry" });
  linker.recordRequest({ logicalRequestId: "logical-2", attemptId: 1, originalDigest: "o3", finalDigest: "f3", updatePresent: true });
  const first = linker.firstRelevantChange()!;
  assert.equal(first.logicalRequestId, "logical-1");
  assert.equal(first.attemptId, 2);
  assert.equal(first.attributionStatus, "linked");
});

it("045 causal link: read-only and comment-only edits do not trigger relevance; structured assertion decides", () => {
  const files: Record<string, string> = { "solution.py": "value = 3 # old\n" };
  const linker = new StudyCausalWriteLinker({
    cellId: "cell-read", relevantPaths: ["solution.py"], readFile: p => files[p],
    isRelevantChange: (_p, before, after) => before.split("#")[0]!.trim() !== after.split("#")[0]!.trim(),
    satisfiesTarget: (_p, _b, after) => after.split("#")[0]!.trim() === "value = 5",
  });
  linker.recordRequest({ logicalRequestId: "req-read", attemptId: 1, originalDigest: "o", finalDigest: "f", updatePresent: true });
  linker.recordResponse({ logicalRequestId: "req-read", assistantMessageId: "msg-read", toolCallIds: ["tc-read"] });
  linker.recordToolStart({ toolCallId: "tc-read", toolName: "read" });
  linker.recordToolEnd({ toolCallId: "tc-read" });
  assert.equal(linker.firstRelevantChange(), undefined);

  linker.recordRequest({ logicalRequestId: "req-comment", attemptId: 1, originalDigest: "o", finalDigest: "f", updatePresent: true });
  linker.recordResponse({ logicalRequestId: "req-comment", assistantMessageId: "msg-comment", toolCallIds: ["tc-comment"] });
  linker.recordToolStart({ toolCallId: "tc-comment", toolName: "edit" });
  files["solution.py"] = "value = 3 # value = 5 in a comment\n";
  linker.recordToolEnd({ toolCallId: "tc-comment" });
  assert.equal(linker.firstRelevantChange(), undefined);
  assert.equal(linker.allFileChanges().length, 1);
  assert.equal(linker.allFileChanges()[0]!.relevant, false);
  assert.equal(linker.allFileChanges()[0]!.satisfiesTarget, false);

  linker.recordRequest({ logicalRequestId: "req-real", attemptId: 1, originalDigest: "o", finalDigest: "f", updatePresent: true });
  linker.recordResponse({ logicalRequestId: "req-real", assistantMessageId: "msg-real", toolCallIds: ["tc-real"] });
  linker.recordToolStart({ toolCallId: "tc-real", toolName: "edit" });
  files["solution.py"] = "value = 5 # fixed\n";
  linker.recordToolEnd({ toolCallId: "tc-real" });
  const first = linker.firstRelevantChange()!;
  assert.equal(first.logicalRequestId, "req-real");
  assert.equal(first.toolCallId, "tc-real");
  assert.equal(first.satisfiesTarget, true);
});

it("045 causal link: overlapping writers are unknown; polling/background changes are unknown and never retro-linked", () => {
  const files: Record<string, string> = { "solution.py": "old\n" };
  const linker = new StudyCausalWriteLinker({
    cellId: "cell-amb", relevantPaths: ["solution.py"], readFile: p => files[p],
    satisfiesTarget: (_p, _b, after) => after.includes("new"),
  });
  linker.recordRequest({ logicalRequestId: "req-a", attemptId: 1, originalDigest: "o", finalDigest: "f", updatePresent: true });
  linker.recordResponse({ logicalRequestId: "req-a", assistantMessageId: "msg-a", toolCallIds: ["tc-a"] });
  linker.recordRequest({ logicalRequestId: "req-b", attemptId: 1, originalDigest: "o", finalDigest: "f", updatePresent: true });
  linker.recordResponse({ logicalRequestId: "req-b", assistantMessageId: "msg-b", toolCallIds: ["tc-b"] });
  linker.recordToolStart({ toolCallId: "tc-a", toolName: "edit" });
  linker.recordToolStart({ toolCallId: "tc-b", toolName: "bash" });
  files["solution.py"] = "new\n";
  linker.recordToolEnd({ toolCallId: "tc-a" });
  linker.recordToolEnd({ toolCallId: "tc-b" });
  const amb = linker.firstRelevantChange()!;
  assert.equal(amb.attributionStatus, "unknown");
  assert.equal(amb.confidence, "ambiguous");
  assert.equal(amb.logicalRequestId, undefined);
  assert.equal(amb.toolCallId, "tc-a");

  const bgFiles: Record<string, string> = { "solution.py": "old\n" };
  const bg = new StudyCausalWriteLinker({
    cellId: "cell-bg", relevantPaths: ["solution.py"], readFile: p => bgFiles[p],
    satisfiesTarget: (_p, _b, after) => after.includes("new"),
  });
  bg.observeFileSnapshot("solution.py", "old\n", 1);
  bg.recordRequest({ logicalRequestId: "req-read", attemptId: 1, originalDigest: "o", finalDigest: "f", updatePresent: true });
  bg.recordResponse({ logicalRequestId: "req-read", assistantMessageId: "msg-read", toolCallIds: ["tc-read"] });
  bg.recordToolStart({ toolCallId: "tc-read", toolName: "read" });
  bg.recordToolEnd({ toolCallId: "tc-read" });
  bgFiles["solution.py"] = "new\n"; // background/external write, no tool active
  bg.observeFileSnapshot("solution.py", "new\n", 2);
  const firstBg = bg.firstRelevantChange()!;
  assert.equal(firstBg.attributionStatus, "unknown");
  assert.equal(firstBg.confidence, "none");
  assert.equal(firstBg.source, "polling");
  assert.equal(firstBg.logicalRequestId, undefined);
  assert.equal(firstBg.toolCallId, undefined);

  // Polling auxiliary seen during a unique edit does not replace the linked tool event.
  const linkedFiles: Record<string, string> = { "solution.py": "old\n" };
  const both = new StudyCausalWriteLinker({
    cellId: "cell-both", relevantPaths: ["solution.py"], readFile: p => linkedFiles[p],
    satisfiesTarget: (_p, _b, after) => after.includes("new"),
  });
  both.observeFileSnapshot("solution.py", "old\n", 1);
  both.recordRequest({ logicalRequestId: "req-edit", attemptId: 1, originalDigest: "o", finalDigest: "f", updatePresent: true });
  both.recordResponse({ logicalRequestId: "req-edit", assistantMessageId: "msg-edit", toolCallIds: ["tc-edit"] });
  both.recordToolStart({ toolCallId: "tc-edit", toolName: "edit" });
  linkedFiles["solution.py"] = "new\n";
  both.observeFileSnapshot("solution.py", "new\n", 2);
  both.recordToolEnd({ toolCallId: "tc-edit" });
  const linked = both.firstRelevantChange()!;
  assert.equal(linked.source, "tool");
  assert.equal(linked.attributionStatus, "linked");
  assert.equal(linked.logicalRequestId, "req-edit");
});
