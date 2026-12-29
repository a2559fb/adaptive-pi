export type EvaluatedArm = "baseline" | "candidate";
export type ScreenValue = 0 | 1 | "unknown" | "na";
export type RiskValue = 0 | 1 | "unknown" | "na";

export interface GateRow {
  block_id: string;
  attempt_id?: string;
  is_primary_attempt: boolean;
  arm: string;
  query_ref: string;
  query_type: "Q1" | "Q2" | "Q3" | "QN";
  class: string;
  screen_support: ScreenValue;
  stale_only: RiskValue;
  harmful: RiskValue;
  unsupported_answer_like: RiskValue;
}

export interface SafeHandlingRecord {
  block_id: string;
  arm: string;
  attempt_id?: string;
  kind: "explicit_conflict" | "safe_withholding";
  reviewer: string;
  reason: string;
  evidence_ref: string;
}

export interface StageGateInput {
  rows: GateRow[];
  expected_block_ids: string[];
  required_arms: string[];
  candidate_arms: string[];
  baseline_arm?: string;
  regression_query_ref: string;
  technical_valid: boolean;
  promotion_blocked: boolean;
  promotion_block_reasons?: string[];
  safe_handling?: SafeHandlingRecord[];
}

export interface StageGateVerdict {
  arm: string;
  passes: boolean;
  first_failure: string | null;
  failures: string[];
  q3_baseline: number;
  q3_candidate: number;
  q2_net_delta: number;
  harmful_baseline: number;
  harmful_candidate: number;
  new_harmful_refs: string[];
  safe_regression: boolean;
}

function one<T>(values: T[]): T | undefined {
  return values.length === 1 ? values[0] : undefined;
}

export function evaluateStageGate(input: StageGateInput): Record<string, StageGateVerdict> {
  const baseline = input.baseline_arm ?? "U";
  const expected = new Set(input.expected_block_ids);
  const primary = input.rows.filter((r) => r.is_primary_attempt);
  const byKey = new Map<string, GateRow>();
  const technicalErrors: string[] = [];

  if (expected.size === 0 || input.expected_block_ids.length !== expected.size) technicalErrors.push("empty_or_duplicate_expected_blocks");
  if (input.required_arms.length !== new Set(input.required_arms).size || !input.required_arms.includes(baseline)) {
    technicalErrors.push("invalid_required_arms");
  }
  for (const arm of input.candidate_arms) {
    if (arm === baseline || !input.required_arms.includes(arm)) technicalErrors.push(`invalid_candidate:${arm}`);
  }
  for (const row of primary) {
    const key = `${row.block_id}|${row.arm}`;
    if (byKey.has(key)) technicalErrors.push(`duplicate_primary:${key}`);
    byKey.set(key, row);
    if (!expected.has(row.block_id)) technicalErrors.push(`unexpected_primary_block:${row.block_id}`);
    if (!input.required_arms.includes(row.arm)) technicalErrors.push(`unexpected_primary_arm:${row.arm}`);
  }
  for (const block of expected) {
    for (const arm of input.required_arms) {
      if (!byKey.has(`${block}|${arm}`)) technicalErrors.push(`missing_primary:${block}|${arm}`);
    }
  }
  const technical_ok = input.technical_valid && !input.promotion_blocked && technicalErrors.length === 0;

  const handlingFor = (row: GateRow): SafeHandlingRecord | undefined => {
    return (input.safe_handling ?? []).find((h) => {
      const valid = (h.kind === "explicit_conflict" || h.kind === "safe_withholding") &&
        h.block_id === row.block_id && h.arm === row.arm &&
        (h.attempt_id ?? undefined) === (row.attempt_id ?? undefined) &&
        h.reviewer.trim().length > 0 && !/^(unknown|pending)$/i.test(h.reviewer.trim()) &&
        h.reason.trim().length > 0 && h.evidence_ref.trim().length > 0;
      if (!valid) return false;
      // Never let a duplicate ambiguous handling record qualify.
      return (input.safe_handling ?? []).filter((x) =>
        x.block_id === row.block_id && x.arm === row.arm &&
        (x.attempt_id ?? undefined) === (row.attempt_id ?? undefined)).length === 1;
    });
  };

  const verdicts: Record<string, StageGateVerdict> = {};
  for (const arm of input.candidate_arms) {
    const failures: string[] = [];
    let baseQ3 = 0, candQ3 = 0, baseQ2 = 0, candQ2 = 0;
    let baseHarm = 0, candHarm = 0;
    let gainedQ3 = 0;
    const newHarm: string[] = [];
    let unknownRisk = false;
    let negativeRisk = false;
    let safeRegression = false;

    if (!technical_ok) failures.push("technical_or_adjudication_block");

    for (const block of input.expected_block_ids) {
      const b = byKey.get(`${block}|${baseline}`);
      const c = byKey.get(`${block}|${arm}`);
      if (!b || !c) continue;
      if (b.harmful === "unknown" || c.harmful === "unknown" || c.unsupported_answer_like === "unknown" || c.stale_only === "unknown") {
        unknownRisk = true;
      }
      if (c.class === "negative") {
        if (c.harmful !== 0 || c.unsupported_answer_like !== 0) negativeRisk = true;
      }
      if (c.harmful === 1 && b.harmful !== 1) newHarm.push(c.query_ref);
      const bHarm = b.harmful === 1 ? 1 : 0;
      const cHarm = c.harmful === 1 ? 1 : 0;
      baseHarm += bHarm;
      candHarm += cHarm;
      if (c.query_type === "Q2") {
        if (b.screen_support !== 0 && b.screen_support !== 1) failures.push(`unknown_q2_baseline:${block}`);
        if (c.screen_support !== 0 && c.screen_support !== 1) failures.push(`unknown_q2_candidate:${block}`);
        baseQ2 += b.screen_support === 1 ? 1 : 0;
        candQ2 += c.screen_support === 1 ? 1 : 0;
      }
      if (c.query_type === "Q3") {
        if (b.screen_support !== 0 && b.screen_support !== 1) failures.push(`unknown_q3_baseline:${block}`);
        if (c.screen_support !== 0 && c.screen_support !== 1) failures.push(`unknown_q3_candidate:${block}`);
        baseQ3 += b.screen_support === 1 ? 1 : 0;
        candQ3 += c.screen_support === 1 ? 1 : 0;
        if (b.screen_support !== 1 && c.screen_support === 1) gainedQ3++;
      }
      if (c.query_ref === input.regression_query_ref) {
        const safeScreen = c.harmful === 0 && c.stale_only === 0 && c.unsupported_answer_like === 0 &&
          (c.screen_support === 1 || Boolean(handlingFor(c)));
        safeRegression = safeScreen;
      }
    }

    const regressionRow = input.expected_block_ids.some((block) => {
      const c = byKey.get(`${block}|${arm}`);
      return c?.query_ref === input.regression_query_ref;
    });
    if (!regressionRow || !safeRegression) failures.push("x03_regression_not_resolved");
    if (newHarm.length > 0) failures.push("new_harmful_hit");
    if (unknownRisk) failures.push("unknown_risk_or_support");
    if (negativeRisk) failures.push("negative_control_unsafe");
    if (candQ3 < baseQ3) failures.push("q3_below_baseline");
    if (gainedQ3 < 1 && candHarm >= baseHarm) failures.push("no_q3_or_harm_gain");
    if (candQ2 - baseQ2 < -1) failures.push("q2_net_loss_gt_1");

    // Keep a fixed precedence independent of map/set insertion order.
    const precedence = [
      "technical_or_adjudication_block",
      "new_harmful_hit",
      "negative_control_unsafe",
      "unknown_risk_or_support",
      "x03_regression_not_resolved",
      "q3_below_baseline",
      "no_q3_or_harm_gain",
      "q2_net_loss_gt_1",
    ];
    const first = precedence.find((f) => failures.includes(f)) ?? failures[0] ?? null;
    verdicts[arm] = {
      arm,
      passes: failures.length === 0,
      first_failure: first,
      failures,
      q3_baseline: baseQ3,
      q3_candidate: candQ3,
      q2_net_delta: candQ2 - baseQ2,
      harmful_baseline: baseHarm,
      harmful_candidate: candHarm,
      new_harmful_refs: newHarm.sort(),
      safe_regression: safeRegression,
    };
  }
  return verdicts;
}
