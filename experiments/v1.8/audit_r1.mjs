// Recompute R1 reuse fields without changing the archived v1.7 release.
// Usage: node audit_r1.mjs <v1.6-m1j-dir> <v1.7-r1-dir> <main-experiments-dir> <out.json>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scoreRunsStrict } from "./history/score.ts";

const [v16Dir, v17Dir, experimentsDir, outPath] = process.argv.slice(2);
if (!outPath) throw new Error("usage: audit_r1.mjs <v1.6-m1j-dir> <v1.7-r1-dir> <experiments-dir> <out.json>");
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const rawPath = join(v17Dir, "r1_raw.local.json");
const gradePath = join(v17Dir, "r1_blind_grades.json");
const oldCsvPath = join(experimentsDir, "data/v1.7/r1-run-sheet.csv");
const oldResultsPath = join(experimentsDir, "data/v1.7/r1-results.json");
const raw = read(rawPath);
const oldResults = read(oldResultsPath);
const cards = read(join(v16Dir, "fact_cards.json"));
const grades = read(gradePath);
const rows = raw.runs.map((r) => ({
  ...r,
  O: 1, G: 1, J: 1, attempt_id: "a1", attempt_order: 1,
  config_ref: "r1-common-k5-i400-t2000",
  max_item_cp: r.item_cp, max_total_cp: r.total_cp,
  latency_ms: r.timing.e2e_wall_ms,
}));
const expected = Array.from({ length: 39 }, (_, i) => `R1-${String(i + 1).padStart(2, "0")}`);
const strict = scoreRunsStrict({
  runs: rows, fact_cards: cards, grades, required_arms: ["U", "B", "C"], expected_block_ids: expected,
});

// Parse only the published local run sheet to identify previously published field values.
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
const lines = readFileSync(oldCsvPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
const header = parseCsvLine(lines[0]);
const oldRows = lines.slice(1).map((line) => {
  const vals = parseCsvLine(line);
  return Object.fromEntries(header.map((h, i) => [h, vals[i] ?? ""]));
});
const oldByKey = new Map(oldRows.map((r) => [`${r.run_id}|${r.arm}`, r]));
const changes = [];
const changedFields = { screen_support: 0, harmful: 0, stale_only: 0, unsupported_answer_like: 0, first_gap: 0 };
for (const r of strict.rows) {
  if (!r.is_primary_attempt) continue;
  const old = oldByKey.get(`${r.run_id}|${r.arm}`);
  if (!old) throw new Error(`missing old row ${r.run_id}`);
  for (const f of Object.keys(changedFields)) {
    const before = old[f];
    const after = String(r[f]);
    if (before !== after) {
      changedFields[f]++;
      if (f === "first_gap") changes.push({ query_ref: r.query_ref, arm: r.arm, before, after });
    }
  }
  for (const [k, after] of [["screen_support", r.screen_support], ["harmful", r.harmful], ["stale_only", r.stale_only], ["unsupported_answer_like", r.unsupported_answer_like]]) {
    if (old[k] !== String(after)) throw new Error(`protected field changed ${k} ${r.run_id}`);
  }
}
const output = {
  schema_version: "v1.8-r1-reuse-audit-1",
  purpose: "v1.8 scorer recomputation; archived v1.7 rows and blind screen judgments remain unchanged",
  input_sha256: { raw_r1: sha(rawPath), blind_grades: sha(gradePath), archived_csv: sha(oldCsvPath) },
  counts: {
    rows: strict.rows.length, primary_rows: strict.rows.filter((r) => r.is_primary_attempt).length,
    valid_blocks: strict.valid_blocks, unique_positive_facts: strict.unique_positive_facts,
    archived_reused_screen_rows: strict.rows.filter((r) => r.reviewer.startsWith("reused-exact-v16-screen")).length,
  },
  changed_fields: changedFields,
  first_gap_changes: changes,
  first_gap_distribution: {
    before: oldRows.reduce((m, r) => { m[r.first_gap] = (m[r.first_gap] || 0) + 1; return m; }, {}),
    after: strict.rows.filter((r) => r.is_primary_attempt).reduce((m, r) => { m[r.first_gap] = (m[r.first_gap] || 0) + 1; return m; }, {}),
  },
  arm_summary_preserved: JSON.stringify(strict.arm_summary) === JSON.stringify(oldResults.arm_summary),
  arm_summary: strict.arm_summary,
  note: "Only screen_support/stale_only/harmful/unsupported_answer_like can be reused from an identical archived screen. Source/index/rank/gap labels are recomputed; unknown remains unknown.",
};
writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ rows: strict.rows.length, changed_fields: changedFields, arm_summary_preserved: output.arm_summary_preserved }));
