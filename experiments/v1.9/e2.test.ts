import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createSyntheticSessionFixture, msgEntry, sessionHeader } from "./history/fixtures/synthetic.ts";
import type { SourceManifest } from "./history/manifest.ts";
import { runE2, type E2Config } from "./e2.ts";
import { buildReviewPacket } from "./render.ts";

function setup(dir: string, opts: { retention?: number } = {}) {
  const fp = createSyntheticSessionFixture(dir, "s.jsonl", [
    sessionHeader("syn-e2"),
    msgEntry({ id: "e1", parentId: null, ts: "2020-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "alpha legacyToken beta gamma" }] }),
    msgEntry({ id: "e2", parentId: "e1", ts: "2020-12-01T01:02:00Z", role: "user", content: [{ type: "text", text: "second gamma detail" }] }),
  ]);
  const manifest: SourceManifest = {
    snapshot_id: "snap-e2", project_alias: "SYN", as_of_utc: "2020-12-02T00:00:00Z", policy_revision: "p1",
    allowed_sessions: [{ session_alias: "S", file_path: fp, branch_id: "b", allowed_leaf_id: "e2", ...(opts.retention ? { retention_until_ms: opts.retention } : {}) }],
  };
  const block = {
    block_id: "E2-B1", fact_id: "F1", category: "decision", query_type: "Q3" as const,
    query_ref: "Q3-1", project_alias: "SYN", snapshot_ref: "snap-e2", as_of_utc: "2020-12-02T00:00:00Z",
    top_k: 5, item_cp: 400, total_cp: 2000,
  };
  let packet = 0;
  const config: E2Config = {
    caller: { kind: "local_reviewer", reviewerId: "local-rev-1" },
    required_sources: ["J"], manifests: { SYN: manifest }, queries: { "Q3-1": "legacyToken" },
    public_task_prompts: { "Q3-1": "Public task prompt" }, blocks: [block], index_dir: join(dir, "idx"),
    attempt_id: "a1", auth_clock: () => Date.parse("2020-12-03T00:00:00Z"),
    packet_id_factory: () => `PKT-${String(++packet).padStart(12, "0")}`,
  };
  return { fp, manifest, block, config };
}

describe("v1.9 E2 explicit identity, coverage and emit validation", () => {
  it("accepts a complete declared source set with explicit local reviewer identity", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2-full-"));
    try {
      const { config } = setup(dir);
      const out = runE2(config);
      assert.equal(out.summary.executed_blocks, 1);
      assert.equal(out.runs.filter((r) => r.valid === 1).length, 2); // U,P; H skipped explicitly
      assert.equal(out.runs.find((r) => r.arm === "H")!.status, "skipped");
      assert.equal(out.packets.length, 2);
      assert.equal(out.summary.model_requests, 0);
      assert.equal(out.runs.find((r) => r.arm === "U")!.caller_kind, "local_reviewer");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("never defaults a missing provider or required_sources", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2-identity-"));
    try {
      const { config } = setup(dir);
      assert.throws(() => runE2({ ...config, caller: { kind: "model", provider: " " } }), /explicit provider/);
      assert.throws(() => runE2({ ...config, required_sources: [] }), /required_sources/);
      assert.throws(() => runE2({ ...config, caller: undefined as never }), /caller identity/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("returns invalid technical rows and zero packets for partial or unavailable required sources", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2-coverage-"));
    try {
      const { config, manifest } = setup(dir);
      const partial = runE2({ ...config, required_sources: ["O", "J"], manifests: { SYN: { ...manifest } }, index_dir: join(dir, "idx2") });
      assert.equal(partial.packets.length, 0);
      assert.equal(partial.summary.valid_blocks, 0);
      assert.ok(partial.runs.every((r) => r.valid === 0 && /required_source_coverage/.test(r.failure)));
      const none = runE2({
        ...config, required_sources: ["O"], index_dir: join(dir, "idx3"),
        manifests: { SYN: { ...manifest, allowed_sessions: [] } },
      });
      assert.equal(none.packets.length, 0);
      assert.equal(none.summary.skipped_H_blocks, 0);
      assert.ok(none.runs.every((r) => r.valid === 0 && /required_source_coverage/.test(r.failure)));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("revalidates expiry before emit and withholds every packet for the invalid block", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2-expire-"));
    try {
      const deadline = Date.parse("2020-12-05T00:00:00Z");
      let now = Date.parse("2020-12-04T00:00:00Z");
      const { config } = setup(dir, { retention: deadline });
      const out = runE2({ ...config, auth_clock: () => now, before_emit: () => { now = deadline + 1; } });
      assert.equal(out.packets.length, 0);
      assert.equal(out.summary.valid_blocks, 0);
      assert.ok(out.runs.every((r) => r.valid === 0 && r.failure === "emit_needs_rebuild_for_idf"), JSON.stringify(out.runs.map((r) => r.failure)));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("runs frozen H without reusing page-one hits and records cross-page duplicates", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2-h-"));
    try {
      const { config } = setup(dir);
      const rew = "gamma";
      const out = runE2({
        ...config,
        frozen_rewrites: { "Q3-1": { query: rew, writer_mode: "independent", writer_id_alias: "writer-7", frozen_at_utc: "2020-12-03T01:00:00Z", query_sha256: createHash("sha256").update(rew).digest("hex") } },
      });
      assert.equal(out.summary.executed_blocks, 1);
      assert.equal(out.summary.common_original_searches, 1);
      assert.equal(out.summary.rewrite_searches, 1);
      assert.equal(out.packets.length, 3);
      const h = out.runs.find((r) => r.arm === "H")!;
      assert.equal(h.status, "done");
      assert.equal(h.search_calls, 2);
      assert.equal(h.duplicate_segment_count > 0, true);
      assert.equal(out.runs.find((r) => r.arm === "U")!.search_calls, 1);
      assert.equal(out.runs.find((r) => r.arm === "P")!.search_calls, 1);
      for (const p of out.packets) {
        const json = JSON.stringify(p);
        for (const forbidden of ["truncated", "ranker_version", "query_ref", "arm", "rank"]) assert.ok(!json.includes(forbidden), forbidden);
      }
      assert.equal(new Set(out.packets.map((p) => p.packet_id)).size, 3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("blind packet requires independent id and exposes no metadata fields", () => {
    const hit = { id: "x", source: "git", actor: "engineering", at: "t", event_id: "e", range_cp: [0, 4] as [number, number], excerpt: "text", formatted: "visible", readable: true as const, render_version: "v1.9.0-fixed-code-point-window" };
    assert.throws(() => buildReviewPacket({ randomPacketId: "E2-B1-U", publicPrompt: "q", projectAlias: "P", pagesHits: [[hit]] }), /randomized/);
    const p = buildReviewPacket({ randomPacketId: "PKT-abcdef1234567890", publicPrompt: "q", projectAlias: "P", pagesHits: [[hit]] });
    assert.deepEqual(Object.keys(p).sort(), ["blinding_level", "packet_id", "pages", "project_alias", "public_task_prompt"]);
    assert.equal(p.pages[0]!.items[0], "visible");
  });
});
