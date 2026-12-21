import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { classifyInvocation, isVerificationCommand } from "../src/runtime/workspace-guard.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { DeterministicIndexer } from "../src/memory/indexing.ts";

it("v1.5 classifier separates verification execution from echoes/reads and marks mixed shells unknown", () => {
  const yes = [
    "npm test", "pnpm test", "yarn test", "bun test", "npm run build", "npm run lint",
    "pnpm run typecheck", "make test", "./gradlew test", "mvn test", "dotnet test",
    "pytest -q", "cargo test", "go test ./...", "node --test", "python3 -B smoke.py",
    "python3 -c 'from x import y; assert y'", "FOO=1 npm test", "npm test && npm run lint",
    "npx jest",
  ];
  for (const cmd of yes) assert.equal(isVerificationCommand(cmd), true, cmd);
  const no = ["echo npm test", "printf 'npm test'", "cat test.py", "git status", "# npm test",
    "npm install test", "python3 -c 'print(1)'", "cat ledger.py && cat smoke.py"];
  for (const cmd of no) assert.equal(isVerificationCommand(cmd), false, cmd);
  assert.equal(classifyInvocation("echo npm test").classification, "non_verification");
  assert.equal(classifyInvocation("npm test | cat").classification, "unknown");
  assert.equal(classifyInvocation("bash -c 'npm test'").classification, "unknown");
  assert.equal(classifyInvocation("cat smoke.py && npm test").classification, "unknown");
});

it("v1.5 async passive indexer retries lock contention without throwing into caller", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v15-index-"));
  const db = join(dir, "memory.sqlite");
  const writer = new MemoryStore(db);
  const reader = new MemoryStore(db);
  try {
    const indexer = new DeterministicIndexer({ store: writer, projectId: "p", asyncPassive: true,
      retryDelaysMs: [20, 40, 60, 80] });
    reader.db.exec("BEGIN IMMEDIATE");
    indexer.indexTraceEvent({
      traceId: "tr", spanId: "sp", taskId: "task", resourceId: "USTC/deepseek-flash",
      type: "root_inference", startedAt: 1, endedAt: 2, status: "completed",
      usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
    } as any);
    const draining = indexer.drainPassive();
    setTimeout(() => { try { reader.db.exec("ROLLBACK"); } catch { /* ignore */ } }, 50);
    await draining;
    const metrics = indexer.metrics();
    assert.equal(metrics.failed, 0);
    assert.ok(metrics.completed >= 1);
    assert.ok(metrics.retries >= 1);
    assert.ok(writer.getByIdUnsafe("obs:span:sp"));
  } finally {
    try { reader.db.close(); } catch { /* ignore */ }
    writer.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
