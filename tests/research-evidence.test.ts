import assert from "node:assert/strict";
import { it } from "node:test";
import {
  assessFileSlice, assessScopedPublicCheck, assessScopedPublicCheckSuite,
  type CurrentWorkspace, type FileSliceRecord, type ScopedPublicCheckRecord,
} from "../src/state/research-evidence.ts";

const viewer = { allowed: true, scope: "repo-a" };
const current = (overrides: Partial<CurrentWorkspace> & { checkerDigest?: string } = {}): CurrentWorkspace => ({
  scope: "repo-a",
  files: { "src/a.py": { digest: "a1" }, "src/b.py": { digest: "b1" } },
  changedFiles: [],
  digestComplete: true,
  ...overrides,
});
const slice = (overrides: Partial<FileSliceRecord> = {}): FileSliceRecord => ({
  id: "S1", scope: "repo-a", path: "src/a.py", contentDigest: "a1", complete: true, ...overrides,
});
const check = (overrides: Partial<ScopedPublicCheckRecord> = {}): ScopedPublicCheckRecord => ({
  id: "V1", scope: "repo-a", criterion: "unit", executed: true, outcome: "pass",
  artifactDigest: "a1", checkerDigest: "c1", dependencyPaths: ["src/a.py"], dependencyDigests: { "src/a.py": "a1" },
  dependencyScopeComplete: true, environmentComplete: true, digestComplete: true, ...overrides,
});

it("S1-R5 and V1-R5: authorization precedes all evidence and re-check after revocation", () => {
  assert.deepEqual(assessFileSlice(viewer, slice(), current()), {
    status: "current", kind: "file_slice", id: "S1", coverage: "complete",
  });
  const denied = { allowed: false, scope: "repo-a" };
  assert.equal(assessFileSlice(denied, slice(), current()), undefined);
  const crossScope = { allowed: true, scope: "repo-b" };
  assert.equal(assessFileSlice(crossScope, slice(), current()), undefined);
  assert.equal(assessScopedPublicCheck(denied, check(), current({ checkerDigest: "c1" })), undefined);
  // Re-authorizing with the same input returns the evidence again; nothing was cached.
  assert.equal(assessFileSlice(viewer, slice(), current())?.status, "current");
});

it("S2 unrelated file change, S3 slice change, S4 incomplete or ambiguous anchor", () => {
  assert.equal(assessFileSlice(viewer, slice(), current({
    changedFiles: ["src/b.py"], files: { "src/a.py": { digest: "a1" }, "src/b.py": { digest: "b2" } },
  }))?.status, "current");
  assert.equal(assessFileSlice(viewer, slice(), current({
    changedFiles: ["src/a.py"], files: { "src/a.py": { digest: "a2" }, "src/b.py": { digest: "b1" } },
  }))?.status, "changed");
  assert.equal(assessFileSlice(viewer, slice({ complete: false }), current())?.status, "unknown");
  assert.equal(assessFileSlice(viewer, slice({ anchorAmbiguous: true }), current())?.status, "unknown");
  assert.equal(assessFileSlice(viewer, slice(), current({ digestComplete: false }))?.status, "unknown");
});

it("V1 current, V2 scoped unrelated change, V3 dependency or checker change", () => {
  const ws = current({ checkerDigest: "c1" });
  const base = assessScopedPublicCheck(viewer, check(), ws);
  assert.equal(base?.status, "current");
  assert.equal(base?.outcome, "pass");
  const unrelated = assessScopedPublicCheck(viewer, check(), {
    ...ws, changedFiles: ["src/b.py"], files: { "src/a.py": { digest: "a1" }, "src/b.py": { digest: "b2" } },
  });
  assert.equal(unrelated?.status, "current");
  const dependency = assessScopedPublicCheck(viewer, check(), {
    ...ws, changedFiles: ["src/a.py"], files: { "src/a.py": { digest: "a2" }, "src/b.py": { digest: "b1" } },
  });
  assert.equal(dependency?.status, "changed");
  const checker = assessScopedPublicCheck(viewer, check(), { ...ws, checkerDigest: "c2" });
  assert.equal(checker?.status, "changed");
});

it("V4 incomplete scope or unexecuted check never becomes current", () => {
  const ws = current({ checkerDigest: "c1" });
  assert.equal(assessScopedPublicCheck(viewer, check({ executed: false }), ws)?.status, "unknown");
  assert.equal(assessScopedPublicCheck(viewer, check({ dependencyScopeComplete: false }), ws)?.status, "unknown");
  assert.equal(assessScopedPublicCheck(viewer, check({ environmentComplete: false }), ws)?.status, "unknown");
  assert.equal(assessScopedPublicCheck(viewer, check({ truncated: true }), ws)?.status, "unknown");
  assert.equal(assessScopedPublicCheck(viewer, check(), { ...ws, digestComplete: false })?.status, "unknown");
});

it("keeps current failing outcome distinct from validity and rejects mid-check mutation", () => {
  const ws = current({ checkerDigest: "c1" });
  const failed = assessScopedPublicCheck(viewer, check({ outcome: "fail" }), ws);
  assert.equal(failed?.status, "current");
  assert.equal(failed?.outcome, "fail");
  assert.equal(assessScopedPublicCheck(viewer, check({ artifactMutatedDuringCheck: true }), ws)?.status, "unknown");
  assert.equal(assessFileSlice(viewer, slice({ id: "S5", scope: "repo-b" }), ws), undefined);
});

it("v1.4.3.1: completed/missing digests/unknown outcome are never current pass", () => {
  const ws = current({ checkerDigest: "c1" });
  assert.equal(assessScopedPublicCheck(viewer, check({ outcome: "completed" }), ws)?.status, "unknown");
  assert.equal(assessScopedPublicCheck(viewer, check({ outcome: "completed" }), ws)?.reason, "outcome_unknown");
  assert.equal(assessScopedPublicCheck(viewer, check({ artifactDigest: undefined }), ws)?.status, "unknown");
  assert.equal(assessScopedPublicCheck(viewer, check({ artifactDigest: undefined }), ws)?.reason, "artifact_digest_missing");
  assert.equal(assessScopedPublicCheck(viewer, check({ checkerDigest: undefined }), ws)?.status, "unknown");
  assert.equal(assessScopedPublicCheck(viewer, check(), current({ checkerDigest: undefined }))?.status, "unknown");
  assert.equal(assessScopedPublicCheck(viewer, check({ artifactDigest: "a2" }),
    current({ checkerDigest: "c1", worktreeDigest: "a1" }))?.status, "changed");
});

it("v1.4.3.1: declared suite allows distinct legal checker digests and ignores undeclared checks", () => {
  const ws = current({ checkerDigests: { unit: "c1", lint: "c2" }, worktreeDigest: "a1" });
  const unit = check({ id: "U", criterion: "unit", checkerDigest: "c1", artifactDigest: "a1" });
  const lint = check({ id: "L", criterion: "lint", checkerDigest: "c2", artifactDigest: "a1" });
  const undeclared = check({ id: "X", criterion: "other", checkerDigest: "c9", artifactDigest: "a1" });
  const suite = assessScopedPublicCheckSuite(viewer, [unit, lint, undeclared], ["unit", "lint"], ws);
  assert.equal(suite?.status, "current");
  assert.equal(suite?.reason, undefined);
  // A later failure in a declared item invalidates the suite.
  const failed = { ...lint, outcome: "fail" as const };
  assert.equal(assessScopedPublicCheckSuite(viewer, [unit, failed], ["unit", "lint"], ws)?.status, "changed");
  // Missing required declaration never passes because of an undeclared pass.
  assert.equal(assessScopedPublicCheckSuite(viewer, [unit, undeclared], ["unit", "lint"], ws)?.status, "unknown");
  assert.equal(assessScopedPublicCheckSuite({ ...viewer, allowed: false }, [unit], ["unit"], ws), undefined);
});
