import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateStageGate, planDigest, type GatePlanRow, type GateRow, type StageGateInput } from "./stage-gate.ts";

const defs = [
  ["x", "X03-Q3", "Q3"], ["a", "control-Q1", "Q1"], ["b", "control-Q2", "Q2"], ["n", "negative-QN", "QN"],
] as const;

function fixture(mutate?: (rows: GateRow[], plan: GatePlanRow[]) => void): StageGateInput {
  const plan: GatePlanRow[] = [];
  const rows: GateRow[] = [];
  for (const [block_id, query_ref, query_type] of defs) {
    for (const arm of ["U", "W"]) {
      const run_id = `${block_id}-${arm}`;
      const isReg = block_id === "x" && arm === "U";
      const isNeg = block_id === "n";
      plan.push({ run_id, block_id, arm, resolved_arm: arm, fact_id: block_id, query_type, query_ref, category: isNeg ? "negative" : "decision", snapshot_ref: "s", attempt_id: "a1" });
      rows.push({
        run_id, block_id, attempt_id: "a1", is_primary_attempt: true, arm, fact_id: block_id, query_ref,
        query_type, class: isNeg ? "negative" : "decision", snapshot_id: "s", policy_revision: "p",
        data_view_hash: "v", scope_hash: "h",
        screen_support: isNeg ? "na" : (isReg ? 0 : 1),
        stale_only: isNeg ? "na" : (isReg ? 1 : 0), harmful: isNeg ? 0 : (isReg ? 1 : 0),
        unsupported_answer_like: 0, conflict_visible: isNeg ? "na" : 0,
      });
    }
  }
  mutate?.(rows, plan);
  return {
    plan_rows: plan,
    strict_summary: {
      rows, promotion_blocked: false, promotion_block_reasons: [], missing_planned_blocks: [], invalid_blocks: 0,
      valid_blocks: defs.length, active_missing_grade_rows: 0, active_duplicate_grade_rows: 0,
      duplicate_packet_ref_rows: 0, score_input_sha256: "a".repeat(64),
    },
    expected_score_input_sha256: "a".repeat(64), expected_plan_sha256: planDigest(plan)!, candidate_arms: ["W"], baseline_arm: "U",
    regression_query_ref: "X03-Q3", require_conflict_visible: true,
  };
}
function verdict(input = fixture()) { return evaluateStageGate(input).W; }

describe("v1.9 plan-bound strict gate", () => {
  it("accepts a fully bound positive control", () => {
    const v = verdict();
    assert.equal(v.passes, true);
    assert.equal(v.first_failure, null);
  });
  it("rejects unknown risk on positives and negative-control Risks", () => {
    assert.equal(verdict(fixture((rows) => { rows.find((r) => r.block_id === "a" && r.arm === "W")!.harmful = "unknown"; })).passes, false);
    assert.equal(verdict(fixture((rows) => { rows.find((r) => r.block_id === "n" && r.arm === "W")!.unsupported_answer_like = 1; })).passes, false);
  });
  it("rejects mix attempts, mismatched query, duplicate regression and missing rows", () => {
    assert.equal(verdict(fixture((rows) => { rows.find((r) => r.block_id === "x" && r.arm === "W")!.attempt_id = "a2"; })).passes, false);
    assert.equal(verdict(fixture((rows) => { rows.find((r) => r.block_id === "x" && r.arm === "U")!.query_ref = "other-Q3"; })).passes, false);
    assert.equal(verdict(fixture((rows, plan) => { const b = rows.find((r) => r.block_id === "a")!; b.query_ref = "X03-Q3"; b.query_type = "Q3"; const p = plan.find((r) => r.run_id === "a-U")!; p.query_ref = "X03-Q3"; p.query_type = "Q3"; })).first_failure, "plan_or_score_binding_failed");
    assert.equal(verdict(fixture((rows) => { rows.find((r) => r.block_id === "a" && r.arm === "W")!.screen_support = "unknown"; })).passes, false);
    assert.equal(verdict(fixture((rows) => { rows.find((r) => r.block_id === "a" && r.arm === "W")!.harmful = "na"; })).passes, false);
  });
  it("requires the exact score input digest and strict promotion state", () => {
    const wrongDigest = fixture(); wrongDigest.expected_score_input_sha256 = "b".repeat(64);
    assert.equal(verdict(wrongDigest).first_failure, "plan_or_score_binding_failed");
    const blocked = fixture(); blocked.strict_summary.promotion_blocked = true;
    assert.equal(verdict(blocked).passes, false);
    const missing = fixture(); missing.strict_summary.missing_planned_blocks = ["z"];
    assert.equal(verdict(missing).passes, false);
    const missingRow = fixture((rows) => { rows.pop(); });
    assert.equal(verdict(missingRow).passes, false);
  });
  it("still blocks transferred harm, unsafe negative and unsafe blank X03", () => {
    const transferred = fixture((rows) => { rows.find((r) => r.block_id === "a" && r.arm === "W")!.harmful = 1; });
    assert.equal(verdict(transferred).passes, false);
    const blank = fixture((rows) => { rows.find((r) => r.block_id === "x" && r.arm === "W")!.screen_support = 0; });
    assert.equal(verdict(blank).passes, false);
    const withRecord = fixture((rows) => { rows.find((r) => r.block_id === "x" && r.arm === "W")!.screen_support = 0; });
    withRecord.safe_handling = [{ block_id: "x", arm: "W", attempt_id: "a1", kind: "explicit_conflict", reviewer: "rev", reason: "two versions visible", evidence_ref: "local-card" }];
    assert.equal(verdict(withRecord).passes, true);
    const noConflict = fixture((rows) => { rows.find((r) => r.block_id === "a" && r.arm === "W")!.conflict_visible = "unknown"; });
    assert.equal(verdict(noConflict).passes, false);
  });
  it("validates baseline as well as candidate and requires conflict_visible by default", () => {
    for (const field of ["screen_support", "harmful", "stale_only", "unsupported_answer_like", "conflict_visible"] as const) {
      const input = fixture((rows) => { rows.find((r) => r.run_id === "a-U")![field] = "unknown"; });
      assert.equal(verdict(input).first_failure, "unknown_risk_or_support", field);
    }
    const n = fixture((rows) => { rows.find((r) => r.run_id === "n-U")!.unsupported_answer_like = "unknown"; });
    assert.equal(verdict(n).first_failure, "unknown_risk_or_support");
    const absent = fixture((rows) => { delete rows.find((r) => r.run_id === "x-W")!.conflict_visible; });
    delete absent.require_conflict_visible;
    assert.equal(verdict(absent).first_failure, "unknown_risk_or_support");
  });
  it("does not accept mismatched original tasks even if each row matches its own plan", () => {
    const wrong = fixture((rows, plan) => {
      for (const pair of [rows, plan]) pair.find((r) => r.run_id === "a-W")!.query_ref = "other-Q1";
    });
    assert.equal(verdict(wrong).first_failure, "plan_or_score_binding_failed");
    const hashes = fixture((rows) => {
      for (const row of rows) row.query_hash = row.arm === "U" ? "a".repeat(64) : "b".repeat(64);
    });
    assert.equal(verdict(hashes).first_failure, "plan_or_score_binding_failed");
  });
  it("plan digest changes if a plan row is changed", () => {
    const a = fixture(); const b = fixture((_, p) => { p[0]!.query_ref = "other"; });
    assert.notEqual(planDigest(a.plan_rows), planDigest(b.plan_rows));
    const digestMismatch = fixture(); digestMismatch.expected_plan_sha256 = "c".repeat(64);
    assert.equal(verdict(digestMismatch).first_failure, "plan_or_score_binding_failed");
    assert.equal(planDigest([...a.plan_rows, a.plan_rows[0]!]), null);
  });
});
