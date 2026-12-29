import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { buildSafeFtsQuery, extractSearchTokens } from "../../../src/memory/tokenize.ts";
import { isSegmentAuthorized, registerSearchCacheInvalidator, verifyIndexMeta, type SegmentAuthRow } from "./index.ts";
import {
  normalizeCallerKey,
  resolveAuthNowMs,
  type AccessContext,
  type AuthClock,
  type CoverageStatus,
  type SourceManifest,
} from "./manifest.ts";
import { toCodePoints } from "./segments.ts";

export interface SearchHit {
  id: string;
  source: string;
  actor: string;
  at: string;
  event_id: string;
  range_cp: [number, number];
  excerpt: string;
  formatted: string;
  also_in?: string[];
  readable: boolean;
}

export interface SearchDiagEntry {
  rank: number;
  id: string;
  source: string;
  actor: string;
  at: string;
  event_id: string;
  bm25: number;
}

export interface SearchTiming {
  db_open_ms: number;
  meta_verify_ms: number;
  cache_check_ms: number;
  fts_query_ms: number;
  auth_filter_ms: number;
  rank_select_ms: number;
  render_ms: number;
  unclassified_ms: number;
  e2e_ms: number;
}

export interface SearchResponse {
  status: "matched" | "no_match" | "no_terms" | "unavailable";
  coverage: CoverageStatus;
  truncated: boolean;
  shown_chars: number;
  latency_ms: number;
  candidate_count: number;
  hits: SearchHit[];
  top10_diag: SearchDiagEntry[];
  generation_id?: string;
  data_view_hash?: string;
  scope_hash?: string;
  cache_hit?: boolean;
  needs_rebuild_for_idf?: boolean;
  auth_now_ms?: number;
  /** Local-reviewer-only audit detail; never emitted to model callers. */
  audit_reason?: string;
  timing?: SearchTiming;
}

const DEFAULT_CANDIDATE_LIMIT = 50;
const DEFAULT_TOP_K = 5;
const DEFAULT_MAX_ITEM_CP = 400;
const DEFAULT_MAX_TOTAL_CP = 2000;
const MAX_CACHE_ENTRIES = 128;

interface RawJoinedRow extends SegmentAuthRow {
  segment_id: string;
  occurred_at: string;
  source: string;
  actor: string;
  start_cp: number;
  end_cp: number;
  content_hash: string;
  text: string;
  rank_score: number;
}

interface AlsoInEntry {
  ref: string;
  row: SegmentAuthRow;
}

interface CacheEntry {
  index_path: string;
  response: SearchResponse;
  hit_rows: SegmentAuthRow[];
  top10_rows: SegmentAuthRow[];
  also_in_by_hit_id: Map<string, AlsoInEntry[]>;
}

const queryCache = new Map<string, CacheEntry>();

export function invalidateSearchCache(indexPath?: string): void {
  if (!indexPath) {
    queryCache.clear();
    return;
  }
  for (const [k, v] of queryCache.entries()) {
    if (v.index_path === indexPath) {
      queryCache.delete(k);
    }
  }
}

export function getSearchCacheSize(): number {
  return queryCache.size;
}

registerSearchCacheInvalidator(invalidateSearchCache);

function setCacheEntry(key: string, entry: CacheEntry): void {
  if (queryCache.has(key)) queryCache.delete(key);
  queryCache.set(key, entry);
  while (queryCache.size > MAX_CACHE_ENTRIES) {
    const oldest = queryCache.keys().next().value;
    if (oldest === undefined) break;
    queryCache.delete(oldest);
  }
}

function centerExcerptAroundMatch(text: string, tokens: string[], maxBodyCp: number): string {
  const cps = toCodePoints(text);
  if (cps.length <= maxBodyCp) return text;

  const lowerText = text.toLowerCase();
  let matchCharIdx = -1;
  for (const tok of tokens) {
    const idx = lowerText.indexOf(tok.toLowerCase());
    if (idx !== -1 && (matchCharIdx === -1 || idx < matchCharIdx)) {
      matchCharIdx = idx;
    }
  }
  const matchCpIdx = matchCharIdx === -1 ? 0 : toCodePoints(text.slice(0, matchCharIdx)).length;
  const half = Math.floor(maxBodyCp / 2);
  let start = Math.max(0, matchCpIdx - half);
  let end = start + maxBodyCp;
  if (end > cps.length) {
    end = cps.length;
    start = Math.max(0, end - maxBodyCp);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < cps.length ? "…" : "";
  const innerBudget = Math.max(1, maxBodyCp - prefix.length - suffix.length);
  const sliced = cps.slice(start, start + innerBudget).join("");
  return `${prefix}${sliced}${suffix}`;
}

export type RerankMode = "none" | "session_first_rep";

function unavailableSearchResponse(
  t0: number,
  access: AccessContext,
  auditReason: string,
  extra: { coverage?: CoverageStatus; needsRebuild?: boolean; timing?: SearchTiming } = {},
): SearchResponse {
  const isReviewer = access.caller_kind === "local_reviewer" && Boolean(access.reviewer_id?.trim());
  return {
    status: "unavailable",
    coverage: extra.coverage ?? "unavailable",
    truncated: false,
    shown_chars: 0,
    latency_ms: Math.round((performance.now() - t0) * 100) / 100,
    candidate_count: 0,
    hits: [],
    top10_diag: [],
    ...(extra.needsRebuild !== undefined ? { needs_rebuild_for_idf: extra.needsRebuild } : {}),
    ...(extra.timing ? { timing: extra.timing } : {}),
    ...(isReviewer ? { audit_reason: auditReason } : {}),
  };
}

function buildRenderedHits(
  ordered: Array<{ row: RawJoinedRow; also_in: AlsoInEntry[] }>,
  manifest: SourceManifest,
  access: AccessContext,
  asOfMs: number,
  queryTokens: string[],
  topK: number,
  maxItemCp: number,
  maxTotalCp: number,
  authOpts: { authClock: AuthClock; ignoreCallerNowMs: true },
): {
  hits: SearchHit[];
  top10_diag: SearchDiagEntry[];
  shown_chars: number;
  truncated: boolean;
  hit_rows: SegmentAuthRow[];
  top10_rows: SegmentAuthRow[];
  also_in_by_hit_id: Map<string, AlsoInEntry[]>;
} {
  const authorizedOrdered = ordered.filter((item) => isSegmentAuthorized(item.row, manifest, access, asOfMs, authOpts).ok);

  const top10Slice = authorizedOrdered.slice(0, 10);
  const top10_diag: SearchDiagEntry[] = top10Slice.map((item, i) => ({
    rank: i + 1,
    id: item.row.segment_id,
    source: item.row.source,
    actor: item.row.actor,
    at: item.row.occurred_at,
    event_id: item.row.event_id,
    bm25: Math.round(item.row.rank_score * 10000) / 10000,
  }));
  const top10_rows: SegmentAuthRow[] = top10Slice.map((item) => ({
    project_alias: item.row.project_alias,
    source: item.row.source,
    session_alias: item.row.session_alias,
    event_id: item.row.event_id,
    occurred_at_ms: item.row.occurred_at_ms,
    allowed_providers_json: item.row.allowed_providers_json,
    retention_until_ms: item.row.retention_until_ms,
    policy_revision: item.row.policy_revision,
    state: item.row.state,
  }));

  const hits: SearchHit[] = [];
  const hitRows: SegmentAuthRow[] = [];
  const alsoInMap = new Map<string, AlsoInEntry[]>();
  let shownChars = 0;
  let truncated = authorizedOrdered.length > topK;

  for (const item of authorizedOrdered.slice(0, topK)) {
    const { row, also_in } = item;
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
    hitRows.push({
      project_alias: row.project_alias,
      source: row.source,
      session_alias: row.session_alias,
      event_id: row.event_id,
      occurred_at_ms: row.occurred_at_ms,
      allowed_providers_json: row.allowed_providers_json,
      retention_until_ms: row.retention_until_ms,
      policy_revision: row.policy_revision,
      state: row.state,
    });
    if (validAlsoIn.length > 0) {
      alsoInMap.set(row.segment_id, validAlsoIn);
    }
  }

  return { hits, top10_diag, shown_chars: shownChars, truncated, hit_rows: hitRows, top10_rows, also_in_by_hit_id: alsoInMap };
}

/**
 * Single-corpus FTS5 BM25 search (v1.7 P0-A):
 * - Unified manifest/view/scope/revocation check before search and before emitting.
 * - Authorizes BEFORE applying candidateLimit (never lets 50 unauthorized hits crowd out 1 authorized hit).
 * - Query cache bound to generation_id/data_view_hash/scope_hash/policy_revision/caller with live re-auth on hit.
 * - Revocation strips `also_in` refs as well as hits and neighbors.
 */
export function searchHistoryIndex(
  indexPath: string,
  manifest: SourceManifest,
  queryText: string,
  access: AccessContext,
  options?: {
    topK?: number;
    maxItemCp?: number;
    maxTotalCp?: number;
    candidateLimit?: number;
    rerank?: RerankMode;
    useCache?: boolean;
    authClock?: AuthClock;
    ignoreCallerNowMs?: boolean;
    onBeforeEmit?: () => SourceManifest | void;
  },
): SearchResponse {
  const t0 = performance.now();
  const phases = {
    db_open_ms: 0,
    meta_verify_ms: 0,
    cache_check_ms: 0,
    fts_query_ms: 0,
    auth_filter_ms: 0,
    rank_select_ms: 0,
    render_ms: 0,
  };
  const timingSnapshot = (): SearchTiming => {
    const e2e = performance.now() - t0;
    const classified = Object.values(phases).reduce((a, b) => a + b, 0);
    return {
      ...Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, Math.round(v * 100) / 100])),
      unclassified_ms: Math.max(0, Math.round((e2e - classified) * 100) / 100),
      e2e_ms: Math.round(e2e * 100) / 100,
    } as SearchTiming;
  };
  const topK = options?.topK ?? DEFAULT_TOP_K;
  const maxItemCp = options?.maxItemCp ?? DEFAULT_MAX_ITEM_CP;
  const maxTotalCp = options?.maxTotalCp ?? DEFAULT_MAX_TOTAL_CP;
  const candidateLimit = options?.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT;
  const rerankMode: RerankMode = options?.rerank ?? "none";
  const useCache = options?.useCache ?? true;

  if (!existsSync(indexPath)) {
    return unavailableSearchResponse(t0, access, "index_missing");
  }

  const caller = normalizeCallerKey(access);
  if (!caller.ok) {
    return unavailableSearchResponse(t0, access, caller.reason ?? "caller_invalid");
  }

  const clk = resolveAuthNowMs(access, options?.authClock, { ignoreCallerNowMs: options?.ignoreCallerNowMs });
  if (!clk.ok) {
    return unavailableSearchResponse(t0, access, clk.reason);
  }
  const pinnedAuthOpts: { authClock: AuthClock; ignoreCallerNowMs: true } = {
    authClock: () => clk.now_ms,
    ignoreCallerNowMs: true,
  };

  let db: DatabaseSync | undefined;
  try {
    const tOpen = performance.now();
    db = new DatabaseSync(indexPath, { readOnly: true });
    phases.db_open_ms = performance.now() - tOpen;
    const tVerify = performance.now();
    const metaRows = db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
    const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
    const verified = verifyIndexMeta(meta, manifest, access, pinnedAuthOpts);
    phases.meta_verify_ms = performance.now() - tVerify;
    if (!verified.ok) {
      invalidateSearchCache(indexPath);
      return unavailableSearchResponse(t0, access, verified.reason ?? "index_invalid", { timing: timingSnapshot() });
    }
    // Expired rows or post-build revocations change BM25 statistics. Do not rank on stale IDF.
    if (verified.needs_rebuild_for_idf) {
      invalidateSearchCache(indexPath);
      return unavailableSearchResponse(t0, access, "needs_rebuild_for_idf", {
        coverage: verified.coverage,
        needsRebuild: true,
        timing: timingSnapshot(),
      });
    }

    const ftsExpr = buildSafeFtsQuery(queryText);
    if (!ftsExpr) {
      return {
        status: "no_terms",
        coverage: verified.coverage,
        truncated: false,
        shown_chars: 0,
        latency_ms: Math.round((performance.now() - t0) * 100) / 100,
        candidate_count: 0,
        hits: [],
        top10_diag: [],
        generation_id: verified.generation_id,
        data_view_hash: verified.data_view_hash,
        scope_hash: verified.scope_hash,
        cache_hit: false,
        needs_rebuild_for_idf: verified.needs_rebuild_for_idf,
        auth_now_ms: clk.now_ms,
      };
    }

    const asOfMs = Date.parse(manifest.as_of_utc);
    const cacheKey = JSON.stringify([
      indexPath,
      verified.generation_id,
      verified.data_view_hash,
      verified.scope_hash,
      manifest.policy_revision,
      caller.key,
      queryText,
      topK,
      maxItemCp,
      maxTotalCp,
      candidateLimit,
      rerankMode,
    ]);

    if (useCache && queryCache.has(cacheKey) && !options?.onBeforeEmit) {
      const tCache = performance.now();
      const cached = queryCache.get(cacheKey)!;
      const allHitsValid = cached.hit_rows.every((r) => isSegmentAuthorized(r, manifest, access, asOfMs, pinnedAuthOpts).ok);
      const allTop10Valid = cached.top10_rows.every((r) => isSegmentAuthorized(r, manifest, access, asOfMs, pinnedAuthOpts).ok);
      let allAlsoInValid = true;
      for (const list of cached.also_in_by_hit_id.values()) {
        if (!list.every((a) => isSegmentAuthorized(a.row, manifest, access, asOfMs, pinnedAuthOpts).ok)) {
          allAlsoInValid = false;
          break;
        }
      }
      phases.cache_check_ms = performance.now() - tCache;
      if (allHitsValid && allTop10Valid && allAlsoInValid) {
        return {
          ...cached.response,
          latency_ms: Math.round((performance.now() - t0) * 100) / 100,
          cache_hit: true,
          needs_rebuild_for_idf: verified.needs_rebuild_for_idf,
          auth_now_ms: clk.now_ms,
          timing: timingSnapshot(),
        };
      }
      queryCache.delete(cacheKey);
    }

    // Authorize BEFORE candidateLimit so unauthorized rows never crowd out authorized hits.
    const tFts = performance.now();
    const allMatchedRows = db
      .prepare(
        `SELECT s.*, bm25(segments_fts) AS rank_score
         FROM segments_fts f
         JOIN segments s ON s.segment_id = f.segment_id
         WHERE s.project_alias = ? AND s.state = 'available' AND s.occurred_at_ms <= ? AND f.segments_fts MATCH ?
         ORDER BY rank_score ASC, s.segment_id ASC`,
      )
      .all(access.project_alias, asOfMs, ftsExpr) as unknown as RawJoinedRow[];

    phases.fts_query_ms = performance.now() - tFts;
    const authorizedRows: RawJoinedRow[] = [];
    const tAuth = performance.now();
    for (const r of allMatchedRows) {
      if (isSegmentAuthorized(r, manifest, access, asOfMs, pinnedAuthOpts).ok) {
        authorizedRows.push(r);
        if (authorizedRows.length >= candidateLimit) break;
      }
    }
    phases.auth_filter_ms = performance.now() - tAuth;

    const tSelect = performance.now();
    // Deduplication: overlap within same (source, event_id); verbatim cross-carrier folding; distinct events kept.
    const kept: Array<{ row: RawJoinedRow; also_in: AlsoInEntry[] }> = [];
    const seenEventRanges = new Map<string, Array<[number, number]>>();
    const seenByHashCarrier = new Map<string, { idx: number; source: string }>();

    for (const row of authorizedRows) {
      const evKey = `${row.source}|${row.event_id}`;
      const ranges = seenEventRanges.get(evKey) ?? [];
      const overlaps = ranges.some(([s, e]) => row.start_cp < e && s < row.end_cp);
      if (overlaps) continue;

      const existing = seenByHashCarrier.get(row.content_hash);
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
        seenEventRanges.set(evKey, ranges);
        continue;
      }

      const idx = kept.length;
      kept.push({ row, also_in: [] });
      ranges.push([row.start_cp, row.end_cp]);
      seenEventRanges.set(evKey, ranges);
      if (!existing) {
        seenByHashCarrier.set(row.content_hash, { idx, source: row.source });
      }
    }

    const ordered = (() => {
      if (rerankMode !== "session_first_rep") return kept;
      const seenSessions = new Set<string>();
      const primary: typeof kept = [];
      const deferred: typeof kept = [];
      for (const item of kept) {
        const isSession = item.row.source === "session" && Boolean(item.row.session_alias);
        if (!isSession) {
          primary.push(item);
          continue;
        }
        const key = `session:${item.row.session_alias!}`;
        if (!seenSessions.has(key)) {
          seenSessions.add(key);
          primary.push(item);
        } else {
          deferred.push(item);
        }
      }
      return [...primary, ...deferred];
    })();
    phases.rank_select_ms = performance.now() - tSelect;

    // Mid-query policy switch / clock-advance guard (H18, H26): re-verify before emitting.
    let emitManifest = manifest;
    let emitAuthOpts = pinnedAuthOpts;
    let emitAuthNowMs = clk.now_ms;
    let emitNeedsRebuild: boolean = verified.needs_rebuild_for_idf;
    let switchedDuringQuery = false;
    if (options?.onBeforeEmit) {
      const updated = options.onBeforeEmit();
      const emitClk = resolveAuthNowMs(access, options?.authClock, { ignoreCallerNowMs: options?.ignoreCallerNowMs });
      if (!emitClk.ok) {
        invalidateSearchCache(indexPath);
        return unavailableSearchResponse(t0, access, emitClk.reason);
      }
      emitAuthNowMs = emitClk.now_ms;
      emitAuthOpts = { authClock: () => emitAuthNowMs, ignoreCallerNowMs: true };
      switchedDuringQuery = true;
      if (updated) emitManifest = updated;
      const reVerified = verifyIndexMeta(meta, emitManifest, access, emitAuthOpts);
      if (!reVerified.ok) {
        invalidateSearchCache(indexPath);
        return unavailableSearchResponse(t0, access, reVerified.reason ?? "stale_view_on_emit");
      }
      emitNeedsRebuild = reVerified.needs_rebuild_for_idf;
      if (emitNeedsRebuild) {
        invalidateSearchCache(indexPath);
        return unavailableSearchResponse(t0, access, "needs_rebuild_for_idf", {
          coverage: reVerified.coverage,
          needsRebuild: true,
          timing: timingSnapshot(),
        });
      }
    }

    const emitAsOfMs = Date.parse(emitManifest.as_of_utc);
    const queryTokens = extractSearchTokens(queryText);
    const tRender = performance.now();
    const rendered = buildRenderedHits(
      ordered,
      emitManifest,
      access,
      emitAsOfMs,
      queryTokens,
      topK,
      maxItemCp,
      maxTotalCp,
      emitAuthOpts,
    );
    phases.render_ms = performance.now() - tRender;

    const response: SearchResponse = {
      status: rendered.hits.length > 0 ? "matched" : "no_match",
      coverage: verified.coverage,
      truncated: rendered.truncated,
      shown_chars: rendered.shown_chars,
      latency_ms: Math.round((performance.now() - t0) * 100) / 100,
      candidate_count: authorizedRows.length,
      hits: rendered.hits,
      top10_diag: rendered.top10_diag,
      generation_id: verified.generation_id,
      data_view_hash: verified.data_view_hash,
      scope_hash: verified.scope_hash,
      cache_hit: false,
      needs_rebuild_for_idf: emitNeedsRebuild,
      auth_now_ms: emitAuthNowMs,
      timing: timingSnapshot(),
    };

    if (useCache && !switchedDuringQuery) {
      setCacheEntry(cacheKey, {
        index_path: indexPath,
        response,
        hit_rows: rendered.hit_rows,
        top10_rows: rendered.top10_rows,
        also_in_by_hit_id: rendered.also_in_by_hit_id,
      });
    }

    return response;
  } finally {
    db?.close();
  }
}
