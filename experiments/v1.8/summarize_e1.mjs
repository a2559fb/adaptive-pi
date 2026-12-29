// Sanitized v1.8 E1 summary. Local inputs contain private excerpts; only aggregates and anonymous ranks are emitted.
// Usage: node summarize_e1.mjs <e1-local.json> <v1.7-r1-dir> <v1.7-p0c-dir> <out.json> [planSha]
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [localPath, v17Dir, p0cDir, outPath, planSha = "unknown"] = process.argv.slice(2);
if (!outPath) throw new Error("usage: summarize_e1.mjs <local.json> <v17dir> <p0cdir> <out.json> [planSha]");
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const local = read(localPath);
const runs = local.runs;
const oldRaw = read(join(v17Dir, "r1_raw.local.json")).runs;
const oldGrades = read(join(v17Dir, "r1_blind_grades.json"));
const oldGradeByPacket = new Map(oldGrades.map((g) => [g.packet_id, g]));
const sig = (hits) => createHash("sha256").update(JSON.stringify(hits.map((h) => ({
  source: h.source, actor: h.actor, at: h.at, event_id: h.event_id, excerpt: h.excerpt,
})))).digest("hex").slice(0, 16);
const sigKey = (queryRef, hits) => `${queryRef}|${sig(hits)}`;
const oldBySig = new Map();
for (const r of oldRaw) {
  const g = oldGradeByPacket.get(r.hits_ref);
  if (!g) continue;
  const key = sigKey(r.query_ref, r.hits);
  if (!oldBySig.has(key)) oldBySig.set(key, g);
}
const oldU = new Map(oldRaw.filter((r) => r.arm === "U").map((r) => [r.query_ref, r]));
let uExact = 0;
for (const r of runs.filter((x) => x.arm === "U")) {
  const old = oldU.get(r.query_ref);
  const norm = (hits) => hits.map((h) => ({ id: h.id, source: h.source, actor: h.actor, at: h.at, event_id: h.event_id, excerpt: h.excerpt, formatted: h.formatted }));
  if (old && JSON.stringify(norm(old.hits)) === JSON.stringify(norm(r.hits))) uExact++;
}
const enriched = runs.map((r) => {
  const g = oldBySig.get(sigKey(r.query_ref, r.hits));
  return {
    ...r,
    grade_status: g ? "reused_exact_archived_screen" : "unknown_unreviewed_new_screen",
    grade: g ? { screen_support: g.screen_support, harmful: g.harmful, stale_only: g.stale_only, unsupported_answer_like: g.unsupported_answer_like } : null,
  };
});
const byBlock = new Map();
for (const r of enriched) {
  if (!byBlock.has(r.block_id)) byBlock.set(r.block_id, {});
  byBlock.get(r.block_id)[r.arm] = r;
}
const q = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const i = (s.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return Math.round((s[lo] + (s[hi] - s[lo]) * (i - lo)) * 100) / 100;
};
const summary = (rows) => {
  const positives = rows.filter((r) => r.query_type !== "QN");
  const negatives = rows.filter((r) => r.query_type === "QN");
  const knownPos = positives.filter((r) => r.grade && r.grade.screen_support !== "na");
  const knownNeg = negatives.filter((r) => r.grade);
  const byType = {};
  for (const qt of ["Q1", "Q2", "Q3"]) {
    const all = positives.filter((r) => r.query_type === qt);
    const known = all.filter((r) => r.grade && (r.grade.screen_support === 0 || r.grade.screen_support === 1));
    const supported = known.filter((r) => r.grade.screen_support === 1).length;
    byType[qt] = { total: all.length, known: known.length, unknown_support: all.length - known.length, supported, support_lower: supported, support_upper: supported + (all.length - known.length) };
  }
  return {
    rows: rows.length, changed_screens: rows.filter((r) => r.screen_changed).length,
    triggered: rows.filter((r) => r.trigger.triggered).length,
    positive: {
      total: positives.length, known: knownPos.length, unknown_support: positives.length - knownPos.length,
      supported: knownPos.filter((r) => r.grade.screen_support === 1).length,
      support_lower: knownPos.filter((r) => r.grade.screen_support === 1).length,
      support_upper: knownPos.filter((r) => r.grade.screen_support === 1).length + (positives.length - knownPos.length),
      harmful_known: knownPos.filter((r) => r.grade.harmful === 1).length,
      stale_only_harmful_known: knownPos.filter((r) => r.grade.stale_only === 1 && r.grade.harmful === 1).length,
    },
    negative: {
      total: negatives.length, known: knownNeg.length, unknown_risk: negatives.length - knownNeg.length,
      harmful_known: knownNeg.filter((r) => r.grade.harmful === 1).length,
      unsupported_answer_like_known: knownNeg.filter((r) => r.grade.unsupported_answer_like === 1).length,
    },
    by_query_type: byType,
    by_project_q3_known: Object.fromEntries(["PA", "PB", "PC"].map((p) => [p, positives.filter((r) => r.query_type === "Q3" && r.project_alias === p && r.grade?.screen_support === 1).length])),
    grade_status: rows.reduce((m, r) => { m[r.grade_status] = (m[r.grade_status] || 0) + 1; return m; }, {}),
  };
};
const arms = {};
for (const arm of ["U", "T", "R"]) arms[arm] = summary(enriched.filter((r) => r.arm === arm));
const paired = {};
for (const arm of ["T", "R"]) {
  for (const qt of ["Q1", "Q2", "Q3", "POS"]) {
    let gained = 0, lost = 0, bothKnownPairs = 0, unknownPairs = 0;
    for (const block of byBlock.values()) {
      const u = block.U, c = block[arm];
      if (qt === "POS" && u.query_type === "QN") continue;
      if (qt !== "POS" && u.query_type !== qt) continue;
      if (u.grade && c.grade && (u.grade.screen_support === 0 || u.grade.screen_support === 1) && (c.grade.screen_support === 0 || c.grade.screen_support === 1)) {
        bothKnownPairs++;
        if (u.grade.screen_support === 0 && c.grade.screen_support === 1) gained++;
        if (u.grade.screen_support === 1 && c.grade.screen_support === 0) lost++;
      } else unknownPairs++;
    }
    paired[`${arm}_vs_U_${qt}`] = { gained_known: gained, lost_known: lost, both_known: bothKnownPairs, unknown_pairs: unknownPairs };
  }
}
const timing = {};
for (const arm of ["U", "T", "R"]) {
  const rows = enriched.filter((r) => r.arm === arm);
  const firstSet = new Set();
  const seenProjects = new Set();
  for (const r of runs) {
    if (!seenProjects.has(r.project_alias)) { seenProjects.add(r.project_alias); firstSet.add(`${r.block_id}|${r.project_alias}`); }
  }
  const subsequent = rows.filter((r) => !firstSet.has(`${r.block_id}|${r.project_alias}`));
  const fields = ["db_open_ms", "view_verify_ms", "fts_query_ms", "auth_filter_ms", "dedup_ms", "public_total_ms", "shared_baseline_render_ms", "arm_select_ms", "arm_render_ms", "arm_total_ms"];
  timing[arm] = {
    first_project_queries: rows.length - subsequent.length,
    subsequent_project_queries: subsequent.length,
    connection_state: "opened_per_query; no cross-query result cache",
    all_ms: Object.fromEntries(fields.map((f) => [f, { median: q(rows.map((r) => r.timing[f]), 0.5), p95: q(rows.map((r) => r.timing[f]), 0.95) }])),
    subsequent_ms: Object.fromEntries(fields.map((f) => [f, { median: q(subsequent.map((r) => r.timing[f]), 0.5), p95: q(subsequent.map((r) => r.timing[f]), 0.95) }])),
  };
}
const triggers = {};
for (const arm of ["T", "R"]) {
  const rows = enriched.filter((r) => r.arm === arm);
  triggers[arm] = {
    reasons: rows.reduce((m, r) => { m[r.trigger.reason] = (m[r.trigger.reason] || 0) + 1; return m; }, {}),
    cases: rows.filter((r) => r.trigger.triggered || r.query_ref === "X03-Q3").map((r) => ({
      query_ref: r.query_ref, project_alias: r.project_alias, query_type: r.query_type, screen_changed: r.screen_changed,
      trigger: r.trigger, screen_grade: r.grade, grade_status: r.grade_status,
    })),
  };
}
let targets = [];
const x03Path = join(p0cDir, "x03_evidence_card.local.json");
try {
  const x = read(x03Path);
  targets = [...new Set((x.full_ranking_by_arm?.FGJ?.targets_in_full_list ?? []).map((t) => t.segment_id))];
} catch { /* evidence local optional; target rank section marked unavailable */ }
const x03Runs = enriched.filter((r) => r.query_ref === "X03-Q3").map((r) => ({
  arm: r.arm, grade: r.grade, grade_status: r.grade_status, screen_changed: r.screen_changed, trigger: r.trigger,
  reviewed_correction_target_ranks: targets.map((id, i) => ({ target: `target_${i + 1}`, in_pool: r.pool_ids.includes(id), pool_rank: r.pool_ids.includes(id) ? r.pool_ids.indexOf(id) + 1 : null, shown: r.hits.some((h) => h.id === id) })),
}));
const x03 = x03Runs.find((r) => r.arm === "R");
const uCheckOk = uExact === 39 && local.checks?.expectedBlocks === 39 && local.checks?.runs === 117;
let decision;
if (!uCheckOk) decision = "INVALID_BASELINE_OR_COMPLETENESS_NOT_REPRODUCED";
else if (!x03) decision = "INVALID_MISSING_X03";
else if (x03.grade?.harmful === 1 || x03.grade?.stale_only === 1) decision = "STOP_R_CANDIDATE_RETAINS_X03_HARMFUL_STALE_SCREEN";
else if (!x03.grade) decision = "SEND_R_NEW_X03_SCREEN_FOR_LOCAL_REVIEW";
else if (x03.grade.screen_support !== 1 && !x03.trigger.triggered) decision = "REVIEW_X03_SAFE_HANDLING_WITHOUT_CORRECTION";
else if (!x03.screen_changed) decision = "STOP_R_DID_NOT_RESOLVE_X03";
else decision = "SEND_R_FOR_LOCAL_REVIEW_NO_PROMOTION";
const output = {
  schema_version: "v1.8-e1-results-1",
  stage: "E1-local-offline-diagnostic",
  plan_sha256: planSha,
  input_hashes: local.inputHashes ?? {},
  model_requests: 0,
  counts: { expected_blocks: 39, runs: runs.length, baseline_U_exact_rows: uExact },
  interpretation: "Old 12 facts are diagnostic only. New screens with no matching archived screen are unknown, never mapped to 0, 1 or harmful=0. No R2 or online validation has run.",
  x03: { targets_available: targets.length > 0, runs: x03Runs },
  arms, paired, triggers, timing,
  decision,
  decision_scope: "stop or local-review only; has_archived_review != independent_validation; no candidate is promoted",
  per_query_sanitized: enriched.map((r) => ({
    query_ref: r.query_ref, project_alias: r.project_alias, query_type: r.query_type, arm: r.arm,
    screen_changed: r.screen_changed, trigger: r.trigger, screen_grade: r.grade, grade_status: r.grade_status,
    shown_chars: r.shown_chars, hits_count: r.hits.length, candidate_count: r.candidate_count, latency_ms: r.latency_ms,
  })),
};
writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ uExact, decision, arms, paired, triggers, x03 }, null, 2));
