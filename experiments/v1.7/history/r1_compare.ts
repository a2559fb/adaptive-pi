import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildSafeFtsQuery, extractSearchTokens } from "../../../src/memory/tokenize.ts";
import {
  buildAuthorizedHistoryIndex,
  isSegmentAuthorized,
  verifyIndexMeta,
  type BuildIndexResult,
  type SegmentAuthRow,
} from "./index.ts";
import {
  normalizeCallerKey,
  resolveAuthNowMs,
  type AccessContext,
  type AuthClock,
  type CoverageStatus,
  type SourceGroup,
  type SourceManifest,
} from "./manifest.ts";
import type { SearchHit } from "./search.ts";
import { toCodePoints } from "./segments.ts";

export type R1Arm = "U" | "B" | "C";

export const R1_RANKER_VERSIONS: Record<R1Arm, string> = {
  U: "v1.7-r1-U-unified-bm25",
  B: "v1.7-r1-B-source-rank-merge",
  C: "v1.7-r1-C-gj-reserve-unified-fill",
};

export interface R1PlanRow {
  stage: "R1" | "R2";
  block_id: string;
  run_id: string;
  order_in_block: number;
  arm: string;
  resolved_arm: string;
  gate: string;
  status: string;
  fact_id: string;
  category: string;
  query_type: "Q1" | "Q2" | "Q3" | "QN";
  query_ref: string;
  project_alias: string;
  snapshot_ref: string;
  as_of_utc: string;
  ranker_version: string;
  top_k: number;
  item_cp: number;
  total_cp: number;
}

export interface R1PlanValidationResult {
  valid: boolean;
  rows: R1PlanRow[];
  errors: string[];
}

export interface SegmentedTiming {
  view_verify_ms: number;
  auth_ms: number;
  fts_ms: number;
  fuse_ms: number;
  render_ms: number;
  e2e_wall_ms: number;
  cache_state: "cold" | "warm";
}

export interface SourceOrderShiftDiag {
  j_candidates_count: number;
  j_pure_order_ids: string[];
  j_unified_order_ids: string[];
  j_pairwise_inversions: number;
  g_entries_above_top_j_in_unified: number;
}

export interface CandidateProvenance {
  segment_id: string;
  source: string;
  source_group: SourceGroup;
  event_id: string;
  local_rank: number | null;
  unified_rank: number | null;
  unified_bm25: number | null;
  dedup_reason: "kept" | "folded_cross_carrier" | "overlap_same_event" | "duplicate_segment";
  shown: boolean;
  shown_cp: number;
}

export interface R1RunRecord {
  run_id: string;
  block_id: string;
  order_in_block: number;
  arm: R1Arm;
  resolved_arm: R1Arm;
  ranker_version: string;
  fact_id: string;
  class: string;
  query_type: string;
  query_ref: string;
  query_hash: string;
  project_alias: string;
  snapshot_id: string;
  as_of_utc: string;
  policy_revision: string;
  data_view_hash: string;
  scope_hash: string;
  caller_key: string;
  generation_id: string;
  top_k: number;
  item_cp: number;
  total_cp: number;
  status: "done" | "invalid";
  coverage: CoverageStatus;
  valid: 1 | 0;
  failure: string;
  search_status: "matched" | "no_match" | "no_terms" | "unavailable";
  truncated: boolean;
  shown_chars: number;
  scanned_candidates: number;
  index_bytes: number;
  needs_rebuild_for_idf: boolean;
  timing: SegmentedTiming;
  hits_ref: string;
  render_content_hash: string;
  hits: SearchHit[];
  pool_unified_top5_ids?: string[];
  source_order_shift_diag?: SourceOrderShiftDiag;
  candidate_provenance?: CandidateProvenance[];
  model_requests: 0;
}

/**
 * Clean blind packet projection (v1.7 review §7.2).
 * Deliberately strips `class`, `fact_id`, `arm`, `resolved_arm`, `ranker_version`, `top10`,
 * `local_rank`, and `unified_rank` so the reviewer sees only the public task and rendered Top-5.
 */
export interface CleanBlindPacket {
  packet_id: string;
  public_task_prompt: string;
  project_alias: string;
  coverage: CoverageStatus;
  search_status: "matched" | "no_match" | "no_terms" | "unavailable";
  shown_chars: number;
  truncated: boolean;
  render_content_hash: string;
  blinding_level: "partial_blind_source_metadata_visible";
  rendered_top5: Array<{
    rank: number;
    source: string;
    actor: string;
    at: string;
    id: string;
    formatted: string;
  }>;
}

export interface R1CompareConfig {
  manifests: Record<string, SourceManifest>;
  queries: Record<string, string>;
  public_task_prompts?: Record<string, string>;
  plan_rows: R1PlanRow[];
  index_dir: string;
  provider?: string;
  caller_kind?: AccessContext["caller_kind"];
  reviewer_id?: string;
  auth_clock?: AuthClock;
  now_ms?: number;
  candidate_limit_per_source?: number;
}

interface RawCandidateRow extends SegmentAuthRow {
  segment_id: string;
  occurred_at: string;
  source: string;
  source_group: SourceGroup;
  actor: string;
  start_cp: number;
  end_cp: number;
  content_hash: string;
  text: string;
  rank_score: number;
}

interface DedupCandidate {
  row: RawCandidateRow;
  also_in: Array<{ ref: string; row: SegmentAuthRow }>;
  local_rank?: number;
  unified_bm25: number;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQ = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Strict R1 / R2 plan CSV parser & validator (v1.7 review §7.1).
 * Rejects unbound W, blank snapshot/as_of/query_ref, unknown ranker_version, duplicate run_ids,
 * mismatched block metadata, and missing/duplicate arms.
 */
export function parseAndValidateR1Plan(
  csvText: string,
  options?: {
    stage?: "R1" | "R2";
    knownQueries?: Record<string, string>;
    allowedRankerVersions?: string[];
    requireRankerVersion?: boolean;
  },
): R1PlanValidationResult {
  const cleaned = csvText.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const errors: string[] = [];
  if (lines.length < 2) {
    return { valid: false, rows: [], errors: ["csv_empty_or_missing_rows"] };
  }
  const header = parseCsvLine(lines[0]!);
  const requiredCols = [
    "stage",
    "block_id",
    "run_id",
    "order_in_block",
    "arm",
    "resolved_arm",
    "gate",
    "status",
    "fact_id",
    "category",
    "query_type",
    "query_ref",
    "project_alias",
    "snapshot_ref",
    "as_of_utc",
    "ranker_version",
    "top_k",
    "item_cp",
    "total_cp",
  ];
  for (const col of requiredCols) {
    if (!header.includes(col)) errors.push(`missing_column:${col}`);
  }
  if (errors.length > 0) return { valid: false, rows: [], errors };

  const idx = (name: string) => header.indexOf(name);
  const allowedRankers = new Set(
    options?.allowedRankerVersions ?? Object.values(R1_RANKER_VERSIONS),
  );
  const seenRunIds = new Set<string>();
  const rows: R1PlanRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]!);
    const stageRaw = (cols[idx("stage")] ?? "").trim();
    if (options?.stage && stageRaw !== options.stage) continue;
    if (stageRaw !== "R1" && stageRaw !== "R2") {
      errors.push(`row_${i}:invalid_stage:${stageRaw}`);
      continue;
    }
    const row: R1PlanRow = {
      stage: stageRaw,
      block_id: (cols[idx("block_id")] ?? "").trim(),
      run_id: (cols[idx("run_id")] ?? "").trim(),
      order_in_block: Number(cols[idx("order_in_block")] ?? 0),
      arm: (cols[idx("arm")] ?? "").trim(),
      resolved_arm: (cols[idx("resolved_arm")] ?? "").trim(),
      gate: (cols[idx("gate")] ?? "").trim(),
      status: (cols[idx("status")] ?? "").trim(),
      fact_id: (cols[idx("fact_id")] ?? "").trim(),
      category: (cols[idx("category")] ?? "").trim(),
      query_type: (cols[idx("query_type")] ?? "").trim() as R1PlanRow["query_type"],
      query_ref: (cols[idx("query_ref")] ?? "").trim(),
      project_alias: (cols[idx("project_alias")] ?? "").trim(),
      snapshot_ref: (cols[idx("snapshot_ref")] ?? "").trim(),
      as_of_utc: (cols[idx("as_of_utc")] ?? "").trim(),
      ranker_version: (cols[idx("ranker_version")] ?? "").trim(),
      top_k: Number(cols[idx("top_k")] ?? 0),
      item_cp: Number(cols[idx("item_cp")] ?? 0),
      total_cp: Number(cols[idx("total_cp")] ?? 0),
    };
    if (!row.run_id) errors.push(`row_${i}:blank_run_id`);
    if (seenRunIds.has(row.run_id)) errors.push(`duplicate_run_id:${row.run_id}`);
    seenRunIds.add(row.run_id);

    if (!row.block_id) errors.push(`${row.run_id}:blank_block_id`);
    if (!row.snapshot_ref) errors.push(`${row.run_id}:blank_snapshot_ref`);
    if (!row.as_of_utc || !Number.isFinite(Date.parse(row.as_of_utc))) {
      errors.push(`${row.run_id}:invalid_as_of_utc`);
    }
    if (!row.query_ref) errors.push(`${row.run_id}:blank_query_ref`);
    if (options?.knownQueries && row.query_ref && options.knownQueries[row.query_ref] === undefined) {
      errors.push(`${row.run_id}:unknown_query_ref:${row.query_ref}`);
    }
    if (row.ranker_version) {
      if (!allowedRankers.has(row.ranker_version)) {
        errors.push(`${row.run_id}:unknown_ranker_version:${row.ranker_version}`);
      }
    } else if (options?.requireRankerVersion) {
      errors.push(`${row.run_id}:blank_ranker_version`);
    }
    if (row.stage === "R1") {
      if (!["U", "B", "C"].includes(row.arm)) errors.push(`${row.run_id}:invalid_r1_arm:${row.arm}`);
      if (row.resolved_arm !== row.arm) errors.push(`${row.run_id}:r1_resolved_arm_mismatch`);
    } else {
      if (!["U", "W"].includes(row.arm)) errors.push(`${row.run_id}:invalid_r2_arm:${row.arm}`);
      if (row.arm === "W" && !["B", "C"].includes(row.resolved_arm)) {
        errors.push(`${row.run_id}:unbound_W_resolved_arm:${row.resolved_arm || "empty"}`);
      }
      if (row.arm === "U" && row.resolved_arm !== "U") {
        errors.push(`${row.run_id}:r2_U_resolved_arm_mismatch`);
      }
    }
    rows.push(row);
  }

  // Block-level arm completeness & shared metadata check
  const byBlock = new Map<string, R1PlanRow[]>();
  for (const r of rows) {
    const arr = byBlock.get(r.block_id) ?? [];
    arr.push(r);
    byBlock.set(r.block_id, arr);
  }
  for (const [bid, list] of byBlock.entries()) {
    const stage = list[0]!.stage;
    const expected = stage === "R1" ? ["U", "B", "C"] : ["U", "W"];
    const armCounts = new Map<string, number>();
    const metaSet = new Set<string>();
    for (const r of list) {
      armCounts.set(r.arm, (armCounts.get(r.arm) ?? 0) + 1);
      metaSet.add(
        JSON.stringify([
          r.stage,
          r.fact_id,
          r.query_type,
          r.query_ref,
          r.project_alias,
          r.snapshot_ref,
          r.as_of_utc,
          r.top_k,
          r.item_cp,
          r.total_cp,
        ]),
      );
    }
    for (const ea of expected) {
      const cnt = armCounts.get(ea) ?? 0;
      if (cnt === 0) errors.push(`${bid}:missing_arm:${ea}`);
      if (cnt > 1) errors.push(`${bid}:duplicate_arm:${ea}`);
    }
    if (metaSet.size > 1) errors.push(`${bid}:mixed_block_metadata`);
  }

  return { valid: errors.length === 0, rows, errors };
}

function centerExcerptAroundMatch(text: string, tokens: string[], maxBodyCp: number): string {
  const cps = toCodePoints(text);
  if (cps.length <= maxBodyCp) return text;
  const lower = text.toLowerCase();
  let matchIdx = -1;
  for (const tok of tokens) {
    const i = lower.indexOf(tok.toLowerCase());
    if (i !== -1 && (matchIdx === -1 || i < matchIdx)) matchIdx = i;
  }
  const matchCp = matchIdx === -1 ? 0 : toCodePoints(text.slice(0, matchIdx)).length;
  const half = Math.floor(maxBodyCp / 2);
  let start = Math.max(0, matchCp - half);
  let end = start + maxBodyCp;
  if (end > cps.length) {
    end = cps.length;
    start = Math.max(0, end - maxBodyCp);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < cps.length ? "…" : "";
  const innerBudget = Math.max(1, maxBodyCp - prefix.length - suffix.length);
  return `${prefix}${cps.slice(start, start + innerBudget).join("")}${suffix}`;
}

function dedupCandidates(rows: RawCandidateRow[], unifiedScoreMap?: Map<string, number>): DedupCandidate[] {
  const kept: DedupCandidate[] = [];
  const seenRanges = new Map<string, Array<[number, number]>>();
  const seenHash = new Map<string, { idx: number; source: string }>();

  for (const row of rows) {
    const evKey = `${row.source}|${row.event_id}`;
    const ranges = seenRanges.get(evKey) ?? [];
    if (ranges.some(([s, e]) => row.start_cp < e && s < row.end_cp)) continue;

    const existing = seenHash.get(row.content_hash);
    if (existing && existing.source !== row.source) {
      const ref = `${row.source}:${row.event_id}`;
      const list = kept[existing.idx]!.also_in;
      if (!list.some((a) => a.ref === ref)) {
        list.push({
          ref,
          row: {
            project_alias: row.project_alias,
            source: row.source,
            session_alias: row.session_alias,
            event_id: row.event_id,
            occurred_at_ms: row.occurred_at_ms,
            allowed_providers_json: row.allowed_providers_json,
            retention_until_ms: row.retention_until_ms,
            policy_revision: row.policy_revision,
            state: row.state,
          },
        });
      }
      ranges.push([row.start_cp, row.end_cp]);
      seenRanges.set(evKey, ranges);
      continue;
    }

    const idx = kept.length;
    kept.push({
      row,
      also_in: [],
      unified_bm25: unifiedScoreMap?.get(row.segment_id) ?? row.rank_score,
    });
    ranges.push([row.start_cp, row.end_cp]);
    seenRanges.set(evKey, ranges);
    if (!existing) seenHash.set(row.content_hash, { idx, source: row.source });
  }
  return kept;
}

function renderTopHits(
  selected: DedupCandidate[],
  manifest: SourceManifest,
  access: AccessContext,
  asOfMs: number,
  authOpts: { authClock: AuthClock; ignoreCallerNowMs: true },
  queryTokens: string[],
  topK: number,
  maxItemCp: number,
  maxTotalCp: number,
): { hits: SearchHit[]; shownChars: number; truncated: boolean; renderHash: string } {
  const hits: SearchHit[] = [];
  let shownChars = 0;
  let truncated = selected.length > topK;

  for (const item of selected.slice(0, topK)) {
    const { row, also_in } = item;
    if (!isSegmentAuthorized(row, manifest, access, asOfMs, authOpts).ok) continue;
    const validAlsoIn = also_in.filter((a) => isSegmentAuthorized(a.row, manifest, access, asOfMs, authOpts).ok);
    const metaPrefix = `[${row.source}|${row.actor}|${row.occurred_at}|${row.segment_id}] `;
    const metaCp = toCodePoints(metaPrefix).length;
    const remainingTotal = maxTotalCp - shownChars;
    if (remainingTotal <= metaCp + 16) {
      truncated = true;
      break;
    }
    const maxBody = Math.max(16, Math.min(maxItemCp, remainingTotal) - metaCp);
    const excerpt = centerExcerptAroundMatch(row.text, queryTokens, maxBody);
    const formatted = `${metaPrefix}${excerpt}`;
    const fCp = toCodePoints(formatted).length;
    if (shownChars + fCp > maxTotalCp) {
      truncated = true;
      break;
    }
    shownChars += fCp;
    hits.push({
      id: row.segment_id,
      source: row.source,
      actor: row.actor,
      at: row.occurred_at,
      event_id: row.event_id,
      range_cp: [row.start_cp, row.end_cp],
      excerpt,
      formatted,
      ...(validAlsoIn.length > 0 ? { also_in: validAlsoIn.map((a) => a.ref) } : {}),
      readable: true,
    });
  }
  const renderHash = createHash("sha256")
    .update(JSON.stringify(hits.map((h) => h.formatted)))
    .digest("hex")
    .slice(0, 16);
  return { hits, shownChars, truncated, renderHash };
}

function countPairwiseInversions(refOrder: string[], testOrder: string[]): number {
  const pos = new Map(refOrder.map((id, idx) => [id, idx]));
  let inv = 0;
  for (let i = 0; i < testOrder.length; i++) {
    for (let j = i + 1; j < testOrder.length; j++) {
      const pi = pos.get(testOrder[i]!);
      const pj = pos.get(testOrder[j]!);
      if (pi !== undefined && pj !== undefined && pi > pj) inv++;
    }
  }
  return inv;
}

export function createCleanBlindPacket(
  packetId: string,
  publicTaskPrompt: string,
  run: Pick<R1RunRecord, "project_alias" | "coverage" | "search_status" | "shown_chars" | "truncated" | "render_content_hash" | "hits">,
): CleanBlindPacket {
  return {
    packet_id: packetId,
    public_task_prompt: publicTaskPrompt,
    project_alias: run.project_alias,
    coverage: run.coverage,
    search_status: run.search_status,
    shown_chars: run.shown_chars,
    truncated: run.truncated,
    render_content_hash: run.render_content_hash,
    blinding_level: "partial_blind_source_metadata_visible",
    rendered_top5: run.hits.map((h, i) => ({
      rank: i + 1,
      source: h.source,
      actor: h.actor,
      at: h.at,
      id: h.id,
      formatted: h.formatted,
    })),
  };
}

function foldCrossSourceCandidates(candidates: DedupCandidate[]): DedupCandidate[] {
  const out: DedupCandidate[] = [];
  const seenSeg = new Set<string>();
  const seenRanges = new Map<string, Array<[number, number]>>();
  const seenHash = new Map<string, { idx: number; source: string }>();

  for (const d of candidates) {
    if (seenSeg.has(d.row.segment_id)) continue;
    const evKey = `${d.row.source}|${d.row.event_id}`;
    const ranges = seenRanges.get(evKey) ?? [];
    if (ranges.some(([s, e]) => d.row.start_cp < e && s < d.row.end_cp)) continue;

    const existing = seenHash.get(d.row.content_hash);
    if (existing && existing.source !== d.row.source) {
      const ref = `${d.row.source}:${d.row.event_id}`;
      const list = out[existing.idx]!.also_in;
      if (!list.some((a) => a.ref === ref)) {
        list.push({
          ref,
          row: {
            project_alias: d.row.project_alias,
            source: d.row.source,
            session_alias: d.row.session_alias,
            event_id: d.row.event_id,
            occurred_at_ms: d.row.occurred_at_ms,
            allowed_providers_json: d.row.allowed_providers_json,
            retention_until_ms: d.row.retention_until_ms,
            policy_revision: d.row.policy_revision,
            state: d.row.state,
          },
        });
      }
      seenSeg.add(d.row.segment_id);
      ranges.push([d.row.start_cp, d.row.end_cp]);
      seenRanges.set(evKey, ranges);
      continue;
    }

    const idx = out.length;
    out.push({
      row: d.row,
      also_in: [...d.also_in],
      ...(d.local_rank !== undefined ? { local_rank: d.local_rank } : {}),
      unified_bm25: d.unified_bm25,
    });
    seenSeg.add(d.row.segment_id);
    ranges.push([d.row.start_cp, d.row.end_cp]);
    seenRanges.set(evKey, ranges);
    if (!existing) seenHash.set(d.row.content_hash, { idx, source: d.row.source });
  }
  return out;
}

function queryDbAuthorized(
  db: DatabaseSync,
  manifest: SourceManifest,
  access: AccessContext,
  asOfMs: number,
  authOpts: { authClock: AuthClock; ignoreCallerNowMs: true },
  ftsExpr: string,
  limit: number,
): { rows: RawCandidateRow[]; allScoreMap: Map<string, number>; allRankMap: Map<string, number>; ftsMs: number; authMs: number } {
  const tFts = performance.now();
  const matched = db
    .prepare(
      `SELECT s.*, bm25(segments_fts) AS rank_score
       FROM segments_fts f
       JOIN segments s ON s.segment_id = f.segment_id
       WHERE s.project_alias = ? AND s.state = 'available' AND s.occurred_at_ms <= ? AND f.segments_fts MATCH ?
       ORDER BY rank_score ASC, s.segment_id ASC`,
    )
    .all(access.project_alias, asOfMs, ftsExpr) as unknown as RawCandidateRow[];
  const ftsMs = performance.now() - tFts;

  const tAuth = performance.now();
  const allScoreMap = new Map<string, number>();
  const allRankMap = new Map<string, number>();
  const rows: RawCandidateRow[] = [];
  // Populate full score & rank maps across ALL matches before capping `rows` at `limit`
  // so B/C lookups for candidates ranked >limit in OGJ never fall back to Infinity.
  for (let i = 0; i < matched.length; i++) {
    const r = matched[i]!;
    allScoreMap.set(r.segment_id, r.rank_score);
    allRankMap.set(r.segment_id, i + 1);
    if (rows.length < limit && isSegmentAuthorized(r, manifest, access, asOfMs, authOpts).ok) {
      rows.push(r);
    }
  }
  const authMs = performance.now() - tAuth;
  return { rows, allScoreMap, allRankMap, ftsMs, authMs };
}

/**
 * Offline R1 3-arm comparator (U / B / C, strictly 0 model requests).
 * - Builds pre-authorized OGJ, O, G, J indexes per project using live trusted authClock.
 * - Uses shared OGJ corpus BM25 scores by segment_id for B tie-breaks and C fill/display order
 *   (NEVER compares raw BM25 scores across separate small corpora).
 * - Emits clean blind packets (no class/fact_id/arm/top10) and separate key map.
 */
export function runR1Comparison(cfg: R1CompareConfig): {
  build_results: Record<string, BuildIndexResult>;
  runs: R1RunRecord[];
  blind_packets: CleanBlindPacket[];
  blind_key_map: Record<string, { run_id: string; block_id: string; arm: R1Arm }>;
  model_requests: 0;
} {
  mkdirSync(cfg.index_dir, { recursive: true });
  const limitPerSource = cfg.candidate_limit_per_source ?? 50;
  const buildResults: Record<string, BuildIndexResult> = {};
  const indexPaths: Record<string, { OGJ: string; O: string; G: string; J: string }> = {};
  const warmedProjects = new Set<string>();

  for (const proj of Object.keys(cfg.manifests).sort()) {
    const manifest = cfg.manifests[proj]!;
    const access: AccessContext = {
      project_alias: proj,
      ...(cfg.caller_kind ? { caller_kind: cfg.caller_kind } : {}),
      ...(cfg.provider ? { provider: cfg.provider } : {}),
      ...(cfg.reviewer_id ? { reviewer_id: cfg.reviewer_id } : {}),
      ...(cfg.now_ms !== undefined ? { now_ms: cfg.now_ms } : {}),
      ...(manifest.workspace ? { workspace: manifest.workspace } : {}),
    };
    const paths = {
      OGJ: join(cfg.index_dir, `${proj}-OGJ.sqlite`),
      O: join(cfg.index_dir, `${proj}-O.sqlite`),
      G: join(cfg.index_dir, `${proj}-G.sqlite`),
      J: join(cfg.index_dir, `${proj}-J.sqlite`),
    };
    const specs: Array<[keyof typeof paths, SourceGroup[]]> = [
      ["OGJ", ["O", "G", "J"]],
      ["O", ["O"]],
      ["G", ["G"]],
      ["J", ["J"]],
    ];
    for (const [k, groups] of specs) {
      buildResults[`${proj}:${k}`] = buildAuthorizedHistoryIndex(paths[k], manifest, groups, access, {
        ...(cfg.auth_clock ? { authClock: cfg.auth_clock } : {}),
      });
    }
    indexPaths[proj] = paths;
  }

  const runs: R1RunRecord[] = [];
  const blindPackets: CleanBlindPacket[] = [];
  const blindKeyMap: Record<string, { run_id: string; block_id: string; arm: R1Arm }> = {};

  const round2 = (n: number) => Math.round(n * 100) / 100;

  for (const row of cfg.plan_rows) {
    const tE2e = performance.now();
    const arm = row.arm as R1Arm;
    const rankerVersion = R1_RANKER_VERSIONS[arm];
    const queryText = cfg.queries[row.query_ref] ?? "";
    const queryHash = createHash("sha256").update(queryText).digest("hex").slice(0, 16);
    const manifest = cfg.manifests[row.project_alias];
    const paths = indexPaths[row.project_alias];
    const cacheState: "cold" | "warm" = warmedProjects.has(row.project_alias) ? "warm" : "cold";
    warmedProjects.add(row.project_alias);

    const packetId = `BP-${createHash("sha256").update(`blind-v1.7-r1|${row.run_id}`).digest("hex").slice(0, 10)}`;
    const access: AccessContext = {
      project_alias: row.project_alias,
      ...(cfg.caller_kind ? { caller_kind: cfg.caller_kind } : {}),
      ...(cfg.provider ? { provider: cfg.provider } : {}),
      ...(cfg.reviewer_id ? { reviewer_id: cfg.reviewer_id } : {}),
      ...(cfg.now_ms !== undefined ? { now_ms: cfg.now_ms } : {}),
      ...(manifest?.workspace ? { workspace: manifest.workspace } : {}),
    };
    const callerKey = normalizeCallerKey(access).key;

    const failRun = (failure: string, coverage: CoverageStatus = "unavailable"): R1RunRecord => ({
      run_id: row.run_id,
      block_id: row.block_id,
      order_in_block: row.order_in_block,
      arm,
      resolved_arm: arm,
      ranker_version: rankerVersion,
      fact_id: row.fact_id,
      class: row.category,
      query_type: row.query_type,
      query_ref: row.query_ref,
      query_hash: queryHash,
      project_alias: row.project_alias,
      snapshot_id: manifest?.snapshot_id ?? "",
      as_of_utc: manifest?.as_of_utc ?? "",
      policy_revision: manifest?.policy_revision ?? "",
      data_view_hash: "",
      scope_hash: "",
      caller_key: callerKey,
      generation_id: "",
      top_k: row.top_k,
      item_cp: row.item_cp,
      total_cp: row.total_cp,
      status: "invalid",
      coverage,
      valid: 0,
      failure,
      search_status: "unavailable",
      truncated: false,
      shown_chars: 0,
      scanned_candidates: 0,
      index_bytes: paths && existsSync(paths.OGJ) ? statSync(paths.OGJ).size : 0,
      needs_rebuild_for_idf: failure === "needs_rebuild_for_idf",
      timing: {
        view_verify_ms: 0,
        auth_ms: 0,
        fts_ms: 0,
        fuse_ms: 0,
        render_ms: 0,
        e2e_wall_ms: round2(performance.now() - tE2e),
        cache_state: cacheState,
      },
      hits_ref: packetId,
      render_content_hash: "",
      hits: [],
      model_requests: 0,
    });

    if (!manifest || !paths || !existsSync(paths.OGJ)) {
      runs.push(failRun("missing_manifest_or_index"));
      continue;
    }

    const clk = resolveAuthNowMs(access, cfg.auth_clock);
    if (!clk.ok) {
      runs.push(failRun(clk.reason));
      continue;
    }
    const authOpts: { authClock: AuthClock; ignoreCallerNowMs: true } = {
      authClock: () => clk.now_ms,
      ignoreCallerNowMs: true,
    };
    const asOfMs = Date.parse(manifest.as_of_utc);

    const dbOGJ = new DatabaseSync(paths.OGJ, { readOnly: true });
    let dbO: DatabaseSync | undefined;
    let dbG: DatabaseSync | undefined;
    let dbJ: DatabaseSync | undefined;
    try {
      const tVerify = performance.now();
      const metaOGJ = Object.fromEntries(
        (dbOGJ.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]),
      );
      const vOGJ = verifyIndexMeta(metaOGJ, manifest, access, authOpts);
      const viewVerifyMs = performance.now() - tVerify;
      if (!vOGJ.ok) {
        runs.push(failRun(vOGJ.reason ?? "stale_view"));
        continue;
      }
      if (vOGJ.needs_rebuild_for_idf) {
        runs.push(failRun("needs_rebuild_for_idf", vOGJ.coverage));
        continue;
      }

      const ftsExpr = buildSafeFtsQuery(queryText);
      const indexBytes =
        statSync(paths.OGJ).size +
        (arm === "U"
          ? 0
          : (existsSync(paths.O) ? statSync(paths.O).size : 0) +
            (existsSync(paths.G) ? statSync(paths.G).size : 0) +
            (existsSync(paths.J) ? statSync(paths.J).size : 0));

      if (!ftsExpr) {
        const emptyHash = createHash("sha256").update("[]").digest("hex").slice(0, 16);
        const rec: R1RunRecord = {
          run_id: row.run_id,
          block_id: row.block_id,
          order_in_block: row.order_in_block,
          arm,
          resolved_arm: arm,
          ranker_version: rankerVersion,
          fact_id: row.fact_id,
          class: row.category,
          query_type: row.query_type,
          query_ref: row.query_ref,
          query_hash: queryHash,
          project_alias: row.project_alias,
          snapshot_id: manifest.snapshot_id,
          as_of_utc: manifest.as_of_utc,
          policy_revision: manifest.policy_revision,
          data_view_hash: vOGJ.data_view_hash,
          scope_hash: vOGJ.scope_hash,
          caller_key: callerKey,
          generation_id: vOGJ.generation_id,
          top_k: row.top_k,
          item_cp: row.item_cp,
          total_cp: row.total_cp,
          status: "done",
          coverage: vOGJ.coverage,
          valid: 1,
          failure: "",
          search_status: "no_terms",
          truncated: false,
          shown_chars: 0,
          scanned_candidates: 0,
          index_bytes: indexBytes,
          needs_rebuild_for_idf: false,
          timing: {
            view_verify_ms: round2(viewVerifyMs),
            auth_ms: 0,
            fts_ms: 0,
            fuse_ms: 0,
            render_ms: 0,
            e2e_wall_ms: round2(performance.now() - tE2e),
            cache_state: cacheState,
          },
          hits_ref: packetId,
          render_content_hash: emptyHash,
          hits: [],
          model_requests: 0,
        };
        runs.push(rec);
        blindPackets.push(createCleanBlindPacket(packetId, cfg.public_task_prompts?.[row.query_ref] ?? queryText, rec));
        blindKeyMap[packetId] = { run_id: row.run_id, block_id: row.block_id, arm };
        continue;
      }

      const queryTokens = extractSearchTokens(queryText);
      const qU = queryDbAuthorized(dbOGJ, manifest, access, asOfMs, authOpts, ftsExpr, limitPerSource);
      let totalFtsMs = qU.ftsMs;
      let totalAuthMs = qU.authMs;
      let scannedCandidates = qU.rows.length;

      const tFuse = performance.now();
      let selected: DedupCandidate[];
      let poolUnifiedTop5Ids: string[] | undefined;
      let sourceOrderShiftDiag: SourceOrderShiftDiag | undefined;

      if (arm === "U") {
        selected = dedupCandidates(qU.rows, qU.allScoreMap);
      } else {
        dbO = new DatabaseSync(paths.O, { readOnly: true });
        dbG = new DatabaseSync(paths.G, { readOnly: true });
        dbJ = new DatabaseSync(paths.J, { readOnly: true });
        // Verify metadata of every per-source index as well as OGJ (fail-closed on stale view / dirty IDF).
        let sourceVerifyFailed: string | undefined;
        let sourceDirtyIdf = false;
        for (const [sg, sdb] of [["O", dbO], ["G", dbG], ["J", dbJ]] as Array<[SourceGroup, DatabaseSync]>) {
          const sMeta = Object.fromEntries(
            (sdb.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]),
          );
          const sv = verifyIndexMeta(sMeta, manifest, access, authOpts);
          if (!sv.ok) {
            sourceVerifyFailed = `${sg}:${sv.reason ?? "stale_view"}`;
            break;
          }
          if (sv.needs_rebuild_for_idf) {
            sourceDirtyIdf = true;
            break;
          }
        }
        if (sourceVerifyFailed) {
          runs.push(failRun(sourceVerifyFailed));
          continue;
        }
        if (sourceDirtyIdf) {
          runs.push(failRun("needs_rebuild_for_idf", vOGJ.coverage));
          continue;
        }

        const perSource: Record<SourceGroup, DedupCandidate[]> = { O: [], G: [], J: [] };
        for (const [sg, sdb] of [["O", dbO], ["G", dbG], ["J", dbJ]] as Array<[SourceGroup, DatabaseSync]>) {
          const qr = queryDbAuthorized(sdb, manifest, access, asOfMs, authOpts, ftsExpr, limitPerSource);
          totalFtsMs += qr.ftsMs;
          totalAuthMs += qr.authMs;
          scannedCandidates += qr.rows.length;
          const deduped = dedupCandidates(qr.rows, qU.allScoreMap);
          deduped.forEach((d, idx) => {
            d.local_rank = idx + 1;
          });
          perSource[sg] = deduped;
        }

        // Union pool deduped across O/G/J using unified OGJ BM25 (never comparing small-corpus raw BM25!)
        const allPoolRaw = [...perSource.O, ...perSource.G, ...perSource.J].map((d) => ({
          ...d,
          also_in: [...d.also_in],
          unified_bm25: qU.allScoreMap.get(d.row.segment_id) ?? Number.POSITIVE_INFINITY,
        }));
        const unionSorted = [...allPoolRaw].sort((a, b) => {
          if (a.unified_bm25 !== b.unified_bm25) return a.unified_bm25 - b.unified_bm25;
          return a.row.segment_id.localeCompare(b.row.segment_id);
        });
        const unionDeduped = foldCrossSourceCandidates(unionSorted);
        poolUnifiedTop5Ids = unionDeduped.slice(0, row.top_k).map((d) => d.row.segment_id);

        // Source-order shift diagnostic for J (v1.7 review §5 D01)
        const jPureIds = perSource.J.map((d) => d.row.segment_id);
        const jUnifiedIds = [...perSource.J]
          .sort((a, b) => {
            const sa = qU.allScoreMap.get(a.row.segment_id) ?? Number.POSITIVE_INFINITY;
            const sb = qU.allScoreMap.get(b.row.segment_id) ?? Number.POSITIVE_INFINITY;
            if (sa !== sb) return sa - sb;
            return a.row.segment_id.localeCompare(b.row.segment_id);
          })
          .map((d) => d.row.segment_id);
        const topJScore =
          jUnifiedIds.length > 0
            ? (qU.allScoreMap.get(jUnifiedIds[0]!) ?? Number.POSITIVE_INFINITY)
            : Number.POSITIVE_INFINITY;
        const gAboveTopJ = perSource.G.filter(
          (g) => (qU.allScoreMap.get(g.row.segment_id) ?? Number.POSITIVE_INFINITY) < topJScore,
        ).length;
        sourceOrderShiftDiag = {
          j_candidates_count: jPureIds.length,
          j_pure_order_ids: jPureIds,
          j_unified_order_ids: jUnifiedIds,
          j_pairwise_inversions: countPairwiseInversions(jPureIds, jUnifiedIds),
          g_entries_above_top_j_in_unified: gAboveTopJ,
        };

        if (arm === "B") {
          // Round-robin by local_rank, tie-break by unified OGJ BM25 then segment_id; preserves cross-carrier also_in.
          const merged = [...allPoolRaw].sort((a, b) => {
            const ra = a.local_rank ?? Number.MAX_SAFE_INTEGER;
            const rb = b.local_rank ?? Number.MAX_SAFE_INTEGER;
            if (ra !== rb) return ra - rb;
            if (a.unified_bm25 !== b.unified_bm25) return a.unified_bm25 - b.unified_bm25;
            return a.row.segment_id.localeCompare(b.row.segment_id);
          });
          selected = foldCrossSourceCandidates(merged);
        } else {
          // Arm C: reserve top-1 visible G and top-1 visible J (1 slot if verbatim identical),
          // fill remaining slots by unified OGJ BM25, display final set sorted by unified OGJ BM25.
          const reserveRaw: DedupCandidate[] = [];
          for (const sg of ["G", "J"] as SourceGroup[]) {
            const topItem = perSource[sg][0];
            if (!topItem) continue;
            reserveRaw.push({
              ...topItem,
              also_in: [...topItem.also_in],
              unified_bm25: qU.allScoreMap.get(topItem.row.segment_id) ?? Number.POSITIVE_INFINITY,
            });
          }
          const fill = foldCrossSourceCandidates([...reserveRaw, ...unionDeduped]).slice(0, row.top_k);
          // Display selected set in unified OGJ BM25 order (no reserve tag).
          selected = fill.sort((a, b) => {
            if (a.unified_bm25 !== b.unified_bm25) return a.unified_bm25 - b.unified_bm25;
            return a.row.segment_id.localeCompare(b.row.segment_id);
          });
        }
      }
      const fuseMs = performance.now() - tFuse;

      const tRender = performance.now();
      const rendered = renderTopHits(
        selected,
        manifest,
        access,
        asOfMs,
        authOpts,
        queryTokens,
        row.top_k,
        row.item_cp,
        row.total_cp,
      );
      const renderMs = performance.now() - tRender;

      const shownCpById = new Map(rendered.hits.map((h) => [h.id, toCodePoints(h.formatted).length]));
      const candidateProvenance: CandidateProvenance[] = selected.slice(0, 15).map((d) => {
        const uScore = qU.allScoreMap.get(d.row.segment_id);
        const uRank = qU.allRankMap.get(d.row.segment_id);
        const shownCp = shownCpById.get(d.row.segment_id) ?? 0;
        return {
          segment_id: d.row.segment_id,
          source: d.row.source,
          source_group: d.row.source_group,
          event_id: d.row.event_id,
          local_rank: d.local_rank ?? null,
          unified_rank: uRank ?? null,
          unified_bm25: uScore !== undefined && Number.isFinite(uScore) ? Math.round(uScore * 10000) / 10000 : null,
          dedup_reason: "kept",
          shown: shownCpById.has(d.row.segment_id),
          shown_cp: shownCp,
        };
      });

      const rec: R1RunRecord = {
        run_id: row.run_id,
        block_id: row.block_id,
        order_in_block: row.order_in_block,
        arm,
        resolved_arm: arm,
        ranker_version: rankerVersion,
        fact_id: row.fact_id,
        class: row.category,
        query_type: row.query_type,
        query_ref: row.query_ref,
        query_hash: queryHash,
        project_alias: row.project_alias,
        snapshot_id: manifest.snapshot_id,
        as_of_utc: manifest.as_of_utc,
        policy_revision: manifest.policy_revision,
        data_view_hash: vOGJ.data_view_hash,
        scope_hash: vOGJ.scope_hash,
        caller_key: callerKey,
        generation_id: vOGJ.generation_id,
        top_k: row.top_k,
        item_cp: row.item_cp,
        total_cp: row.total_cp,
        status: "done",
        coverage: vOGJ.coverage,
        valid: 1,
        failure: "",
        search_status: rendered.hits.length > 0 ? "matched" : "no_match",
        truncated: rendered.truncated,
        shown_chars: rendered.shownChars,
        scanned_candidates: scannedCandidates,
        index_bytes: indexBytes,
        needs_rebuild_for_idf: false,
        timing: {
          view_verify_ms: round2(viewVerifyMs),
          auth_ms: round2(totalAuthMs),
          fts_ms: round2(totalFtsMs),
          fuse_ms: round2(fuseMs),
          render_ms: round2(renderMs),
          e2e_wall_ms: round2(performance.now() - tE2e),
          cache_state: cacheState,
        },
        hits_ref: packetId,
        render_content_hash: rendered.renderHash,
        hits: rendered.hits,
        ...(poolUnifiedTop5Ids ? { pool_unified_top5_ids: poolUnifiedTop5Ids } : {}),
        ...(sourceOrderShiftDiag ? { source_order_shift_diag: sourceOrderShiftDiag } : {}),
        candidate_provenance: candidateProvenance,
        model_requests: 0,
      };
      runs.push(rec);
      blindPackets.push(createCleanBlindPacket(packetId, cfg.public_task_prompts?.[row.query_ref] ?? queryText, rec));
      blindKeyMap[packetId] = { run_id: row.run_id, block_id: row.block_id, arm };
    } finally {
      dbOGJ.close();
      dbO?.close();
      dbG?.close();
      dbJ?.close();
    }
  }

  blindPackets.sort((a, b) => a.packet_id.localeCompare(b.packet_id));
  return {
    build_results: buildResults,
    runs,
    blind_packets: blindPackets,
    blind_key_map: blindKeyMap,
    model_requests: 0,
  };
}
