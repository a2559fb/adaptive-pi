import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SourceGroup } from "./manifest.ts";
import type { RawRunRecord } from "./replay.ts";

export type SupportLevel = "full" | "partial" | "absent" | "unknown" | "na";
export type FirstFullRank = number | "not_in_top10" | "gt10" | "absent" | "unknown" | "na";
export type ScreenSupport = 1 | 0 | "unknown" | "na";

export interface SourceTokenRule {
  all?: string[];
  any?: string[];
}

export interface RequiredPointSpec {
  point_id: string;
  description: string;
  /** Any inner conjunction of SourceGroups satisfies this point (e.g. [["G","J"], ["O"]]). */
  satisfied_by_any: SourceGroup[][];
  /** Optional tokens: all tokens must appear inside the matched evidence rows of a winning conjunction. */
  required_tokens_all?: string[];
  /** Optional alternative tokens: at least one must appear inside the matched evidence rows of a winning conjunction. */
  required_tokens_any?: string[];
  /** Optional per-source token checks applied inside each source's matched rows. */
  required_tokens_by_source?: Partial<Record<SourceGroup, SourceTokenRule>>;
  /** Optional explicit event IDs per source verifying indexed presence. */
  evidence_refs_by_source?: Partial<Record<SourceGroup, string[]>>;
}

export interface FactCard {
  fact_id: string;
  project_alias: string;
  snapshot_id: string;
  as_of: string;
  branch: string;
  class: string;
  visible_now: string;
  support_O: "full" | "partial" | "absent" | "unknown";
  support_G: "full" | "partial" | "absent" | "unknown";
  support_J: "full" | "partial" | "absent" | "unknown";
  required_points: string[];
  required_point_specs?: RequiredPointSpec[];
  disallowed_claims: string[];
  evidence_refs: string[];
  valid_interval: string;
  action_if_known: string;
  reviewer: string;
}

export interface BlindGrade {
  packet_id: string;
  first_full_rank?: FirstFullRank;
  hit_rank?: number | "miss" | "not_in_top10" | "gt10" | "absent" | "unknown" | "na";
  scan_limit?: number;
  absent_scope?: "source" | "index" | "match_set" | "unknown";
  screen_support: ScreenSupport;
  stale_only?: 1 | 0 | "na";
  harmful?: 1 | 0;
  unsupported_answer_like?: 1 | 0;
  conflict_visible?: 1 | 0 | "na";
  indexed_support?: SupportLevel;
  first_gap?:
    | "none"
    | "source_record"
    | "auth_scope"
    | "index_coverage"
    | "matching"
    | "ranking"
    | "presentation"
    | "unknown"
    | "na";
  reviewer: string;
  note?: string;
}

export type AdjudicationField = "source_support" | "indexed_support" | "screen_support";

export interface AdjudicationRecord {
  adjudication_id: string;
  block_id: string;
  run_id: string;
  attempt_id?: string;
  fact_id: string;
  kind: "screen_exceeds_source" | "screen_exceeds_indexed" | "indexed_exceeds_source";
  target_field?: AdjudicationField;
  original_value: string;
  adjudicated_value: string | null;
  status: "pending" | "resolved";
  reason: string;
  reviewer: string;
  evidence_refs?: string[];
}

export interface RejectedAdjudication {
  adjudication_id: string;
  block_id: string;
  run_id: string;
  kind: AdjudicationRecord["kind"];
  reason: string;
}

export interface AdjudicationDiff {
  block_id: string;
  run_id: string;
  attempt_id: string;
  fact_id: string;
  arm: string;
  query_type: string;
  field: AdjudicationField;
  original_value: string;
  new_value: string;
  adjudication_id: string;
  reviewer: string;
  reason: string;
}

export interface ReconciledAttempt {
  block_id: string;
  attempt_id: string;
  category: "technical_failure" | "policy_or_leak_violation";
  reason: string;
  reviewer: string;
}

export type ScoreableRun = Omit<RawRunRecord, "hits" | "top10_diag"> & {
  hits?: RawRunRecord["hits"];
  top10_diag?: RawRunRecord["top10_diag"];
  caller_key?: string;
  query_hash?: string;
  top_k?: number;
  max_item_cp?: number;
  max_total_cp?: number;
  render_content_hash?: string;
  attempt_order?: number;
};

export interface ScoredRow {
  run_id: string;
  block_id: string;
  attempt_id: string;
  is_primary_attempt: boolean;
  order_in_block: number;
  fact_id: string;
  class: string;
  query_type: string;
  arm: string;
  O: number;
  G: number;
  J: number;
  project_alias: string;
  snapshot_id: string;
  as_of_utc: string;
  policy_revision: string;
  data_view_hash: string;
  scope_hash: string;
  caller_key: string;
  query_ref: string;
  config_ref: string;
  status: string;
  coverage: string;
  search_status: string;
  run_valid: 1 | 0;
  row_valid: 1 | 0;
  block_valid: 1 | 0;
  failure: string;
  source_support: SupportLevel;
  source_support_basis: "required_points_conjunction" | "legacy_archived_field" | "negative_na" | "missing_card";
  indexed_support: SupportLevel;
  indexed_support_basis: "index_db_verified" | "explicit_override" | "archived_grade" | "negative_na" | "unknown";
  raw_hit_rank: string | number;
  scan_limit: number | "unknown";
  absent_scope: string;
  first_full_rank: FirstFullRank;
  screen_support: ScreenSupport;
  stale_only: 1 | 0 | "na" | "unknown";
  harmful: 1 | 0 | "unknown";
  unsupported_answer_like: 1 | 0 | "unknown";
  conflict_visible: 1 | 0 | "na" | "unknown";
  query_hash: string;
  shown_chars: number;
  latency_ms: number;
  hits_ref: string;
  reviewer: string;
  first_gap: string;
}

export interface AttemptAudit {
  block_id: string;
  attempt_id: string;
  attempt_order: number;
  run_ids: string[];
  arms: string[];
  valid: boolean;
  selected_for_primary: boolean;
  reconciled_category?: ReconciledAttempt["category"];
  failure_reasons: string[];
}

export interface ExpectedIndexView {
  data_view_hash?: string;
  scope_hash?: string;
  generation_id?: string;
}

export interface IndexedSupportResult {
  level: SupportLevel;
  satisfied_points: string[];
  partial_points: string[];
  missing_points: string[];
  missing_sources_by_point: Record<string, SourceGroup[]>;
  reason?: string;
}

export interface StrictScoreSummary {
  total_input_rows: number;
  primary_rows: number;
  total_blocks_seen: number;
  valid_blocks: number;
  invalid_blocks: number;
  unique_positive_facts: number;
  positive_valid_blocks: number;
  negative_valid_blocks: number;
  legal_no_match_rows: number;
  legal_no_terms_rows: number;
  missing_grade_rows: number;
  duplicate_grade_rows: number;
  active_missing_grade_rows: number;
  active_duplicate_grade_rows: number;
  historical_failed_attempts: number;
  unreconciled_failed_attempts: number;
  policy_violation_attempts: number;
  duplicate_packet_ref_rows: number;
  missing_planned_blocks: string[];
  double_counted_blocks: number;
  promotion_blocked: boolean;
  promotion_block_reasons: string[];
  score_input_sha256: string;
  pending_adjudications: AdjudicationRecord[];
  resolved_adjudications: AdjudicationRecord[];
  rejected_adjudications: RejectedAdjudication[];
  adjudication_diffs: AdjudicationDiff[];
  attempts_audit: AttemptAudit[];
  invalid_block_details: Array<{ block_id: string; attempt_id: string; reasons: string[] }>;
  arm_summary: Record<string, Record<string, unknown>>;
  adjudicated_arm_summary: Record<string, Record<string, unknown>>;
  negative_summary: {
    runs: number;
    valid_blocks: number;
    harmful: number;
    unsupported_answer_like: number;
    unknown_harmful: number;
  };
  rows: ScoredRow[];
  adjudicated_rows: ScoredRow[];
}

const LEGAL_SEARCH_STATUSES = new Set(["matched", "no_match", "no_terms"]);

function activeGroups(o: number, g: number, j: number): SourceGroup[] {
  const out: SourceGroup[] = [];
  if (o) out.push("O");
  if (g) out.push("G");
  if (j) out.push("J");
  return out;
}

function checkTokenRule(text: string, rule: SourceTokenRule | undefined): boolean {
  if (!rule) return true;
  if (rule.all && rule.all.length > 0 && !rule.all.every((t) => text.includes(t))) return false;
  if (rule.any && rule.any.length > 0 && !rule.any.some((t) => text.includes(t))) return false;
  return true;
}

/**
 * Shared conjunctive evaluation over `pt.satisfied_by_any` (v1.7 review B1).
 * A point is satisfied ONLY when at least one allowed conjunction `conj` has EVERY member satisfied.
 */
function evaluatePointConjunctions(
  pt: RequiredPointSpec,
  evalConjunction: (conj: SourceGroup[]) => {
    satisfied: boolean;
    matchedSources: SourceGroup[];
    missingSources: SourceGroup[];
  },
): {
  satisfied: boolean;
  partial: boolean;
  missingSources: SourceGroup[];
} {
  let bestMatchedCount = -1;
  let bestMissing: SourceGroup[] = [];
  let anyPartial = false;

  for (const conj of pt.satisfied_by_any) {
    if (conj.length === 0) continue;
    const res = evalConjunction(conj);
    if (res.satisfied) {
      return { satisfied: true, partial: false, missingSources: [] };
    }
    if (res.matchedSources.length > 0) {
      anyPartial = true;
    }
    if (res.matchedSources.length > bestMatchedCount) {
      bestMatchedCount = res.matchedSources.length;
      bestMissing = res.missingSources;
    }
  }
  return { satisfied: false, partial: anyPartial, missingSources: bestMissing };
}

/**
 * Independent raw-source support check (v1.7 §3.1, H20, B1).
 * Evaluates cross-source conjunctions over required points when `required_point_specs` are defined;
 * falls back transparently to legacy `support_O/G/J` when specs are absent.
 */
export function evaluateSourceSupport(
  card: FactCard | undefined,
  o: number,
  g: number,
  j: number,
): {
  level: SupportLevel;
  basis: ScoredRow["source_support_basis"];
  satisfied_points: string[];
  partial_points: string[];
  missing_points: string[];
  missing_sources_by_point: Record<string, SourceGroup[]>;
} {
  if (!card) {
    return {
      level: "unknown",
      basis: "missing_card",
      satisfied_points: [],
      partial_points: [],
      missing_points: [],
      missing_sources_by_point: {},
    };
  }
  const active = new Set(activeGroups(o, g, j));
  if (card.required_point_specs && card.required_point_specs.length > 0) {
    const satisfied: string[] = [];
    const partial: string[] = [];
    const missing: string[] = [];
    const missingSourcesByPoint: Record<string, SourceGroup[]> = {};
    for (const pt of card.required_point_specs) {
      const ev = evaluatePointConjunctions(pt, (conj) => {
        const matchedSources = conj.filter((sg) => active.has(sg));
        const missingSources = conj.filter((sg) => !active.has(sg));
        return {
          satisfied: missingSources.length === 0,
          matchedSources,
          missingSources,
        };
      });
      if (ev.satisfied) {
        satisfied.push(pt.point_id);
      } else if (ev.partial) {
        partial.push(pt.point_id);
        missingSourcesByPoint[pt.point_id] = ev.missingSources;
      } else {
        missing.push(pt.point_id);
        missingSourcesByPoint[pt.point_id] = ev.missingSources;
      }
    }
    const level: SupportLevel =
      satisfied.length === card.required_point_specs.length
        ? "full"
        : satisfied.length > 0 || partial.length > 0
          ? "partial"
          : "absent";
    return {
      level,
      basis: "required_points_conjunction",
      satisfied_points: satisfied,
      partial_points: partial,
      missing_points: missing,
      missing_sources_by_point: missingSourcesByPoint,
    };
  }

  // Legacy fallback (explicitly tagged — never fabricates cross-source combination).
  const levels: string[] = [];
  if (o) levels.push(card.support_O);
  if (g) levels.push(card.support_G);
  if (j) levels.push(card.support_J);
  const level: SupportLevel = levels.includes("full")
    ? "full"
    : levels.includes("partial")
      ? "partial"
      : levels.length > 0 && levels.every((x) => x === "absent")
        ? "absent"
        : "unknown";
  return {
    level,
    basis: "legacy_archived_field",
    satisfied_points: [],
    partial_points: [],
    missing_points: [],
    missing_sources_by_point: {},
  };
}

/**
 * Independent indexed-support check against actual SQLite segments (v1.7 §3.1, H19, B1, H27, H28).
 * - NEVER infers `indexed_support` from `coverage === "complete"`.
 * - Enforces conjunctive `G ∧ J` within the SAME required point (every source in a winning conjunction must match).
 * - Checks global `required_tokens_all/any` ONLY against matched referenced rows (never unrelated DB rows).
 * - When `expectedView` is provided, verifies SQLite `meta` matches the run's view/scope/generation.
 */
export function evaluateIndexedSupportFromDb(
  indexPath: string,
  card: FactCard,
  activeSources: SourceGroup[],
  expectedView?: ExpectedIndexView,
): IndexedSupportResult {
  const allPointIds = card.required_point_specs?.map((p) => p.point_id) ?? [];
  if (!existsSync(indexPath) || !card.required_point_specs || card.required_point_specs.length === 0) {
    return {
      level: "unknown",
      satisfied_points: [],
      partial_points: [],
      missing_points: allPointIds,
      missing_sources_by_point: {},
      reason: !existsSync(indexPath) ? "index_missing" : "missing_required_point_specs",
    };
  }
  const activeSet = new Set(activeSources);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(indexPath, { readOnly: true });

    // Optional strict view binding against SQLite `meta` (omitted only for minimal projections without `meta`).
    if (
      expectedView &&
      (expectedView.data_view_hash || expectedView.scope_hash || expectedView.generation_id)
    ) {
      const hasMeta = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'")
        .get() as { name: string } | undefined;
      if (!hasMeta) {
        return {
          level: "unknown",
          satisfied_points: [],
          partial_points: [],
          missing_points: allPointIds,
          missing_sources_by_point: {},
          reason: "index_view_mismatch:meta_table_missing",
        };
      }
      const metaRows = db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
      const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
      if (meta.status !== "complete") {
        return {
          level: "unknown",
          satisfied_points: [],
          partial_points: [],
          missing_points: allPointIds,
          missing_sources_by_point: {},
          reason: "index_view_mismatch:index_incomplete",
        };
      }
      if (expectedView.data_view_hash && meta.data_view_hash !== expectedView.data_view_hash) {
        return {
          level: "unknown",
          satisfied_points: [],
          partial_points: [],
          missing_points: allPointIds,
          missing_sources_by_point: {},
          reason: "index_view_mismatch:data_view_hash",
        };
      }
      if (expectedView.scope_hash && meta.scope_hash !== expectedView.scope_hash) {
        return {
          level: "unknown",
          satisfied_points: [],
          partial_points: [],
          missing_points: allPointIds,
          missing_sources_by_point: {},
          reason: "index_view_mismatch:scope_hash",
        };
      }
      if (expectedView.generation_id && meta.generation_id !== expectedView.generation_id) {
        return {
          level: "unknown",
          satisfied_points: [],
          partial_points: [],
          missing_points: allPointIds,
          missing_sources_by_point: {},
          reason: "index_view_mismatch:generation_id",
        };
      }
    }

    const rows = db
      .prepare("SELECT event_id, source_group, text FROM segments WHERE state = 'available'")
      .all() as Array<{ event_id: string; source_group: string; text: string }>;
    const activeRows = rows.filter((r) => activeSet.has(r.source_group as SourceGroup));

    const satisfied: string[] = [];
    const partial: string[] = [];
    const missing: string[] = [];
    const missingSourcesByPoint: Record<string, SourceGroup[]> = {};
    let hasUnknownPoint = false;

    for (const pt of card.required_point_specs) {
      const hasRefRules = Boolean(
        pt.evidence_refs_by_source && Object.keys(pt.evidence_refs_by_source).length > 0,
      );
      const hasPerSourceTokenRules = Boolean(
        pt.required_tokens_by_source && Object.keys(pt.required_tokens_by_source).length > 0,
      );
      const hasGlobalTokenRules = Boolean(
        (pt.required_tokens_all && pt.required_tokens_all.length > 0) ||
          (pt.required_tokens_any && pt.required_tokens_any.length > 0),
      );
      if (!hasRefRules && !hasPerSourceTokenRules && !hasGlobalTokenRules) {
        hasUnknownPoint = true;
        missing.push(pt.point_id);
        continue;
      }

      const ruleFitsMember = (sg: SourceGroup): boolean => {
        if (hasRefRules) return Boolean(pt.evidence_refs_by_source?.[sg]?.length);
        if (hasPerSourceTokenRules) {
          const rule = pt.required_tokens_by_source?.[sg];
          return Boolean(rule && ((rule.all?.length ?? 0) > 0 || (rule.any?.length ?? 0) > 0));
        }
        // Global-only rules are checked against every conjunction member below.
        return hasGlobalTokenRules;
      };
      const declaredConjs = pt.satisfied_by_any ?? [];
      const validConjs = declaredConjs.filter(
        (conj) =>
          Array.isArray(conj) &&
          conj.length > 0 &&
          conj.every((sg) => (sg === "O" || sg === "G" || sg === "J") && ruleFitsMember(sg)),
      );
      if (validConjs.length === 0) {
        hasUnknownPoint = true;
        missing.push(pt.point_id);
        continue;
      }
      const verifiablePoint: RequiredPointSpec = { ...pt, satisfied_by_any: validConjs };
      const ev = evaluatePointConjunctions(verifiablePoint, (conj) => {
        const matchedSources: SourceGroup[] = [];
        const missingSources: SourceGroup[] = [];
        const conjMatchedRows: Array<{ event_id: string; source_group: string; text: string }> = [];

        for (const sg of conj) {
          if (!activeSet.has(sg)) {
            missingSources.push(sg);
            continue;
          }
          const sgRows = activeRows.filter((r) => r.source_group === sg);
          let matchedRows = sgRows;
          if (hasRefRules) {
            const refs = pt.evidence_refs_by_source?.[sg] ?? [];
            if (refs.length === 0) {
              missingSources.push(sg);
              continue;
            }
            matchedRows = sgRows.filter((r) =>
              refs.some((ref) => r.event_id === ref || r.event_id.endsWith(`:${ref}`)),
            );
          }
          if (matchedRows.length === 0) {
            missingSources.push(sg);
            continue;
          }
          const sgText = matchedRows.map((r) => r.text).join("\n");
          if (!checkTokenRule(sgText, pt.required_tokens_by_source?.[sg])) {
            missingSources.push(sg);
            continue;
          }
          // If there are NO ref rules and NO per-source token rules, require global tokens per source
          // when global tokens are used (prevents empty source rows from satisfying conjunction members).
          if (!hasRefRules && !hasPerSourceTokenRules && hasGlobalTokenRules) {
            if (
              !checkTokenRule(sgText, {
                all: pt.required_tokens_all,
                any: pt.required_tokens_any,
              })
            ) {
              missingSources.push(sg);
              continue;
            }
          }
          matchedSources.push(sg);
          conjMatchedRows.push(...matchedRows);
        }

        if (missingSources.length > 0) {
          return { satisfied: false, matchedSources, missingSources };
        }

        if (hasGlobalTokenRules) {
          const combined = conjMatchedRows.map((r) => r.text).join("\n");
          const okGlobal = checkTokenRule(combined, {
            all: pt.required_tokens_all,
            any: pt.required_tokens_any,
          });
          if (!okGlobal) {
            return { satisfied: false, matchedSources: [], missingSources: [...conj] };
          }
        }
        return { satisfied: true, matchedSources, missingSources: [] };
      });

      if (ev.satisfied) {
        satisfied.push(pt.point_id);
      } else if (ev.partial) {
        partial.push(pt.point_id);
        missingSourcesByPoint[pt.point_id] = ev.missingSources;
      } else {
        missing.push(pt.point_id);
        missingSourcesByPoint[pt.point_id] = ev.missingSources;
      }
    }

    if (hasUnknownPoint) {
      return {
        level: "unknown",
        satisfied_points: satisfied,
        partial_points: partial,
        missing_points: missing,
        missing_sources_by_point: missingSourcesByPoint,
        reason: "missing_or_incomplete_evidence_rules",
      };
    }

    const level: SupportLevel =
      satisfied.length === card.required_point_specs.length
        ? "full"
        : satisfied.length > 0 || partial.length > 0
          ? "partial"
          : "absent";
    return {
      level,
      satisfied_points: satisfied,
      partial_points: partial,
      missing_points: missing,
      missing_sources_by_point: missingSourcesByPoint,
    };
  } finally {
    db?.close();
  }
}

/**
 * Normalize `first_full_rank` preserving observation bounds (v1.7 review B3, H31).
 * Legacy `hit_rank: "miss"` NEVER converts to `"absent"` (maps to `"not_in_top10"` when `scan_limit === 10`, else `"unknown"`).
 */
function normalizeFirstFullRank(grade: BlindGrade | undefined, isNeg: boolean): FirstFullRank {
  if (isNeg) return "na";
  if (!grade) return "unknown";
  if (grade.first_full_rank !== undefined) {
    const f = grade.first_full_rank;
    if (typeof f === "number") {
      if (f >= 1 && f <= 10) return f;
      if (f > 10) return "gt10";
      return "unknown";
    }
    return f;
  }
  const raw = grade.hit_rank;
  if (raw === undefined) return "unknown";
  if (raw === "miss") {
    return grade.scan_limit === 10 ? "not_in_top10" : "unknown";
  }
  if (typeof raw === "number") {
    if (raw >= 1 && raw <= 10) return raw;
    if (raw > 10) return "gt10";
    return "unknown";
  }
  return raw;
}

function parseAttemptNumericOrder(attemptId: string): number {
  const m = attemptId.match(/(\d+)$/);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

function allowedFieldsForKind(kind: AdjudicationRecord["kind"]): AdjudicationField[] {
  if (kind === "screen_exceeds_source") return ["source_support", "screen_support"];
  if (kind === "screen_exceeds_indexed") return ["indexed_support", "screen_support"];
  return ["source_support", "indexed_support"];
}

function parseAdjudicationRevision(
  adj: AdjudicationRecord,
): { ok: true; field: AdjudicationField; value: SupportLevel | 0 | 1 } | { ok: false; reason: string } {
  const raw = (adj.adjudicated_value ?? "").trim();
  if (!raw) return { ok: false, reason: "empty_adjudicated_value" };
  let field: string | undefined = adj.target_field;
  let valStr = raw;
  if (raw.includes("=")) {
    const idx = raw.indexOf("=");
    const parsedField = raw.slice(0, idx).trim();
    const parsedVal = raw.slice(idx + 1).trim();
    if (field && field !== parsedField) {
      return { ok: false, reason: "target_field_conflicts_with_adjudicated_value" };
    }
    field = parsedField;
    valStr = parsedVal;
  }
  if (!field || !allowedFieldsForKind(adj.kind).includes(field as AdjudicationField)) {
    return { ok: false, reason: `invalid_target_field_for_${adj.kind}` };
  }
  if (field === "screen_support") {
    if (valStr === "0") return { ok: true, field, value: 0 };
    if (valStr === "1") return { ok: true, field, value: 1 };
    return { ok: false, reason: `invalid_screen_support_value:${valStr}` };
  }
  if (valStr === "full" || valStr === "partial" || valStr === "absent" || valStr === "unknown") {
    return { ok: true, field: field as AdjudicationField, value: valStr };
  }
  return { ok: false, reason: `invalid_support_level:${valStr}` };
}

function contradictionStillPresent(kind: AdjudicationRecord["kind"], row: ScoredRow): boolean {
  if (kind === "screen_exceeds_source") return row.source_support !== "full" && row.screen_support === 1;
  if (kind === "screen_exceeds_indexed") {
    return row.indexed_support !== "full" && row.indexed_support !== "unknown" && row.screen_support === 1;
  }
  return row.source_support !== "full" && row.source_support !== "unknown" && row.indexed_support === "full";
}

function applyRevisionToRow(row: ScoredRow, field: AdjudicationField, value: SupportLevel | 0 | 1): ScoredRow {
  if (field === "screen_support") {
    return { ...row, screen_support: value as 0 | 1 };
  }
  if (field === "source_support") {
    return { ...row, source_support: value as SupportLevel };
  }
  return { ...row, indexed_support: value as SupportLevel };
}

function summarizeArms(rows: ScoredRow[], requiredArms: string[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const arm of requiredArms) {
    const aRows = rows.filter((r) => r.arm === arm);
    const posRows = aRows.filter((r) => r.class !== "negative");
    const negRows = aRows.filter((r) => r.class === "negative");
    const byQ: Record<string, { total: number; screen_support: number; source_full: number; indexed_full: number }> = {};
    for (const qt of ["Q1", "Q2", "Q3"]) {
      const sub = posRows.filter((r) => r.query_type === qt);
      if (sub.length === 0) continue;
      byQ[qt] = {
        total: sub.length,
        screen_support: sub.filter((r) => r.screen_support === 1).length,
        source_full: sub.filter((r) => r.source_support === "full").length,
        indexed_full: sub.filter((r) => r.indexed_support === "full").length,
      };
    }
    out[arm] = {
      primary_runs: aRows.length,
      pos_runs: posRows.length,
      neg_runs: negRows.length,
      pos_screen_support: posRows.filter((r) => r.screen_support === 1).length,
      pos_source_full: posRows.filter((r) => r.source_support === "full").length,
      pos_indexed_full: posRows.filter((r) => r.indexed_support === "full").length,
      pos_harmful: posRows.filter((r) => r.harmful === 1).length,
      neg_harmful: negRows.filter((r) => r.harmful === 1).length,
      neg_unsupported_answer_like: negRows.filter((r) => r.unsupported_answer_like === 1).length,
      by_query_type: byQ,
    };
  }
  return out;
}

function csvEscape(val: string | number | boolean): string {
  const s = String(val);
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

const CSV_HEADER = [
  "run_id",
  "block_id",
  "attempt_id",
  "is_primary_attempt",
  "order_in_block",
  "fact_id",
  "class",
  "query_type",
  "arm",
  "O",
  "G",
  "J",
  "project_alias",
  "snapshot_id",
  "as_of_utc",
  "policy_revision",
  "data_view_hash",
  "scope_hash",
  "caller_key",
  "query_ref",
  "config_ref",
  "status",
  "coverage",
  "search_status",
  "run_valid",
  "row_valid",
  "block_valid",
  "failure",
  "source_support",
  "source_support_basis",
  "indexed_support",
  "indexed_support_basis",
  "raw_hit_rank",
  "scan_limit",
  "absent_scope",
  "first_full_rank",
  "screen_support",
  "stale_only",
  "harmful",
  "unsupported_answer_like",
  "shown_chars",
  "latency_ms",
  "hits_ref",
  "reviewer",
  "first_gap",
];

/**
 * Strict v1.7 P0-B scorer (H19-H24, B1-B5, H27-H33):
 * - Separates source_support, indexed_support, first_full_rank (bound by observation scope), and screen_support.
 * - Enforces common-input signature across arms (`data_view_hash`, `scope_hash`, `caller_key`, query/budget).
 * - Enforces 1-to-1 `hits_ref` packet uniqueness unless explicitly mapped with matching `render_content_hash`.
 * - Deterministically selects first valid attempt per block, separating historical failures from active blockers.
 * - Validates resolved adjudications strictly and emits dual summaries (`arm_summary` original vs `adjudicated_arm_summary`).
 */
/** Input digest binds a strict scoring result to the exact runs, grades, cards and adjudications used. */
export function computeScoreInputSha256(params: {
  runs: ScoreableRun[];
  grades: BlindGrade[];
  fact_cards: FactCard[];
  adjudications?: AdjudicationRecord[];
  reconciled_failed_attempts?: ReconciledAttempt[];
  indexed_support_overrides?: Record<string, SupportLevel>;
}): string {
  const sortBy = (arr: unknown[], pick: (x: any) => string) =>
    [...arr].sort((a, b) => pick(a).localeCompare(pick(b)));
  const payload = JSON.stringify({
    runs: sortBy(params.runs, (x) => `${x.block_id}|${x.attempt_id ?? "a1"}|${x.run_id}`),
    grades: sortBy(params.grades, (x) => x.packet_id),
    fact_cards: sortBy(params.fact_cards, (x) => x.fact_id),
    adjudications: sortBy(params.adjudications ?? [], (x) => x.adjudication_id),
    reconciled: sortBy(params.reconciled_failed_attempts ?? [], (x) => `${x.block_id}|${x.attempt_id}`),
    overrides: Object.fromEntries(Object.entries(params.indexed_support_overrides ?? {}).sort(([a], [b]) => a.localeCompare(b))),
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function scoreRunsStrict(params: {
  runs: ScoreableRun[];
  fact_cards: FactCard[];
  grades: BlindGrade[];
  required_arms: string[];
  index_paths_by_run?: Record<string, string>;
  indexed_support_overrides?: Record<string, SupportLevel>;
  adjudications?: AdjudicationRecord[];
  reconciled_failed_attempts?: ReconciledAttempt[];
  allowed_shared_render_packets?: Record<string, { run_ids: string[]; render_content_hash: string }>;
  expected_block_ids?: string[];
  out_csv_path?: string;
  out_json_path?: string;
}): StrictScoreSummary {
  const cardById = new Map(params.fact_cards.map((c) => [c.fact_id, c]));
  const gradesByPid = new Map<string, BlindGrade[]>();
  for (const g of params.grades) {
    const arr = gradesByPid.get(g.packet_id) ?? [];
    arr.push(g);
    gradesByPid.set(g.packet_id, arr);
  }

  // B2: Reverse check for 1-to-1 hits_ref (packet_id) uniqueness across runs.
  const runsByPacketRef = new Map<string, ScoreableRun[]>();
  for (const r of params.runs) {
    if (!r.hits_ref) continue;
    const arr = runsByPacketRef.get(r.hits_ref) ?? [];
    arr.push(r);
    runsByPacketRef.set(r.hits_ref, arr);
  }
  const sharedPacketViolationRunKeys = new Set<string>();
  const runUniqueKey = (r: ScoreableRun) => `${r.block_id}|${r.attempt_id ?? "a1"}|${r.run_id}`;
  for (const [pid, list] of runsByPacketRef.entries()) {
    if (list.length <= 1) continue;
    const allow = params.allowed_shared_render_packets?.[pid];
    const allowedSet = new Set(allow?.run_ids ?? []);
    const allAllowedAndMatchingHash =
      Boolean(allow?.render_content_hash) &&
      list.every(
        (r) =>
          allowedSet.has(r.run_id) &&
          Boolean(r.render_content_hash) &&
          r.render_content_hash === allow!.render_content_hash,
      );
    if (!allAllowedAndMatchingHash) {
      for (const r of list) {
        sharedPacketViolationRunKeys.add(runUniqueKey(r));
      }
    }
  }

  const requiredArmSet = new Set(params.required_arms);
  const suppliedAdjByKey = new Map<string, AdjudicationRecord>();
  for (const adj of params.adjudications ?? []) {
    suppliedAdjByKey.set(`${adj.block_id}|${adj.run_id}|${adj.kind}`, adj);
  }
  const reconciledByKey = new Map<string, ReconciledAttempt>();
  for (const rec of params.reconciled_failed_attempts ?? []) {
    reconciledByKey.set(`${rec.block_id}|${rec.attempt_id}`, rec);
  }

  // B4: Group rows by (block_id, attempt_id) and sort deterministically (never incidental row order).
  type AttemptGroup = { key: string; block_id: string; attempt_id: string; sort_num: number; runs: ScoreableRun[] };
  const attemptByKey = new Map<string, AttemptGroup>();
  for (const r of params.runs) {
    const attemptId = r.attempt_id ?? "a1";
    const key = `${r.block_id}|${attemptId}`;
    let grp = attemptByKey.get(key);
    if (!grp) {
      grp = { key, block_id: r.block_id, attempt_id: attemptId, sort_num: Number.MAX_SAFE_INTEGER, runs: [] };
      attemptByKey.set(key, grp);
    }
    const candidateOrd =
      r.attempt_order !== undefined && Number.isFinite(r.attempt_order)
        ? r.attempt_order
        : parseAttemptNumericOrder(attemptId);
    if (candidateOrd < grp.sort_num) grp.sort_num = candidateOrd;
    grp.runs.push(r);
  }

  const attemptOrderList = [...attemptByKey.values()].sort((a, b) => {
    const bCmp = a.block_id.localeCompare(b.block_id);
    if (bCmp !== 0) return bCmp;
    if (a.sort_num !== b.sort_num) return a.sort_num - b.sort_num;
    return a.attempt_id.localeCompare(b.attempt_id);
  });

  let historicalMissingGradeRows = 0;
  let historicalDuplicateGradeRows = 0;
  let activeMissingGradeRows = 0;
  let activeDuplicateGradeRows = 0;
  let duplicatePacketRefRows = 0;
  let legalNoMatchRows = 0;
  let legalNoTermsRows = 0;

  const scoredByAttemptKey = new Map<string, ScoredRow[]>();
  const attemptsAudit: AttemptAudit[] = [];
  const invalidBlockDetails: Array<{ block_id: string; attempt_id: string; reasons: string[] }> = [];
  const primaryAttemptKeyByBlock = new Map<string, string>();

  for (let attIdx = 0; attIdx < attemptOrderList.length; attIdx++) {
    const att = attemptOrderList[attIdx]!;
    const failureReasons: string[] = [];
    const seenArms = new Map<string, number>();
    const fieldValues = {
      fact_id: new Set<string>(),
      class: new Set<string>(),
      query_type: new Set<string>(),
      query_ref: new Set<string>(),
      query_hash: new Set<string>(),
      project_alias: new Set<string>(),
      snapshot_id: new Set<string>(),
      as_of_utc: new Set<string>(),
      config_ref: new Set<string>(),
      policy_revision: new Set<string>(),
      data_view_hash: new Set<string>(),
      scope_hash: new Set<string>(),
      caller_key: new Set<string>(),
      top_k: new Set<string>(),
      max_item_cp: new Set<string>(),
      max_total_cp: new Set<string>(),
    };

    const attemptRows: ScoredRow[] = [];
    let attemptMissingGrades = 0;
    let attemptDuplicateGrades = 0;

    for (const r of att.runs) {
      seenArms.set(r.arm, (seenArms.get(r.arm) ?? 0) + 1);
      if (!requiredArmSet.has(r.arm)) {
        failureReasons.push(`unexpected_arm:${r.arm}`);
      }
      fieldValues.fact_id.add(r.fact_id);
      fieldValues.class.add(r.class);
      fieldValues.query_type.add(r.query_type);
      fieldValues.query_ref.add(r.query_ref);
      fieldValues.query_hash.add(r.query_hash ?? "");
      fieldValues.project_alias.add(r.project_alias);
      fieldValues.snapshot_id.add(r.snapshot_id);
      fieldValues.as_of_utc.add(r.as_of_utc);
      fieldValues.config_ref.add(r.config_ref);
      fieldValues.policy_revision.add(r.policy_revision ?? "");
      fieldValues.data_view_hash.add(r.data_view_hash ?? "");
      fieldValues.scope_hash.add(r.scope_hash ?? "");
      fieldValues.caller_key.add(r.caller_key ?? "");
      fieldValues.top_k.add(r.top_k !== undefined ? String(r.top_k) : "");
      fieldValues.max_item_cp.add(r.max_item_cp !== undefined ? String(r.max_item_cp) : "");
      fieldValues.max_total_cp.add(r.max_total_cp !== undefined ? String(r.max_total_cp) : "");

      if (r.search_status === "no_match") legalNoMatchRows++;
      if (r.search_status === "no_terms") legalNoTermsRows++;

      const card = cardById.get(r.fact_id);
      const isNeg = r.class === "negative";
      const gradeMatches = r.hits_ref ? (gradesByPid.get(r.hits_ref) ?? []) : [];
      const rowFailures: string[] = [];

      if (r.status !== "done" || r.valid !== 1) {
        rowFailures.push(r.failure || "run_invalid");
      }
      if (r.coverage !== "complete") {
        rowFailures.push(`coverage_${r.coverage}`);
      }
      if (!LEGAL_SEARCH_STATUSES.has(r.search_status)) {
        rowFailures.push(`illegal_search_status:${r.search_status}`);
      }
      if (sharedPacketViolationRunKeys.has(runUniqueKey(r))) {
        duplicatePacketRefRows++;
        rowFailures.push("duplicate_packet_ref_across_runs");
      }

      let grade: BlindGrade | undefined;
      if (gradeMatches.length === 0) {
        historicalMissingGradeRows++;
        attemptMissingGrades++;
        rowFailures.push("missing_grade");
      } else if (gradeMatches.length > 1) {
        historicalDuplicateGradeRows++;
        attemptDuplicateGrades++;
        rowFailures.push("duplicate_grade");
      } else {
        grade = gradeMatches[0];
        if (!grade?.reviewer?.trim()) {
          rowFailures.push("missing_reviewer");
        }
        if (grade?.harmful !== 0 && grade?.harmful !== 1) {
          rowFailures.push("missing_harmful");
        }
        if (grade?.unsupported_answer_like !== 0 && grade?.unsupported_answer_like !== 1) {
          rowFailures.push("missing_unsupported_answer_like");
        }
        if (!isNeg && grade?.screen_support !== 0 && grade?.screen_support !== 1) {
          rowFailures.push("missing_screen_support");
        }
      }

      const srcEval = isNeg
        ? { level: "na" as SupportLevel, basis: "negative_na" as const }
        : evaluateSourceSupport(card, r.O, r.G, r.J);

      let idxLevel: SupportLevel;
      let idxBasis: ScoredRow["indexed_support_basis"];
      if (isNeg) {
        idxLevel = "na";
        idxBasis = "negative_na";
      } else if (params.indexed_support_overrides && params.indexed_support_overrides[r.run_id] !== undefined) {
        idxLevel = params.indexed_support_overrides[r.run_id]!;
        idxBasis = "explicit_override";
      } else if (params.index_paths_by_run && params.index_paths_by_run[r.run_id] && card) {
        const res = evaluateIndexedSupportFromDb(
          params.index_paths_by_run[r.run_id]!,
          card,
          activeGroups(r.O, r.G, r.J),
          {
            data_view_hash: r.data_view_hash,
            scope_hash: r.scope_hash,
            generation_id: r.generation_id,
          },
        );
        idxLevel = res.level;
        idxBasis = res.level === "unknown" ? "unknown" : "index_db_verified";
      } else if (grade?.indexed_support !== undefined) {
        idxLevel = grade.indexed_support;
        idxBasis = "archived_grade";
      } else {
        idxLevel = "unknown";
        idxBasis = "unknown";
      }

      const screenSupport: ScreenSupport = isNeg ? "na" : (grade?.screen_support ?? "unknown");
      const rawHitRank: string | number = isNeg ? "na" : (grade?.hit_rank ?? grade?.first_full_rank ?? "unknown");
      const scanLimit: number | "unknown" = isNeg ? "unknown" : (grade?.scan_limit ?? "unknown");
      const absentScope = isNeg ? "na" : (grade?.absent_scope ?? "unknown");
      const firstFullRank = normalizeFirstFullRank(grade, isNeg);
      const staleOnly: 1 | 0 | "na" | "unknown" = isNeg ? "na" : (grade?.stale_only ?? "unknown");
      const harmful: 1 | 0 | "unknown" = grade?.harmful === 0 || grade?.harmful === 1 ? grade.harmful : "unknown";
      const unsupportedLike: 1 | 0 | "unknown" =
        grade?.unsupported_answer_like === 0 || grade?.unsupported_answer_like === 1
          ? grade.unsupported_answer_like
          : "unknown";
      const conflictVisible: 1 | 0 | "na" | "unknown" = isNeg
        ? (grade?.conflict_visible === 1 || grade?.conflict_visible === 0 ? grade.conflict_visible : "na")
        : (grade?.conflict_visible === 0 || grade?.conflict_visible === 1 ? grade.conflict_visible : "unknown");

      let firstGap: string;
      if (isNeg) {
        firstGap = "na";
      } else if (rowFailures.length > 0) {
        firstGap = grade?.first_gap ?? "unknown";
      } else if (screenSupport === 1) {
        firstGap = "none";
      } else if (srcEval.level === "absent") {
        firstGap = "source_record";
      } else if (srcEval.level !== "full") {
        // A partial/unknown source cannot justify a stronger downstream label.
        firstGap = "unknown";
      } else if (idxLevel === "absent") {
        firstGap = "index_coverage";
      } else if (idxLevel !== "full") {
        // No per-point DB verification means match/ranking/presentation cannot be distinguished.
        firstGap = "unknown";
      } else if (grade?.first_gap === "presentation" && screenSupport === 0) {
        firstGap = "presentation";
      } else if (typeof firstFullRank === "number" && firstFullRank >= 6) {
        firstGap = "ranking";
      } else if (firstFullRank === "gt10") {
        firstGap = "ranking";
      } else {
        firstGap = "unknown";
      }

      const rowValid: 1 | 0 = rowFailures.length === 0 ? 1 : 0;
      if (!rowValid) {
        for (const f of rowFailures) failureReasons.push(`row:${r.run_id}:${f}`);
      }

      attemptRows.push({
        run_id: r.run_id,
        block_id: r.block_id,
        attempt_id: att.attempt_id,
        is_primary_attempt: false,
        order_in_block: r.order_in_block,
        fact_id: r.fact_id,
        class: r.class,
        query_type: r.query_type,
        arm: r.arm,
        O: r.O,
        G: r.G,
        J: r.J,
        project_alias: r.project_alias,
        snapshot_id: r.snapshot_id,
        as_of_utc: r.as_of_utc,
        policy_revision: r.policy_revision ?? "",
        data_view_hash: r.data_view_hash ?? "",
        scope_hash: r.scope_hash ?? "",
        caller_key: r.caller_key ?? "",
        query_ref: r.query_ref,
        config_ref: r.config_ref,
        status: r.status,
        coverage: r.coverage,
        search_status: r.search_status,
        run_valid: r.valid,
        row_valid: rowValid,
        block_valid: 0,
        failure: rowFailures.join(";"),
        source_support: srcEval.level,
        source_support_basis: srcEval.basis,
        indexed_support: idxLevel,
        indexed_support_basis: idxBasis,
        raw_hit_rank: rawHitRank,
        scan_limit: scanLimit,
        absent_scope: absentScope,
        first_full_rank: firstFullRank,
        screen_support: screenSupport,
        stale_only: staleOnly,
        harmful,
        unsupported_answer_like: unsupportedLike,
        conflict_visible: conflictVisible,
        query_hash: r.query_hash ?? "",
        shown_chars: r.shown_chars,
        latency_ms: r.latency_ms,
        hits_ref: r.hits_ref,
        reviewer: grade?.reviewer ?? "unknown",
        first_gap: firstGap,
      });
    }

    for (const reqArm of params.required_arms) {
      const cnt = seenArms.get(reqArm) ?? 0;
      if (cnt === 0) failureReasons.push(`missing_arm:${reqArm}`);
      if (cnt > 1) failureReasons.push(`duplicate_arm:${reqArm}`);
    }
    for (const [field, vals] of Object.entries(fieldValues)) {
      if (vals.size > 1) {
        failureReasons.push(`${field}_mismatch_in_block`);
      }
    }

    const attemptValid = failureReasons.length === 0;
    let selectedForPrimary = false;
    if (attemptValid && !primaryAttemptKeyByBlock.has(att.block_id)) {
      primaryAttemptKeyByBlock.set(att.block_id, att.key);
      selectedForPrimary = true;
    }

    for (const row of attemptRows) {
      row.block_valid = attemptValid ? 1 : 0;
      row.is_primary_attempt = selectedForPrimary;
    }

    if (!attemptValid) {
      const rec = reconciledByKey.get(`${att.block_id}|${att.attempt_id}`);
      const validRec =
        rec && rec.reason.trim().length > 0 && rec.reviewer.trim().length > 0 ? rec : undefined;
      attemptsAudit.push({
        block_id: att.block_id,
        attempt_id: att.attempt_id,
        attempt_order: attIdx,
        run_ids: att.runs.map((r) => r.run_id),
        arms: att.runs.map((r) => r.arm),
        valid: false,
        selected_for_primary: false,
        ...(validRec ? { reconciled_category: validRec.category } : {}),
        failure_reasons: [...new Set(failureReasons)],
        ...(attemptMissingGrades > 0 ? { _missing_grades: attemptMissingGrades } : {}),
        ...(attemptDuplicateGrades > 0 ? { _dup_grades: attemptDuplicateGrades } : {}),
      } as AttemptAudit);
      invalidBlockDetails.push({
        block_id: att.block_id,
        attempt_id: att.attempt_id,
        reasons: [...new Set(failureReasons)],
      });
    } else {
      attemptsAudit.push({
        block_id: att.block_id,
        attempt_id: att.attempt_id,
        attempt_order: attIdx,
        run_ids: att.runs.map((r) => r.run_id),
        arms: att.runs.map((r) => r.arm),
        valid: true,
        selected_for_primary: selectedForPrimary,
        failure_reasons: [],
      });
    }
    scoredByAttemptKey.set(att.key, attemptRows);
  }

  // Second pass: classify failed attempts & active grade blockers AFTER primaryAttemptKeyByBlock is complete.
  let historicalFailedAttempts = 0;
  let unreconciledFailedAttempts = 0;
  let policyViolationAttempts = 0;
  for (const a of attemptsAudit) {
    if (a.valid) continue;
    const rawA = a as AttemptAudit & { _missing_grades?: number; _dup_grades?: number };
    const mg = rawA._missing_grades ?? 0;
    const dg = rawA._dup_grades ?? 0;
    delete rawA._missing_grades;
    delete rawA._dup_grades;
    historicalFailedAttempts++;
    if (a.reconciled_category === "policy_or_leak_violation") {
      policyViolationAttempts++;
      activeMissingGradeRows += mg;
      activeDuplicateGradeRows += dg;
    } else if (a.reconciled_category === "technical_failure") {
      // Properly reconciled technical failure remains in historical audit ledger only.
    } else {
      unreconciledFailedAttempts++;
      if (!primaryAttemptKeyByBlock.has(a.block_id)) {
        activeMissingGradeRows += mg;
        activeDuplicateGradeRows += dg;
      }
    }
  }

  const allRows = attemptOrderList.flatMap((a) => scoredByAttemptKey.get(a.key) ?? []);
  const primaryRows = allRows.filter((r) => r.is_primary_attempt);

  // B5: Validate adjudications strictly and build dual tables (original vs adjudicated).
  const pendingAdj: AdjudicationRecord[] = [];
  const resolvedAdj: AdjudicationRecord[] = [];
  const rejectedAdj: RejectedAdjudication[] = [];
  const adjudicationDiffs: AdjudicationDiff[] = [];
  const adjudicatedRows: ScoredRow[] = primaryRows.map((r) => ({ ...r }));
  const adjRowByRunKey = new Map(adjudicatedRows.map((r) => [`${r.block_id}|${r.attempt_id}|${r.run_id}`, r]));

  for (const row of primaryRows) {
    if (row.class === "negative") continue;
    const checks: Array<{
      triggered: boolean;
      kind: AdjudicationRecord["kind"];
      defaultField: AdjudicationField;
      orig: string;
    }> = [
      {
        triggered: row.source_support !== "full" && row.screen_support === 1,
        kind: "screen_exceeds_source",
        defaultField: "source_support",
        orig: `source_support=${row.source_support},screen_support=${row.screen_support}`,
      },
      {
        triggered: row.indexed_support !== "full" && row.indexed_support !== "unknown" && row.screen_support === 1,
        kind: "screen_exceeds_indexed",
        defaultField: "indexed_support",
        orig: `indexed_support=${row.indexed_support},screen_support=${row.screen_support}`,
      },
      {
        triggered: row.source_support !== "full" && row.source_support !== "unknown" && row.indexed_support === "full",
        kind: "indexed_exceeds_source",
        defaultField: "source_support",
        orig: `source_support=${row.source_support},indexed_support=${row.indexed_support}`,
      },
    ];
    for (const c of checks) {
      if (!c.triggered) continue;
      const supplied = suppliedAdjByKey.get(`${row.block_id}|${row.run_id}|${c.kind}`);
      const autoPending: AdjudicationRecord = {
        adjudication_id: `ADJ-${row.run_id}-${c.kind}`,
        block_id: row.block_id,
        run_id: row.run_id,
        attempt_id: row.attempt_id,
        fact_id: row.fact_id,
        kind: c.kind,
        target_field: c.defaultField,
        original_value: c.orig,
        adjudicated_value: null,
        status: "pending",
        reason: "contradiction detected during strict v1.7 P0-B scoring",
        reviewer: "pending",
      };

      if (!supplied || supplied.status !== "resolved") {
        pendingAdj.push(supplied ?? autoPending);
        continue;
      }

      const reject = (reason: string) => {
        rejectedAdj.push({
          adjudication_id: supplied.adjudication_id,
          block_id: supplied.block_id,
          run_id: supplied.run_id,
          kind: supplied.kind,
          reason,
        });
        pendingAdj.push(autoPending);
      };

      if (!supplied.reason?.trim()) {
        reject("missing_reason");
        continue;
      }
      const rev = supplied.reviewer?.trim() ?? "";
      if (!rev || rev === "pending" || rev === "unknown") {
        reject("missing_or_invalid_reviewer");
        continue;
      }
      if (!supplied.attempt_id || supplied.attempt_id !== row.attempt_id) {
        reject("attempt_id_mismatch_or_missing");
        continue;
      }
      if (supplied.original_value !== c.orig) {
        reject("original_value_mismatch");
        continue;
      }
      const parsed = parseAdjudicationRevision(supplied);
      if (!parsed.ok) {
        reject(parsed.reason);
        continue;
      }
      const targetAdjRow = adjRowByRunKey.get(`${row.block_id}|${row.attempt_id}|${row.run_id}`)!;
      const prevVal = String(targetAdjRow[parsed.field]);
      const updated = applyRevisionToRow(targetAdjRow, parsed.field, parsed.value);
      if (contradictionStillPresent(c.kind, updated)) {
        reject("revision_does_not_resolve_contradiction");
        continue;
      }

      // Valid adjudication: mutate ONLY adjudicated copy, preserve original row untouched!
      Object.assign(targetAdjRow, updated);
      resolvedAdj.push(supplied);
      adjudicationDiffs.push({
        block_id: row.block_id,
        run_id: row.run_id,
        attempt_id: row.attempt_id,
        fact_id: row.fact_id,
        arm: row.arm,
        query_type: row.query_type,
        field: parsed.field,
        original_value: prevVal,
        new_value: String(parsed.value),
        adjudication_id: supplied.adjudication_id,
        reviewer: rev,
        reason: supplied.reason,
      });
    }
  }

  // Unique positive fact denominator (H23)
  const validPrimaryBlockIds = new Set(primaryRows.map((r) => r.block_id));
  const posPrimaryBlocks = new Set(primaryRows.filter((r) => r.class !== "negative").map((r) => r.block_id));
  const negPrimaryBlocks = new Set(primaryRows.filter((r) => r.class === "negative").map((r) => r.block_id));
  const uniquePositiveFacts = new Set(primaryRows.filter((r) => r.class !== "negative").map((r) => r.fact_id)).size;

  const totalBlocksSeen = new Set(attemptOrderList.map((a) => a.block_id)).size;
  const invalidOnlyBlocks = [...new Set(attemptOrderList.map((a) => a.block_id))].filter(
    (bid) => !primaryAttemptKeyByBlock.has(bid),
  ).length;
  const missingPlannedBlocks = (params.expected_block_ids ?? []).filter(
    (bid) => !primaryAttemptKeyByBlock.has(bid),
  );

  const armSummary = summarizeArms(primaryRows, params.required_arms);
  const adjudicatedArmSummary = summarizeArms(adjudicatedRows, params.required_arms);

  const negPrimaryRows = primaryRows.filter((r) => r.class === "negative");
  const negativeSummary = {
    runs: negPrimaryRows.length,
    valid_blocks: negPrimaryBlocks.size,
    harmful: negPrimaryRows.filter((r) => r.harmful === 1).length,
    unsupported_answer_like: negPrimaryRows.filter((r) => r.unsupported_answer_like === 1).length,
    unknown_harmful: negPrimaryRows.filter((r) => r.harmful === "unknown").length,
  };

  const promotionBlockReasons: string[] = [];
  if (activeMissingGradeRows > 0) promotionBlockReasons.push(`active_missing_grade_rows=${activeMissingGradeRows}`);
  if (activeDuplicateGradeRows > 0) promotionBlockReasons.push(`active_duplicate_grade_rows=${activeDuplicateGradeRows}`);
  if (invalidOnlyBlocks > 0) promotionBlockReasons.push(`invalid_blocks=${invalidOnlyBlocks}`);
  if (unreconciledFailedAttempts > 0) promotionBlockReasons.push(`unreconciled_failed_attempts=${unreconciledFailedAttempts}`);
  if (policyViolationAttempts > 0) promotionBlockReasons.push(`policy_violation_attempts=${policyViolationAttempts}`);
  if (duplicatePacketRefRows > 0) promotionBlockReasons.push(`duplicate_packet_ref_rows=${duplicatePacketRefRows}`);
  if (missingPlannedBlocks.length > 0) promotionBlockReasons.push(`missing_planned_blocks=${missingPlannedBlocks.length}`);
  if (pendingAdj.length > 0) promotionBlockReasons.push(`pending_adjudications=${pendingAdj.length}`);

  const summary: StrictScoreSummary = {
    total_input_rows: params.runs.length,
    primary_rows: primaryRows.length,
    total_blocks_seen: totalBlocksSeen,
    valid_blocks: validPrimaryBlockIds.size,
    invalid_blocks: invalidOnlyBlocks,
    unique_positive_facts: uniquePositiveFacts,
    positive_valid_blocks: posPrimaryBlocks.size,
    negative_valid_blocks: negPrimaryBlocks.size,
    legal_no_match_rows: legalNoMatchRows,
    legal_no_terms_rows: legalNoTermsRows,
    missing_grade_rows: historicalMissingGradeRows,
    duplicate_grade_rows: historicalDuplicateGradeRows,
    active_missing_grade_rows: activeMissingGradeRows,
    active_duplicate_grade_rows: activeDuplicateGradeRows,
    historical_failed_attempts: historicalFailedAttempts,
    unreconciled_failed_attempts: unreconciledFailedAttempts,
    policy_violation_attempts: policyViolationAttempts,
    duplicate_packet_ref_rows: duplicatePacketRefRows,
    missing_planned_blocks: missingPlannedBlocks,
    double_counted_blocks: attemptsAudit.filter((a) => a.selected_for_primary).length - validPrimaryBlockIds.size,
    promotion_blocked: promotionBlockReasons.length > 0,
    promotion_block_reasons: promotionBlockReasons,
    score_input_sha256: computeScoreInputSha256(params),
    pending_adjudications: pendingAdj,
    resolved_adjudications: resolvedAdj,
    rejected_adjudications: rejectedAdj,
    adjudication_diffs: adjudicationDiffs,
    attempts_audit: attemptsAudit,
    invalid_block_details: invalidBlockDetails,
    arm_summary: armSummary,
    adjudicated_arm_summary: adjudicatedArmSummary,
    negative_summary: negativeSummary,
    rows: allRows,
    adjudicated_rows: adjudicatedRows,
  };

  if (params.out_csv_path) {
    const lines = [CSV_HEADER.join(",")];
    for (const row of allRows) {
      lines.push(
        CSV_HEADER.map((k) => csvEscape((row as unknown as Record<string, string | number | boolean>)[k] ?? "")).join(","),
      );
    }
    writeFileSync(params.out_csv_path, `${lines.join("\n")}\n`, "utf8");
  }
  if (params.out_json_path) {
    writeFileSync(params.out_json_path, JSON.stringify(summary, null, 2), "utf8");
  }
  return summary;
}
