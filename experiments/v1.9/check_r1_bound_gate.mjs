// v1.9 bound gate recheck of archived R1 using the independent frozen plan and strict score input digest.
// Usage: node check_r1_bound_gate.mjs <experiments-dir> <v1.6-m1j-dir> <v1.7-r1-dir> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateStageGate, planDigest } from "./stage-gate.ts";
import { scoreRunsStrict } from "./history/score.ts";

const [experimentsDir, v16Dir, v17Dir, outPath] = process.argv.slice(2);
if (!outPath) throw new Error("usage: check_r1_bound_gate.mjs <experiments> <v16-m1j> <v17-r1> <out>");
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
function parseCsvLine(line) {
  const out = []; let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted;
    } else if (c === "," && !quoted) { out.push(cur); cur = ""; } else cur += c;
  }
  out.push(cur); return out;
}
const csvPath = join(experimentsDir, "data/v1.7/v1.7-run-sheet-planned.csv");
const lines = readFileSync(csvPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
const header = parseCsvLine(lines[0]);
const planned = lines.slice(1).map((l) => { const v = parseCsvLine(l); return Object.fromEntries(header.map((h, i) => [h, v[i] ?? ""])); }).filter((r) => r.stage === "R1");
const plan_rows = planned.map((r) => ({
  run_id: r.run_id, block_id: r.block_id, arm: r.arm, resolved_arm: r.resolved_arm, fact_id: r.fact_id,
  query_type: r.query_type, query_ref: r.query_ref, category: r.category,
  snapshot_ref: r.snapshot_ref, attempt_id: "a1",
}));
const raw = read(join(v17Dir, "r1_raw.local.json"));
const grades = read(join(v17Dir, "r1_blind_grades.json"));
const cards = read(join(v16Dir, "fact_cards.json"));
const inputs = raw.runs.map((r) => ({
  ...r, O: 1, G: 1, J: 1, attempt_id: "a1", attempt_order: 1, config_ref: "r1-common-k5-i400-t2000",
  max_item_cp: r.item_cp, max_total_cp: r.total_cp, latency_ms: r.timing.e2e_wall_ms,
}));
const strict = scoreRunsStrict({
  runs: inputs, fact_cards: cards, grades, required_arms: ["U", "B", "C"],
  expected_block_ids: [...new Set(plan_rows.map((p) => p.block_id))].sort(),
});
const rows = strict.rows.map((r) => ({
  run_id: r.run_id, block_id: r.block_id, attempt_id: r.attempt_id, is_primary_attempt: r.is_primary_attempt,
  arm: r.arm, fact_id: r.fact_id, query_ref: r.query_ref, query_hash: r.query_hash, query_type: r.query_type,
  class: r.class, snapshot_id: r.snapshot_id, policy_revision: r.policy_revision, data_view_hash: r.data_view_hash,
  scope_hash: r.scope_hash, screen_support: r.screen_support,
  stale_only: r.stale_only, harmful: r.harmful,
  unsupported_answer_like: r.unsupported_answer_like,
  conflict_visible: r.conflict_visible,
}));
const verdict = evaluateStageGate({
  plan_rows, strict_summary: {
    rows, promotion_blocked: strict.promotion_blocked, promotion_block_reasons: strict.promotion_block_reasons,
    missing_planned_blocks: strict.missing_planned_blocks, invalid_blocks: strict.invalid_blocks,
    valid_blocks: strict.valid_blocks, active_missing_grade_rows: strict.active_missing_grade_rows,
    active_duplicate_grade_rows: strict.active_duplicate_grade_rows, duplicate_packet_ref_rows: strict.duplicate_packet_ref_rows,
    score_input_sha256: strict.score_input_sha256,
  },
  expected_score_input_sha256: strict.score_input_sha256,
  expected_plan_sha256: planDigest(plan_rows),
  candidate_arms: ["B", "C"], baseline_arm: "U", regression_query_ref: "X03-Q3",
  require_conflict_visible: false,
});
const output = {
  schema_version: "v1.9-r1-bound-gate-recheck-1",
  source: "archived v1.7 plan and rows, independently rescored by v1.9 strict scorer from local inputs",
  plan_sha256: planDigest(plan_rows), score_input_sha256: strict.score_input_sha256,
  strict: { valid_blocks: strict.valid_blocks, promotion_blocked: strict.promotion_blocked, score_input_sha256: strict.score_input_sha256 },
  verdict,
  derived_verdict: !verdict.B.passes && !verdict.C.passes ? "STOP_AT_R1_NEITHER_PASSES" : "WOULD_NEED_RECHECK",
  legacy_note: "Archived positive rows lack conflict_visible; require_conflict_visible is false only for this legacy table. New experiments require the field.",
};
writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ B: verdict.B, C: verdict.C, derived: output.derived_verdict }, null, 2));
