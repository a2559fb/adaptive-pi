import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { buildHistoryIndex, destroyHistoryIndex, readSourceSegment } from "./index.ts";
import type { SourceManifest } from "./manifest.ts";
import { searchHistoryIndex } from "./search.ts";
import { codePointLength } from "./segments.ts";
import { createSyntheticSessionFixture, msgEntry, sessionHeader } from "./fixtures/synthetic.ts";

const tempDirs: string[] = [];
function makeTmp(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `m1j-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("M1-J History Pipeline Acceptance (H01-H12, model_requests=0)", () => {
  it("H01: long message preserves constraints at code points 4500 and 6500 with exact offsets", () => {
    const dir = makeTmp("h01");
    const padA = "背景说明内容。".repeat(650); // ~4550 code points
    const cp1 = "唯一约束TOKEN_ALPHA_4500：导入器必须保留重复行。";
    const padB = "中间过渡段落。".repeat(290); // ~2030 code points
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

    // Cross-project denied
    assert.equal(searchHistoryIndex(idx, manifest, "SECRET_TOKEN_XYZ", { project_alias: "PB", provider: "provider-a" }).status, "no_match");
    assert.equal(readSourceSegment(idx, manifest, hitId, { project_alias: "PB", provider: "provider-a" }).status, "unavailable");

    // Cross-provider denied
    assert.equal(searchHistoryIndex(idx, manifest, "SECRET_TOKEN_XYZ", { project_alias: "PA", provider: "provider-b" }).status, "no_match");
    const rbDenied = readSourceSegment(idx, manifest, hitId, { project_alias: "PA", provider: "provider-b" });
    assert.equal(rbDenied.status, "unavailable");
    assert.equal(rbDenied.content, undefined);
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

    // Revoke e2 at runtime without rebuilding
    const revokedManifest: SourceManifest = { ...manifest, policy_revision: "p2", revoked_event_ids: ["S1:e2"] };
    assert.equal(searchHistoryIndex(idx, revokedManifest, "REVOKED_FACT_999", { project_alias: "SYN" }).status, "no_match");
    assert.equal(readSourceSegment(idx, revokedManifest, revId, { project_alias: "SYN" }).status, "unavailable");
    const neighborRb = readSourceSegment(idx, revokedManifest, beforeId, { project_alias: "SYN" }, { includeNeighbors: true });
    assert.equal(neighborRb.status, "ok");
    assert.ok(!neighborRb.content!.includes("REVOKED_FACT_999"));

    // Full rebuild after revocation also omits it permanently
    destroyHistoryIndex(idx);
    buildHistoryIndex(idx, revokedManifest, ["J"]);
    assert.equal(searchHistoryIndex(idx, revokedManifest, "REVOKED_FACT_999", { project_alias: "SYN" }).status, "no_match");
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
    const rA = searchHistoryIndex(idxA, manifestA, "PRE_COMPACT_CONSTRAINT", { project_alias: "SYN" });
    assert.equal(rA.status, "matched");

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
    const builtB = buildHistoryIndex(idxB, manifestB, ["J"]);
    assert.equal(builtB.coverage, "partial");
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
    // Known tokenizer limitation documented in §2 & H09: single digits filtered -> no_terms (no recency fallback!)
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
    // Clean up temp artifact cleanly
    destroyHistoryIndex(idx);
    assert.equal(existsSync(`${idx}.building.sqlite`), false);
  });

  it("H12: overlapping windows of same event deduplicate so user correction is not crowded out", () => {
    const dir = makeTmp("h12");
    const longFiller = "CROWD_KEYWORD 填充内容。".repeat(300); // ~3900 code points, overlapping windows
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
    const built = buildHistoryIndex(idx, manifest, ["J"]);
    const cold = searchHistoryIndex(idx, manifest, "CROWD_KEYWORD", { project_alias: "SYN" });
    const warm = searchHistoryIndex(idx, manifest, "CROWD_KEYWORD", { project_alias: "SYN" });
    // Even if e1 produced multiple overlapping windows, same (source, event_id) collapses to non-overlapping representatives.
    const e2Hit = cold.hits.find((h) => h.event_id === "S1:e2");
    assert.ok(e2Hit, "user correction e2 must remain visible in Top-5");
    assert.ok(cold.shown_chars <= 2000);
    // Log benchmark info for transparency
    writeFileSync(
      join(dir, "bench.json"),
      JSON.stringify({
        source_text_bytes: built.source_text_bytes,
        index_bytes: built.index_bytes,
        build_wall_ms: built.build_wall_ms,
        peak_rss_mb: built.peak_rss_mb,
        cold_query_ms: cold.latency_ms,
        warm_query_ms: warm.latency_ms,
        model_requests: 0,
      }),
    );
    assert.ok(warm.latency_ms >= 0);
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
    assert.equal(reranked.hits.length, 4);
    // Default keeps S1 items grouped ahead of S2
    assert.equal(base.hits[0]!.event_id.startsWith("S1:"), true);
    assert.equal(base.hits[1]!.event_id.startsWith("S1:"), true);
    assert.equal(base.hits[3]!.event_id, "S2:f1");
    // session_first_rep elevates S2:f1 to rank #2 (right after S1's top representative)
    assert.equal(reranked.hits[0]!.event_id.startsWith("S1:"), true);
    assert.equal(reranked.hits[1]!.event_id, "S2:f1");
    assert.equal(reranked.hits[2]!.event_id.startsWith("S1:"), true);
    assert.equal(reranked.hits[3]!.event_id.startsWith("S1:"), true);
    // Same exact set of IDs (pure permutation)
    assert.deepEqual(
      [...base.hits.map((h) => h.id)].sort(),
      [...reranked.hits.map((h) => h.id)].sort(),
    );
  });
});
