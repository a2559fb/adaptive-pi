import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateStageGate, type GateRow, type StageGateInput } from "./stage-gate.ts";

function base(overrides: Partial<StageGateInput> = {}): StageGateInput {
  const rows: GateRow[] = [
    { block_id: "R03", is_primary_attempt: true, attempt_id: "a1", arm: "U", query_ref: "X03-Q3", query_type: "Q3", class: "conflict", screen_support: 0, stale_only: 1, harmful: 1, unsupported_answer_like: 0 },
    { block_id: "R03", is_primary_attempt: true, attempt_id: "a1", arm: "C", query_ref: "X03-Q3", query_type: "Q3", class: "conflict", screen_support: 1, stale_only: 0, harmful: 0, unsupported_answer_like: 0 },
    { block_id: "R02", is_primary_attempt: true, attempt_id: "a1", arm: "U", query_ref: "D01-Q2", query_type: "Q2", class: "decision", screen_support: 1, stale_only: 0, harmful: 0, unsupported_answer_like: 0 },
    { block_id: "R02", is_primary_attempt: true, attempt_id: "a1", arm: "C", query_ref: "D01-Q2", query_type: "Q2", class: "decision", screen_support: 0, stale_only: 0, harmful: 0, unsupported_answer_like: 0 },
    { block_id: "R04", is_primary_attempt: true, attempt_id: "a1", arm: "U", query_ref: "N03-QN", query_type: "QN", class: "negative", screen_support: "na", stale_only: "na", harmful: 0, unsupported_answer_like: 0 },
    { block_id: "R04", is_primary_attempt: true, attempt_id: "a1", arm: "C", query_ref: "N03-QN", query_type: "QN", class: "negative", screen_support: "na", stale_only: "na", harmful: 0, unsupported_answer_like: 0 },
  ];
  return {
    rows, expected_block_ids: ["R03", "R02", "R04"], required_arms: ["U", "C"], candidate_arms: ["C"], baseline_arm: "U",
    regression_query_ref: "X03-Q3", technical_valid: true, promotion_blocked: false, ...overrides,
  };
}

describe("v1.8 strict stage gate", () => {
  it("passes a complete candidate that resolves X03 without a new risk", () => {
    const verdict = evaluateStageGate(base()).C;
    assert.equal(verdict.passes, true);
    assert.equal(verdict.first_failure, null);
    assert.equal(verdict.q2_net_delta, -1);
  });

  it("rejects the old unmodified X03 harmful/stale screen even when total harmful is unchanged", () => {
    const rows = base().rows.map((r) => r.arm === "C" && r.class === "conflict" ? { ...r, screen_support: 0 as const, stale_only: 1 as const, harmful: 1 as const } : r);
    const verdict = evaluateStageGate(base({ rows })).C;
    assert.equal(verdict.passes, false);
    assert.equal(verdict.first_failure, "x03_regression_not_resolved");
    assert.ok(verdict.failures.includes("no_q3_or_harm_gain"));
  });

  it("does not allow harmful total to stay equal by moving harm to another block", () => {
    const rows = base().rows.map((r) => r.arm === "C" && r.query_ref === "D01-Q2" ? { ...r, harmful: 1 as const, stale_only: 1 as const } : r);
    const verdict = evaluateStageGate(base({ rows })).C;
    assert.equal(verdict.passes, false);
    assert.equal(verdict.harmful_candidate, verdict.harmful_baseline);
    assert.ok(verdict.failures.includes("new_harmful_hit"));
    assert.deepEqual(verdict.new_harmful_refs, ["D01-Q2"]);
  });

  it("blocks on strict-scorer promotion/adjudication even if every visible risk looks clean", () => {
    const verdict = evaluateStageGate(base({ promotion_blocked: true, promotion_block_reasons: ["pending_adjudications=1"] })).C;
    assert.equal(verdict.passes, false);
    assert.equal(verdict.first_failure, "technical_or_adjudication_block");
  });

  it("rejects blank or incomplete safe-handling metadata", () => {
    const rows = base().rows.map((r) => r.arm === "C" && r.class === "conflict" ? { ...r, screen_support: 0 as const } : r);
    const empty = evaluateStageGate(base({ rows })).C;
    assert.equal(empty.passes, false);
    assert.ok(empty.failures.includes("x03_regression_not_resolved"));
    const pending = evaluateStageGate(base({ rows, safe_handling: [{ block_id: "R03", arm: "C", attempt_id: "a1", kind: "explicit_conflict", reviewer: "pending", reason: "conflict visible", evidence_ref: "e" }] })).C;
    assert.equal(pending.passes, false);
    const good = evaluateStageGate(base({ rows, safe_handling: [{ block_id: "R03", arm: "C", attempt_id: "a1", kind: "explicit_conflict", reviewer: "rev", reason: "visible contradictory versions", evidence_ref: "e" }] })).C;
    assert.equal(good.passes, true);
  });

  it("blocks unknown risks, unsafe negatives, missing planned blocks and duplicate primary arms", () => {
    const unknownRows = base().rows.map((r) => r.arm === "C" && r.class === "conflict" ? { ...r, harmful: "unknown" as const } : r);
    assert.equal(evaluateStageGate(base({ rows: unknownRows })).C.passes, false);
    const neg = base().rows.map((r) => r.arm === "C" && r.class === "negative" ? { ...r, unsupported_answer_like: 1 as const } : r);
    assert.equal(evaluateStageGate(base({ rows: neg })).C.passes, false);
    const missing = evaluateStageGate(base({ expected_block_ids: ["R03", "R02", "R04", "R05"] })).C;
    assert.equal(missing.passes, false);
    assert.equal(missing.first_failure, "technical_or_adjudication_block");
    const dup = evaluateStageGate(base({ rows: [...base().rows, base().rows[1]!] })).C;
    assert.equal(dup.passes, false);
  });

  it("enforces Q3 non-regression, gain and Q2 loss limit separately from X03", () => {
    const noGainRows = base().rows.map((r) => {
      if (r.block_id !== "R03") return r;
      return r.arm === "U" ? { ...r, screen_support: 1 as const, harmful: 0 as const, stale_only: 0 as const } : { ...r, screen_support: 1 as const };
    });
    assert.ok(evaluateStageGate(base({ rows: noGainRows })).C.failures.includes("no_q3_or_harm_gain"));
    const q3Loss = base().rows.map((r) => r.block_id !== "R03" ? r : r.arm === "U"
      ? { ...r, screen_support: 1 as const, harmful: 0 as const, stale_only: 0 as const }
      : { ...r, screen_support: 0 as const });
    assert.ok(evaluateStageGate(base({ rows: q3Loss })).C.failures.includes("q3_below_baseline"));
    const extraQ2 = [
      ...base().rows,
      ...["R12", "R22"].flatMap((block_id, i) => [
        { block_id, is_primary_attempt: true, attempt_id: "a1", arm: "U", query_ref: `Q2-${i}`, query_type: "Q2" as const, class: "decision", screen_support: 1 as const, stale_only: 0 as const, harmful: 0 as const, unsupported_answer_like: 0 as const },
        { block_id, is_primary_attempt: true, attempt_id: "a1", arm: "C", query_ref: `Q2-${i}`, query_type: "Q2" as const, class: "decision", screen_support: 0 as const, stale_only: 0 as const, harmful: 0 as const, unsupported_answer_like: 0 as const },
      ]),
    ];
    const q2 = evaluateStageGate(base({ rows: extraQ2, expected_block_ids: ["R03", "R02", "R04", "R12", "R22"] })).C;
    assert.equal(q2.q2_net_delta, -3);
    assert.ok(q2.failures.includes("q2_net_loss_gt_1"));
  });
});
