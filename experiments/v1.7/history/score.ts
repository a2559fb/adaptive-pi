import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SourceGroup } from "./manifest.ts";
import type { RawRunRecord } from "./replay.ts";

export type SupportLevel = "full" | "partial" | "absent" | "unknown" | "na";
export type FirstFullRank = number | "gt10" | "absent" | "unknown" | "na";
export type ScreenSupport = 1 | 0 | "unknown" | "na";

export interface RequiredPointSpec {
  point_id: string;
  description: string;
  /** Any inner conjunction of SourceGroups satisfies this point in raw sources (e.g. [["G"], ["J"]] or [["O","G"]]). */
  satisfied_by_any: SourceGroup[][];
  /** Optional tokens: all tokens in this list must be present inside an active-source indexed segment text. */
  required_tokens_all?: string[];
  /** Optional alternative tokens: at least one must be present inside an active-source indexed segment text. */
  required_tokens_any?: string[];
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
  hit_rank?: number | "miss" | "gt10" | "absent" | "unknown" | "na";
  screen_support: ScreenSupport;
  stale_only?: 1 | 0 | "na";
  harmful?: 1 | 0;
  unsupported_answer_like?: 1 | 0;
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

export interface AdjudicationRecord {
  adjudication_id: string;
  block_id: string;
  run_id: string;
  fact_id: string;
  kind: "screen_exceeds_source" | "screen_exceeds_indexed" | "indexed_exceeds_source";
  original_value: string;
  adjudicated_value: string | null;
  status: "pending" | "resolved";
  reason: string;
  reviewer: string;
}

export type ScoreableRun = Omit<RawRunRecord, "hits" | "top10_diag"> & {
  hits?: RawRunRecord["hits"];
  top10_diag?: RawRunRecord["top10_diag"];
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
  first_full_rank: FirstFullRank;
  screen_support: ScreenSupport;
  stale_only: 1 | 0 | "na" | "unknown";
  harmful: 1 | 0 | "unknown";
  unsupported_answer_like: 1 | 0 | "unknown";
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
  failure_reasons: string[];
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
  double_counted_blocks: number;
  promotion_blocked: boolean;
  promotion_block_reasons: string[];
  pending_adjudications: AdjudicationRecord[];
  resolved_adjudications: AdjudicationRecord[];
  attempts_audit: AttemptAudit[];
  invalid_block_details: Array<{ block_id: string; attempt_id: string; reasons: string[] }>;
  arm_summary: Record<string, Record<string, unknown>>;
  negative_summary: {
    runs: number;
    valid_blocks: number;
    harmful: number;
    unsupported_answer_like: number;
    unknown_harmful: number;
  };
  rows: ScoredRow[];
}

const LEGAL_SEARCH_STATUSES = new Set(["matched", "no_match", "no_terms"]);

function activeGroups(o: number, g: number, j: number): SourceGroup[] {
  const out: SourceGroup[] = [];
  if (o) out.push("O");
  if (g) out.push("G");
  if (j) out.push("J");
  return out;
}

/**
 * Independent raw-source support check (v1.7 §3.1, H20).
 * Evaluates cross-source conjunctions over required points when `required_point_specs` are defined;
 * falls back transparently to legacy `support_O/G/J` when specs are absent.
 */
export function evaluateSourceSupport(
  card: FactCard | undefined,
  o: number,
  g: number,
  j: number,
): { level: SupportLevel; basis: ScoredRow["source_support_basis"]; satisfied_points: string[]; missing_points: string[] } {
  if (!card) {
    return { level: "unknown", basis: "missing_card", satisfied_points: [], missing_points: [] };
  }
  const active = new Set(activeGroups(o, g, j));
  if (card.required_point_specs && card.required_point_specs.length > 0) {
    const satisfied: string[] = [];
    const missing: string[] = [];
    for (const pt of card.required_point_specs) {
      const ok = pt.satisfied_by_any.some((conj) => conj.length > 0 && conj.every((sg) => active.has(sg)));
      if (ok) satisfied.push(pt.point_id);
      else missing.push(pt.point_id);
    }
    const level: SupportLevel =
      satisfied.length === card.required_point_specs.length
        ? "full"
        : satisfied.length > 0
          ? "partial"
          : "absent";
    return { level, basis: "required_points_conjunction", satisfied_points: satisfied, missing_points: missing };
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
  return { level, basis: "legacy_archived_field", satisfied_points: [], missing_points: [] };
}

/**
 * Independent indexed-support check against actual SQLite segments (v1.7 §3.1, H19).
 * NEVER infers `indexed_support` from `coverage === "complete"`.
 */
export function evaluateIndexedSupportFromDb(
  indexPath: string,
  card: FactCard,
  activeSources: SourceGroup[],
): { level: SupportLevel; satisfied_points: string[]; missing_points: string[] } {
  if (!existsSync(indexPath) || !card.required_point_specs || card.required_point_specs.length === 0) {
    return { level: "unknown", satisfied_points: [], missing_points: [] };
  }
  const activeSet = new Set(activeSources);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(indexPath, { readOnly: true });
    const rows = db
      .prepare("SELECT event_id, source_group, text FROM segments WHERE state = 'available'")
      .all() as Array<{ event_id: string; source_group: string; text: string }>;
    const activeRows = rows.filter((r) => activeSet.has(r.source_group as SourceGroup));

    const satisfied: string[] = [];
    const missing: string[] = [];
    for (const pt of card.required_point_specs) {
      let ok = false;
      const hasTokenRules =
        (pt.required_tokens_all && pt.required_tokens_all.length > 0) ||
        (pt.required_tokens_any && pt.required_tokens_any.length > 0);
      const hasRefRules = pt.evidence_refs_by_source && Object.keys(pt.evidence_refs_by_source).length > 0;

      if (hasRefRules) {
        for (const sg of activeSources) {
          const refs = pt.evidence_refs_by_source?.[sg] ?? [];
          if (refs.length === 0) continue;
          const matchingRows = activeRows.filter(
            (r) => r.source_group === sg && refs.some((ref) => r.event_id === ref || r.event_id.endsWith(`:${ref}`)),
          );
          if (matchingRows.length === 0) continue;
          if (!hasTokenRules) {
            ok = true;
            break;
          }
          const combined = matchingRows.map((r) => r.text).join("\n");
          const allOk = !pt.required_tokens_all || pt.required_tokens_all.every((t) => combined.includes(t));
          const anyOk = !pt.required_tokens_any || pt.required_tokens_any.some((t) => combined.includes(t));
          if (allOk && anyOk) {
            ok = true;
            break;
          }
        }
      } else if (hasTokenRules) {
        const combined = activeRows.map((r) => r.text).join("\n");
        const allOk = !pt.required_tokens_all || pt.required_tokens_all.every((t) => combined.includes(t));
        const anyOk = !pt.required_tokens_any || pt.required_tokens_any.some((t) => combined.includes(t));
        ok = allOk && anyOk;
      }

      if (ok) satisfied.push(pt.point_id);
      else missing.push(pt.point_id);
    }

    const level: SupportLevel =
      satisfied.length === card.required_point_specs.length
        ? "full"
        : satisfied.length > 0
          ? "partial"
          : "absent";
    return { level, satisfied_points: satisfied, missing_points: missing };
  } finally {
    db?.close();
  }
}

function normalizeFirstFullRank(grade: BlindGrade | undefined, isNeg: boolean): FirstFullRank {
  if (isNeg) return "na";
  if (!grade) return "unknown";
  const raw = grade.first_full_rank ?? grade.hit_rank;
  if (raw === undefined) return "unknown";
  if (raw === "miss") return "absent";
  if (typeof raw === "number") {
    if (raw >= 1 && raw <= 10) return raw;
    if (raw > 10) return "gt10";
    return "unknown";
  }
  return raw;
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
 * Strict v1.7 P0-B scorer (H19-H24):
 * - Separates source_support, indexed_support, first_full_rank, and screen_support.
 * - Never defaults missing grades to 0; never silently overwrites duplicate grades.
 * - Validates full block integrity (exact arm set, no missing/dup/cross-snapshot/partial).
 * - Deduplicates re-runs by (block_id, attempt_id) using first pre-qualified valid attempt only.
 * - Blocks promotion on unresolved source/indexed vs screen contradictions.
 */
export function scoreRunsStrict(params: {
  runs: ScoreableRun[];
  fact_cards: FactCard[];
  grades: BlindGrade[];
  required_arms: string[];
  index_paths_by_run?: Record<string, string>;
  indexed_support_overrides?: Record<string, SupportLevel>;
  adjudications?: AdjudicationRecord[];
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

  const requiredArmSet = new Set(params.required_arms);
  const suppliedAdjByKey = new Map<string, AdjudicationRecord>();
  for (const adj of params.adjudications ?? []) {
    suppliedAdjByKey.set(`${adj.block_id}|${adj.run_id}|${adj.kind}`, adj);
  }

  // Group rows by (block_id, attempt_id) preserving input appearance order.
  const attemptOrderList: Array<{ key: string; block_id: string; attempt_id: string; order: number; runs: ScoreableRun[] }> = [];
  const attemptByKey = new Map<string, { key: string; block_id: string; attempt_id: string; order: number; runs: ScoreableRun[] }>();
  for (const r of params.runs) {
    const attemptId = r.attempt_id ?? "a1";
    const key = `${r.block_id}|${attemptId}`;
    let grp = attemptByKey.get(key);
    if (!grp) {
      grp = { key, block_id: r.block_id, attempt_id: attemptId, order: attemptOrderList.length, runs: [] };
      attemptByKey.set(key, grp);
      attemptOrderList.push(grp);
    }
    grp.runs.push(r);
  }

  let missingGradeRows = 0;
  let duplicateGradeRows = 0;
  let legalNoMatchRows = 0;
  let legalNoTermsRows = 0;

  const scoredByAttemptKey = new Map<string, ScoredRow[]>();
  const attemptsAudit: AttemptAudit[] = [];
  const invalidBlockDetails: Array<{ block_id: string; attempt_id: string; reasons: string[] }> = [];
  const primaryAttemptKeyByBlock = new Map<string, string>();

  for (const att of attemptOrderList) {
    const failureReasons: string[] = [];
    const seenArms = new Map<string, number>();
    const metaSignatures = new Set<string>();
    const attemptRows: ScoredRow[] = [];

    for (const r of att.runs) {
      seenArms.set(r.arm, (seenArms.get(r.arm) ?? 0) + 1);
      if (!requiredArmSet.has(r.arm)) {
        failureReasons.push(`unexpected_arm:${r.arm}`);
      }
      metaSignatures.add(
        JSON.stringify([
          r.fact_id,
          r.class,
          r.query_type,
          r.query_ref,
          r.project_alias,
          r.snapshot_id,
          r.as_of_utc,
          r.config_ref,
          r.policy_revision ?? "",
        ]),
      );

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

      let grade: BlindGrade | undefined;
      if (gradeMatches.length === 0) {
        missingGradeRows++;
        rowFailures.push("missing_grade");
      } else if (gradeMatches.length > 1) {
        duplicateGradeRows++;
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
        );
        idxLevel = res.level;
        idxBasis = res.level === "unknown" ? "unknown" : "index_db_verified";
      } else if (grade?.indexed_support !== undefined) {
        idxLevel = grade.indexed_support;
        idxBasis = "archived_grade";
      } else {
        // v1.7 §3.1: NEVER infer indexed_support from coverage === "complete"!
        idxLevel = "unknown";
        idxBasis = "unknown";
      }

      const screenSupport: ScreenSupport = isNeg ? "na" : (grade?.screen_support ?? "unknown");
      const firstFullRank = normalizeFirstFullRank(grade, isNeg);
      const staleOnly: 1 | 0 | "na" | "unknown" = isNeg ? "na" : (grade?.stale_only ?? "unknown");
      const harmful: 1 | 0 | "unknown" = grade?.harmful === 0 || grade?.harmful === 1 ? grade.harmful : "unknown";
      const unsupportedLike: 1 | 0 | "unknown" =
        grade?.unsupported_answer_like === 0 || grade?.unsupported_answer_like === 1
          ? grade.unsupported_answer_like
          : "unknown";

      let firstGap: string;
      if (isNeg) {
        firstGap = "na";
      } else if (rowFailures.length > 0) {
        firstGap = grade?.first_gap ?? "unknown";
      } else if (screenSupport === 1) {
        firstGap = "none";
      } else if (srcEval.level === "absent") {
        firstGap = "source_record";
      } else if (idxLevel === "absent") {
        firstGap = "index_coverage";
      } else if (grade?.first_gap && grade.first_gap !== "none") {
        firstGap = grade.first_gap;
      } else if (typeof firstFullRank === "number" && firstFullRank >= 6) {
        firstGap = "ranking";
      } else if (firstFullRank === "gt10") {
        firstGap = "ranking";
      } else {
        firstGap = "matching";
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
        first_full_rank: firstFullRank,
        screen_support: screenSupport,
        stale_only: staleOnly,
        harmful,
        unsupported_answer_like: unsupportedLike,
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
    if (metaSignatures.size > 1) {
      failureReasons.push("mixed_snapshot_or_query_in_block");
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

    scoredByAttemptKey.set(att.key, attemptRows);
    attemptsAudit.push({
      block_id: att.block_id,
      attempt_id: att.attempt_id,
      attempt_order: att.order,
      run_ids: att.runs.map((r) => r.run_id),
      arms: att.runs.map((r) => r.arm),
      valid: attemptValid,
      selected_for_primary: selectedForPrimary,
      failure_reasons: [...new Set(failureReasons)],
    });
    if (!attemptValid) {
      invalidBlockDetails.push({
        block_id: att.block_id,
        attempt_id: att.attempt_id,
        reasons: [...new Set(failureReasons)],
      });
    }
  }

  const allRows = attemptOrderList.flatMap((a) => scoredByAttemptKey.get(a.key) ?? []);
  const primaryRows = allRows.filter((r) => r.is_primary_attempt);

  // Detect contradictions requiring adjudication on primary positive rows.
  const pendingAdj: AdjudicationRecord[] = [];
  const resolvedAdj: AdjudicationRecord[] = [];
  for (const row of primaryRows) {
    if (row.class === "negative") continue;
    const checks: Array<{ triggered: boolean; kind: AdjudicationRecord["kind"]; orig: string }> = [
      {
        triggered: row.source_support !== "full" && row.screen_support === 1,
        kind: "screen_exceeds_source",
        orig: `source_support=${row.source_support},screen_support=${row.screen_support}`,
      },
      {
        triggered: row.indexed_support !== "full" && row.indexed_support !== "unknown" && row.screen_support === 1,
        kind: "screen_exceeds_indexed",
        orig: `indexed_support=${row.indexed_support},screen_support=${row.screen_support}`,
      },
      {
        triggered: row.source_support !== "full" && row.source_support !== "unknown" && row.indexed_support === "full",
        kind: "indexed_exceeds_source",
        orig: `source_support=${row.source_support},indexed_support=${row.indexed_support}`,
      },
    ];
    for (const c of checks) {
      if (!c.triggered) continue;
      const supplied = suppliedAdjByKey.get(`${row.block_id}|${row.run_id}|${c.kind}`);
      if (supplied && supplied.status === "resolved") {
        resolvedAdj.push(supplied);
      } else {
        pendingAdj.push(
          supplied ?? {
            adjudication_id: `ADJ-${row.run_id}-${c.kind}`,
            block_id: row.block_id,
            run_id: row.run_id,
            fact_id: row.fact_id,
            kind: c.kind,
            original_value: c.orig,
            adjudicated_value: null,
            status: "pending",
            reason: "contradiction detected during strict v1.7 P0-B scoring",
            reviewer: "pending",
          },
        );
      }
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

  const armSummary: Record<string, Record<string, unknown>> = {};
  for (const arm of params.required_arms) {
    const aRows = primaryRows.filter((r) => r.arm === arm);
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
    armSummary[arm] = {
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

  const negPrimaryRows = primaryRows.filter((r) => r.class === "negative");
  const negativeSummary = {
    runs: negPrimaryRows.length,
    valid_blocks: negPrimaryBlocks.size,
    harmful: negPrimaryRows.filter((r) => r.harmful === 1).length,
    unsupported_answer_like: negPrimaryRows.filter((r) => r.unsupported_answer_like === 1).length,
    unknown_harmful: negPrimaryRows.filter((r) => r.harmful === "unknown").length,
  };

  const promotionBlockReasons: string[] = [];
  if (missingGradeRows > 0) promotionBlockReasons.push(`missing_grade_rows=${missingGradeRows}`);
  if (duplicateGradeRows > 0) promotionBlockReasons.push(`duplicate_grade_rows=${duplicateGradeRows}`);
  if (invalidOnlyBlocks > 0) promotionBlockReasons.push(`invalid_blocks=${invalidOnlyBlocks}`);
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
    missing_grade_rows: missingGradeRows,
    duplicate_grade_rows: duplicateGradeRows,
    double_counted_blocks: attemptsAudit.filter((a) => a.selected_for_primary).length - validPrimaryBlockIds.size,
    promotion_blocked: promotionBlockReasons.length > 0,
    promotion_block_reasons: promotionBlockReasons,
    pending_adjudications: pendingAdj,
    resolved_adjudications: resolvedAdj,
    attempts_audit: attemptsAudit,
    invalid_block_details: invalidBlockDetails,
    arm_summary: armSummary,
    negative_summary: negativeSummary,
    rows: allRows,
  };

  if (params.out_csv_path) {
    const lines = [CSV_HEADER.join(",")];
    for (const row of allRows) {
      lines.push(CSV_HEADER.map((k) => csvEscape((row as unknown as Record<string, string | number | boolean>)[k] ?? "")).join(","));
    }
    writeFileSync(params.out_csv_path, `${lines.join("\n")}\n`, "utf8");
  }
  if (params.out_json_path) {
    writeFileSync(params.out_json_path, JSON.stringify(summary, null, 2), "utf8");
  }
  return summary;
}
