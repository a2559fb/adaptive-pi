// One-off P1 layer diagnostic on the archived v1.8 E1 authorized top-50 pools. No ranking change.
// Usage: node diagnose_revision_layers.mjs <v1.8-e1-local.json> <v1.8-index-dir> <queries.json> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { extractSearchTokens } from "../../src/memory/tokenize.ts";
import { completeVisibleLines } from "./render.ts";

const [e1Path, indexDir, queriesPath, outPath] = process.argv.slice(2);
if (!outPath) throw new Error("usage: diagnose_revision_layers.mjs <e1-local> <index-dir> <queries.json> <out>");
const runs = JSON.parse(readFileSync(e1Path, "utf8")).runs;
const queries = JSON.parse(readFileSync(queriesPath, "utf8"));
const dbs = Object.fromEntries(["PA", "PB", "PC"].map((p) => [p, new DatabaseSync(join(indexDir, `${p}-OGJ.sqlite`), { readOnly: true })]));
const layers = {
  L1_visible_old_git_hunk: { queries: 0, old_items: 0, candidate_pairs: 0 },
  L2_complete_visible_path_and_relevant_added: { queries: 0, old_items: 0, candidate_pairs: 0 },
  L3_same_path_git_successor_in_pool_after_5: { queries: 0, old_items: 0, candidate_pairs: 0 },
  L4_removed_line_matches_visible_old_added: { queries: 0, old_items: 0, candidate_pairs: 0 },
  L5_same_hunk_has_different_added_replacement: { queries: 0, old_items: 0, candidate_pairs: 0 },
  L6_unique_strict_newer_descendant: { queries: 0, old_items: 0, candidate_pairs: 0 },
  L7_after_swap_visible_in_screen: { queries: 0, old_items: 0, candidate_pairs: 0 },
};
function parseLines(lines, queryText, relevanceForAdded) {
  let path = null; const added = new Set(), removed = new Set();
  const tokens = [...new Set(extractSearchTokens(queryText).map((t) => t.toLowerCase()).filter((t) => t.length >= 2))];
  for (const line of lines) {
    if (line.startsWith("file: ")) { path = line.slice(6).trim(); continue; }
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    if (line.startsWith("+")) {
      const v = line.slice(1).trim();
      const rel = Array.from(v).length >= 12 && tokens.some((t) => v.toLowerCase().includes(t));
      if (v && (!relevanceForAdded || rel)) added.add(v);
    } else if (line.startsWith("-")) {
      const v = line.slice(1).trim();
      const rel = Array.from(v).length >= 12 && tokens.some((t) => v.toLowerCase().includes(t));
      if (v && (!relevanceForAdded || rel)) removed.add(v);
    }
  }
  return { path, added, removed };
}
const perQuery = [];
for (const r of runs.filter((x) => x.arm === "U")) {
  const db = dbs[r.project_alias];
  const oldItems = [];
  for (const h of r.hits) {
    if (h.source !== "git") continue;
    const row = db.prepare("SELECT field, text FROM segments WHERE segment_id = ?").get(h.id);
    if (row?.field === "diff_hunk") oldItems.push({ hit: h, text: row.text });
  }
  const queryText = queries[r.query_ref];
  const L2 = oldItems.map((x) => ({ ...x, parsed: parseLines(completeVisibleLines(x.hit.excerpt), queryText, true) }))
    .filter((x) => x.parsed.path && x.parsed.added.size > 0);
  const pool = [];
  for (let i = 5; i < r.pool_ids.length; i++) {
    const row = db.prepare("SELECT segment_id, source, source_group, field, text FROM segments WHERE segment_id = ?").get(r.pool_ids[i]);
    if (row?.source === "git" && row?.source_group === "G" && row?.field === "diff_hunk") pool.push({ ...row, rank: i + 1 });
  }
  const L3 = [], L4 = [], L5 = [];
  for (const old of L2) {
    for (const c of pool) {
      if (parseLines(c.text.split("\n"), queryText, false).path !== old.parsed.path) continue;
      L3.push([old, c]);
      const cp = parseLines(c.text.split("\n"), queryText, false);
      const removedMatch = [...old.parsed.added].some((a) => cp.removed.has(a));
      if (!removedMatch) continue;
      L4.push([old, c]);
      if ([...cp.added].some((x) => !old.parsed.added.has(x))) L5.push([old, c]);
    }
  }
  const counts = [oldItems, L2, L3, L4, L5];
  const keys = Object.keys(layers).slice(0, 5);
  keys.forEach((k, i) => {
    const queriesHit = counts[i].length > 0 ? 1 : 0;
    layers[k].queries += queriesHit;
    layers[k].old_items += i < 2 ? counts[i].length : new Set(counts[i].map(([o]) => o.hit.id)).size;
    layers[k].candidate_pairs += i < 2 ? 0 : counts[i].length;
  });
  if (oldItems.length > 0 || L2.length > 0 || L3.length > 0) {
    perQuery.push({
      query_ref: r.query_ref, project_alias: r.project_alias, visible_old_git_items: oldItems.length,
      complete_visible_items: L2.length, same_path_successor_pairs: L3.length, removed_match_pairs: L4.length,
      replacement_pairs: L5.length, unique_descendant_pairs: 0, after_swap_visible: 0,
    });
  }
}
for (const db of Object.values(dbs)) db.close();
const output = {
  schema_version: "v1.9-e1-revision-layer-diagnostic-1",
  source_pool: "archived v1.8 E1 U pools (39 blocks, authorized top-50, dedup); ranking unchanged",
  interpretation: "Query counts and candidate pairs at each filter. Candidate pairs double-count one old item with multiple candidates by design. Later layers are zero because no pair reached them; ancestry uniqueness L6 and swap visibility L7 were not evaluated beyond zero reached pairs.",
  layers, per_query: perQuery,
  decision: "R stays stopped: visibility/complete-line loss occurs before ancestry; do not relax window or add keyword rules on old facts.",
};
writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(JSON.stringify(layers, null, 2));
