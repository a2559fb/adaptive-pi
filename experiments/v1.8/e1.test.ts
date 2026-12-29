import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildBlindProjection, makeGitRevisionRelation, parseDiffLines, renderScreen,
  selectRevisionReplacement, selectTimeOnly, type DedupItem, type RankedCandidate, type RevisionRelation,
} from "./e1.ts";

function row(id: string, rank: number, opts: Partial<RankedCandidate> = {}): RankedCandidate {
  return {
    project_alias: "SYN", source: "git", session_alias: null, event_id: id, occurred_at_ms: rank,
    allowed_providers_json: null, retention_until_ms: null, policy_revision: "p", state: "available",
    segment_id: id, occurred_at: new Date(rank * 1000).toISOString(), source_group: "G", actor: "engineering",
    field: "diff_hunk", source_revision: "old0001", text: "file: src/a.rs\n@@ -1 +1 @@\n+legacyToken = enabled_for_batch_processing",
    start_cp: 0, end_cp: 60, content_hash: id, rank_score: -rank, ...opts,
  };
}

function baseline(pool: RankedCandidate[]) {
  return renderScreen(pool.slice(0, 5).map((r) => ({ row: r, also_in: [] })), "legacyToken batch", 5, 400, 2000).screen;
}

describe("v1.8 E1 visible replacement rule", () => {
  it("replaces the unique visible old line position with a verified newer descendant hunk", () => {
    const pool = Array.from({ length: 5 }, (_, i) => row(`old${i}`, 10 + i));
    const newer = row("new", 1, {
      source_revision: "new0002", occurred_at_ms: 99,
      text: "file: src/a.rs\n@@ -1 +1 @@\n-legacyToken = enabled_for_batch_processing\n+legacyToken = disabled_for_batch_processing",
    });
    const all = [...pool, newer];
    const relation: RevisionRelation = { isStrictNewerDescendant: () => true };
    const result = selectRevisionReplacement(all, baseline(all), 5, "legacyToken batch", relation);
    assert.equal(result.trigger.triggered, true);
    assert.equal(result.trigger.replaced_rank, 1);
    assert.equal(result.trigger.inserted_pool_rank, 6);
    assert.equal(result.selected[0]!.row.segment_id, "new");
    assert.deepEqual(result.selected.slice(1).map((x) => x.row.segment_id), ["old1", "old2", "old3", "old4"]);
  });

  it("never triggers for unrelated-new, wrong file, non-descendant, missing replacement, or clipped lines", () => {
    const pool = Array.from({ length: 5 }, (_, i) => row(`old${i}`, 10 + i));
    const make = (text: string) => row("new", 1, { source_revision: "new0002", occurred_at_ms: 99, text });
    const files = [
      "file: src/b.rs\n@@ -1 +1 @@\n-legacyToken = enabled_for_batch_processing\n+legacyToken = disabled_for_batch_processing",
      "file: src/a.rs\n@@ -1 +1 @@\n+legacyToken = unrelated_addition",
      "file: src/a.rs\n@@ -1 +1 @@\n-legacyToken = enabled_for_batch_processing",
    ];
    const goodText = "file: src/a.rs\n@@ -1 +1 @@\n-legacyToken = enabled_for_batch_processing\n+legacyToken = disabled_for_batch_processing";
    const yes: RevisionRelation = { isStrictNewerDescendant: () => true };
    const no: RevisionRelation = { isStrictNewerDescendant: () => false };
    for (const f of files) {
      const all = [...pool, make(f)];
      assert.equal(selectRevisionReplacement(all, baseline(all), 5, "legacyToken batch", yes).trigger.triggered, false, f);
    }
    const good = make(goodText);
    const all = [...pool, good];
    assert.equal(selectRevisionReplacement(all, baseline(all), 5, "legacyToken batch", no).trigger.triggered, false);
    const clipped = make(goodText);
    const clippedPool = [...pool, clipped];
    const clippedBase = baseline(clippedPool).map((s) => ({ ...s, excerpt: `…${s.excerpt}` }));
    assert.equal(selectRevisionReplacement(clippedPool, clippedBase, 5, "legacyToken batch", yes).trigger.triggered, false);
    assert.equal(parseDiffLines("file: src/a.rs\n+legacyToken = enabled_for_batch_processing…", "legacyToken", true).added.length, 0);
  });

  it("rejects multiple distinct descendant candidates for the same old item", () => {
    const pool = Array.from({ length: 5 }, (_, i) => row(`old${i}`, 10 + i));
    const text = "file: src/a.rs\n@@ -1 +1 @@\n-legacyToken = enabled_for_batch_processing\n+legacyToken = disabled_for_batch_processing";
    const all = [...pool, row("new1", 99, { source_revision: "new0002", occurred_at_ms: 99, text }), row("new2", 98, { source_revision: "new0003", occurred_at_ms: 100, text })];
    const res = selectRevisionReplacement(all, baseline(all), 5, "legacyToken batch", { isStrictNewerDescendant: () => true });
    assert.equal(res.trigger.triggered, false);
    assert.equal(res.trigger.reason, "ambiguous_candidates_rejected");
  });

  it("time-only control replaces only the fifth non-doc item with the strictly newer non-doc pool item", () => {
    const pool = [
      ...Array.from({ length: 5 }, (_, i) => row(`ss${i}`, 10 + i, { source: "session", source_group: "J", occurred_at_ms: 10 + i, field: "message" })),
      row("doc-newest", 100, { source: "doc", occurred_at_ms: 1000, field: "doc_section" }),
      row("fresh", 101, { source: "session", source_group: "J", occurred_at_ms: 200, field: "message" }),
    ];
    const base = baseline(pool);
    const res = selectTimeOnly(pool, base, 5);
    assert.equal(res.trigger.triggered, true);
    assert.equal(res.trigger.inserted_pool_rank, 7);
    assert.equal(res.selected[4]!.row.segment_id, "fresh");
    assert.deepEqual(res.selected.slice(0, 4).map((x) => x.row.segment_id), ["ss0", "ss1", "ss2", "ss3"]);
    const equal = [...pool.slice(0, 5).map((r) => ({ ...r })), row("same-time", 101, { source: "session", source_group: "J", occurred_at_ms: 14, field: "message" })];
    assert.equal(selectTimeOnly(equal, baseline(equal), 5).trigger.triggered, false);
  });

  it("real Git ancestry requires a unique resolved prefix, a real descendant, and a strictly newer commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "e1-git-"));
    try {
      const run = (args: string[], env: NodeJS.ProcessEnv = {}) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
      run(["init"]); run(["config", "user.email", "s@example.invalid"]); run(["config", "user.name", "S"]); run(["config", "commit.gpgsign", "false"]);
      writeFileSync(join(dir, "a.rs"), "legacyToken = enabled_for_batch_processing\n");
      run(["add", "a.rs"]);
      run(["commit", "--no-gpg-sign", "-m", "old"], { GIT_AUTHOR_DATE: "2026-12-01T01:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T01:00:00Z" });
      const oldSha = run(["rev-parse", "HEAD"]).trim();
      writeFileSync(join(dir, "a.rs"), "legacyToken = disabled_for_batch_processing\n");
      run(["add", "a.rs"]);
      run(["commit", "--no-gpg-sign", "-m", "new"], { GIT_AUTHOR_DATE: "2026-12-02T01:00:00Z", GIT_COMMITTER_DATE: "2026-12-02T01:00:00Z" });
      const newSha = run(["rev-parse", "HEAD"]).trim();
      const rel = makeGitRevisionRelation(dir);
      const old = row("old", 1, { source_revision: oldSha.slice(0, 8), occurred_at_ms: Date.parse("2026-12-01T01:00:00Z") });
      const fresh = row("fresh", 1, { source_revision: newSha.slice(0, 8), occurred_at_ms: Date.parse("2026-12-02T01:00:00Z") });
      assert.equal(rel.isStrictNewerDescendant(old, fresh), true);
      assert.equal(rel.isStrictNewerDescendant(fresh, old), false);
      assert.equal(rel.isStrictNewerDescendant(old, { ...fresh, occurred_at_ms: old.occurred_at_ms }), false);
      assert.equal(rel.isStrictNewerDescendant(old, { ...fresh, source_revision: "ffffffff" }), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("blind projection drops truncation, arm and audit clues", () => {
    const hit = { id: "h", source: "git", actor: "engineering", at: "t", event_id: "e", range_cp: [0, 10] as [number, number], excerpt: "text", formatted: "visible", readable: true as const };
    const blob = buildBlindProjection("P-1", "public task", "SYN", [hit]);
    assert.deepEqual(Object.keys(blob).sort(), ["blinding_level", "packet_id", "project_alias", "public_task_prompt", "rendered_top5"]);
    assert.deepEqual(Object.keys(blob.rendered_top5[0]!), ["formatted"]);
    assert.ok(!JSON.stringify(blob).includes("truncated"));
    assert.ok(!JSON.stringify(blob).includes("truncated".toUpperCase()));
  });
});
