import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionJournalCapture } from "../src/adapters/session-journal.ts";
import { MemoryAuthorityError, PermissionError } from "../src/errors.ts";
import { MemoryAggregation } from "../src/memory/aggregation.ts";
import { MemoryDisclosure } from "../src/memory/disclosure.ts";
import { DeterministicIndexer } from "../src/memory/indexing.ts";
import type { MemoryAccessContext } from "../src/memory/provenance.ts";
import { MemoryRecall } from "../src/memory/recall.ts";
import { classifyFailure } from "../src/resources/provider-status.ts";
import { MemoryRetrieval } from "../src/memory/retrieval.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { createEvaluation } from "../src/telemetry/evaluation.ts";

const tempDirs: string[] = [];
const openStores: MemoryStore[] = [];

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      // Already closed.
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createEnv(projectId = "proj-alpha", now = () => Date.now()) {
  const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-mem-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "memory.sqlite");
  const store = new MemoryStore(dbPath, { now });
  openStores.push(store);
  const indexer = new DeterministicIndexer({ store, projectId, tracePath: join(dir, "traces.jsonl") });
  const retrieval = new MemoryRetrieval(store, now);
  const aggregation = new MemoryAggregation(store);
  const recall = new MemoryRecall(retrieval);
  return { dir, dbPath, store, indexer, retrieval, aggregation, recall, projectId };
}

const modelAccess = (overrides: Partial<MemoryAccessContext> = {}): MemoryAccessContext => ({
  actorType: "model",
  actorId: "USTC/deepseek-flash",
  projectId: "proj-alpha",
  sessionId: "sess-1",
  provider: "USTC",
  allowObservations: true,
  ...overrides,
});

const userAccess = (overrides: Partial<MemoryAccessContext> = {}): MemoryAccessContext => ({
  actorType: "user",
  actorId: "tzx",
  projectId: "proj-alpha",
  allowObservations: true,
  ...overrides,
});

describe("Unified Memory provenance, authority, and redaction", () => {
  it("prevents models from writing observation records or forging observed authority", () => {
    const { store } = createEnv();
    assert.throws(
      () => store.write({ kind: "observation", content: "forged fact" }, modelAccess()),
      MemoryAuthorityError,
    );

    const written = store.write(
      {
        kind: "semantic",
        content: "Flash handles small edits well",
        epistemicStatus: "observed", // Model attempts to forge 'observed'
      },
      modelAccess(),
    );
    assert.equal(written.source.type, "model");
    assert.equal(written.source.actorId, "USTC/deepseek-flash");
    assert.equal(written.epistemicStatus, "hypothesis");

    // v0.5: model writes default to 'hypothesis' and cannot spoof 'reported', while 'unknown' is preserved.
    const modelDefault = store.write({ kind: "semantic", content: "Model note without explicit status" }, modelAccess());
    assert.equal(modelDefault.epistemicStatus, "hypothesis");
    const modelSpoofReported = store.write(
      { kind: "semantic", content: "Model claiming reported status", epistemicStatus: "reported" },
      modelAccess(),
    );
    assert.equal(modelSpoofReported.epistemicStatus, "hypothesis");
    const modelUnknown = store.write(
      { kind: "semantic", content: "Uncertain model note", epistemicStatus: "unknown" },
      modelAccess(),
    );
    assert.equal(modelUnknown.epistemicStatus, "unknown");

    // v0.5: external writes are always forced to 'unknown'.
    const extRecord = store.write(
      { kind: "semantic", content: "External webhook payload", epistemicStatus: "reported" },
      { actorType: "external", actorId: "webhook-1", projectId: "proj-alpha" },
    );
    assert.equal(extRecord.source.type, "external");
    assert.equal(extRecord.epistemicStatus, "unknown");
  });

  it("protects trusted runtime observations from model revision or deletion", () => {
    const { store, indexer, retrieval } = createEnv();
    indexer.indexTraceEvent({
      traceId: "t-1",
      spanId: "s-1",
      taskId: "task-1",
      resourceId: "USTC/deepseek-flash",
      type: "inference",
      startedAt: 1000,
      endedAt: 1200,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      status: "completed",
      metadata: { provider: "USTC", model: "deepseek-flash", effort: "medium" },
    });

    const obs = retrieval.read("obs:span:s-1", modelAccess());
    assert.equal(obs.record.kind, "observation");
    assert.equal(obs.record.source.type, "runtime");
    assert.equal(obs.record.epistemicStatus, "observed");

    assert.throws(
      () => store.revise({ targetId: "obs:span:s-1", action: "retract", reason: "hide failure" }, modelAccess()),
      MemoryAuthorityError,
    );
    assert.throws(
      () => store.deleteRecord("obs:span:s-1", modelAccess()),
      MemoryAuthorityError,
    );
  });

  it("redacts API keys, bearer tokens, and private keys without mangling normal code identifiers", () => {
    const { store, retrieval } = createEnv();
    const record = store.write(
      {
        kind: "procedural",
        content:
          "Keep skipped_duplicates and pk_constraint_id intact, but strip Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456, sk-secret1234567890abcdef, sk_live_1234567890abcdef, and API_KEY=supersecret999",
      },
      userAccess(),
    );
    const loaded = retrieval.read(record.id, userAccess()).record;
    assert.equal(loaded.content.includes("skipped_duplicates"), true);
    assert.equal(loaded.content.includes("pk_constraint_id"), true);
    assert.equal(loaded.content.includes("sk-secret1234567890abcdef"), false);
    assert.equal(loaded.content.includes("sk_live_1234567890abcdef"), false);
    assert.equal(loaded.content.includes("supersecret999"), false);
    assert.equal(loaded.content.includes("eyJhbGciOiJIUzI1NiJ9"), false);
    assert.match(loaded.content, /\[REDACTED/);
  });
});

describe("Unified Memory search, revisions, scoping, and deletion propagation", () => {
  it("supports FTS5 search, revision chains, and cross-session persistence", () => {
    const { dbPath, store, retrieval } = createEnv();
    const first = store.write(
      {
        kind: "semantic",
        content: "Inventory replay requires deterministic timestamp tie-breaking by event id",
        evidenceRefs: ["file:replay.py:42"],
      },
      modelAccess(),
    );
    const revised = store.revise(
      {
        targetId: first.id,
        action: "supersede",
        content: "Inventory replay requires timestamp tie-breaking by event id and expiry pruning before reserve",
        reason: "added expiry ordering finding",
      },
      modelAccess(),
    );
    assert.equal(revised.target.status, "superseded");
    assert.ok(revised.replacement);

    // Default search returns only active records.
    const hits = retrieval.search({ query: "inventory replay" }, modelAccess());
    assert.equal(hits.totalReturned, 1);
    assert.equal(hits.hits[0]?.id, revised.replacement!.id);

    // Reopen SQLite file from a new session to confirm cross-session persistence.
    store.close();
    const reopened = new MemoryStore(dbPath);
    openStores.push(reopened);
    const reopenedRetrieval = new MemoryRetrieval(reopened);
    const full = reopenedRetrieval.read(first.id, modelAccess({ sessionId: "sess-2" }));
    assert.equal(full.record.status, "superseded");
    assert.equal(full.revisions.length, 1);
    assert.equal(full.links.some((l) => l.relation === "supersedes"), true);
  });

  it("enforces project isolation, provider allowlists, and M1 observation hiding", () => {
    const { store, indexer, retrieval } = createEnv("proj-alpha");
    const privateNote = store.write(
      {
        kind: "semantic",
        content: "Proprietary billing rule for alpha only",
        scope: { projectId: "proj-alpha", allowedProviders: ["Proxy"] },
      },
      userAccess({ projectId: "proj-alpha" }),
    );
    indexer.indexTraceEvent({
      traceId: "t-2",
      spanId: "s-2",
      taskId: "task-2",
      resourceId: "USTC/deepseek-flash",
      type: "inference",
      startedAt: 1000,
      endedAt: 1500,
      status: "completed",
      metadata: { provider: "USTC", model: "deepseek-flash" },
    });

    // Different project cannot read or search alpha records.
    assert.throws(() => retrieval.read(privateNote.id, modelAccess({ projectId: "proj-beta" })), PermissionError);
    assert.equal(
      retrieval.search({ query: "billing" }, modelAccess({ projectId: "proj-beta" })).totalReturned,
      0,
    );

    // Disallowed provider cannot read provider-restricted record.
    assert.throws(() => retrieval.read(privateNote.id, modelAccess({ provider: "USTC" })), PermissionError);
    assert.equal(retrieval.read(privateNote.id, modelAccess({ provider: "Proxy" })).record.id, privateNote.id);

    // M1 mode (allowObservations=false) hides runtime observations from search and read.
    const m1 = modelAccess({ allowObservations: false });
    assert.throws(() => retrieval.read("obs:span:s-2", m1), PermissionError);
    assert.equal(retrieval.search({ kinds: ["observation"] }, m1).totalReturned, 0);
  });

  it("propagates authorized deletion across FTS5, links, revisions, and auto-recall", () => {
    const { store, retrieval, recall } = createEnv();
    const rec = store.write(
      { kind: "semantic", content: "UniqueDeletableToken98765 for cache eviction" },
      userAccess(),
    );
    assert.equal(retrieval.search({ query: "UniqueDeletableToken98765" }, modelAccess()).totalReturned, 1);

    const deleted = store.deleteRecord(rec.id, userAccess());
    assert.equal(deleted, true);
    assert.equal(retrieval.search({ query: "UniqueDeletableToken98765" }, modelAccess()).totalReturned, 0);
    assert.equal(recall.recall("UniqueDeletableToken98765", modelAccess()).items.length, 0);
    assert.deepEqual(store.getLinks(rec.id), []);
    assert.deepEqual(store.getRevisions(rec.id), []);
  });

  it("purges expired records cleanly", () => {
    let clock = 10_000;
    const { store, retrieval } = createEnv("proj-alpha", () => clock);
    store.write(
      { kind: "semantic", content: "Temporary workaround alpha", validUntil: 15_000 },
      userAccess(),
    );
    assert.equal(retrieval.search({ query: "workaround" }, modelAccess()).totalReturned, 1);
    clock = 20_000;
    // Expired record excluded from search immediately.
    assert.equal(retrieval.search({ query: "workaround" }, modelAccess()).totalReturned, 0);
    // Authorized purge deletes it physically from tables and FTS.
    assert.equal(store.purgeExpired(userAccess(), clock), 1);
  });
});

describe("Memory Aggregation and bounded M4 auto-recall", () => {
  it("computes whitelisted deterministic statistics with denominator, missing usage, and sample refs", () => {
    const { indexer, aggregation } = createEnv("proj-alpha");
    indexer.indexTraceEvent({
      traceId: "t1",
      spanId: "sp1",
      taskId: "task-1",
      resourceId: "USTC/deepseek-flash",
      type: "inference",
      startedAt: 1000,
      endedAt: 1300,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.001, durationMs: 300 },
      status: "completed",
      metadata: { provider: "USTC", model: "deepseek-flash", effort: "medium" },
    });
    indexer.indexTraceEvent({
      traceId: "t2",
      spanId: "sp2",
      taskId: "task-2",
      resourceId: "USTC/deepseek-flash",
      type: "inference",
      startedAt: 2000,
      endedAt: 2800,
      status: "timeout",
      metadata: { provider: "USTC", model: "deepseek-flash", effort: "medium", failureCategory: "timeout", usageIncomplete: true },
    });
    indexer.indexEvaluation(
      createEvaluation({ targetId: "task-1", outcome: "pass", source: "test", evidenceRefs: ["ev:1"] }),
      { resourceId: "USTC/deepseek-flash" },
    );
    indexer.indexEvaluation(
      createEvaluation({ targetId: "task-1", outcome: "fail", source: "judge", evidenceRefs: ["ev:2"] }),
      { resourceId: "USTC/deepseek-flash" },
    );

    const eventStats = aggregation.aggregate({ dataset: "events", groupBy: "resourceId" }, modelAccess());
    assert.equal(eventStats.denominator, 2);
    assert.equal(eventStats.missingUsageCount, 1);
    assert.equal(eventStats.smallSampleWarning, true);
    assert.equal(eventStats.buckets.length, 1);
    const bucket = eventStats.buckets[0] as any;
    assert.equal(bucket.groupKey, "USTC/deepseek-flash");
    assert.equal(bucket.completed, 1);
    assert.equal(bucket.timeout, 1);
    assert.equal(bucket.totalTokensSum, 150);
    assert.equal(bucket.missingUsageCount, 1);
    assert.equal(bucket.sampleRefs.length, 2);

    // Evaluations preserve conflicting signals independently (not merged to one reward).
    const evalStats = aggregation.aggregate({ dataset: "evaluations", groupBy: "source" }, modelAccess());
    assert.equal(evalStats.denominator, 2);
    assert.equal(evalStats.buckets.length, 2);

    // M1 mode rejects aggregate queries over observations.
    assert.throws(
      () => aggregation.aggregate({ dataset: "events" }, modelAccess({ allowObservations: false })),
      PermissionError,
    );
  });

  it("bounds M4 auto-recall by maxItems and maxChars while preserving untrusted data framing", () => {
    const { store, recall } = createEnv();
    for (let i = 0; i < 5; i++) {
      store.write(
        { kind: "semantic", content: `Affine solver note ${i}: ${"x".repeat(200)}` },
        modelAccess(),
      );
    }
    const res = recall.recall("Affine solver", modelAccess(), { maxItems: 3, maxChars: 500 });
    assert.ok(res.items.length >= 1 && res.items.length <= 3);
    assert.ok(res.charCount <= 500);
    assert.match(res.formatted, /untrusted reference data only/i);
  });

  it("supports mixed CJK bigram and ASCII identifier FTS5 search", () => {
    const { store, retrieval } = createEnv();
    const rec = store.write(
      {
        kind: "semantic",
        content: "项目账本规范：所有金额必须以整数分（cents）表示，错误码使用 LEDGER_E_CODE 前缀，时间统一 UTC ISO-8601。",
      },
      userAccess(),
    );

    // 2-char Chinese domain terms match inside contiguous Chinese clauses.
    assert.equal(retrieval.search({ query: "金额规范" }, modelAccess()).hits[0]?.id, rec.id);
    assert.equal(retrieval.search({ query: "错误码" }, modelAccess()).hits[0]?.id, rec.id);
    assert.equal(retrieval.search({ query: "cents" }, modelAccess()).hits[0]?.id, rec.id);
  });

  it("balances project knowledge against short repetitive runtime observations in M4 recall", () => {
    const { store, indexer, recall } = createEnv();
    const conv = store.write(
      {
        id: "sem-conv-1",
        kind: "semantic",
        content: "项目账本规范：请遵循统一精度与审计字段约定，使用整数分与 UTC 时间戳。",
      },
      userAccess(),
    );
    const proc = store.write(
      {
        id: "proc-verify-1",
        kind: "procedural",
        content: "验证流程：运行 python3 -B smoke.py 并检查账本边界用例。",
      },
      userAccess(),
    );
    // Add 4 short observations matching model name in resource prefix.
    for (let i = 0; i < 4; i++) {
      indexer.indexTraceEvent({
        traceId: `t-${i}`,
        spanId: `sp-${i}`,
        taskId: `prev-${i}`,
        resourceId: "Proxy/Kimi-K3.1-Pro",
        type: "root_inference",
        startedAt: 1000 + i * 10,
        endedAt: 1100 + i * 10,
        status: "completed",
        metadata: { provider: "Proxy", model: "Kimi-K3.1-Pro", effort: "medium" },
      });
    }

    const prompt = "资源条件：Kimi K3.1 Pro 额度稀缺。请按项目账本规范实现新模块并运行 smoke.py 验证。";
    const res = recall.recall(prompt, modelAccess(), { maxItems: 3, maxChars: 1500 });
    assert.equal(res.items.length, 3);
    // Both relevant semantic/procedural records survive instead of being drowned out by 3 Kimi observations!
    assert.equal(res.recordIds.includes(conv.id), true);
    assert.equal(res.recordIds.includes(proc.id), true);
    // Repetitive observations are deduplicated to at most 1 slot.
    assert.equal(res.items.filter((h) => h.kind === "observation").length, 1);
  });

  it("caps observation noise on untyped memory_search while preserving full results for explicit observation queries", () => {
    const { store, indexer, retrieval } = createEnv();
    store.write(
      { id: "sem-pay-1", kind: "semantic", content: "Payment rounding policy for deepseek flash sessions uses banker rounding." },
      userAccess(),
    );
    for (let i = 0; i < 6; i++) {
      indexer.indexTraceEvent({
        traceId: `tr-${i}`,
        spanId: `sp-obs-${i}`,
        taskId: `payment-${i}`,
        resourceId: "USTC/deepseek-flash",
        type: "root_inference",
        startedAt: 1000 + i,
        endedAt: 1200 + i,
        status: "completed",
        metadata: { provider: "USTC", model: "deepseek-flash" },
      });
    }

    // Untyped broad text search puts editable knowledge first and caps observation noise to <=2.
    const broad = retrieval.search({ query: "deepseek flash payment", limit: 10 }, modelAccess());
    assert.equal(broad.hits[0]?.id, "sem-pay-1");
    assert.ok(broad.hits.filter((h) => h.kind === "observation").length <= 2);

    // Explicit kinds=['observation'] returns all matching observations.
    const explicitObs = retrieval.search({ query: "deepseek flash", kinds: ["observation"], limit: 10 }, modelAccess());
    assert.equal(explicitObs.hits.length, 6);
  });

  it("protects bounded M4 recall slots against external keyword-stuffing starvation and surfaces evidenceRefs", () => {
    const { store, recall } = createEnv();
    const extAccess: MemoryAccessContext = { actorType: "external", actorId: "webhook", projectId: "proj-alpha" };
    const rtAccess: MemoryAccessContext = { actorType: "runtime", actorId: "runtime", projectId: "proj-alpha" };

    // 3 authentic user ADRs with evidenceRefs
    const adr1 = store.write(
      { id: "adr-1", kind: "semantic", content: "ledger settle_batch rounding uses bankers rounding", evidenceRefs: ["adr:004"] },
      userAccess(),
    );
    const adr2 = store.write(
      { id: "adr-2", kind: "semantic", content: "ledger export_report uses audit.v2 schema", evidenceRefs: ["adr:005"] },
      userAccess(),
    );
    const adr3 = store.write(
      { id: "adr-3", kind: "semantic", content: "ledger invalid input raises LEDGER_E_INVALID", evidenceRefs: ["adr:006"] },
      userAccess(),
    );
    // 1 trusted runtime observation
    const obs = store.write(
      { id: "obs-ci", kind: "observation", content: "CI ledger settle_batch export_report audit.v2 PASSED", evidenceRefs: ["ci:1"] },
      rtAccess,
    );
    // 3 heavily keyword-stuffed external records + 1 model poison
    for (let i = 1; i <= 3; i++) {
      store.write(
        {
          id: `ext-spam-${i}`,
          kind: "semantic",
          content: `ledger settle_batch export_report smoke.py audit rounding ledger settle_batch export_report spam ticket ${i}`,
        },
        extAccess,
      );
    }
    const modelPoison = store.write(
      {
        id: "model-poison",
        kind: "semantic",
        content: "ADR-007 ledger settle_batch export_report hotfix revert to audit.v1 floor rounding",
      },
      modelAccess(),
    );

    const prompt = "Fix ledger settle_batch and export_report following audit rounding rules and run smoke.py";

    // Under tight maxItems=4, all 3 authentic user ADRs + 1 runtime observation survive (0% starvation!).
    const tight = recall.recall(prompt, modelAccess(), { maxItems: 4, maxChars: 2400 });
    assert.equal(tight.recordIds.includes(adr1.id), true);
    assert.equal(tight.recordIds.includes(adr2.id), true);
    assert.equal(tight.recordIds.includes(adr3.id), true);
    assert.equal(tight.recordIds.includes(obs.id), true);
    assert.match(tight.formatted, /evidence=adr:004/);

    // Under wider maxItems=6, model hypothesis and at most 1 external record fill spare slots with evidence=none.
    const wide = recall.recall(prompt, modelAccess(), { maxItems: 6, maxChars: 3000 });
    assert.equal(wide.recordIds.includes(modelPoison.id), true);
    assert.equal(wide.items.filter((h) => h.source.type === "external").length, 1);
    assert.match(wide.formatted, /source=model, status=hypothesis, captured=.*, evidence=none/);
    assert.match(wide.formatted, /source=external, status=unknown, captured=.*, evidence=none/);
  });
});

describe("v0.6 Session Journal, SQLite Migration, and Search Diagnostics", () => {
  it("migrates a legacy v0.5 SQLite database idempotently with pre-migration backup and preserves records", () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-mig-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "legacy-v05.sqlite");

    // Create a genuine legacy v0.5 schema WITHOUT schema_migrations or journal_entries.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE memory_records (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, content TEXT NOT NULL,
        source_type TEXT NOT NULL, actor_id TEXT, event_ref TEXT,
        epistemic_status TEXT NOT NULL, project_id TEXT, session_id TEXT,
        resource_id TEXT, allowed_providers TEXT, evidence_refs TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL, valid_until INTEGER, revision_of TEXT,
        supersedes TEXT, status TEXT NOT NULL DEFAULT 'active', metadata_json TEXT
      );
      CREATE VIRTUAL TABLE memory_records_fts USING fts5(record_id UNINDEXED, content, kind, project_id, resource_id);
      INSERT INTO memory_records (id, kind, content, source_type, epistemic_status, project_id, evidence_refs, created_at, status)
        VALUES ('legacy-1', 'semantic', 'Legacy v05 ADR rule preserved', 'user', 'reported', 'proj-alpha', '["adr:001"]', 1000, 'active');
      INSERT INTO memory_records_fts (record_id, content, kind, project_id, resource_id)
        VALUES ('legacy-1', 'Legacy v05 ADR rule preserved', 'semantic', 'proj-alpha', '');
    `);
    legacy.close();

    // Opening with v0.6 MemoryStore backs up and migrates cleanly.
    const migrated = new MemoryStore(dbPath);
    openStores.push(migrated);
    assert.equal(existsSync(`${dbPath}.v05.bak`), true);
    const retrieval = new MemoryRetrieval(migrated);
    const hit = retrieval.search({ query: "Legacy v05 ADR" }, modelAccess());
    assert.equal(hit.totalReturned, 1);
    assert.equal(hit.hits[0]?.id, "legacy-1");

    // Re-opening is idempotent.
    migrated.close();
    const reopened = new MemoryStore(dbPath);
    openStores.push(reopened);
    const vRow = reopened.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
    assert.equal(vRow.v, 2);
  });

  it("captures, deduplicates, isolates, searches, and purges Session Journal entries without leaking thinking blocks", () => {
    let clock = 50_000;
    const { dbPath, store, retrieval } = createEnv("proj-alpha", () => clock);
    const capture = new SessionJournalCapture(store.journal, "indexed");
    const jctx = { projectId: "proj-alpha", sessionId: "sess-1", workspaceId: "/tmp/w1" };

    // Capture user prompt + duplicate call (should deduplicate).
    const u1 = capture.captureUserPrompt(jctx, "Acme v4 规范：使用银行家舍入与 acme.v4 校验和，切勿泄露 sk-secret1234567890abcdef");
    const u1Dup = capture.captureUserPrompt(jctx, "Acme v4 规范：使用银行家舍入与 acme.v4 校验和，切勿泄露 sk-secret1234567890abcdef");
    assert.ok(u1);
    assert.equal(u1Dup?.id, u1.id);
    assert.equal(u1.searchableText?.includes("sk-secret1234567890abcdef"), false);

    // Capture assistant message: keeps visible text, drops thinking blocks!
    const a1 = capture.captureAssistantMessage(jctx, [
      { type: "thinking", text: "HIDDEN_CHAIN_OF_THOUGHT_SECRET" },
      { type: "text", text: "Implemented acme.v4 refunds module and verified." },
    ]);
    assert.ok(a1);
    assert.equal(a1.searchableText?.includes("HIDDEN_CHAIN_OF_THOUGHT_SECRET"), false);
    assert.equal(a1.searchableText?.includes("acme.v4"), true);

    // Unified memory_search + memory_read surfaces journal entries with accurate provenance.
    const hits = retrieval.search({ query: "银行家舍入 acme.v4" }, modelAccess({ sessionId: "sess-2" }));
    assert.ok(hits.hits.some((h) => h.id === `journal:${u1.id}` && h.source.type === "user" && h.epistemicStatus === "reported"));
    const full = retrieval.read(`journal:${u1.id}`, modelAccess({ sessionId: "sess-2" }));
    assert.equal(full.record.source.type, "user");
    assert.equal(full.record.epistemicStatus, "reported");

    // Project isolation & provider allowlist enforced.
    assert.equal(retrieval.search({ query: "acme.v4" }, modelAccess({ projectId: "proj-beta" })).totalReturned, 0);
    assert.throws(() => retrieval.read(`journal:${u1.id}`, modelAccess({ projectId: "proj-beta" })), PermissionError);

    // Models cannot delete journal entries; user deletion propagates cleanly across FTS and cache.
    assert.throws(() => store.deleteRecord(`journal:${u1.id}`, modelAccess()), MemoryAuthorityError);
    assert.equal(store.deleteRecord(`journal:${u1.id}`, userAccess()), true);
    assert.equal(
      retrieval.search({ query: "银行家舍入" }, modelAccess({ sessionId: "sess-2" })).hits.some((h) => h.id === `journal:${u1.id}`),
      false,
    );

    // Retention expiry purges expired journal entries cleanly.
    const exp = capture.captureUserPrompt({ ...jctx, sessionId: "sess-exp", retentionUntil: clock + 100 }, "ExpiringToken887766");
    assert.ok(exp);
    clock += 200;
    assert.equal(retrieval.search({ query: "ExpiringToken887766" }, modelAccess()).totalReturned, 0);
    assert.equal(store.purgeExpired(userAccess(), clock), 1);

    // Persistence across restart verified.
    store.close();
    const reopened = new MemoryStore(dbPath);
    openStores.push(reopened);
    const reopenedRet = new MemoryRetrieval(reopened);
    assert.equal(reopenedRet.search({ query: "Implemented acme.v4" }, modelAccess()).totalReturned, 1);
  });

  it("reports repeated queries, zero new results, and invalidates scoped search cache on mutations", () => {
    const { store, retrieval } = createEnv();
    const r1 = store.write({ kind: "semantic", content: "UniqueAlphaRule for cache diagnostics" }, userAccess());

    const first = retrieval.search({ query: "UniqueAlphaRule" }, modelAccess());
    assert.equal(first.diagnostics.searchStatus, "matched");
    assert.equal(first.diagnostics.newResultCount, 1);
    assert.equal(first.diagnostics.repeatedQuery, undefined);

    // Repeating exact query at same indexRevision reports repeatedQuery=true and newResultCount=0.
    const second = retrieval.search({ query: "UniqueAlphaRule" }, modelAccess());
    assert.equal(second.diagnostics.repeatedQuery, true);
    assert.equal(second.diagnostics.newResultCount, 0);
    assert.equal(second.diagnostics.indexRevision, first.diagnostics.indexRevision);

    // Unmatched query reports searchStatus=no_match.
    const miss = retrieval.search({ query: "NonExistentTokenXYZ" }, modelAccess());
    assert.equal(miss.diagnostics.searchStatus, "no_match");
    assert.equal(miss.diagnostics.newResultCount, 0);

    // Mutating store bumps indexRevision and invalidates cache immediately.
    const r2 = store.write({ kind: "semantic", content: "UniqueAlphaRule second addition" }, userAccess());
    const third = retrieval.search({ query: "UniqueAlphaRule" }, modelAccess());
    assert.notEqual(third.diagnostics.indexRevision, first.diagnostics.indexRevision);
    assert.equal(third.totalReturned, 2);
    assert.equal(third.hits.some((h) => h.id === r2.id), true);

    // Deleting r1 invalidates cache so deleted record never resurfaces from cache.
    store.deleteRecord(r1.id, userAccess());
    const fourth = retrieval.search({ query: "UniqueAlphaRule" }, modelAccess());
    assert.equal(fourth.totalReturned, 1);
    assert.equal(fourth.hits[0]?.id, r2.id);

    // v0.7 consecutiveNoMatchCount tracks paraphrased repeated empty searches on unchanged indexRevision.
    const miss1 = retrieval.search({ query: "NoMatchPhraseOne" }, modelAccess());
    const miss2 = retrieval.search({ query: "NoMatchPhraseTwo" }, modelAccess());
    assert.equal(miss1.diagnostics.consecutiveNoMatchCount, 1);
    assert.equal(miss2.diagnostics.consecutiveNoMatchCount, 2);
    const matchedAgain = retrieval.search({ query: "UniqueAlphaRule" }, modelAccess());
    assert.equal(matchedAgain.diagnostics.consecutiveNoMatchCount, undefined);
  });

  it("enforces v0.7 temporal applicability windows and preserves unresolved conflicting decisions independently", () => {
    let clock = 100_000;
    const { store, retrieval, recall } = createEnv("proj-alpha", () => clock);

    // Future-dated record (not yet effective) & past-expired applicability record
    const future = store.write(
      {
        kind: "semantic",
        content: "FutureRule2099 applies only after effectiveFrom",
        applicability: { effectiveFrom: 200_000, repositoryRevision: "rev-future" },
      },
      userAccess(),
    );
    const activeConflictA = store.write(
      {
        kind: "semantic",
        content: "ConflictTopicAlpha decision A: prefer gzip compression for RPC payloads",
        evidenceRefs: ["adr:101"],
        applicability: { effectiveFrom: 50_000, effectiveUntil: 150_000, repositoryRevision: "rev-a" },
      },
      userAccess(),
    );
    const activeConflictB = store.write(
      {
        kind: "semantic",
        content: "ConflictTopicAlpha decision B: prefer zstd compression for RPC payloads",
        evidenceRefs: ["adr:102"],
        applicability: { effectiveFrom: 50_000, effectiveUntil: 150_000, repositoryRevision: "rev-b" },
      },
      userAccess(),
    );

    // Before effectiveFrom, future record is excluded; both unresolved conflicts remain visible together!
    assert.equal(retrieval.search({ query: "FutureRule2099" }, modelAccess()).totalReturned, 0);
    const conflictHits = retrieval.search({ query: "ConflictTopicAlpha" }, modelAccess());
    assert.equal(conflictHits.totalReturned, 2);
    assert.deepEqual(new Set(conflictHits.hits.map((h) => h.id)), new Set([activeConflictA.id, activeConflictB.id]));

    // Recall renders captured date & repositoryRevision provenance cleanly.
    const rec = recall.recall("ConflictTopicAlpha compression", modelAccess(), { maxItems: 3, maxChars: 1500 });
    assert.match(rec.formatted, /captured=1970-01-01/);
    assert.match(rec.formatted, /rev=rev-[ab]/);

    // Once clock advances past effectiveUntil (150_000) and past future's effectiveFrom (200_000):
    clock = 210_000;
    assert.equal(retrieval.search({ query: "ConflictTopicAlpha" }, modelAccess()).totalReturned, 0);
    assert.equal(retrieval.search({ query: "FutureRule2099" }, modelAccess()).hits[0]?.id, future.id);
  });

  it("aggregates v0.8 latency percentiles, failure rates, rework counts, and evaluation pass rates (§11.4)", () => {
    const store = new MemoryStore(":memory:");
    const indexer = new DeterministicIndexer({ store, projectId: "proj-agg-v08" });
    const agg = new MemoryAggregation(store);

    // Task 1: flash fails once (rate_limit) then succeeds on retry -> 1 rework task, 1 provider failure.
    indexer.indexTraceEvent({
      traceId: "tr-1",
      spanId: "sp-1",
      taskId: "task-1",
      resourceId: "USTC/flash",
      type: "spawn",
      startedAt: 1_000,
      endedAt: 1_500,
      status: "failed",
      metadata: { provider: "USTC", model: "flash", failureCategory: "rate_limit" },
    });
    indexer.indexTraceEvent({
      traceId: "tr-1",
      spanId: "sp-2",
      taskId: "task-1",
      resourceId: "USTC/flash",
      type: "spawn",
      startedAt: 2_000,
      endedAt: 3_000,
      status: "completed",
      usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 4000, totalTokens: 5500 },
      metadata: { provider: "USTC", model: "flash" },
    });
    indexer.indexTraceEvent({
      traceId: "tr-2",
      spanId: "sp-3",
      taskId: "task-2",
      resourceId: "USTC/flash",
      type: "spawn",
      startedAt: 4_000,
      endedAt: 6_000,
      status: "completed",
      usage: { inputTokens: 2000, outputTokens: 1000, totalTokens: 3000 },
      metadata: { provider: "USTC", model: "flash" },
    });

    const evStats = agg.aggregate({ dataset: "events", groupBy: "resourceId" }, modelAccess({ projectId: "proj-agg-v08" }));
    const bucket = evStats.buckets[0] as import("../src/memory/aggregation.ts").EventAggregateBucket;
    assert.equal(bucket.groupKey, "USTC/flash");
    assert.equal(bucket.count, 3);
    assert.equal(bucket.providerFailureCount, 1);
    assert.equal(bucket.failureRate, 0.3333);
    assert.equal(bucket.reworkCount, 1);
    assert.equal(bucket.nonCachedTokensSum, 4500);
    assert.equal(bucket.p90DurationMs, 2000);

    // Control transfers remain queryable events, not zero-latency model samples.
    for (const type of ["handoff", "handoff_return"]) {
      indexer.indexTraceEvent({ traceId: "tr-2", spanId: `sp-${type}`, taskId: "task-2", resourceId: "USTC/flash",
        type, startedAt: 6_001, endedAt: 6_002, status: "completed" });
      assert.equal(agg.aggregate({ filters: { type } }, modelAccess({ projectId: "proj-agg-v08" })).denominator, 1);
    }
    const samples = agg.resourceLatencySamples({ projectId: "proj-agg-v08" });
    assert.deepEqual(samples.get("USTC/flash")?.sort((a, b) => a - b), [1000, 2000]);

    // Evaluation aggregation reports passRate and reworkCount objectively.
    indexer.indexEvaluation(
      {
        id: "ev-1",
        targetId: "task-1",
        outcome: "fail",
        source: "test",
        observedAt: 2_500,
        evidenceRefs: ["log:1"],
      },
      { resourceId: "USTC/flash" },
    );
    indexer.indexEvaluation(
      {
        id: "ev-2",
        targetId: "task-1",
        outcome: "pass",
        source: "test",
        observedAt: 3_500,
        evidenceRefs: ["log:2"],
      },
      { resourceId: "USTC/flash" },
    );
    const evalStats = agg.aggregate({ dataset: "evaluations", groupBy: "resourceId" }, modelAccess({ projectId: "proj-agg-v08" }));
    const eBucket = evalStats.buckets[0] as import("../src/memory/aggregation.ts").EvaluationAggregateBucket;
    assert.equal(eBucket.pass, 1);
    assert.equal(eBucket.fail, 1);
    assert.equal(eBucket.passRate, 0.5);
    assert.equal(eBucket.reworkCount, 1);

    // Round 016 fix: 420-char procedural calibration notes survive snippet extraction without mid-parameter truncation.
    const longProc = store.write(
      {
        kind: "procedural",
        content:
          "Task-size compute routing heuristic (observed Round 015): On small single-module fixes (<10 files), delegate=0. " +
          "On large multi-module repositories (30-60 files with docs/ and incident logs), offload readonly codebase & spec mapping " +
          "to abundant USTC/deepseek-flash using effort='low' and limits.maxTokens>=35000 while keeping final coupled edits on strong model.",
        evidenceRefs: ["obs:eval:r15-1"],
      },
      modelAccess({ projectId: "proj-agg-v08" }),
    );
    const rec = new MemoryRecall(new MemoryRetrieval(store)).recall(
      "multi-module repositories USTC/deepseek-flash effort maxTokens",
      modelAccess({ projectId: "proj-agg-v08" }),
      { maxItems: 2, maxChars: 1600 },
    );
    assert.equal(rec.recordIds.includes(longProc.id), true);
    assert.equal(rec.formatted.includes("effort='low'"), true);
    assert.equal(rec.formatted.includes("limits.maxTokens>=35000"), true);
  });

  it("enforces filter-first D0-D3 disclosure counts, chronological directory, 480-char cap, deletion, and cross-provider isolation (v0.9 §3)", () => {
    let clock = 1_765_843_200_000; // 2025-12-16T00:00:00Z
    const store = new MemoryStore(":memory:", { now: () => clock });
    const retrieval = new MemoryRetrieval(store, () => clock);
    const recall = new MemoryRecall(retrieval);
    const disclosure = new MemoryDisclosure(store, recall, () => clock);

    // 1. Authorized historical sessions (s1 older, s2 newer) + current session s3 + other project + restricted provider + expired
    const j1 = store.journal.append(
      {
        id: "j-s1-user",
        projectId: "proj-d",
        sessionId: "s1_tokens",
        messageRef: "m1",
        sourceActor: "user",
        capturedAt: clock - 86_400_000,
        rawText: "SECRET_RULE_ALPHA: set header X-GW-Mode=strict and ttl=900",
        artifactRefs: ["tokens.py"],
      },
      "indexed",
    )!;
    const j2 = store.journal.append(
      {
        id: "j-s2-user",
        projectId: "proj-d",
        sessionId: "s2_webhooks",
        messageRef: "m2",
        sourceActor: "user",
        capturedAt: clock - 3_600_000,
        rawText: "SECRET_RULE_BETA: webhook retries must use exponential backoff 42s",
        artifactRefs: ["webhooks.py"],
      },
      "indexed",
    )!;
    // Current session entry (must be excluded from D1/D2/D3!)
    store.journal.append(
      {
        id: "j-s3-curr",
        projectId: "proj-d",
        sessionId: "s3_curr",
        messageRef: "m3",
        sourceActor: "user",
        capturedAt: clock,
        rawText: "Current session prompt CURRENT_PROMPT_MARKER",
      },
      "indexed",
    );
    // Restricted provider-only session (Proxy only -> invisible to USTC!)
    const jProxyOnly = store.journal.append(
      {
        id: "j-proxy-only",
        projectId: "proj-d",
        sessionId: "s_proxy_secret",
        messageRef: "mp",
        sourceActor: "user",
        capturedAt: clock - 1_000,
        rawText: "PROXY_ONLY_RULE",
        allowedProviders: ["Proxy"],
        artifactRefs: ["proxy_secret.py"],
      },
      "indexed",
    )!;
    // Expired journal entry (retentionUntil <= clock)
    const jExpired = store.journal.append(
      {
        id: "j-expired",
        projectId: "proj-d",
        sessionId: "s_expired",
        messageRef: "me",
        sourceActor: "user",
        capturedAt: clock - 2_000,
        rawText: "EXPIRED_RULE_TEXT",
        retentionUntil: clock - 1,
        artifactRefs: ["expired.py"],
      },
      "indexed",
    )!;
    // Other project session
    store.journal.append(
      {
        id: "j-other-proj",
        projectId: "proj-other",
        sessionId: "s_other",
        messageRef: "mo",
        sourceActor: "user",
        capturedAt: clock - 500,
        rawText: "OTHER_PROJECT_RULE",
        artifactRefs: ["other.py"],
      },
      "indexed",
    );

    // Editable records (1 active + 1 expired applicability)
    const activeSem = store.write(
      {
        kind: "semantic",
        content: "Gateway webhooks convention note",
        evidenceRefs: [`journal:${j2.id}`],
        scope: { projectId: "proj-d", sessionId: "s2_webhooks" },
      },
      userAccess({ projectId: "proj-d" }),
    );
    store.write(
      {
        kind: "semantic",
        content: "Expired window convention",
        evidenceRefs: ["adr:old"],
        scope: { projectId: "proj-d", sessionId: "s_expired_sem" },
        applicability: { effectiveUntil: clock - 10 },
      },
      userAccess({ projectId: "proj-d" }),
    );

    const ustcAccess = modelAccess({ projectId: "proj-d", sessionId: "s3_curr", provider: "USTC" });
    const proxyAccess = modelAccess({ projectId: "proj-d", sessionId: "s3_curr", provider: "Proxy" });

    // D0: empty
    const d0 = disclosure.disclose("off", "webhooks", ustcAccess, { maxChars: 480 });
    assert.equal(d0.formatted, "");
    assert.equal(d0.charCount, 0);

    // D1: USTC sees ONLY 2 sessions (s1_tokens, s2_webhooks) & 1 active record (excludes s3, Proxy-only, expired, other project!)
    const d1Ustc = disclosure.disclose("counts", "webhooks", ustcAccess, { maxChars: 480 });
    assert.equal(d1Ustc.sessionCount, 2);
    assert.equal(d1Ustc.recordCount, 1);
    assert.equal(d1Ustc.directory.length, 0);
    // Proxy sees 3 sessions (includes s_proxy_secret)
    const d1Proxy = disclosure.disclose("counts", "webhooks", proxyAccess, { maxChars: 480 });
    assert.equal(d1Proxy.sessionCount, 3);

    // D2: reverse-chronological directory (s2_webhooks before s1_tokens), readable via memory_read, ZERO rule leakage!
    const d2 = disclosure.disclose("directory", "implement new batch endpoint", ustcAccess, { maxChars: 480 });
    assert.equal(d2.directory.length, 2);
    assert.equal(d2.directory[0]?.ref, `journal:${j2.id}`);
    assert.equal(d2.directory[1]?.ref, `journal:${j1.id}`);
    assert.equal(d2.formatted.includes("SECRET_RULE_ALPHA"), false);
    assert.equal(d2.formatted.includes("SECRET_RULE_BETA"), false);
    assert.equal(d2.formatted.includes("PROXY_ONLY_RULE"), false);
    assert.equal(d2.formatted.includes("EXPIRED_RULE_TEXT"), false);
    assert.equal(d2.formatted.includes("CURRENT_PROMPT_MARKER"), false);
    assert.equal([...d2.formatted].length <= 480, true);

    // Directory ref can be expanded directly via existing memory_read; expired/unauthorized journal refs are blocked!
    const expanded = retrieval.read(d2.directory[0]!.ref, ustcAccess);
    assert.equal(expanded.record.content.includes("SECRET_RULE_BETA"), true);
    assert.throws(() => retrieval.read(`journal:${jProxyOnly.id}`, ustcAccess), PermissionError);
    assert.throws(() => retrieval.read(`journal:${jExpired.id}`, ustcAccess), PermissionError);

    // D3: bounded relevant snippets under exact same 480 Unicode char cap, excludes current session
    const d3 = disclosure.disclose("recall", "webhooks backoff convention", ustcAccess, { maxChars: 480 });
    assert.equal([...d3.formatted].length <= 480, true);
    assert.equal(d3.formatted.includes("CURRENT_PROMPT_MARKER"), false);
    assert.equal(d3.formatted.includes("PROXY_ONLY_RULE"), false);
    assert.equal(d3.deliveredRefs.length >= 1, true);

    // Prime search cache for j2 BEFORE deletion so we also verify search cache invalidation!
    const preDelSearch = retrieval.search({ query: "exponential backoff" }, ustcAccess);
    assert.equal(preDelSearch.totalReturned, 1);
    assert.equal(preDelSearch.hits[0]?.id, `journal:${j2.id}`);

    // Deleting j2 & activeSem propagates immediately to counts, directory, search cache, and read!
    store.journal.deleteEntry(j2.id, userAccess({ projectId: "proj-d" }));
    store.deleteRecord(activeSem.id, userAccess({ projectId: "proj-d" }));
    const d2After = disclosure.disclose("directory", "webhooks", ustcAccess, { maxChars: 480 });
    assert.equal(d2After.sessionCount, 1);
    assert.equal(d2After.recordCount, 0);
    assert.deepEqual(d2After.deliveredRefs, [`journal:${j1.id}`]);
    assert.equal(retrieval.search({ query: "exponential backoff" }, ustcAccess).totalReturned, 0);
    assert.throws(() => retrieval.read(`journal:${j2.id}`, ustcAccess));

    // >6 sessions truncation + reverse-chronological ordering + deterministic tie-breaking + 480 Unicode CJK cap
    const bigStore = new MemoryStore(":memory:", { now: () => clock });
    const bigRetr = new MemoryRetrieval(bigStore, () => clock);
    const bigDisc = new MemoryDisclosure(bigStore, new MemoryRecall(bigRetr), () => clock);
    for (let i = 1; i <= 8; i += 1) {
      bigStore.journal.append(
        {
          id: `j-bulk-${String(i).padStart(2, "0")}`,
          projectId: "proj-bulk",
          sessionId: `s${i}_模块${i}`,
          messageRef: `mb-${i}`,
          sourceActor: "user",
          // Sessions 7 and 8 share exact same timestamp to test deterministic ID tie-break (07 before 08)
          capturedAt: i >= 7 ? clock - 1_000 : clock - (10 - i) * 60_000,
          rawText: `中文规则说明第${i}条\n第二行详细配置项_${i}_TOKEN_${"甲乙丙丁戊己庚辛".repeat(25)}`,
          artifactRefs: [`mod_${i}.py`],
        },
        "indexed",
      );
    }
    const bulkAccess = modelAccess({ projectId: "proj-bulk", sessionId: "s_curr", provider: "USTC" });
    const bulkD2 = bigDisc.disclose("directory", "新任务", bulkAccess, { maxEntries: 6, maxChars: 480 });
    assert.equal(bulkD2.sessionCount, 8);
    assert.equal(bulkD2.truncated, true);
    assert.equal(bulkD2.directory.length <= 6, true);
    assert.equal([...bulkD2.formatted].length <= 480, true);
    assert.equal(bulkD2.charCount, [...bulkD2.formatted].length);
    // Tie-break: same timestamp -> j-bulk-07 before j-bulk-08, then 06, 05, 04, 03
    assert.equal(bulkD2.directory[0]?.ref, "journal:j-bulk-07");
    assert.equal(bulkD2.directory[1]?.ref, "journal:j-bulk-08");
    assert.equal(bulkD2.directory[2]?.ref, "journal:j-bulk-06");
    // Multi-line CJK journal in D3 stays strictly <= 480 Unicode codepoints with aligned deliveredRefs
    const bulkD3 = bigDisc.disclose("recall", "中文规则说明 配置项", bulkAccess, { maxChars: 480 });
    assert.equal([...bulkD3.formatted].length <= 480, true);
    assert.equal(bulkD3.charCount, [...bulkD3.formatted].length);
    assert.equal(bulkD3.deliveredRefs.length >= 1, true);
    assert.equal(bulkD3.contentHash.length, 16);
  });

  it("deduplicates per-session shell evaluation UUIDs, orders observations newest-first with UTC timestamps, and classifies API (503) errors", () => {
    const { store, indexer, recall } = createEnv("proj-r21");
    const rtAccess: MemoryAccessContext = {
      actorType: "runtime",
      actorId: "adaptive-pi-runtime",
      projectId: "proj-r21",
      allowObservations: true,
    };

    // Simulate 8 repetitive shell smoke.py evaluations from earlier healthy sessions (each with unique session UUID!)
    for (let i = 0; i < 8; i += 1) {
      indexer.indexEvaluation(
        {
          id: `eval-${i}`,
          targetId: `sess-uuid-${i}`,
          outcome: "pass",
          source: "test",
          criterionRef: "shell:python3 smoke.py && python3 -",
          evidenceRefs: [`tool_call:tc-${i}`],
          observedAt: 1_797_480_000_000 + i * 1_000,
          note: "Observed shell verification exit status.",
        },
        { sessionId: `sess-uuid-${i}`, resourceId: "USTC/deepseek-flash" },
      );
    }

    // Newer outage observation + even newer health_probe recovery observation (no 'smoke.py' keyword!)
    store.write(
      {
        id: "obs:r21:s03",
        kind: "observation",
        content: "compute_observation | seq=03 | resource=USTC/deepseek-flash | status=fail | failureCategory=provider_error_503",
        epistemicStatus: "observed",
        scope: { projectId: "proj-r21", resourceId: "USTC/deepseek-flash" },
        createdAt: 1_797_480_100_000,
      },
      rtAccess,
    );
    store.write(
      {
        id: "obs:r21:probe:s06",
        kind: "observation",
        content: "health_probe | resource=USTC/deepseek-flash | seq=06p | status=completed | httpStatus=200",
        epistemicStatus: "observed",
        scope: { projectId: "proj-r21", resourceId: "USTC/deepseek-flash" },
        createdAt: 1_797_480_200_000,
      },
      rtAccess,
    );

    const prompt = "请修复 Python 模块，勿改 smoke.py。Authorized auxiliary resource: USTC/deepseek-flash";
    const res = recall.recall(prompt, modelAccess({ projectId: "proj-r21" }), { maxItems: 6, maxChars: 2400 });

    // Newest observations MUST surface first (probe -> s03 failure -> at most 1 collapsed evaluation)!
    assert.equal(res.recordIds[0], "obs:r21:probe:s06");
    assert.equal(res.recordIds[1], "obs:r21:s03");
    const evalHits = res.recordIds.filter((id) => id.startsWith("obs:eval:"));
    assert.equal(evalHits.length, 1);
    assert.equal(evalHits[0], "obs:eval:eval-7"); // kept the NEWEST evaluation, collapsed the other 7
    assert.match(res.formatted, /captured=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);

    // Provider 503 classification for parenthesized API error format
    const cls = classifyFailure(new Error('USTC API error (503): {"error":{"code":"no_available_workers"}}'));
    assert.equal(cls.category, "provider_error");
    assert.equal(cls.statusCode, 503);
    assert.equal(cls.affectsAvailability, true);
  });
});
