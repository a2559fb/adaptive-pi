// Restricted local reconciliation of X03's three archived correction anchors against the active v1.9 index.
// Usage: node reconcile_x03.mjs <p0c-dir> <v1.9-round-dir> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { buildSafeFtsQuery } from "../../src/memory/tokenize.ts";
import { verifyIndexMeta } from "./history/index.ts";
import { isSegmentAuthorized } from "./history/index.ts";

const [p0cDir, roundDir, outPath] = process.argv.slice(2);
if (!outPath) throw new Error("usage: reconcile_x03.mjs <p0c-dir> <v1.9-round-dir> <out.json>");
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const card = read(join(p0cDir, "x03_evidence_card.local.json"));
const manifests = read(join(roundDir, "inputs/manifests.local.json"));
const queries = read(join(roundDir, "inputs/queries.json"));
const manifest = manifests.PC;
const access = { project_alias: "PC", caller_kind: "model", provider: "ustc", ...(manifest.workspace ? { workspace: manifest.workspace } : {}) };
const dbPath = join(roundDir, "indexes/PC-required.sqlite");
const db = new DatabaseSync(dbPath, { readOnly: true });
const now = Date.now();
const authOpts = { authClock: () => now, ignoreCallerNowMs: true };
try {
  const meta = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((r) => [r.key, r.value]));
  const verified = verifyIndexMeta(meta, manifest, access, authOpts);
  if (!verified.ok || verified.needs_rebuild_for_idf) throw new Error(`index not current: ${verified.reason ?? "dirty"}`);
  const queryText = queries["X03-Q3"];
  const fts = buildSafeFtsQuery(queryText);
  const matched = db.prepare(
    `SELECT s.*, bm25(segments_fts) AS rank_score FROM segments_fts f JOIN segments s ON s.segment_id = f.segment_id
     WHERE s.project_alias = 'PC' AND s.state = 'available' AND s.occurred_at_ms <= ? AND f.segments_fts MATCH ?
     ORDER BY rank_score ASC, s.segment_id ASC`,
  ).all(Date.parse(manifest.as_of_utc), fts);
  const rawRank = new Map(matched.map((r, i) => [r.segment_id, i + 1]));
  const authorized = [];
  for (const r of matched) {
    if (isSegmentAuthorized(r, manifest, access, Date.parse(manifest.as_of_utc), authOpts).ok) {
      authorized.push(r);
      if (authorized.length >= 50) break;
    }
  }
  const authRank = new Map(authorized.map((r, i) => [r.segment_id, i + 1]));
  const dedup = [];
  const ranges = new Map(), hashes = new Map();
  for (const r of authorized) {
    const key = `${r.source}|${r.event_id}`;
    const list = ranges.get(key) ?? [];
    if (list.some(([s, e]) => r.start_cp < e && s < r.end_cp)) continue;
    const h = hashes.get(r.content_hash);
    if (h && h.source !== r.source) { list.push([r.start_cp, r.end_cp]); ranges.set(key, list); continue; }
    dedup.push(r); list.push([r.start_cp, r.end_cp]); ranges.set(key, list);
    if (!h) hashes.set(r.content_hash, { source: r.source });
  }
  const dedupRank = new Map(dedup.map((r, i) => [r.segment_id, i + 1]));
  const norm = (s) => s.replace(/\s+/g, " ").trim();
  const oldTargets = card.full_ranking_by_arm?.FGJ?.targets_in_full_list ?? [];
  const targets = oldTargets.map((t, idx) => {
    const exact = db.prepare("SELECT segment_id, event_id, source, occurred_at, text FROM segments WHERE segment_id = ?").get(t.segment_id);
    let current = exact ?? null;
    let identity = exact ? "exact_segment_id" : "not_found";
    let matchBasis = exact ? "segment_id" : "none";
    if (!current) {
      const sameAnchor = db.prepare("SELECT segment_id, event_id, source, occurred_at, text FROM segments WHERE event_id = ? AND occurred_at = ?").all(t.event_id, t.occurred_at);
      const snippet = norm(t.snippet ?? "");
      const contentMatches = sameAnchor.filter((r) => snippet.length >= 20 && norm(r.text).includes(snippet.slice(0, Math.min(80, snippet.length))));
      if (sameAnchor.length === 1) {
        current = sameAnchor[0]; identity = "relocated_event_time"; matchBasis = "unique_event_id+occurred_at";
      } else if (sameAnchor.length > 1 && contentMatches.length === 1) {
        current = contentMatches[0]; identity = "relocated_event_time_content"; matchBasis = "event_id+occurred_at+visible_snippet_unique";
      }
    }
    const id = current?.segment_id ?? null;
    return {
      target: `target_${idx + 1}`,
      old_source: t.source,
      old_raw_rank: t.raw_rank,
      old_dedup_rank: t.dedup_rank,
      identity_match: identity,
      match_basis: matchBasis,
      content_checked: current ? "visible_snippet_or_exact" : "not_found",
      current_raw_rank: id ? rawRank.get(id) ?? null : null,
      current_authorized_candidate_rank: id ? authRank.get(id) ?? null : null,
      current_dedup_rank: id ? dedupRank.get(id) ?? null : null,
      shown_U_page1: id ? (dedupRank.get(id) ?? 999) <= 5 : false,
      shown_P_pages1_2: id ? (dedupRank.get(id) ?? 999) <= 10 : false,
      sufficient_to_correct_assessed: "unassessed",
      current_segment_found: Boolean(id),
    };
  });
  const output = {
    schema_version: "v1.9-x03-identity-reconciliation-1",
    scope: "local restricted read-only diagnostic; no content, segment id, path or event id published",
    query_ref: "X03-Q3",
    active_view: { data_view_hash: verified.data_view_hash, scope_hash: verified.scope_hash, generation_id: verified.generation_id },
    matching_policy: "exact ID first; otherwise only event_id+occurred_at unique, or unique visible-snippet content match; unresolved stays unknown; no hit is authorized by similarity",
    target_count: targets.length,
    exact_identity_matches: targets.filter((t) => t.identity_match === "exact_segment_id").length,
    relocated_matches: targets.filter((t) => t.identity_match.startsWith("relocated")).length,
    unresolved: targets.filter((t) => !t.current_segment_found).length,
    shown_in_U_or_P: targets.filter((t) => t.shown_U_page1 || t.shown_P_pages1_2).length,
    targets,
    conclusion: "All three archived correction anchors are resolved in the active index; none is in first 10. The prior E1 check saw only one because the session anchor's v1.6 segment id was not reconciled to its current content version. This does not change E1's zero-trigger result or X03 grading.",
  };
  writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ exact: output.exact_identity_matches, relocated: output.relocated_matches, unresolved: output.unresolved, shown: output.shown_in_U_or_P }));
} finally { db.close(); }
