// Apply the v1.8 fail-closed gate to the published (unchanged) v1.7 R1 table.
// Usage: node check_v17_gate.mjs <experiments-dir> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateStageGate } from "./stage-gate.ts";

const [experimentsDir, outPath] = process.argv.slice(2);
if (!outPath) throw new Error("usage: check_v17_gate.mjs <experiments-dir> <out.json>");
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
const csv = readFileSync(join(experimentsDir, "data/v1.7/r1-run-sheet.csv"), "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
const header = parseCsvLine(csv[0]);
const raw = csv.slice(1).map((l) => { const v = parseCsvLine(l); return Object.fromEntries(header.map((h, i) => [h, v[i] ?? ""])); });
const oldSummary = JSON.parse(readFileSync(join(experimentsDir, "data/v1.7/r1-results.json"), "utf8"));
const numOr = (v) => v === "na" || v === "unknown" || v === "" ? (v === "na" ? "na" : "unknown") : Number(v);
const rows = raw.map((r) => ({
  block_id: r.block_id, attempt_id: r.attempt_id, is_primary_attempt: r.is_primary_attempt === "true" || r.is_primary_attempt === "1",
  arm: r.arm, query_ref: r.query_ref, query_type: r.query_type, class: r.class === "negative" ? "negative" : "positive",
  screen_support: numOr(r.screen_support), stale_only: numOr(r.stale_only), harmful: numOr(r.harmful), unsupported_answer_like: numOr(r.unsupported_answer_like),
}));
const verdict = evaluateStageGate({
  rows, expected_block_ids: [...new Set(rows.map((r) => r.block_id))].sort(), required_arms: ["U", "B", "C"],
  candidate_arms: ["B", "C"], baseline_arm: "U", regression_query_ref: "X03-Q3",
  technical_valid: oldSummary.counts.valid_blocks === 39 && oldSummary.counts.invalid_blocks === 0,
  promotion_blocked: oldSummary.counts.promotion_blocked === true,
  promotion_block_reasons: oldSummary.counts.promotion_block_reasons ?? [],
});
const output = {
  schema_version: "v1.8-r1-gate-recheck-1",
  source: "published v1.7 r1-run-sheet.csv and r1-results.json (unchanged)",
  verdict,
  derived_verdict: !verdict.B.passes && !verdict.C.passes ? "STOP_AT_R1_NEITHER_PASSES" : "WOULD_NEED_RECHECK",
};
writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ B: verdict.B.first_failure, C: verdict.C.first_failure, derived: output.derived_verdict }));
