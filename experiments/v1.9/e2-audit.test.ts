import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { createSyntheticSessionFixture, msgEntry, sessionHeader } from "./history/fixtures/synthetic.ts";
import { runE2, type E2Config, type E2Result } from "./e2.ts";
import { checkReplay, exposureTotals, pageDelta } from "./e2-audit.ts";

it("reconciles published costs and denominators without private data", () => {
  const load = (name: string) => JSON.parse(readFileSync(new URL(`../data/v1.9/${name}.json`, import.meta.url), "utf8"));
  const results = load("e2-results"), audit = load("e2-replay-audit");
  const plan = readFileSync(new URL("../../docs/v1.9-e2-audit-plan.md", import.meta.url));
  assert.equal(audit.audit_plan_sha256, createHash("sha256").update(plan).digest("hex"));
  assert.equal(audit.frozen_plan_sha256, results.plan_file_sha256);
  assert.equal(audit.decision, results.decision);
  const pages = results.per_row_sanitized.filter((r: { arm: string }) => r.arm === "P");
  const rows: Array<ReturnType<typeof pageDelta> & { query_ref: string }> = audit.delta.by_task;
  assert.equal(new Set(rows.map((r) => r.query_ref)).size, pages.length);
  assert.equal(rows.length, pages.length);
  for (const page of pages) {
    const row = rows.find((r) => r.query_ref === page.query_ref)!;
    assert.equal(row.page1_cp, page.page1_cp);
    assert.equal(row.page2_cp, page.page2_cp);
    assert.equal(row.body_cp + row.metadata_cp + row.ellipsis_cp, page.page2_cp);
    assert.equal(row.r1_exact_items + row.r1_event_only + row.not_seen_in_r1_same_task, page.page2_hit_count);
    assert.equal(row.new_events, page.new_event_count);
    assert.equal(row.new_segments, page.new_segment_count);
  }
  for (const kind of ["Q3", "QN", "all"]) {
    const slice = rows.filter((r) => kind === "all" || r.query_ref.endsWith(`-${kind}`));
    assert.equal(slice.length, audit.delta[kind].tasks);
    for (const field of ["page1_cp", "page2_cp", "body_cp", "metadata_cp", "ellipsis_cp", "new_segments", "new_events",
      "r1_exact_items", "r1_event_only", "not_seen_in_r1_same_task"] as const) {
      assert.equal(slice.reduce((n, r) => n + r[field], 0), audit.delta[kind][field]);
    }
  }
});

function batch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "e2-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = createSyntheticSessionFixture(dir, "test.jsonl", [sessionHeader("audit"), ...Array.from({ length: 10 }, (_, i) =>
    msgEntry({ id: `m${i}`, parentId: i ? `m${i - 1}` : null, ts: `2020-12-01T00:0${i}:00Z`, role: "user",
      content: [{ type: "text", text: `needle ${i} 🧪${"测".repeat(480)}` }] }))]);
  const config: E2Config = {
    caller: { kind: "local_reviewer", reviewerId: "reviewer" }, required_sources: ["J"],
    manifests: { TEST: { project_alias: "TEST", snapshot_id: "s", as_of_utc: "2020-12-02T00:00:00Z", policy_revision: "p1",
      allowed_sessions: [{ file_path: file, session_alias: "J", branch_id: "b", allowed_leaf_id: "m9" }] } },
    queries: { q: "needle" }, public_task_prompts: { q: "Synthetic task" }, index_dir: dir,
    blocks: [{ block_id: "b", fact_id: "f", category: "decision", query_ref: "q", query_type: "Q3", project_alias: "TEST",
      snapshot_ref: "s", as_of_utc: "2020-12-02T00:00:00Z", top_k: 5, item_cp: 400, total_cp: 2000 }],
  };
  const original = runE2(config);
  assert.equal(original.summary.valid_blocks, 1);
  const path = join(dir, "TEST-required.sqlite");
  return { original, path, config };
}

it("replays with fresh ids, without writing or silently rebuilding a missing or changed generation", (t) => {
  const { original, path, config } = batch(t);
  const bytes = readFileSync(path);
  const replay = () => runE2(config, { readOnlyBuilds: original.builds });
  const fresh = replay();
  assert.notEqual(fresh.packets[0]!.packet_id, original.packets[0]!.packet_id);
  checkReplay(fresh, original);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(runE2(config, { readOnlyBuilds: {} }).packets.length, 0);
  runE2(config); // newly published generation, identical inputs
  assert.equal(replay().summary.common_original_searches, 0);
  rmSync(path);
  assert.equal(replay().packets.length, 0);
  assert.equal(existsSync(path), false);
});

it("compares by run/packet identity, including the prompt, range and all fields of the blind projection", (t) => {
  const { original, config } = batch(t);
  const fresh = runE2(config, { readOnlyBuilds: original.builds });
  original.runs.reverse();
  original.packets.reverse();
  checkReplay(fresh, original);
  const corruptions: Array<(data: E2Result) => void> = [
    (a) => { a.packets[0]!.public_task_prompt = "Different task"; },
    (a) => { Object.assign(a.packets[0]!, { arm: "P" }); },
    (a) => { a.packets[0]!.pages.reverse(); },
    (a) => { a.runs.find((r) => r.arm === "P")!.private_hits[0]!.range_cp[0]++; },
    (a) => { a.runs.find((r) => r.arm === "H")!.packet_ref = a.packets[0]!.packet_id; },
  ];
  for (const change of corruptions) {
    const bad = structuredClone(original);
    change(bad);
    assert.throws(() => checkReplay(fresh, bad), /mismatch|unexpected H/);
  }
});

it("counts each exposed item once across historical arms and distinguishes within-task from pooled additions", (t) => {
  const { original } = batch(t);
  const p = original.runs.find((r) => r.arm === "P")!;
  assert.equal(p.private_hits.length, 10);
  const [a, b, c] = p.private_hits.slice(5);
  const delta = pageDelta(p, [a!, a!, { ...b!, formatted: "different window" }, { ...c!, event_id: "another" }]);
  assert.equal(delta.r1_exact_items, 1);
  assert.equal(delta.r1_event_only, 1);
  assert.equal(delta.not_seen_in_r1_same_task, 3);
  assert.equal(delta.ellipsis_cp, 5);
  assert.equal(delta.body_cp + delta.ellipsis_cp + delta.metadata_cp, 2000);
  const reversed = { ...p, private_hits: p.private_hits.toReversed() };
  const totals = exposureTotals([p, reversed], [delta, pageDelta(reversed, [])]);
  assert.equal(totals.distinct_page2_events, 10);
  assert.equal(totals.distinct_page2_events_not_on_any_page1, 0);
  reversed.project_alias = "OTHER";
  assert.equal(exposureTotals([p, reversed], [delta, pageDelta(reversed, [])]).distinct_page2_events_not_on_any_page1, 10);
});
