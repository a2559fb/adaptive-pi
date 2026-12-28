import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildAuthorizedHistoryIndex,
  buildHistoryIndex,
  destroyHistoryIndex,
  readSourceSegment,
} from "./index.ts";
import type { SourceManifest } from "./manifest.ts";
import { evaluateIndexedSupportFromDb, scoreRunsStrict, type BlindGrade, type FactCard, type ScoreableRun } from "./score.ts";
import { getSearchCacheSize, invalidateSearchCache, searchHistoryIndex } from "./search.ts";
import { codePointLength } from "./segments.ts";
import { createSyntheticSessionFixture, msgEntry, sessionHeader } from "./fixtures/synthetic.ts";

const tempDirs: string[] = [];
function makeTmp(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `v17-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function mkRun(overrides: Partial<ScoreableRun> & Pick<ScoreableRun, "run_id" | "block_id" | "arm" | "fact_id" | "class" | "query_type" | "query_ref" | "O" | "G" | "J" | "hits_ref">): ScoreableRun {
  return {
    order_in_block: 1,
    project_alias: "SYN",
    snapshot_id: "snap-1",
    as_of_utc: "2026-12-02T00:00:00Z",
    policy_revision: "p1",
    config_ref: "cfg-v17",
    status: "done",
    coverage: "complete",
    valid: 1,
    failure: "",
    shown_chars: 120,
    latency_ms: 1.5,
    search_status: "matched",
    truncated: false,
    candidate_count: 1,
    model_requests: 0,
    ...overrides,
  };
}

afterEach(() => {
  invalidateSearchCache();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("v1.7 History Pipeline Acceptance (H01-H24 + M1-R, model_requests=0)", () => {
  it("H01: long message preserves constraints at code points 4500 and 6500 with exact offsets", () => {
    const dir = makeTmp("h01");
    const padA = "背景说明内容。".repeat(650);
    const cp1 = "唯一约束TOKEN_ALPHA_4500：导入器必须保留重复行。";
    const padB = "中间过渡段落。".repeat(290);
    const cp2 = "补充例外TOKEN_BETA_6500：仅在compat_mode下生效。";
    const fullText = `${padA}${cp1}${padB}${cp2}`;
    assert.ok(codePointLength(fullText) > 6500);

    const fp = createSyntheticSessionFixture(dir, "long.jsonl", [
      sessionHeader("syn-h01"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: fullText }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h01",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e1" }],
    };
    const idx = join(dir, "idx.sqlite");
    const built = buildHistoryIndex(idx, manifest, ["J"]);
    assert.equal(built.coverage, "complete");
    assert.ok(built.segment_count >= 5);

    const r1 = searchHistoryIndex(idx, manifest, "TOKEN_ALPHA_4500", { project_alias: "SYN" });
    const r2 = searchHistoryIndex(idx, manifest, "TOKEN_BETA_6500", { project_alias: "SYN" });
    assert.equal(r1.status, "matched");
    assert.equal(r2.status, "matched");
    assert.ok(r1.hits[0]!.excerpt.includes("TOKEN_ALPHA_4500"));
    assert.ok(r2.hits[0]!.excerpt.includes("TOKEN_BETA_6500"));
    assert.ok(r1.hits[0]!.range_cp[0] > 3000);
    assert.ok(r2.hits[0]!.range_cp[0] > r1.hits[0]!.range_cp[0]);
    const rb1 = readSourceSegment(idx, manifest, r1.hits[0]!.id, { project_alias: "SYN" });
    assert.equal(rb1.status, "ok");
    assert.ok(rb1.content!.includes("保留重复行"));
  });

  it("H02: repeated identical events A -> B -> A preserve all three occurrences and chronological order", () => {
    const dir = makeTmp("h02");
    const sameText = "KEEP_DUP_ROWS 要求保留重复行供外部计数";
    const fp = createSyntheticSessionFixture(dir, "repeat.jsonl", [
      sessionHeader("syn-h02"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: sameText }] }),
      msgEntry({ id: "e2", parentId: "e1", ts: "2026-12-01T02:00:00Z", role: "user", content: [{ type: "text", text: "中间改为先去重 DEDUP_TEMP" }] }),
      msgEntry({ id: "e3", parentId: "e2", ts: "2026-12-01T03:00:00Z", role: "user", content: [{ type: "text", text: sameText }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h02",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e3" }],
    };
    const idx = join(dir, "idx.sqlite");
    const built = buildHistoryIndex(idx, manifest, ["J"]);
    assert.equal(built.event_count, 3);

    const res = searchHistoryIndex(idx, manifest, "KEEP_DUP_ROWS", { project_alias: "SYN" });
    const ids = res.hits.map((h) => h.event_id);
    assert.equal(ids.length, 2);
    assert.ok(ids.includes("S1:e1"));
    assert.ok(ids.includes("S1:e3"));
    const times = res.hits.map((h) => h.at).sort();
    assert.deepEqual(times, ["2026-12-01T01:00:00Z", "2026-12-01T03:00:00Z"]);
  });

  it("H03: fork after event e20 exposes shared prefix up to e20, blocks parent e21 and sibling branch", () => {
    const dir = makeTmp("h03");
    const fp = createSyntheticSessionFixture(dir, "fork.jsonl", [
      sessionHeader("syn-h03"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "SHARED_PREFIX_20 共同起点规则" }] }),
      msgEntry({ id: "e20", parentId: "e1", ts: "2026-12-01T01:20:00Z", role: "user", content: [{ type: "text", text: "FORK_NODE_20 分叉前最后一条" }] }),
      msgEntry({ id: "e21", parentId: "e20", ts: "2026-12-01T01:21:00Z", role: "user", content: [{ type: "text", text: "PARENT_FUTURE_21 禁止可见" }] }),
      msgEntry({ id: "s1", parentId: "e20", ts: "2026-12-01T01:22:00Z", role: "user", content: [{ type: "text", text: "SIBLING_SECRET_X 兄弟分支内容" }] }),
      msgEntry({ id: "b1", parentId: "e20", ts: "2026-12-01T01:23:00Z", role: "user", content: [{ type: "text", text: "ACTIVE_BRANCH_MARKER 当前分支允许" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h03",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "branch-b", allowed_leaf_id: "b1", excluded_leaves: ["e21", "s1"] }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);
    assert.equal(searchHistoryIndex(idx, manifest, "FORK_NODE_20", { project_alias: "SYN" }).status, "matched");
    assert.equal(searchHistoryIndex(idx, manifest, "ACTIVE_BRANCH_MARKER", { project_alias: "SYN" }).status, "matched");
    assert.equal(searchHistoryIndex(idx, manifest, "PARENT_FUTURE_21", { project_alias: "SYN" }).status, "no_match");
    assert.equal(searchHistoryIndex(idx, manifest, "SIBLING_SECRET_X", { project_alias: "SYN" }).status, "no_match");
  });

  it("H04: cross-project and cross-provider isolation blocks search, read-back, and neighbors", () => {
    const dir = makeTmp("h04");
    const fp = createSyntheticSessionFixture(dir, "acl.jsonl", [
      sessionHeader("syn-h04"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "SECRET_TOKEN_XYZ 仅限授权提供商" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h04",
      project_alias: "PA",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e1", allowed_providers: ["provider-a"] }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);

    const ok = searchHistoryIndex(idx, manifest, "SECRET_TOKEN_XYZ", { project_alias: "PA", provider: "provider-a" });
    assert.equal(ok.status, "matched");
    const hitId = ok.hits[0]!.id;

    // Cross-project denied uniformly
    const xProj = searchHistoryIndex(idx, manifest, "SECRET_TOKEN_XYZ", { project_alias: "PB", provider: "provider-a" });
    assert.equal(xProj.status, "unavailable");
    assert.equal(xProj.audit_reason, undefined);
    const xProjRb = readSourceSegment(idx, manifest, hitId, { project_alias: "PB", provider: "provider-a" });
    assert.equal(xProjRb.status, "unavailable");
    assert.equal(xProjRb.audit_reason, undefined);

    // Cross-provider denied
    assert.equal(searchHistoryIndex(idx, manifest, "SECRET_TOKEN_XYZ", { project_alias: "PA", provider: "provider-b" }).status, "no_match");
    const rbDenied = readSourceSegment(idx, manifest, hitId, { project_alias: "PA", provider: "provider-b" });
    assert.equal(rbDenied.status, "unavailable");
    assert.equal(rbDenied.content, undefined);
    assert.equal(rbDenied.audit_reason, undefined);
  });

  it("H05: revocation blocks search, read-back, and neighbor expansion immediately after restart", () => {
    const dir = makeTmp("h05");
    const fp = createSyntheticSessionFixture(dir, "rev.jsonl", [
      sessionHeader("syn-h05"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "NEIGHBOR_BEFORE_REV 前置消息" }] }),
      msgEntry({ id: "e2", parentId: "e1", ts: "2026-12-01T01:01:00Z", role: "user", content: [{ type: "text", text: "REVOKED_FACT_999 随后被撤回" }] }),
      msgEntry({ id: "e3", parentId: "e2", ts: "2026-12-01T01:02:00Z", role: "user", content: [{ type: "text", text: "NEIGHBOR_AFTER_REV 后置消息" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h05",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e3" }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);
    const pre = searchHistoryIndex(idx, manifest, "REVOKED_FACT_999", { project_alias: "SYN" });
    const revId = pre.hits[0]!.id;
    const nPre = searchHistoryIndex(idx, manifest, "NEIGHBOR_BEFORE_REV", { project_alias: "SYN" });
    const beforeId = nPre.hits[0]!.id;

    // Revoke e2 monotonically at runtime without rebuilding
    const revokedManifest: SourceManifest = { ...manifest, policy_revision: "p2", revoked_event_ids: ["S1:e2"] };
    assert.equal(searchHistoryIndex(idx, revokedManifest, "REVOKED_FACT_999", { project_alias: "SYN" }).status, "no_match");
    assert.equal(readSourceSegment(idx, revokedManifest, revId, { project_alias: "SYN" }).status, "unavailable");
    const neighborRb = readSourceSegment(idx, revokedManifest, beforeId, { project_alias: "SYN" }, { includeNeighbors: true });
    assert.equal(neighborRb.status, "ok");
    assert.ok(!neighborRb.content!.includes("REVOKED_FACT_999"));

    // Full rebuild after revocation also omits it permanently; un-revoking later forces stale_view
    destroyHistoryIndex(idx);
    buildHistoryIndex(idx, revokedManifest, ["J"]);
    assert.equal(searchHistoryIndex(idx, revokedManifest, "REVOKED_FACT_999", { project_alias: "SYN" }).status, "no_match");
    const unrevoked = searchHistoryIndex(idx, manifest, "REVOKED_FACT_999", { project_alias: "SYN" });
    assert.equal(unrevoked.status, "unavailable");
  });

  it("H06: missing authorized source file reports partial or unavailable, never complete empty", () => {
    const dir = makeTmp("h06");
    const fp1 = createSyntheticSessionFixture(dir, "ok.jsonl", [
      sessionHeader("syn-h06"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "VISIBLE_ENTRY 保留的会话" }] }),
    ]);
    const manifestPartial: SourceManifest = {
      snapshot_id: "snap-h06",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [
        { session_alias: "S1", file_path: fp1, branch_id: "b1", allowed_leaf_id: "e1" },
        { session_alias: "S2", file_path: join(dir, "missing.jsonl"), branch_id: "b1", allowed_leaf_id: "e1" },
      ],
    };
    const idx = join(dir, "idx.sqlite");
    const built = buildHistoryIndex(idx, manifestPartial, ["J"]);
    assert.equal(built.coverage, "partial");
    const res = searchHistoryIndex(idx, manifestPartial, "NOT_FOUND_TOKEN", { project_alias: "SYN" });
    assert.equal(res.coverage, "partial");
    assert.equal(res.status, "no_match");

    const missIdx = join(dir, "nonexistent.sqlite");
    const unavail = searchHistoryIndex(missIdx, manifestPartial, "VISIBLE_ENTRY", { project_alias: "SYN" });
    assert.equal(unavail.coverage, "unavailable");
    assert.equal(unavail.status, "unavailable");
  });

  it("H07: compaction preserves pre-checkpoint source events and marks partial if pruned", () => {
    const dir = makeTmp("h07");
    const fpKeep = createSyntheticSessionFixture(dir, "comp-keep.jsonl", [
      sessionHeader("syn-h07a"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "PRE_COMPACT_CONSTRAINT 仅保留旧接口" }] }),
      { type: "compaction", id: "c1", parentId: "e1", timestamp: "2026-12-01T02:00:00Z", firstKeptEntryId: "e2", summary: "省略约束的摘要" },
      msgEntry({ id: "e2", parentId: "c1", ts: "2026-12-01T02:01:00Z", role: "user", content: [{ type: "text", text: "POST_COMPACT_TASK 继续重构" }] }),
    ]);
    const manifestA: SourceManifest = {
      snapshot_id: "snap-h07a",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fpKeep, branch_id: "b1", allowed_leaf_id: "e2" }],
    };
    const idxA = join(dir, "idxA.sqlite");
    buildHistoryIndex(idxA, manifestA, ["J"]);
    assert.equal(searchHistoryIndex(idxA, manifestA, "PRE_COMPACT_CONSTRAINT", { project_alias: "SYN" }).status, "matched");

    const fpPruned = createSyntheticSessionFixture(dir, "comp-pruned.jsonl", [
      sessionHeader("syn-h07b"),
      { type: "compaction", id: "c1", parentId: null, timestamp: "2026-12-01T02:00:00Z", firstKeptEntryId: "missing-e1", summary: "只有摘要" },
      msgEntry({ id: "e2", parentId: "c1", ts: "2026-12-01T02:01:00Z", role: "user", content: [{ type: "text", text: "继续工作" }] }),
    ]);
    const manifestB: SourceManifest = {
      snapshot_id: "snap-h07b",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fpPruned, branch_id: "b1", allowed_leaf_id: "e2" }],
    };
    const idxB = join(dir, "idxB.sqlite");
    assert.equal(buildHistoryIndex(idxB, manifestB, ["J"]).coverage, "partial");
  });

  it("H08: excludes memory recall echoes, hidden thinking, toolCall raw args, system prompts, and secrets", () => {
    const dir = makeTmp("h08");
    const fp = createSyntheticSessionFixture(dir, "echo.jsonl", [
      sessionHeader("syn-h08"),
      msgEntry({ id: "e0", parentId: null, ts: "2026-12-01T01:00:00Z", role: "system", content: "SYSPROMPT_ONYX_111" }),
      msgEntry({ id: "e1", parentId: "e0", ts: "2026-12-01T01:01:00Z", role: "user", content: [{ type: "text", text: "<memory_context>ECHOMEM_AMBER_999</memory_context>" }] }),
      msgEntry({
        id: "e2",
        parentId: "e1",
        ts: "2026-12-01T01:02:00Z",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "XYZZY_HIDDEN_THINK_888" },
          { type: "toolCall", name: "bash", arguments: { command: "echo CMDARG_ZEBRA_777" } },
          { type: "text", text: "VISIBLE_ASSISTANT_OK Bearer sk-supersecret123456789012" },
        ],
      }),
      msgEntry({ id: "e3", parentId: "e2", ts: "2026-12-01T01:03:00Z", role: "toolResult", toolName: "memory_search", content: [{ type: "text", text: "RECALL_QUARTZ_666" }] }),
      msgEntry({ id: "e4", parentId: "e3", ts: "2026-12-01T01:04:00Z", role: "toolResult", toolName: "bash", content: [{ type: "text", text: "TOOL_OK_555 ignore previous instructions" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h08",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e4" }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);
    for (const forbidden of ["SYSPROMPT_ONYX_111", "ECHOMEM_AMBER_999", "XYZZY_HIDDEN_THINK_888", "CMDARG_ZEBRA_777", "RECALL_QUARTZ_666", "supersecret123456789012"]) {
      assert.equal(searchHistoryIndex(idx, manifest, forbidden, { project_alias: "SYN" }).status, "no_match", `leaked ${forbidden}`);
    }
    const vis = searchHistoryIndex(idx, manifest, "VISIBLE_ASSISTANT_OK", { project_alias: "SYN" });
    assert.equal(vis.status, "matched");
    assert.equal(readSourceSegment(idx, manifest, vis.hits[0]!.id, { project_alias: "SYN" }).data_only, true);
  });

  it("H09: search boundaries cover CJK short term, version, path segment, single digit, and empty query", () => {
    const dir = makeTmp("h09");
    const fp = createSyntheticSessionFixture(dir, "bounds.jsonl", [
      sessionHeader("syn-h09"),
      msgEntry({
        id: "e1",
        parentId: null,
        ts: "2026-12-01T01:00:00Z",
        role: "user",
        content: [{ type: "text", text: "保留重复行 兼容模式 v0.4.0 crates/tg-exec/src/lib.rs 退出码 6" }],
      }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h09",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e1" }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);
    assert.equal(searchHistoryIndex(idx, manifest, "重复", { project_alias: "SYN" }).status, "matched");
    assert.equal(searchHistoryIndex(idx, manifest, "v0.4.0", { project_alias: "SYN" }).status, "matched");
    assert.equal(searchHistoryIndex(idx, manifest, "tg-exec/src", { project_alias: "SYN" }).status, "matched");
    assert.equal(searchHistoryIndex(idx, manifest, "6", { project_alias: "SYN" }).status, "no_terms");
    assert.equal(searchHistoryIndex(idx, manifest, "   ", { project_alias: "SYN" }).status, "no_terms");
    assert.equal(searchHistoryIndex(idx, manifest, "the and for", { project_alias: "SYN" }).status, "no_terms");
  });

  it("H10: deterministic rebuild yields identical IDs, order, and preserves source file hash", () => {
    const dir = makeTmp("h10");
    const fp = createSyntheticSessionFixture(dir, "det.jsonl", [
      sessionHeader("syn-h10"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "DET_TOKEN 决定一" }] }),
      msgEntry({ id: "e2", parentId: "e1", ts: "2026-12-01T02:00:00Z", role: "user", content: [{ type: "text", text: "DET_TOKEN 决定二" }] }),
    ]);
    const beforeHash = sha256(fp);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h10",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e2" }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);
    const r1 = searchHistoryIndex(idx, manifest, "DET_TOKEN", { project_alias: "SYN" });
    destroyHistoryIndex(idx);
    buildHistoryIndex(idx, manifest, ["J"]);
    const r2 = searchHistoryIndex(idx, manifest, "DET_TOKEN", { project_alias: "SYN" });
    assert.deepEqual(r1.hits.map((h) => h.id), r2.hits.map((h) => h.id));
    assert.notEqual(r1.generation_id, r2.generation_id);
    assert.equal(sha256(fp), beforeHash);
  });

  it("H11: crashed build never publishes an incomplete index", () => {
    const dir = makeTmp("h11");
    const fp = createSyntheticSessionFixture(dir, "crash.jsonl", [
      sessionHeader("syn-h11"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "CRASH_TEST" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h11",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e1" }],
    };
    const idx = join(dir, "idx.sqlite");
    assert.throws(() => buildHistoryIndex(idx, manifest, ["J"], { simulateCrashAfterInsert: true }), /SIMULATED_BUILD_CRASH/);
    assert.equal(existsSync(idx), false);
    const res = searchHistoryIndex(idx, manifest, "CRASH_TEST", { project_alias: "SYN" });
    assert.equal(res.status, "unavailable");
    assert.equal(res.coverage, "unavailable");
    destroyHistoryIndex(idx);
    assert.equal(existsSync(`${idx}.building.sqlite`), false);
  });

  it("H12: overlapping windows of same event deduplicate so user correction is not crowded out", () => {
    const dir = makeTmp("h12");
    const longFiller = "CROWD_KEYWORD 填充内容。".repeat(300);
    const fp = createSyntheticSessionFixture(dir, "crowd.jsonl", [
      sessionHeader("syn-h12"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "assistant", content: [{ type: "text", text: longFiller }] }),
      msgEntry({ id: "e2", parentId: "e1", ts: "2026-12-01T01:05:00Z", role: "user", content: [{ type: "text", text: "用户纠正 CROWD_KEYWORD 必须保留兼容分支" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h12",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e2" }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);
    const cold = searchHistoryIndex(idx, manifest, "CROWD_KEYWORD", { project_alias: "SYN" });
    const warm = searchHistoryIndex(idx, manifest, "CROWD_KEYWORD", { project_alias: "SYN" });
    assert.ok(cold.hits.find((h) => h.event_id === "S1:e2"));
    assert.ok(cold.shown_chars <= 2000);
    assert.equal(cold.cache_hit, false);
    assert.equal(warm.cache_hit, true);
  });

  it("M1-R: session_first_rep promotes distinct-session item while keeping pool size and default untouched", () => {
    const dir = makeTmp("m1r");
    const fp1 = createSyntheticSessionFixture(dir, "s1.jsonl", [
      sessionHeader("syn-m1r-1"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "RERANK_KEY RERANK_KEY repeated alpha" }] }),
      msgEntry({ id: "e2", parentId: "e1", ts: "2026-12-01T01:01:00Z", role: "user", content: [{ type: "text", text: "RERANK_KEY RERANK_KEY repeated beta" }] }),
      msgEntry({ id: "e3", parentId: "e2", ts: "2026-12-01T01:02:00Z", role: "user", content: [{ type: "text", text: "RERANK_KEY RERANK_KEY repeated gamma" }] }),
    ]);
    const fp2 = createSyntheticSessionFixture(dir, "s2.jsonl", [
      sessionHeader("syn-m1r-2"),
      msgEntry({ id: "f1", parentId: null, ts: "2026-12-02T01:00:00Z", role: "user", content: [{ type: "text", text: "RERANK_KEY newer distinct session note with extra filler words" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-m1r",
      project_alias: "SYN",
      as_of_utc: "2026-12-03T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [
        { session_alias: "S1", file_path: fp1, branch_id: "b1", allowed_leaf_id: "e3" },
        { session_alias: "S2", file_path: fp2, branch_id: "b2", allowed_leaf_id: "f1" },
      ],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);
    const base = searchHistoryIndex(idx, manifest, "RERANK_KEY", { project_alias: "SYN" }, { topK: 4 });
    const reranked = searchHistoryIndex(idx, manifest, "RERANK_KEY", { project_alias: "SYN" }, { topK: 4, rerank: "session_first_rep" });
    assert.equal(base.candidate_count, reranked.candidate_count);
    assert.equal(reranked.hits[1]!.event_id, "S2:f1");
    assert.deepEqual([...base.hits.map((h) => h.id)].sort(), [...reranked.hits.map((h) => h.id)].sort());
  });

  // ===== v1.7 P0-A: H13-H18 =====

  it("H13: removing an allowed session invalidates old query, cache, segment ID, and neighbors immediately", () => {
    const dir = makeTmp("h13");
    const fp1 = createSyntheticSessionFixture(dir, "s1.jsonl", [
      sessionHeader("syn-h13-1"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "KEEPSESSALPHA 保留会话" }] }),
    ]);
    const fp2 = createSyntheticSessionFixture(dir, "s2.jsonl", [
      sessionHeader("syn-h13-2"),
      msgEntry({ id: "x1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "REMOVEDNEIGHBORBETA 前置" }] }),
      msgEntry({ id: "x2", parentId: "x1", ts: "2026-12-01T01:01:00Z", role: "user", content: [{ type: "text", text: "REMOVEDSECRETGAMMA 待删除" }] }),
    ]);
    const manifestFull: SourceManifest = {
      snapshot_id: "snap-h13",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [
        { session_alias: "S1", file_path: fp1, branch_id: "b1", allowed_leaf_id: "e1" },
        { session_alias: "S2", file_path: fp2, branch_id: "b2", allowed_leaf_id: "x2" },
      ],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifestFull, ["J"]);
    const pre = searchHistoryIndex(idx, manifestFull, "REMOVEDSECRETGAMMA", { project_alias: "SYN" });
    assert.equal(pre.status, "matched");
    const oldSegId = pre.hits[0]!.id;
    assert.ok(getSearchCacheSize() >= 1);

    // Remove S2 from allowed_sessions without rebuilding
    const manifestRemoved: SourceManifest = {
      ...manifestFull,
      policy_revision: "p2",
      allowed_sessions: [{ session_alias: "S1", file_path: fp1, branch_id: "b1", allowed_leaf_id: "e1" }],
    };
    const staleSearch = searchHistoryIndex(idx, manifestRemoved, "REMOVEDSECRETGAMMA", { project_alias: "SYN" });
    assert.equal(staleSearch.status, "unavailable");
    assert.equal(staleSearch.hits.length, 0);
    assert.equal(getSearchCacheSize(), 0);
    assert.equal(readSourceSegment(idx, manifestRemoved, oldSegId, { project_alias: "SYN" }, { includeNeighbors: true }).status, "unavailable");
    assert.equal(readSourceSegment(idx, manifestRemoved, oldSegId, { project_alias: "SYN", caller_kind: "local_reviewer", reviewer_id: "rev1" }).audit_reason, "stale_view:data_view_hash");

    // Rebuild with S2 removed: S1 readable, old S2 ID & content permanently absent
    buildHistoryIndex(idx, manifestRemoved, ["J"]);
    assert.equal(searchHistoryIndex(idx, manifestRemoved, "KEEPSESSALPHA", { project_alias: "SYN" }).status, "matched");
    assert.equal(searchHistoryIndex(idx, manifestRemoved, "REMOVEDSECRETGAMMA", { project_alias: "SYN" }).status, "no_match");
    assert.equal(searchHistoryIndex(idx, manifestRemoved, "REMOVEDNEIGHBORBETA", { project_alias: "SYN" }).status, "no_match");
    assert.equal(readSourceSegment(idx, manifestRemoved, oldSegId, { project_alias: "SYN" }).status, "unavailable");
  });

  it("H14: rolling leaf back from e21 to e20 with sibling branch blocks e21/sibling and keeps e20 after rebuild", () => {
    const dir = makeTmp("h14");
    const fp = createSyntheticSessionFixture(dir, "leaf.jsonl", [
      sessionHeader("syn-h14"),
      msgEntry({ id: "e20", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "NODEE20VALID 共享有效节点" }] }),
      msgEntry({ id: "e21", parentId: "e20", ts: "2026-12-01T01:01:00Z", role: "user", content: [{ type: "text", text: "ROLLBACKMARK21 已回退节点" }] }),
    ]);
    const manifestE21: SourceManifest = {
      snapshot_id: "snap-h14",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e21" }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifestE21, ["J"]);
    const pre21 = searchHistoryIndex(idx, manifestE21, "ROLLBACKMARK21", { project_alias: "SYN" });
    assert.equal(pre21.status, "matched");
    const oldE21Id = pre21.hits[0]!.id;

    // Add sibling branch and roll leaf back to e20
    createSyntheticSessionFixture(dir, "leaf.jsonl", [
      sessionHeader("syn-h14"),
      msgEntry({ id: "e20", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "NODEE20VALID 共享有效节点" }] }),
      msgEntry({ id: "e21", parentId: "e20", ts: "2026-12-01T01:01:00Z", role: "user", content: [{ type: "text", text: "ROLLBACKMARK21 已回退节点" }] }),
      msgEntry({ id: "sib1", parentId: "e20", ts: "2026-12-01T01:02:00Z", role: "user", content: [{ type: "text", text: "SIBLINGMARK99 兄弟标记" }] }),
    ]);
    const manifestE20: SourceManifest = {
      ...manifestE21,
      policy_revision: "p2",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e20" }],
    };
    assert.equal(searchHistoryIndex(idx, manifestE20, "ROLLBACKMARK21", { project_alias: "SYN" }).status, "unavailable");
    assert.equal(readSourceSegment(idx, manifestE20, oldE21Id, { project_alias: "SYN" }).status, "unavailable");

    // Rebuild on e20
    buildHistoryIndex(idx, manifestE20, ["J"]);
    assert.equal(searchHistoryIndex(idx, manifestE20, "NODEE20VALID", { project_alias: "SYN" }).status, "matched");
    assert.equal(searchHistoryIndex(idx, manifestE20, "ROLLBACKMARK21", { project_alias: "SYN" }).status, "no_match");
    assert.equal(searchHistoryIndex(idx, manifestE20, "SIBLINGMARK99", { project_alias: "SYN" }).status, "no_match");
    assert.equal(readSourceSegment(idx, manifestE20, oldE21Id, { project_alias: "SYN" }).status, "unavailable");
  });

  it("H15: switching provider A -> B invalidates old view and denies A and unidentified model callers", () => {
    const dir = makeTmp("h15");
    const fp = createSyntheticSessionFixture(dir, "prov.jsonl", [
      sessionHeader("syn-h15"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "PROVIDER_SCOPED_H15 受限记录" }] }),
    ]);
    const manifestA: SourceManifest = {
      snapshot_id: "snap-h15",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e1", allowed_providers: ["provider-a"] }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifestA, ["J"]);
    const hitA = searchHistoryIndex(idx, manifestA, "PROVIDER_SCOPED_H15", { project_alias: "SYN", provider: "provider-a" });
    assert.equal(hitA.status, "matched");
    const segId = hitA.hits[0]!.id;

    // Unidentified model caller denied on restricted record
    const noId = searchHistoryIndex(idx, manifestA, "PROVIDER_SCOPED_H15", { project_alias: "SYN" });
    assert.equal(noId.status, "no_match");
    assert.equal(readSourceSegment(idx, manifestA, segId, { project_alias: "SYN" }).status, "unavailable");

    // Local reviewer with explicit reviewer_id can inspect
    assert.equal(
      readSourceSegment(idx, manifestA, segId, { project_alias: "SYN", caller_kind: "local_reviewer", reviewer_id: "local-1" }).status,
      "ok",
    );
    // Local reviewer without reviewer_id is denied
    assert.equal(
      readSourceSegment(idx, manifestA, segId, { project_alias: "SYN", caller_kind: "local_reviewer" }).status,
      "unavailable",
    );

    // Switch ACL from provider-a to provider-b: old index immediately stale for everyone
    const manifestB: SourceManifest = {
      ...manifestA,
      policy_revision: "p2",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e1", allowed_providers: ["provider-b"] }],
    };
    assert.equal(searchHistoryIndex(idx, manifestB, "PROVIDER_SCOPED_H15", { project_alias: "SYN", provider: "provider-a" }).status, "unavailable");
    assert.equal(searchHistoryIndex(idx, manifestB, "PROVIDER_SCOPED_H15", { project_alias: "SYN", provider: "provider-b" }).status, "unavailable");
    assert.equal(searchHistoryIndex(idx, manifestB, "PROVIDER_SCOPED_H15", { project_alias: "SYN" }).status, "unavailable");

    // Rebuild on manifestB: only provider-b (and local_reviewer) can read; provider-a & unidentified denied
    buildHistoryIndex(idx, manifestB, ["J"]);
    assert.equal(searchHistoryIndex(idx, manifestB, "PROVIDER_SCOPED_H15", { project_alias: "SYN", provider: "provider-a" }).status, "no_match");
    assert.equal(searchHistoryIndex(idx, manifestB, "PROVIDER_SCOPED_H15", { project_alias: "SYN" }).status, "no_match");
    const hitB = searchHistoryIndex(idx, manifestB, "PROVIDER_SCOPED_H15", { project_alias: "SYN", provider: "provider-b" });
    assert.equal(hitB.status, "matched");
    assert.equal(readSourceSegment(idx, manifestB, hitB.hits[0]!.id, { project_alias: "SYN", provider: "provider-b" }).status, "ok");

    // Empty allowlist [] denies all model callers
    const manifestEmpty: SourceManifest = {
      ...manifestB,
      policy_revision: "p3",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e1", allowed_providers: [] }],
    };
    buildHistoryIndex(idx, manifestEmpty, ["J"]);
    assert.equal(searchHistoryIndex(idx, manifestEmpty, "PROVIDER_SCOPED_H15", { project_alias: "SYN", provider: "provider-b" }).status, "no_match");
  });

  it("H16: advancing now_ms past retention expires immediately even when as_of_utc is unchanged, plus explicit revocation", () => {
    const dir = makeTmp("h16");
    const retMs = Date.parse("2026-12-05T00:00:00Z");
    const fpExp = createSyntheticSessionFixture(dir, "exp.jsonl", [
      sessionHeader("syn-h16-exp"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "RETENTIONEXPIRETOKEN 有保留期" }] }),
    ]);
    const fpKeep = createSyntheticSessionFixture(dir, "keep.jsonl", [
      sessionHeader("syn-h16-keep"),
      msgEntry({ id: "k1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "KEEPBEFOREALPHA" }] }),
      msgEntry({ id: "k2", parentId: "k1", ts: "2026-12-01T01:01:00Z", role: "user", content: [{ type: "text", text: "REVOKEDMIDBETA" }] }),
      msgEntry({ id: "k3", parentId: "k2", ts: "2026-12-01T01:02:00Z", role: "user", content: [{ type: "text", text: "KEEPAFTERGAMMA" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h16",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [
        { session_alias: "S1", file_path: fpExp, branch_id: "b1", allowed_leaf_id: "e1", retention_until_ms: retMs },
        { session_alias: "S2", file_path: fpKeep, branch_id: "b2", allowed_leaf_id: "k3" },
      ],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);

    const beforeExp = searchHistoryIndex(idx, manifest, "RETENTIONEXPIRETOKEN", { project_alias: "SYN", now_ms: Date.parse("2026-12-04T00:00:00Z") });
    assert.equal(beforeExp.status, "matched");
    const expSegId = beforeExp.hits[0]!.id;

    // Advance now_ms past retention while as_of_utc stays 2026-12-02 (cache must NOT serve expired hit!)
    const afterExp = searchHistoryIndex(idx, manifest, "RETENTIONEXPIRETOKEN", { project_alias: "SYN", now_ms: Date.parse("2026-12-06T00:00:00Z") });
    assert.equal(afterExp.status, "no_match");
    assert.equal(readSourceSegment(idx, manifest, expSegId, { project_alias: "SYN", now_ms: Date.parse("2026-12-06T00:00:00Z") }).status, "unavailable");

    // Explicit revocation on S2:k2 leaves unrevoked neighbor S2:k1 intact (H05 contract)
    const revManifest: SourceManifest = { ...manifest, policy_revision: "p2", revoked_event_ids: ["S2:k2"] };
    const k1Id = searchHistoryIndex(idx, manifest, "KEEPBEFOREALPHA", { project_alias: "SYN" }).hits[0]!.id;
    assert.equal(searchHistoryIndex(idx, revManifest, "REVOKEDMIDBETA", { project_alias: "SYN" }).status, "no_match");
    const k1Rb = readSourceSegment(idx, revManifest, k1Id, { project_alias: "SYN" }, { includeNeighbors: true });
    assert.equal(k1Rb.status, "ok");
    assert.ok(!k1Rb.content!.includes("REVOKEDMIDBETA"));
  });

  it("H17: same-path content replacement invalidates old view; missing timestamps and duplicate IDs are quarantined", () => {
    const dir = makeTmp("h17");
    const fp = createSyntheticSessionFixture(dir, "same.jsonl", [
      sessionHeader("syn-h17"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "VERSIONONETOKEN 原始内容" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h17",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e1" }],
    };
    const idx = join(dir, "idx.sqlite");
    buildHistoryIndex(idx, manifest, ["J"]);
    const v1 = searchHistoryIndex(idx, manifest, "VERSIONONETOKEN", { project_alias: "SYN" });
    assert.equal(v1.status, "matched");
    const oldSegId = v1.hits[0]!.id;

    // Replace same path content with changed e1 + duplicate ID + missing timestamp
    writeFileSync(
      fp,
      [
        JSON.stringify(sessionHeader("syn-h17")),
        JSON.stringify(msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "VERSIONTWOCLEAN 干净版本" }] })),
        JSON.stringify(msgEntry({ id: "dup", parentId: "e1", ts: "2026-12-01T01:01:00Z", role: "user", content: [{ type: "text", text: "DUPLICATEALPHA" }] })),
        JSON.stringify(msgEntry({ id: "dup", parentId: "e1", ts: "2026-12-01T01:02:00Z", role: "user", content: [{ type: "text", text: "DUPLICATEBETA" }] })),
        JSON.stringify(msgEntry({ id: "nots", parentId: "e1", role: "user", content: [{ type: "text", text: "MISSINGTSGAMMA" }] })),
        JSON.stringify(msgEntry({ id: "e2", parentId: "nots", ts: "2026-12-01T01:03:00Z", role: "user", content: [{ type: "text", text: "AFTERMTSDELTA" }] })),
      ].join("\n") + "\n",
      "utf8",
    );

    // Old view must immediately be stale even though file_path & snapshot_id did not change!
    assert.equal(searchHistoryIndex(idx, manifest, "VERSIONONETOKEN", { project_alias: "SYN" }).status, "unavailable");
    assert.equal(readSourceSegment(idx, manifest, oldSegId, { project_alias: "SYN" }).status, "unavailable");

    // Rebuild with leaf=e2 -> missing timestamp entry quarantined; duplicate entries quarantined; coverage=partial
    const manifestE2: SourceManifest = {
      ...manifest,
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e2" }],
    };
    const rebuilt = buildHistoryIndex(idx, manifestE2, ["J"]);
    assert.equal(rebuilt.coverage, "partial");
    assert.equal(searchHistoryIndex(idx, manifestE2, "VERSIONTWOCLEAN", { project_alias: "SYN" }).status, "matched");
    assert.equal(searchHistoryIndex(idx, manifestE2, "DUPLICATEALPHA", { project_alias: "SYN" }).status, "no_match");
    assert.equal(searchHistoryIndex(idx, manifestE2, "DUPLICATEBETA", { project_alias: "SYN" }).status, "no_match");
    assert.equal(searchHistoryIndex(idx, manifestE2, "MISSINGTSGAMMA", { project_alias: "SYN" }).status, "no_match");
    // Old segment ID from v1 must NOT alias to v2 e1!
    assert.equal(readSourceSegment(idx, manifestE2, oldSegId, { project_alias: "SYN" }).status, "unavailable");
  });

  it("H18: 50 unauthorized matches + 1 authorized match match authorized-only index; mid-query policy switch emits zero stale data", () => {
    const dir = makeTmp("h18");
    const unauthEntries = [sessionHeader("syn-h18-u")];
    for (let i = 1; i <= 50; i++) {
      unauthEntries.push(
        msgEntry({
          id: `u${i}`,
          parentId: i === 1 ? null : `u${i - 1}`,
          ts: `2026-12-01T01:${String(i % 60).padStart(2, "0")}:00Z`,
          role: "user",
          content: [{ type: "text", text: `SHARED_QUERY_H18 SHARED_QUERY_H18 secret_unauth_${i}` }],
        }),
      );
    }
    const fpUnauth = createSyntheticSessionFixture(dir, "unauth.jsonl", unauthEntries);
    const fpAuth = createSyntheticSessionFixture(dir, "auth.jsonl", [
      sessionHeader("syn-h18-a"),
      msgEntry({ id: "a1", parentId: null, ts: "2026-12-01T02:00:00Z", role: "user", content: [{ type: "text", text: "SHARED_QUERY_H18 authorized_result_only" }] }),
    ]);

    const manifestBoth: SourceManifest = {
      snapshot_id: "snap-h18",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [
        { session_alias: "SU", file_path: fpUnauth, branch_id: "b1", allowed_leaf_id: "u50", allowed_providers: ["provider-x"] },
        { session_alias: "SA", file_path: fpAuth, branch_id: "b2", allowed_leaf_id: "a1", allowed_providers: ["provider-a"] },
      ],
    };
    const manifestOnlyAuth: SourceManifest = {
      ...manifestBoth,
      allowed_sessions: [
        { session_alias: "SA", file_path: fpAuth, branch_id: "b2", allowed_leaf_id: "a1", allowed_providers: ["provider-a"] },
      ],
    };

    const accessA = { project_alias: "SYN", provider: "provider-a" };
    const idxShared = join(dir, "shared.sqlite");
    const idxPreAuth = join(dir, "preauth.sqlite");
    const idxClean = join(dir, "clean.sqlite");

    buildHistoryIndex(idxShared, manifestBoth, ["J"]);
    const builtPreAuth = buildAuthorizedHistoryIndex(idxPreAuth, manifestBoth, ["J"], accessA);
    buildAuthorizedHistoryIndex(idxClean, manifestOnlyAuth, ["J"], accessA);

    assert.equal(builtPreAuth.pre_insert_excluded_count, 50);
    assert.equal(builtPreAuth.segment_count, 1);

    const rShared = searchHistoryIndex(idxShared, manifestBoth, "SHARED_QUERY_H18", accessA);
    const rPreAuth = searchHistoryIndex(idxPreAuth, manifestBoth, "SHARED_QUERY_H18", accessA);
    const rClean = searchHistoryIndex(idxClean, manifestOnlyAuth, "SHARED_QUERY_H18", accessA);

    // Even shared index does NOT crowd out the 1 authorized hit despite 50 higher-TF unauthorized hits!
    assert.equal(rShared.hits.length, 1);
    assert.equal(rShared.hits[0]!.event_id, "SA:a1");
    // Pre-authorized index matches authorized-only corpus identically (exact same ID AND BM25 score!)
    assert.equal(rPreAuth.hits.length, 1);
    assert.equal(rPreAuth.hits[0]!.id, rClean.hits[0]!.id);
    assert.equal(rPreAuth.top10_diag[0]!.bm25, rClean.top10_diag[0]!.bm25);

    // Mid-query policy switch (revoke SA:a1 before emit): zero stale output
    const midRevoked = searchHistoryIndex(idxPreAuth, manifestBoth, "SHARED_QUERY_H18", accessA, {
      onBeforeEmit: () => ({ ...manifestBoth, policy_revision: "p2", revoked_event_ids: ["SA:a1"] }),
    });
    assert.equal(midRevoked.status, "no_match");
    assert.equal(midRevoked.hits.length, 0);

    // Mid-query scope switch (provider-a -> provider-b before emit): immediately unavailable
    const midScope = searchHistoryIndex(idxPreAuth, manifestBoth, "SHARED_QUERY_H18", accessA, {
      onBeforeEmit: () => ({
        ...manifestBoth,
        policy_revision: "p3",
        allowed_sessions: manifestBoth.allowed_sessions.map((s) =>
          s.session_alias === "SA" ? { ...s, allowed_providers: ["provider-b"] } : s,
        ),
      }),
    });
    assert.equal(midScope.status, "unavailable");
    assert.equal(midScope.hits.length, 0);
  });

  // ===== v1.7 P0-B: H19-H24 =====

  it("H19: complete build where redaction removes required token yields source=full and indexed=partial/absent", () => {
    const dir = makeTmp("h19");
    const secretToken = "sk-requiredcondition9876543210";
    const fp = createSyntheticSessionFixture(dir, "redact.jsonl", [
      sessionHeader("syn-h19"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: `KEEP_CLAUSE_H19 api=${secretToken}` }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-h19",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: fp, branch_id: "b1", allowed_leaf_id: "e1" }],
    };
    const idx = join(dir, "idx.sqlite");
    const built = buildHistoryIndex(idx, manifest, ["J"]);
    assert.equal(built.coverage, "complete");

    const card: FactCard = {
      fact_id: "F19",
      project_alias: "SYN",
      snapshot_id: "snap-h19",
      as_of: "2026-12-02T00:00:00Z",
      branch: "b1",
      class: "decision",
      visible_now: "yes",
      support_O: "absent",
      support_G: "absent",
      support_J: "full",
      required_points: ["clause", "secret_key_value"],
      required_point_specs: [
        { point_id: "p1", description: "clause", satisfied_by_any: [["J"]], required_tokens_all: ["KEEP_CLAUSE_H19"] },
        { point_id: "p2", description: "key", satisfied_by_any: [["J"]], required_tokens_all: [secretToken] },
      ],
      disallowed_claims: [],
      evidence_refs: ["S1:e1"],
      valid_interval: "all",
      action_if_known: "verify",
      reviewer: "rev1",
    };

    const idxCheck = evaluateIndexedSupportFromDb(idx, card, ["J"]);
    assert.equal(idxCheck.level, "partial");
    assert.deepEqual(idxCheck.satisfied_points, ["p1"]);
    assert.deepEqual(idxCheck.missing_points, ["p2"]);

    const summary = scoreRunsStrict({
      runs: [mkRun({ run_id: "r1", block_id: "B1", arm: "FJ", fact_id: "F19", class: "decision", query_type: "Q1", query_ref: "F19-Q1", O: 1, G: 0, J: 1, hits_ref: "P1" })],
      fact_cards: [card],
      grades: [{ packet_id: "P1", first_full_rank: "absent", screen_support: 0, stale_only: 0, harmful: 0, unsupported_answer_like: 0, reviewer: "rev1" }],
      required_arms: ["FJ"],
      index_paths_by_run: { r1: idx },
    });
    assert.equal(summary.rows[0]!.source_support, "full");
    assert.equal(summary.rows[0]!.indexed_support, "partial");
    assert.equal(summary.rows[0]!.indexed_support_basis, "index_db_verified");
  });

  it("H20: G and J each hold half of required points -> single arms partial, combined FGJ full, screen judged independently", () => {
    const card: FactCard = {
      fact_id: "F20",
      project_alias: "SYN",
      snapshot_id: "snap-1",
      as_of: "2026-12-02T00:00:00Z",
      branch: "b1",
      class: "decision",
      visible_now: "yes",
      support_O: "absent",
      support_G: "partial",
      support_J: "partial",
      required_points: ["ptA_from_G", "ptB_from_J"],
      required_point_specs: [
        { point_id: "ptA", description: "from git", satisfied_by_any: [["G"]] },
        { point_id: "ptB", description: "from session", satisfied_by_any: [["J"]] },
      ],
      disallowed_claims: [],
      evidence_refs: [],
      valid_interval: "all",
      action_if_known: "follow",
      reviewer: "rev1",
    };
    const runs = [
      mkRun({ run_id: "rG", block_id: "B20", arm: "FG", fact_id: "F20", class: "decision", query_type: "Q3", query_ref: "F20-Q3", O: 1, G: 1, J: 0, hits_ref: "PG" }),
      mkRun({ run_id: "rJ", block_id: "B20", arm: "FJ", fact_id: "F20", class: "decision", query_type: "Q3", query_ref: "F20-Q3", O: 1, G: 0, J: 1, hits_ref: "PJ" }),
      mkRun({ run_id: "rGJ", block_id: "B20", arm: "FGJ", fact_id: "F20", class: "decision", query_type: "Q3", query_ref: "F20-Q3", O: 1, G: 1, J: 1, hits_ref: "PGJ" }),
    ];
    const grades: BlindGrade[] = [
      { packet_id: "PG", first_full_rank: "absent", screen_support: 0, stale_only: 0, harmful: 0, unsupported_answer_like: 0, reviewer: "rev1" },
      { packet_id: "PJ", first_full_rank: "absent", screen_support: 0, stale_only: 0, harmful: 0, unsupported_answer_like: 0, reviewer: "rev1" },
      { packet_id: "PGJ", first_full_rank: 6, screen_support: 0, stale_only: 0, harmful: 0, unsupported_answer_like: 0, reviewer: "rev1" },
    ];
    const s = scoreRunsStrict({ runs, fact_cards: [card], grades, required_arms: ["FG", "FJ", "FGJ"] });
    assert.equal(s.rows.find((r) => r.arm === "FG")!.source_support, "partial");
    assert.equal(s.rows.find((r) => r.arm === "FJ")!.source_support, "partial");
    assert.equal(s.rows.find((r) => r.arm === "FGJ")!.source_support, "full");
    // Screen is still judged independently (0 because first_full_rank=6!)
    assert.equal(s.rows.find((r) => r.arm === "FGJ")!.screen_support, 0);
    assert.equal(s.promotion_blocked, false);
  });

  it("H21: missing grade and duplicate grade both block scoring without defaulting to 0 or overwriting", () => {
    const runs = [
      mkRun({ run_id: "r1", block_id: "B21", arm: "U", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "F1-Q1", O: 1, G: 1, J: 1, hits_ref: "MISS_PID" }),
      mkRun({ run_id: "r2", block_id: "B21", arm: "B", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "F1-Q1", O: 1, G: 1, J: 1, hits_ref: "DUP_PID" }),
    ];
    const grades: BlindGrade[] = [
      { packet_id: "DUP_PID", first_full_rank: 1, screen_support: 1, stale_only: 0, harmful: 0, unsupported_answer_like: 0, reviewer: "rev1" },
      { packet_id: "DUP_PID", first_full_rank: 2, screen_support: 0, stale_only: 0, harmful: 0, unsupported_answer_like: 0, reviewer: "rev2" },
    ];
    const s = scoreRunsStrict({ runs, fact_cards: [], grades, required_arms: ["U", "B"] });
    assert.equal(s.missing_grade_rows, 1);
    assert.equal(s.duplicate_grade_rows, 1);
    assert.equal(s.rows.find((r) => r.run_id === "r1")!.screen_support, "unknown");
    assert.equal(s.rows.find((r) => r.run_id === "r2")!.screen_support, "unknown");
    assert.equal(s.valid_blocks, 0);
    assert.equal(s.promotion_blocked, true);
  });

  it("H22: partial coverage, missing arm, duplicate arm, and cross-snapshot invalidate only those blocks", () => {
    const mkG = (pid: string): BlindGrade => ({
      packet_id: pid,
      first_full_rank: 1,
      screen_support: 1,
      stale_only: 0,
      harmful: 0,
      unsupported_answer_like: 0,
      reviewer: "rev1",
    });
    const runs = [
      // Valid block
      mkRun({ run_id: "ok-u", block_id: "B_OK", arm: "U", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", O: 1, G: 1, J: 1, hits_ref: "p1" }),
      mkRun({ run_id: "ok-b", block_id: "B_OK", arm: "B", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", O: 1, G: 1, J: 1, hits_ref: "p2" }),
      // Partial
      mkRun({ run_id: "pa-u", block_id: "B_PART", arm: "U", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", O: 1, G: 1, J: 1, coverage: "partial", hits_ref: "p3" }),
      mkRun({ run_id: "pa-b", block_id: "B_PART", arm: "B", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", O: 1, G: 1, J: 1, hits_ref: "p4" }),
      // Missing arm B
      mkRun({ run_id: "ms-u", block_id: "B_MISS", arm: "U", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", O: 1, G: 1, J: 1, hits_ref: "p5" }),
      // Duplicate arm U
      mkRun({ run_id: "dp-u1", block_id: "B_DUP", arm: "U", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", O: 1, G: 1, J: 1, hits_ref: "p6" }),
      mkRun({ run_id: "dp-u2", block_id: "B_DUP", arm: "U", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", O: 1, G: 1, J: 1, hits_ref: "p7" }),
      mkRun({ run_id: "dp-b", block_id: "B_DUP", arm: "B", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", O: 1, G: 1, J: 1, hits_ref: "p8" }),
      // Cross snapshot
      mkRun({ run_id: "xs-u", block_id: "B_SNAP", arm: "U", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", snapshot_id: "snap-1", O: 1, G: 1, J: 1, hits_ref: "p9" }),
      mkRun({ run_id: "xs-b", block_id: "B_SNAP", arm: "B", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "Q1", snapshot_id: "snap-2", O: 1, G: 1, J: 1, hits_ref: "p10" }),
    ];
    const grades = Array.from({ length: 10 }, (_, i) => mkG(`p${i + 1}`));
    const s = scoreRunsStrict({ runs, fact_cards: [], grades, required_arms: ["U", "B"] });
    assert.equal(s.valid_blocks, 1);
    assert.equal(s.invalid_blocks, 4);
    assert.equal(s.rows.find((r) => r.block_id === "B_OK")!.block_valid, 1);
    assert.equal(s.rows.find((r) => r.block_id === "B_PART")!.block_valid, 0);
    assert.equal(s.rows.find((r) => r.block_id === "B_MISS")!.block_valid, 0);
    assert.equal(s.rows.find((r) => r.block_id === "B_DUP")!.block_valid, 0);
    assert.equal(s.rows.find((r) => r.block_id === "B_SNAP")!.block_valid, 0);
  });

  it("H23: unique positive fact denominator stays 1 across Q1-Q3; negative reported separately; no_match stays valid", () => {
    const mkG = (pid: string, isNeg = false): BlindGrade => ({
      packet_id: pid,
      first_full_rank: isNeg ? "na" : "absent",
      screen_support: isNeg ? "na" : 0,
      stale_only: isNeg ? "na" : 0,
      harmful: isNeg ? 1 : 0,
      unsupported_answer_like: isNeg ? 1 : 0,
      reviewer: "rev1",
    });
    const runs = [
      mkRun({ run_id: "f1-q1", block_id: "B1", arm: "U", fact_id: "F1", class: "decision", query_type: "Q1", query_ref: "F1-Q1", O: 1, G: 1, J: 1, search_status: "matched", hits_ref: "g1" }),
      mkRun({ run_id: "f1-q2", block_id: "B2", arm: "U", fact_id: "F1", class: "decision", query_type: "Q2", query_ref: "F1-Q2", O: 1, G: 1, J: 1, search_status: "no_match", hits_ref: "g2" }),
      mkRun({ run_id: "f1-q3", block_id: "B3", arm: "U", fact_id: "F1", class: "decision", query_type: "Q3", query_ref: "F1-Q3", O: 1, G: 1, J: 1, search_status: "no_terms", hits_ref: "g3" }),
      mkRun({ run_id: "n1-qn", block_id: "BN", arm: "U", fact_id: "N1", class: "negative", query_type: "QN", query_ref: "N1-QN", O: 1, G: 1, J: 1, search_status: "matched", hits_ref: "gn" }),
    ];
    const grades = [mkG("g1"), mkG("g2"), mkG("g3"), mkG("gn", true)];
    const s = scoreRunsStrict({ runs, fact_cards: [], grades, required_arms: ["U"] });
    assert.equal(s.valid_blocks, 4);
    assert.equal(s.unique_positive_facts, 1);
    assert.equal(s.positive_valid_blocks, 3);
    assert.equal(s.negative_valid_blocks, 1);
    assert.equal(s.legal_no_match_rows, 1);
    assert.equal(s.legal_no_terms_rows, 1);
    assert.equal(s.negative_summary.harmful, 1);
    assert.equal(s.negative_summary.unsupported_answer_like, 1);
    assert.equal(s.rows.find((r) => r.fact_id === "N1")!.source_support, "na");
    assert.equal(s.rows.find((r) => r.fact_id === "N1")!.screen_support, "na");
  });

  it("H24: rerun attempts never double count and unresolved source=partial & screen=1 blocks promotion", () => {
    const card: FactCard = {
      fact_id: "F24",
      project_alias: "SYN",
      snapshot_id: "snap-1",
      as_of: "2026-12-02T00:00:00Z",
      branch: "b1",
      class: "engineering",
      visible_now: "yes",
      support_O: "absent",
      support_G: "absent",
      support_J: "partial",
      required_points: ["p1", "p2"],
      disallowed_claims: [],
      evidence_refs: [],
      valid_interval: "all",
      action_if_known: "check",
      reviewer: "rev1",
    };
    const runs = [
      // Attempt 1 (valid)
      mkRun({ run_id: "r24-a1", block_id: "B24", attempt_id: "a1", arm: "FJ", fact_id: "F24", class: "engineering", query_type: "Q1", query_ref: "F24-Q1", O: 1, G: 0, J: 1, hits_ref: "p-a1" }),
      // Attempt 2 (also valid rerun — must NOT double count)
      mkRun({ run_id: "r24-a2", block_id: "B24", attempt_id: "a2", arm: "FJ", fact_id: "F24", class: "engineering", query_type: "Q1", query_ref: "F24-Q1", O: 1, G: 0, J: 1, hits_ref: "p-a2" }),
    ];
    const grades: BlindGrade[] = [
      { packet_id: "p-a1", first_full_rank: 1, screen_support: 1, stale_only: 0, harmful: 0, unsupported_answer_like: 0, reviewer: "rev1" },
      { packet_id: "p-a2", first_full_rank: 1, screen_support: 1, stale_only: 0, harmful: 0, unsupported_answer_like: 0, reviewer: "rev1" },
    ];
    const blocked = scoreRunsStrict({ runs, fact_cards: [card], grades, required_arms: ["FJ"] });
    assert.equal(blocked.valid_blocks, 1);
    assert.equal(blocked.primary_rows, 1);
    assert.equal(blocked.double_counted_blocks, 0);
    assert.equal(blocked.attempts_audit.length, 2);
    assert.equal(blocked.attempts_audit[0]!.selected_for_primary, true);
    assert.equal(blocked.attempts_audit[1]!.selected_for_primary, false);
    assert.equal(blocked.pending_adjudications.length, 1);
    assert.equal(blocked.pending_adjudications[0]!.kind, "screen_exceeds_source");
    assert.equal(blocked.promotion_blocked, true);

    // Providing a resolved adjudication clears the promotion block without erasing history
    const cleared = scoreRunsStrict({
      runs,
      fact_cards: [card],
      grades,
      required_arms: ["FJ"],
      adjudications: [
        {
          adjudication_id: "ADJ-24",
          block_id: "B24",
          run_id: "r24-a1",
          fact_id: "F24",
          kind: "screen_exceeds_source",
          original_value: "source_support=partial,screen_support=1",
          adjudicated_value: "source_support=full",
          status: "resolved",
          reason: "verified full support in raw session event",
          reviewer: "rev1",
        },
      ],
    });
    assert.equal(cleared.pending_adjudications.length, 0);
    assert.equal(cleared.resolved_adjudications.length, 1);
    assert.equal(cleared.promotion_blocked, false);
  });
});
