// Sanitized v1.9 E2 summary. No raw query text, visible excerpts, paths or packet map emitted.
// Usage: node summarize_e2.mjs <e2-local.json> <v1.9-round-dir> <v1.7-r1-dir> <v1.8-e1-dir> <x03-reconciliation.json> <out-results.json> <out-plan.json>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [localPath, roundDir, v17Dir, v18Dir, x03Path, outResults, outPlan] = process.argv.slice(2);
if (!outPlan) throw new Error("usage: summarize_e2.mjs <local> <round> <v17> <v18> <x03> <out-results> <out-plan>");
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const local = read(localPath);
const oldR1 = read(join(v17Dir, "r1_raw.local.json")).runs.filter((r) => r.arm === "U");
const oldE1 = read(join(v18Dir, "e1_runs.local.json")).runs.filter((r) => r.arm === "U");
const x03 = read(x03Path);
const cp = (s) => Array.from(s).length;
const runs = local.runs;
const byArm = (arm) => runs.filter((r) => r.arm === arm);
const U = byArm("U"), P = byArm("P"), H = byArm("H");
const oldR1ByQ = new Map(oldR1.map((r) => [r.query_ref, r]));
const oldE1ByQ = new Map(oldE1.map((r) => [r.query_ref, r]));
const changes = [];
const allProjections = [];
let exact14old = 0, exactE1 = 0;
for (const r of U) {
  const nowfm = r.private_hits.map((h) => h.formatted);
  const old = oldR1ByQ.get(r.query_ref);
  const oldE = oldE1ByQ.get(r.query_ref);
  if (old) {
    const oldfm = old.hits.map((h) => h.formatted);
    const same = JSON.stringify(nowfm) === JSON.stringify(oldfm);
    if (same) exact14old++;
    const diffEntry = {
      query_ref: r.query_ref, project_alias: r.project_alias, archived_ref: "v1.7 R1 U", changed: !same,
      archived_chars: old.hits.reduce((n, h) => n + cp(h.formatted), 0),
      new_chars: nowfm.reduce((n, h) => n + cp(h), 0), delta_chars: nowfm.reduce((n, h) => n + cp(h), 0) - old.hits.reduce((n, h) => n + cp(h.formatted), 0),
      item_count_same: oldfm.length === nowfm.length,
    };
    allProjections.push(diffEntry);
    if (!same) changes.push(diffEntry);
  }
  if (oldE && JSON.stringify(nowfm) === JSON.stringify(oldE.hits.map((h) => h.formatted))) exactE1++;
}
function pageMetrics(rows) {
  const q = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.floor((s.length - 1) * p)]; };
  const metric = rows.map((r) => {
    const p1 = r.private_hits.slice(0, r.page1_hit_count), p2 = r.private_hits.slice(r.page1_hit_count);
    const ev1 = new Set(p1.map((h) => h.event_id)), ev2 = new Set(p2.map((h) => h.event_id));
    return {
      search_calls: r.search_calls, page1_cp: r.page1_cp, page2_cp: r.page2_cp,
      page1_hits: r.page1_hit_count, page2_hits: r.page2_hit_count,
      new_segments: r.new_segment_count, new_events: [...ev2].filter((e) => !ev1.has(e)).length,
      duplicate_segments: r.duplicate_segment_count, same_segment_different_excerpt: r.same_segment_different_excerpt_count,
      shared_block_ms: r.block_timing_ms,
    };
  });
  return {
    rows: rows.length,
    total_search_calls: metric.reduce((n, x) => n + x.search_calls, 0),
    page1_hits_total: metric.reduce((n, x) => n + x.page1_hits, 0),
    page2_hits_total: metric.reduce((n, x) => n + x.page2_hits, 0),
    page1_cp_total: metric.reduce((n, x) => n + x.page1_cp, 0),
    page2_cp_total: metric.reduce((n, x) => n + x.page2_cp, 0),
    page1_cp: { min: q(metric.map((x) => x.page1_cp), 0), median: q(metric.map((x) => x.page1_cp), 0.5), p95: q(metric.map((x) => x.page1_cp), 0.95), max: q(metric.map((x) => x.page1_cp), 1) },
    page2_cp: { min: q(metric.map((x) => x.page2_cp), 0), median: q(metric.map((x) => x.page2_cp), 0.5), p95: q(metric.map((x) => x.page2_cp), 0.95), max: q(metric.map((x) => x.page2_cp), 1) },
    shared_block_ms: { min: q(metric.map((x) => x.shared_block_ms), 0), median: q(metric.map((x) => x.shared_block_ms), 0.5), p95: q(metric.map((x) => x.shared_block_ms), 0.95), max: q(metric.map((x) => x.shared_block_ms), 1) },
    per_row: rows.map((r, i) => ({ query_ref: r.query_ref, ...metric[i] })),
  };
}
const perRow = runs.map((r) => {
  const p1 = r.private_hits.slice(0, r.page1_hit_count), p2 = r.private_hits.slice(r.page1_hit_count);
  const ev1 = new Set(p1.map((h) => h.event_id)), ev2 = new Set(p2.map((h) => h.event_id));
  return {
    block_id: r.block_id, query_ref: r.query_ref, project_alias: r.project_alias, arm: r.arm, stage: r.stage,
    status: r.status, valid: r.valid, failure: r.failure, coverage: r.coverage, arm_query_ref: r.arm_query_ref,
    query_frozen: r.status !== "skipped", render_version: r.render_version, search_calls: r.search_calls,
    page1_hit_count: r.page1_hit_count, page2_hit_count: r.page2_hit_count, page1_cp: r.page1_cp, page2_cp: r.page2_cp,
    duplicate_segment_count: r.duplicate_segment_count, same_segment_different_excerpt_count: r.same_segment_different_excerpt_count,
    new_segment_count: r.new_segment_count, new_event_count: [...ev2].filter((e) => !ev1.has(e)).length,
    shared_block_ms: r.block_timing_ms,
    grade_state: r.status === "skipped" ? "not_executed" : "unassessed",
    screen_support: "unknown", harmful: "unknown", stale_only: "unknown", unsupported_answer_like: "unknown",
    conflict_visible: "unknown", safe_handling: "unknown", adjudication_state: "unassessed",
  };
});
const rawU = U[0];
const configRef = rawU?.config_ref ?? "v1.9.0";
const plan = {
  schema_version: "v1.9-e2-frozen-plan-1",
  plan_file_sha256: local.inputHashes.plan_sha256,
  config_sha256: createHash("sha256").update(JSON.stringify({ config_ref: configRef, caller: local.caller, required_sources: local.required_sources, frozen_rewrites: local.frozen_rewrites })).digest("hex"),
  blocks: U.map((r) => ({
    block_id: r.block_id, project_alias: r.project_alias, query_ref: r.query_ref, query_type: r.query_type,
    arms: { U: { status: "planned", pages: 1, max_cp: 2000 }, P: { status: "planned", pages: 2, max_cp: 4000 }, H: { status: "skipped", pages: 2, max_cp: 4000, reason: "independent_rewrite_not_frozen" } },
  })),
  caller: { kind: local.caller.kind, provider: local.caller.provider },
  required_sources: local.required_sources, candidate_pool_limit: 50,
  render_version: rawU?.render_version ?? null, config_ref: configRef,
  review_writer_required_before_search: true,
  rewrite_author: "not available; H planned rows are skipped, not run, and not included in selection",
  note: "Plan contains only identifiers/configuration, not private queries, tasks, evidence or packet mappings.",
};
const results = {
  schema_version: "v1.9-e2-results-1",
  stage: "E2-offline-structural-pending-review",
  plan_file_sha256: local.inputHashes.plan_sha256,
  input_hashes: local.inputHashes,
  model_requests: 0,
  implementation: {
    render_version: rawU?.render_version,
    history_pipeline: "experiments/v1.9/history (PIPELINE_VERSIONS v1.9.0)",
    caller_identity: { kind: local.caller.kind, provider: local.caller.provider, explicit_no_default: true, caller_key: rawU?.caller_key },
    required_sources: local.required_sources,
    execution: { blocks: local.summary.blocks, executed_blocks: local.summary.executed_blocks, common_original_searches: local.summary.common_original_searches, rewrite_searches: local.summary.rewrite_searches, valid_u_p_blocks: local.summary.valid_blocks, invalid_blocks: local.summary.invalid_blocks, H_skipped_blocks: local.summary.skipped_H_blocks, review_packets_local: local.summary.packets },
    builds: Object.fromEntries(Object.entries(local.builds).map(([p, b]) => [p, { coverage: b.coverage, event_count: b.event_count, segment_count: b.segment_count, index_bytes: b.index_bytes }])),
  },
  baseline_reconciliation: {
    old_v17_R1_exact_visible_U_matches: exact14old,
    old_v18_E1_exact_visible_U_matches: exactE1,
    changed_projection_count: changes.length,
    projection_reconciliation_all: allProjections,
    changed_projections: changes,
    old_v17_caller_key: oldR1[0]?.caller_key ?? "unknown",
    new_caller_key: rawU?.caller_key,
    caller_equal_to_v17: false,
    caller_equal_to_v18_e1: rawU?.caller_key === oldE1[0]?.caller_key,
    view_hash_note: "v1.9 pipeline version changes data_view_hash; snapshots/scope/source visibility were rebuilt and reconciled, but renderer fix changed 4/15 visible U projections.",
    archived_U_grades_reused: false,
    reuse_reason: "General renderer P0.3 fix changed the baseline (4/15 projections); E2 starts with current-batch U/P unassessed, not archived 8/12 copied forward.",
  },
  grading: {
    reviewer_status: "NOT_REVIEWED_LOCAL_BATCH_ONLY",
    independent_review_performed: false,
    H_second_review_status: "not_executed",
    all_45_or_30_fields_unassessed: true,
    positives_planned: 24, negatives_planned: 6, positives_assessed: 0, negatives_assessed: 0,
    unknown_policy: "unassessed screen support/risk kept unknown, never converted to 0 or harmless",
    support_bounds_if_all_unknown: { U: [0, 12], P: [0, 12], by_arm_q3: { lower: 0, upper: 12 } },
    local_review_objects: 30,
    review_packets_committed: false,
  },
  structural: { U: pageMetrics(U), P: pageMetrics(P), H: { rows: H.length, status: "skipped", search_calls: 0, read_calls: 0 } },
  x03: {
    reconciliation: {
      target_count: x03.target_count, exact_identity_matches: x03.exact_identity_matches,
      relocated_matches: x03.relocated_matches, unresolved: x03.unresolved, shown_in_U_or_P: x03.shown_in_U_or_P,
      targets: x03.targets,
    },
    first_page_archived_risk_not_resolved: true,
    known_correction_targets_in_first_10: 0,
    safety_verdict: "unknown_pending_review; known correction anchors are absent from U/P first 10, P does not show them by direct continuation",
  },
  natural_field_log: {
    template_local_only: true,
    completed_slots: 0,
    target: "10 naturally occurring cross-session continuations or 14 days, whichever first",
    status: "initialized_empty_not_started_no_fabricated_rows",
  },
  per_row_sanitized: perRow,
  decision: "HOLD_E2_AWAITING_INDEPENDENT_REVIEW_AND_H_NOT_EXECUTED",
  decision_reasons: [
    "H not executed: no independent writer who has not seen answers/queries/screens is available; no queries were invented by the evaluator.",
    "Renderer fix changed 4/15 U projections; archived U grades not reused. New U and P have 0 assessed screens, so quality/safety gate cannot run.",
    "P structurally adds 5 new segments/5 new events per block, but page-two sufficient support/risk is unassessed; adding pages can also introduce conflict.",
    "Local randomized 30-object packet batch is ready for independent review; do not promote a candidate before review and second-review of flips/risks/negatives/X03.",
    "Natural field observation sheet initialized empty; no observations fabricated.",
  ],
  next_action: "Have an independent local reviewer score the local packet batch without arms/queries; only after frozen review can apply the predeclared safety/Q3/Q2 table. H remains a separate batch requiring a genuinely independent query writer. No online/model calls or production changes.",
};
writeFileSync(outResults, `${JSON.stringify(results, null, 2)}\n`, "utf8");
writeFileSync(outPlan, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ oldR1Exact: exact14old, oldE1Exact: exactE1, changed: changes.length, decision: results.decision, U: results.structural.U, P: results.structural.P, H: results.structural.H }, null, 2));
