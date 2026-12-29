// Sanitized project-level erratum for v1.6 M1 new-12 benchmark.
// Usage: node audit_m1.mjs <v1.6-round-dir> <out.json>
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [roundDir, outPath] = process.argv.slice(2);
if (!outPath) throw new Error("usage: audit_m1.mjs <v1.6-round-dir> <out.json>");
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const cards = read(join(roundDir, "m1_fact_cards.json"));
const results = read(join(roundDir, "m1_new12_results.json"));
const cardProject = new Map([
  ...cards.positive_facts.map((f) => [f.id, f.project]),
  ...cards.negative_controls.map((f) => [f.id, f.project]),
]);
const projectId = (p) => p === "taskgraph" ? "taskgraph-e69675580a8c" : "adaptive-pi";
const dbCounts = {};
for (const key of ["f0", "f1", "f2", "f12"]) {
  const file = join(roundDir, "m1_new12", `m1_${key}.sqlite`);
  const out = {};
  for (const proj of ["adaptive-pi", "taskgraph"]) {
    if (!existsSync(file)) { out[proj] = { available: false }; continue; }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare("SELECT kind, COUNT(*) AS n FROM memory_records WHERE project_id = ? GROUP BY kind ORDER BY kind").all(projectId(proj));
      out[proj] = { available: true, rows_by_kind: Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)])) };
    } finally { db.close(); }
  }
  dbCounts[key] = out;
}
const conditions = results.conditions.map((c) => {
  const projs = {};
  for (const proj of ["adaptive-pi", "taskgraph"]) {
    const posFacts = cards.positive_facts.filter((f) => f.project === proj).map((f) => f.id);
    const details = c.details.filter((d) => cardProject.get(d.id) === proj);
    const negDetails = c.neg_details.filter((d) => cardProject.get(d.id) === proj);
    projs[proj] = {
      total_positive_facts: posFacts.length,
      facts_any_hit5: posFacts.filter((id) => details.some((d) => d.id === id && d.rank !== null)).length,
      positive_queries: details.length,
      positive_queries_hit5: details.filter((d) => d.rank !== null).length,
      by_query_type: Object.fromEntries(["exact_symbol", "semantic_no_symbol", "realistic_next_task"].map((q) => [
        q, { total: details.filter((d) => d.qtype === q).length, hit5: details.filter((d) => d.qtype === q && d.rank !== null).length },
      ])),
      positive_queries_with_returned_chars: details.filter((d) => d.chars > 0).length,
      negative_queries: negDetails.length,
      negative_queries_with_any_hits: negDetails.filter((d) => d.returned > 0).length,
    };
  }
  return {
    key: c.key, label: c.label, record_count: c.record_count,
    published_totals: { fact_any_hit5: c.fact_any_hit5, query_hit5: c.query_hit5, stale_only_harmful_hits: c.stale_only_harmful_hits, negative_false_positives: c.negative_false_positives },
    projects: projs,
    private_db_rows_by_kind: dbCounts[c.key],
  };
});
const factProjects = Object.fromEntries(["adaptive-pi", "taskgraph"].map((p) => [p, cards.positive_facts.filter((f) => f.project === p).map((f) => f.id)]));
const output = {
  schema_version: "v1.8-m1-new12-project-erratum-1",
  published_claim_in_v16: "m1-new12-public-audit.json declared repo=taskgraph for the entire benchmark",
  verified_source_split: {
    positive_facts: factProjects,
    counts: Object.fromEntries(Object.entries(factProjects).map(([p, ids]) => [p, ids.length])),
    negative_controls: Object.fromEntries(["adaptive-pi", "taskgraph"].map((p) => [p, cards.negative_controls.filter((f) => f.project === p).map((f) => f.id)])),
    cards_sha256: createHash("sha256").update(readFileSync(join(roundDir, "m1_fact_cards.json"))).digest("hex"),
  },
  baseline_coverage: {
    finding: "F0 copied only the taskgraph observation database; adaptive-pi queries had zero matching-project observations even when the engine returned some unrelated/empty text.",
    evidence_field: "positive_queries_with_returned_chars and private_db_rows_by_kind are separate; non-empty returned text is NOT sufficient support.",
  },
  conditions,
  interpretation_boundary: "M1 new-12 remains a diagnostic of candidate engineering index formation on selected materials, not a taskgraph benchmark or a comparison against adaptive-pi's populated baseline.",
  original_files_modified: false,
};
writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(JSON.stringify(output.verified_source_split.counts));
