import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { buildSafeFtsQuery, extractSearchTokens } from "../../../src/memory/tokenize.ts";
import { isSegmentAuthorized } from "./index.ts";
import type { AccessContext, CoverageStatus, SourceManifest } from "./manifest.ts";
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

export interface SearchResponse {
  status: "matched" | "no_match" | "no_terms" | "unavailable";
  coverage: CoverageStatus;
  truncated: boolean;
  shown_chars: number;
  latency_ms: number;
  candidate_count: number;
  hits: SearchHit[];
  top10_diag: SearchDiagEntry[];
}

const DEFAULT_CANDIDATE_LIMIT = 50;
const DEFAULT_TOP_K = 5;
const DEFAULT_MAX_ITEM_CP = 400;
const DEFAULT_MAX_TOTAL_CP = 2000;

interface RawJoinedRow {
  segment_id: string;
  project_alias: string;
  session_alias: string | null;
  event_id: string;
  occurred_at: string;
  occurred_at_ms: number;
  source: string;
  actor: string;
  policy_revision: string;
  start_cp: number;
  end_cp: number;
  content_hash: string;
  allowed_providers_json: string | null;
  retention_until_ms: number | null;
  state: string;
  text: string;
  rank_score: number;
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

/**
 * Single-corpus FTS5 BM25 search with frozen §4.1 rules:
 * - No recency fallback on empty/stopword queries (`no_terms`).
 * - Live re-authorization against provider ACL, retention, and revocations.
 * - Overlap dedup within same (source, event_id); verbatim cross-carrier folding; NEVER folds distinct events.
 * - Global Top-5, ≤ 400 code points per item (incl. metadata), ≤ 2,000 code points total.
 */
export type RerankMode = "none" | "session_first_rep";

export function searchHistoryIndex(
  indexPath: string,
  manifest: SourceManifest,
  queryText: string,
  access: AccessContext,
  options?: { topK?: number; maxItemCp?: number; maxTotalCp?: number; candidateLimit?: number; rerank?: RerankMode },
): SearchResponse {
  const t0 = performance.now();
  const topK = options?.topK ?? DEFAULT_TOP_K;
  const maxItemCp = options?.maxItemCp ?? DEFAULT_MAX_ITEM_CP;
  const maxTotalCp = options?.maxTotalCp ?? DEFAULT_MAX_TOTAL_CP;
  const candidateLimit = options?.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT;

  if (!existsSync(indexPath)) {
    return {
      status: "unavailable",
      coverage: "unavailable",
      truncated: false,
      shown_chars: 0,
      latency_ms: Math.round((performance.now() - t0) * 100) / 100,
      candidate_count: 0,
      hits: [],
      top10_diag: [],
    };
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(indexPath, { readOnly: true });
    const metaRows = db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
    const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
    const coverage = (meta.coverage as CoverageStatus) ?? "unavailable";
    if (meta.status !== "complete") {
      return {
        status: "unavailable",
        coverage: "unavailable",
        truncated: false,
        shown_chars: 0,
        latency_ms: Math.round((performance.now() - t0) * 100) / 100,
        candidate_count: 0,
        hits: [],
        top10_diag: [],
      };
    }

    const ftsExpr = buildSafeFtsQuery(queryText);
    if (!ftsExpr) {
      return {
        status: "no_terms",
        coverage,
        truncated: false,
        shown_chars: 0,
        latency_ms: Math.round((performance.now() - t0) * 100) / 100,
        candidate_count: 0,
        hits: [],
        top10_diag: [],
      };
    }

    const asOfMs = Date.parse(manifest.as_of_utc);
    const rows = db
      .prepare(
        `SELECT s.*, bm25(segments_fts) AS rank_score
         FROM segments_fts f
         JOIN segments s ON s.segment_id = f.segment_id
         WHERE s.project_alias = ? AND s.state = 'available' AND s.occurred_at_ms <= ? AND f.segments_fts MATCH ?
         ORDER BY rank_score ASC, s.segment_id ASC
         LIMIT ?`,
      )
      .all(access.project_alias, asOfMs, ftsExpr, candidateLimit) as unknown as RawJoinedRow[];

    // Live re-authorization (H04, H05)
    const authorizedRows = rows.filter((r) => isSegmentAuthorized(r, manifest, access, asOfMs).ok);

    // Deduplication (§4.1 rule 4):
    // 1. Overlapping windows within the SAME (source, event_id) -> keep highest ranked.
    // 2. Verbatim identical text across DIFFERENT sources -> fold and keep also_in provenance.
    // 3. Distinct event_ids within same source (e.g., A -> B -> A) -> NEVER fold.
    const kept: Array<{ row: RawJoinedRow; also_in: string[] }> = [];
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
        if (!list.includes(ref)) list.push(ref);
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

    // Optional single-variable rerank (S1 §8.1 M1-R):
    // "session_first_rep" emits one top-BM25 representative per distinct session first
    // (preserving non-session items in natural relative order), then appends deferred session
    // candidates in their original BM25 order. Pool size and lexical matching are unchanged.
    const rerankMode: RerankMode = options?.rerank ?? "none";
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

    const top10_diag: SearchDiagEntry[] = ordered.slice(0, 10).map((item, i) => ({
      rank: i + 1,
      id: item.row.segment_id,
      source: item.row.source,
      actor: item.row.actor,
      at: item.row.occurred_at,
      event_id: item.row.event_id,
      bm25: Math.round(item.row.rank_score * 10000) / 10000,
    }));

    const queryTokens = extractSearchTokens(queryText);
    const hits: SearchHit[] = [];
    let shownChars = 0;
    let truncated = ordered.length > topK;

    for (const item of ordered.slice(0, topK)) {
      const { row, also_in } = item;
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
        ...(also_in.length > 0 ? { also_in } : {}),
        readable: true,
      });
    }

    return {
      status: hits.length > 0 ? "matched" : "no_match",
      coverage,
      truncated,
      shown_chars: shownChars,
      latency_ms: Math.round((performance.now() - t0) * 100) / 100,
      candidate_count: authorizedRows.length,
      hits,
      top10_diag,
    };
  } finally {
    db?.close();
  }
}
