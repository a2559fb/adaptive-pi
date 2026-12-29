import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildSafeFtsQuery, extractSearchTokens } from "../../src/memory/tokenize.ts";
import {
  buildAuthorizedHistoryIndex,
  isSegmentAuthorized,
  verifyIndexMeta,
  type BuildIndexResult,
  type SegmentAuthRow,
} from "./history/index.ts";
import {
  normalizeCallerKey,
  resolveAuthNowMs,
  type AccessContext,
  type AuthClock,
  type CoverageStatus,
  type SourceGroup,
  type SourceManifest,
} from "./history/manifest.ts";
import { toCodePoints } from "./history/segments.ts";

export type E1Arm = "U" | "T" | "R";
export const E1_RANKER_VERSIONS: Record<E1Arm, string> = {
  U: "v1.8-e1-U-unified-bm25",
  T: "v1.8-e1-T-time-only-control",
  R: "v1.8-e1-R-visible-line-replacement",
};

export interface RankedCandidate extends SegmentAuthRow {
  segment_id: string;
  occurred_at: string;
  source: string;
  source_group: SourceGroup;
  actor: string;
  field: string;
  source_revision: string;
  text: string;
  start_cp: number;
  end_cp: number;
  content_hash: string;
  rank_score: number;
}

export interface DedupItem {
  row: RankedCandidate;
  also_in: Array<{ ref: string; row: SegmentAuthRow }>;
}

export interface ScreenItem {
  item: DedupItem;
  excerpt: string;
  start_cp?: number;
  end_cp?: number;
}

export interface E1Hit {
  id: string;
  source: string;
  actor: string;
  at: string;
  event_id: string;
  range_cp: [number, number];
  excerpt: string;
  formatted: string;
  readable: true;
}

export interface E1Timing {
  view_verify_ms: number;
  fts_query_ms: number;
  auth_filter_ms: number;
  dedup_ms: number;
  public_total_ms: number;
  arm_select_ms: number;
  arm_render_ms: number;
  arm_total_ms: number;
  shared_baseline_render_ms: number;
  db_open_ms: number;
  connection_state: "opened_per_query";
}

export interface E1Trigger {
  triggered: boolean;
  reason: string;
  replaced_rank?: number;
  inserted_pool_rank?: number;
  old_pool_rank?: number;
  ambiguous_candidates?: number;
}

export interface E1Run {
  run_id: string;
  block_id: string;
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
  generation_id: string;
  caller_key: string;
  arm: E1Arm;
  ranker_version: string;
  O: 1;
  G: 1;
  J: 1;
  config_ref: string;
  max_item_cp: number;
  max_total_cp: number;
  attempt_id: "a1";
  attempt_order: 1;
  status: "done";
  coverage: CoverageStatus;
  valid: 1;
  failure: "";
  search_status: "matched" | "no_match" | "no_terms";
  candidate_count: number;
  shown_chars: number;
  latency_ms: number;
  hits_ref: string;
  render_content_hash: string;
  hits: E1Hit[];
  pool_top5_ids: string[];
  pool_ids: string[];
  screen_changed: boolean;
  trigger: E1Trigger;
  timing: E1Timing;
  model_requests: 0;
}

export interface E1Block {
  block_id: string;
  fact_id: string;
  category: string;
  query_type: "Q1" | "Q2" | "Q3" | "QN";
  query_ref: string;
  project_alias: string;
  snapshot_ref: string;
  as_of_utc: string;
  top_k: number;
  item_cp: number;
  total_cp: number;
}

export interface E1Config {
  manifests: Record<string, SourceManifest>;
  queries: Record<string, string>;
  public_task_prompts?: Record<string, string>;
  blocks: E1Block[];
  index_dir: string;
  auth_clock?: AuthClock;
  now_ms?: number;
  provider?: string;
  candidate_limit?: number;
  config_ref?: string;
}

function centerExcerpt(text: string, tokens: string[], maxBodyCp: number): { excerpt: string; start: number; end: number } {
  const cps = toCodePoints(text);
  if (cps.length <= maxBodyCp) return { excerpt: text, start: 0, end: cps.length };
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
  return { excerpt: `${prefix}${cps.slice(start, start + innerBudget).join("")}${suffix}`, start, end };
}

export function renderScreen(
  selected: DedupItem[],
  queryText: string,
  topK: number,
  maxItemCp: number,
  maxTotalCp: number,
): { screen: ScreenItem[]; hits: E1Hit[]; shownChars: number; hash: string } {
  const tokens = extractSearchTokens(queryText);
  const screen: ScreenItem[] = [];
  const hits: E1Hit[] = [];
  let shownChars = 0;
  for (const item of selected.slice(0, topK)) {
    const { row } = item;
    const prefix = `[${row.source}|${row.actor}|${row.occurred_at}|${row.segment_id}] `;
    const remaining = maxTotalCp - shownChars;
    const maxBody = Math.min(maxItemCp, remaining) - codePointLengthSafe(prefix);
    if (maxBody < 1) break;
    const rendered = centerExcerpt(row.text, tokens, maxBody);
    const formatted = `${prefix}${rendered.excerpt}`;
    const cp = codePointLengthSafe(formatted);
    if (shownChars + cp > maxTotalCp) break;
    shownChars += cp;
    screen.push({ item, excerpt: rendered.excerpt, start_cp: rendered.start, end_cp: rendered.end });
    hits.push({
      id: row.segment_id,
      source: row.source,
      actor: row.actor,
      at: row.occurred_at,
      event_id: row.event_id,
      range_cp: [rendered.start, rendered.end],
      excerpt: rendered.excerpt,
      formatted,
      readable: true,
    });
  }
  const hash = createHash("sha256").update(JSON.stringify(hits.map((h) => h.formatted))).digest("hex").slice(0, 16);
  return { screen, hits, shownChars, hash };
}

function codePointLengthSafe(s: string): number {
  return toCodePoints(s).length;
}

export interface ParsedLines {
  path: string | null;
  added: string[];
  removed: string[];
}

/** Only complete lines are eligible. Leading/trailing ellipsis marks a clipped first/last line. */
export function parseDiffLines(text: string, queryText: string, completeOnly: boolean, filterAddedRelevant = true): ParsedLines {
  let lines = text.replace(/\r/g, "").split("\n");
  if (completeOnly) {
    if (text.startsWith("…") && lines.length > 0) lines = lines.slice(1);
    if (text.endsWith("…") && lines.length > 0) lines = lines.slice(0, -1);
  }
  let path: string | null = null;
  const added: string[] = [];
  const removed: string[] = [];
  const tokens = [...new Set(extractSearchTokens(queryText).map((t) => t.toLowerCase()).filter((t) => t.length >= 2))];
  const relevant = (line: string): boolean => {
    if (codePointLengthSafe(line) < 12) return false;
    const lower = line.toLowerCase();
    return tokens.some((tok) => lower.includes(tok));
  };
  for (const line of lines) {
    const pm = line.match(/^file:\s*(.+)$/);
    if (pm) {
      if (path !== null && path !== pm[1]) return { path: null, added: [], removed: [] };
      path = pm[1];
      continue;
    }
    if (line.startsWith("+++ " ) || line.startsWith("--- ")) continue;
    if (line.startsWith("+")) {
      const value = line.slice(1).trim();
      if (value.length > 0 && (!filterAddedRelevant || relevant(value))) added.push(value);
    } else if (line.startsWith("-")) {
      const value = line.slice(1).trim();
      if (value.length > 0 && (!filterAddedRelevant || relevant(value))) removed.push(value);
    }
  }
  return { path, added: [...new Set(added)], removed: [...new Set(removed)] };
}

export function selectTimeOnly(
  pool: RankedCandidate[],
  baseline: ScreenItem[],
  topK: number,
): { selected: DedupItem[]; trigger: E1Trigger } {
  const initial = baseline.map((s) => s.item);
  if (baseline.length < topK || pool.length <= topK) {
    return { selected: initial, trigger: { triggered: false, reason: "screen_or_pool_full" } };
  }
  const shownIds = new Set(initial.map((s) => s.row.segment_id));
  const screenNonDoc = baseline.filter((s) => s.item.row.source !== "doc" && Number.isFinite(s.item.row.occurred_at_ms));
  if (screenNonDoc.length === 0) {
    return { selected: initial, trigger: { triggered: false, reason: "no_comparable_screen_time" } };
  }
  const screenLatest = Math.max(...screenNonDoc.map((s) => s.item.row.occurred_at_ms));
  const eligible = pool.slice(topK).filter((r) =>
    r.source !== "doc" && Number.isFinite(r.occurred_at_ms) && !shownIds.has(r.segment_id));
  if (eligible.length === 0) return { selected: initial, trigger: { triggered: false, reason: "no_fresh_candidate" } };
  let best = eligible[0]!;
  let bestRank = pool.indexOf(best) + 1;
  for (const cand of eligible.slice(1)) {
    if (cand.occurred_at_ms > best.occurred_at_ms) {
      best = cand;
      bestRank = pool.indexOf(cand) + 1;
    }
  }
  if (!(best.occurred_at_ms > screenLatest)) {
    return { selected: initial, trigger: { triggered: false, reason: "not_strictly_newer" } };
  }
  const replaced = topK - 1;
  const selected = initial.map((x) => ({ ...x, also_in: [...x.also_in] }));
  selected[replaced] = { row: best, also_in: [] };
  return {
    selected,
    trigger: { triggered: true, reason: "newest_strictly_newer_replaces_last", replaced_rank: topK, inserted_pool_rank: bestRank },
  };
}

export interface RevisionRelation {
  isStrictNewerDescendant(oldRow: RankedCandidate, candidate: RankedCandidate): boolean;
}

export function selectRevisionReplacement(
  pool: RankedCandidate[],
  baseline: ScreenItem[],
  topK: number,
  queryText: string,
  relations: RevisionRelation,
): { selected: DedupItem[]; trigger: E1Trigger } {
  const initial = baseline.map((s) => s.item);
  if (baseline.length < topK || pool.length <= topK) {
    return { selected: initial, trigger: { triggered: false, reason: "screen_or_pool_full" } };
  }
  const shownIds = new Set(initial.map((s) => s.row.segment_id));
  const candidates = pool.slice(topK).filter((r) => !shownIds.has(r.segment_id));
  const parsedCandidates = new Map<string, ParsedLines>();
  for (const row of candidates) {
    if (row.source === "git" && row.source_group === "G" && row.field === "diff_hunk") {
      parsedCandidates.set(row.segment_id, parseDiffLines(row.text, queryText, false, false));
    }
  }
  let ambiguous = 0;
  for (let i = 0; i < baseline.length; i++) {
    const old = baseline[i]!.item.row;
    if (old.source !== "git" || old.source_group !== "G" || old.field !== "diff_hunk") continue;
    const oldParsed = parseDiffLines(baseline[i]!.excerpt, queryText, true);
    if (!oldParsed.path || oldParsed.added.length === 0) continue;
    const matching: RankedCandidate[] = [];
    for (const cand of candidates) {
      const cp = parsedCandidates.get(cand.segment_id);
      if (!cp?.path || cp.path !== oldParsed.path || cp.added.length === 0 || cp.removed.length === 0) continue;
      if (!relations.isStrictNewerDescendant(old, cand)) continue;
      let match = false;
      for (const oldAdded of oldParsed.added) {
        if (!cp.removed.includes(oldAdded)) continue;
        if (cp.added.some((line) => line !== oldAdded)) {
          match = true;
          break;
        }
      }
      if (match) matching.push(cand);
    }
    if (matching.length > 1) {
      ambiguous++;
      continue;
    }
    if (matching.length === 1) {
      const cand = matching[0]!;
      const selected = initial.map((x) => ({ ...x, also_in: [...x.also_in] }));
      selected[i] = { row: cand, also_in: [] };
      return {
        selected,
        trigger: {
          triggered: true,
          reason: "unique_descendant_line_replacement",
          replaced_rank: i + 1,
          old_pool_rank: pool.indexOf(old) + 1,
          inserted_pool_rank: pool.indexOf(cand) + 1,
          ambiguous_candidates: ambiguous,
        },
      };
    }
  }
  return {
    selected: initial,
    trigger: {
      triggered: false,
      reason: ambiguous > 0 ? "ambiguous_candidates_rejected" : "no_visible_complete_replacement",
      ...(ambiguous > 0 ? { ambiguous_candidates: ambiguous } : {}),
    },
  };
}

/** Real Git ancestry check with unique prefix resolution; failures are fail-closed. */
export function makeGitRevisionRelation(gitDir: string | undefined): RevisionRelation {
  const fullCache = new Map<string, string | null>();
  const ancCache = new Map<string, boolean>();
  const resolveUnique = (revision: string): string | null => {
    if (fullCache.has(revision)) return fullCache.get(revision)!;
    if (!gitDir || !revision) {
      fullCache.set(revision, null);
      return null;
    }
    try {
      const listed = execFileSync("git", ["-C", gitDir, "rev-parse", `--disambiguate=${revision}`], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      }).trim().split("\n").filter(Boolean);
      const commitObjects = listed.filter((sha) => {
        const r = spawnSync("git", ["-C", gitDir, "cat-file", "-t", sha], { encoding: "utf8" });
        return r.status === 0 && r.stdout.trim() === "commit";
      });
      const full = commitObjects.length === 1 ? commitObjects[0]! : null;
      fullCache.set(revision, full);
      return full;
    } catch {
      fullCache.set(revision, null);
      return null;
    }
  };
  return {
    isStrictNewerDescendant(oldRow, candidate) {
      if (!(candidate.occurred_at_ms > oldRow.occurred_at_ms)) return false;
      if (candidate.segment_id === oldRow.segment_id) return false;
      const oldFull = resolveUnique(oldRow.source_revision);
      const newFull = resolveUnique(candidate.source_revision);
      if (!gitDir || !oldFull || !newFull || oldFull === newFull) return false;
      const key = `${oldFull}|${newFull}`;
      if (ancCache.has(key)) return ancCache.get(key)!;
      const res = spawnSync("git", ["-C", gitDir, "merge-base", "--is-ancestor", oldFull, newFull], {
        encoding: "utf8", stdio: ["ignore", "ignore", "ignore"],
      });
      const ok = res.status === 0;
      ancCache.set(key, ok);
      return ok;
    },
  };
}

function dedupRows(rows: RankedCandidate[]): DedupItem[] {
  const kept: DedupItem[] = [];
  const seenRanges = new Map<string, Array<[number, number]>>();
  const seenHash = new Map<string, { idx: number; source: string }>();
  for (const row of rows) {
    const evKey = `${row.source}|${row.event_id}`;
    const ranges = seenRanges.get(evKey) ?? [];
    if (ranges.some(([s, e]) => row.start_cp < e && s < row.end_cp)) continue;
    const existing = seenHash.get(row.content_hash);
    if (existing && existing.source !== row.source) {
      ranges.push([row.start_cp, row.end_cp]);
      seenRanges.set(evKey, ranges);
      continue;
    }
    kept.push({ row, also_in: [] });
    ranges.push([row.start_cp, row.end_cp]);
    seenRanges.set(evKey, ranges);
    if (!existing) seenHash.set(row.content_hash, { idx: kept.length - 1, source: row.source });
  }
  return kept;
}

/** Blind projection: no arm, ranker version, truncation, audit keys, or rank metadata. */
export function buildBlindProjection(packetId: string, publicPrompt: string, projectAlias: string, hits: E1Hit[]) {
  return {
    packet_id: packetId,
    public_task_prompt: publicPrompt,
    project_alias: projectAlias,
    blinding_level: "partial_blind_source_metadata_visible" as const,
    rendered_top5: hits.map((h) => ({ formatted: h.formatted })),
  };
}

export function runE1(config: E1Config): { runs: E1Run[]; builds: Record<string, BuildIndexResult> } {
  if (config.blocks.length === 0) throw new Error("E1 requires explicit non-empty blocks");
  const blocksById = new Set<string>();
  for (const b of config.blocks) {
    if (blocksById.has(b.block_id)) throw new Error(`duplicate E1 block_id: ${b.block_id}`);
    blocksById.add(b.block_id);
    const m = config.manifests[b.project_alias];
    if (!m) throw new Error(`missing manifest for ${b.project_alias}`);
    if (m.snapshot_id !== b.snapshot_ref || m.as_of_utc !== b.as_of_utc) throw new Error(`block snapshot mismatch: ${b.block_id}`);
    if (!config.queries[b.query_ref]) throw new Error(`unknown query_ref: ${b.query_ref}`);
    if (!Number.isInteger(b.top_k) || b.top_k < 1 || b.item_cp < 48 || b.total_cp < b.item_cp) throw new Error(`invalid display budget: ${b.block_id}`);
  }
  const builds: Record<string, BuildIndexResult> = {};
  const paths: Record<string, string> = {};
  const relations: Record<string, RevisionRelation> = {};
  for (const proj of Object.keys(config.manifests).sort()) {
    const manifest = config.manifests[proj]!;
    const access: AccessContext = {
      project_alias: proj,
      provider: config.provider ?? "ustc",
      ...(config.now_ms !== undefined ? { now_ms: config.now_ms } : {}),
      ...(manifest.workspace ? { workspace: manifest.workspace } : {}),
    };
    const path = join(config.index_dir, `${proj}-OGJ.sqlite`);
    builds[proj] = buildAuthorizedHistoryIndex(path, manifest, ["O", "G", "J"], access, {
      ...(config.auth_clock ? { authClock: config.auth_clock } : {}),
    });
    paths[proj] = path;
    relations[proj] = makeGitRevisionRelation(manifest.git_dir);
  }

  const limit = config.candidate_limit ?? 50;
  const configRef = config.config_ref ?? "e1-k5-i400-t2000-common";
  const runs: E1Run[] = [];
  for (const block of config.blocks) {
    const manifest = config.manifests[block.project_alias]!;
    const tDbOpen = performance.now();
    const db = new DatabaseSync(paths[block.project_alias]!, { readOnly: true });
    const dbOpenMs = performance.now() - tDbOpen;
    try {
      const access: AccessContext = {
        project_alias: block.project_alias,
        provider: config.provider ?? "ustc",
        ...(config.now_ms !== undefined ? { now_ms: config.now_ms } : {}),
        ...(manifest.workspace ? { workspace: manifest.workspace } : {}),
      };
      const caller = normalizeCallerKey(access);
      if (!caller.ok) throw new Error(`invalid caller: ${caller.reason}`);
      const clock = config.auth_clock ?? Date.now;
      const authOpts: { authClock: AuthClock; ignoreCallerNowMs: true } = { authClock: clock, ignoreCallerNowMs: true };
      const clk = resolveAuthNowMs(access, clock, { ignoreCallerNowMs: true });
      if (!clk.ok) throw new Error(clk.reason);
      const tPublic0 = performance.now();
      const tv = performance.now();
      const meta = Object.fromEntries((db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
      const verified = verifyIndexMeta(meta, manifest, access, authOpts);
      const viewVerifyMs = performance.now() - tv;
      if (!verified.ok || verified.needs_rebuild_for_idf) throw new Error(`index not current: ${verified.reason ?? "needs_rebuild_for_idf"}`);
      const queryText = config.queries[block.query_ref]!;
      const queryHash = createHash("sha256").update(queryText).digest("hex").slice(0, 16);
      const asOfMs = Date.parse(manifest.as_of_utc);
      const ftsExpr = buildSafeFtsQuery(queryText);
      let pool: RankedCandidate[] = [];
      let authorizedRawCount = 0;
      let ftsMs = 0;
      let authMs = 0;
      let dedupMs = 0;
      const common = {
        block_id: block.block_id, fact_id: block.fact_id, class: block.category, query_type: block.query_type,
        query_ref: block.query_ref, query_hash: queryHash, project_alias: block.project_alias,
        snapshot_id: manifest.snapshot_id, as_of_utc: manifest.as_of_utc, policy_revision: manifest.policy_revision,
        data_view_hash: verified.data_view_hash, scope_hash: verified.scope_hash, generation_id: verified.generation_id,
        caller_key: caller.key, O: 1 as const, G: 1 as const, J: 1 as const, config_ref: configRef,
        max_item_cp: block.item_cp, max_total_cp: block.total_cp, attempt_id: "a1" as const, attempt_order: 1 as const,
      };
      if (ftsExpr) {
        const tf = performance.now();
        const matched = db.prepare(
          `SELECT s.*, bm25(segments_fts) AS rank_score
           FROM segments_fts f JOIN segments s ON s.segment_id = f.segment_id
           WHERE s.project_alias = ? AND s.state = 'available' AND s.occurred_at_ms <= ?
             AND f.segments_fts MATCH ?
           ORDER BY rank_score ASC, s.segment_id ASC`,
        ).all(block.project_alias, asOfMs, ftsExpr) as unknown as RankedCandidate[];
        ftsMs = performance.now() - tf;
        const ta = performance.now();
        const rows: RankedCandidate[] = [];
        for (const row of matched) {
          if (isSegmentAuthorized(row, manifest, access, asOfMs, authOpts).ok) {
            rows.push(row);
            if (rows.length >= limit) break;
          }
        }
        authorizedRawCount = rows.length;
        authMs = performance.now() - ta;
        const td = performance.now();
        pool = dedupRows(rows).map((d) => d.row);
        dedupMs = performance.now() - td;
      }
      const poolTop5 = pool.slice(0, block.top_k).map((r) => r.segment_id);
      const poolIds = pool.map((r) => r.segment_id);
      const tBaseRender = performance.now();
      const baselineRender = renderScreen(dedupRows(pool), queryText, block.top_k, block.item_cp, block.total_cp);
      const baselineRenderMs = performance.now() - tBaseRender;
      const baseline = baselineRender.screen;
      const baseHitsIds = baselineRender.hits.map((h) => h.id);
      const armSelections: Record<E1Arm, { selected: DedupItem[]; trigger: E1Trigger; selectMs: number }> = {
        U: { selected: baseline.map((s) => s.item), trigger: { triggered: false, reason: "baseline_unchanged" }, selectMs: 0 },
        T: (() => { const t = performance.now(); const v = selectTimeOnly(pool, baseline, block.top_k); return { ...v, selectMs: performance.now() - t }; })(),
        R: (() => { const t = performance.now(); const v = selectRevisionReplacement(pool, baseline, block.top_k, queryText, relations[block.project_alias]!); return { ...v, selectMs: performance.now() - t }; })(),
      };
      for (const arm of ["U", "T", "R"] as const) {
        const choice = armSelections[arm];
        const tr = performance.now();
        const rendered = renderScreen(choice.selected, queryText, block.top_k, block.item_cp, block.total_cp);
        const renderMs = performance.now() - tr;
        const runId = `${block.block_id}-${arm}`;
        const packetId = `BP-${createHash("sha256").update(`e1-v1.8|${configRef}|${runId}`).digest("hex").slice(0, 10)}`;
        runs.push({
          ...common,
          run_id: runId,
          arm,
          ranker_version: E1_RANKER_VERSIONS[arm],
          status: "done",
          coverage: verified.coverage,
          valid: 1,
          failure: "",
          search_status: rendered.hits.length > 0 ? "matched" : (ftsExpr ? "no_match" : "no_terms"),
          candidate_count: authorizedRawCount,
          shown_chars: rendered.shownChars,
          latency_ms: Math.round((performance.now() - tPublic0) * 100) / 100,
          hits_ref: packetId,
          render_content_hash: rendered.hash,
          hits: rendered.hits,
          pool_top5_ids: poolTop5,
          pool_ids: poolIds,
          screen_changed: JSON.stringify(rendered.hits.map((h) => h.id)) !== JSON.stringify(baseHitsIds),
          trigger: choice.trigger,
          timing: {
            view_verify_ms: round2(viewVerifyMs),
            fts_query_ms: round2(ftsMs),
            auth_filter_ms: round2(authMs),
            dedup_ms: round2(dedupMs),
            public_total_ms: round2(dbOpenMs + viewVerifyMs + ftsMs + authMs + dedupMs + baselineRenderMs),
            shared_baseline_render_ms: round2(baselineRenderMs),
            db_open_ms: round2(dbOpenMs),
            arm_select_ms: round2(choice.selectMs),
            arm_render_ms: round2(renderMs),
            arm_total_ms: round2(choice.selectMs + renderMs),
            connection_state: "opened_per_query",
          },
          model_requests: 0,
        });

      }
    } finally {
      db.close();
    }
  }
  return { runs, builds };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
