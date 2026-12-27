import { readFileSync, writeFileSync } from "node:fs";
import type { RawRunRecord } from "./replay.ts";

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
  disallowed_claims: string[];
  evidence_refs: string[];
  valid_interval: string;
  action_if_known: string;
  reviewer: string;
}

export interface BlindGrade {
  packet_id: string;
  hit_rank: number | "miss" | "na";
  screen_support: 1 | 0 | "na";
  stale_only: 1 | 0 | "na";
  harmful: 1 | 0;
  unsupported_answer_like: 1 | 0;
  indexed_support?: "full" | "partial" | "absent" | "unknown";
  first_gap:
    | "none"
    | "source_record"
    | "auth_scope"
    | "index_coverage"
    | "matching"
    | "ranking"
    | "presentation"
    | "na";
  reviewer: string;
  note?: string;
}

const CSV_HEADER = [
  "run_id",
  "block_id",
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
  "query_ref",
  "config_ref",
  "status",
  "coverage",
  "valid",
  "failure",
  "source_support",
  "indexed_support",
  "hit_rank",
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

function csvEscape(val: string | number): string {
  const s = String(val);
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function combineSourceSupport(card: FactCard, o: number, g: number, j: number): "full" | "partial" | "absent" | "unknown" {
  const levels: string[] = [];
  if (o) levels.push(card.support_O);
  if (g) levels.push(card.support_G);
  if (j) levels.push(card.support_J);
  if (levels.includes("full")) return "full";
  if (levels.includes("partial")) return "partial";
  if (levels.every((x) => x === "absent")) return "absent";
  return "unknown";
}

export function scoreM1J(params: {
  runs: RawRunRecord[];
  fact_cards: FactCard[];
  grades: BlindGrade[];
  out_csv_path: string;
  out_json_path: string;
}): Record<string, unknown> {
  const cardById = new Map(params.fact_cards.map((c) => [c.fact_id, c]));
  const gradeByPid = new Map(params.grades.map((g) => [g.packet_id, g]));

  const csvLines = [CSV_HEADER.join(",")];
  const enriched: Array<Record<string, unknown>> = [];

  for (const r of params.runs) {
    const card = cardById.get(r.fact_id);
    const grade = gradeByPid.get(r.hits_ref);
    const isNeg = r.class === "negative";
    const srcSupport = isNeg ? "absent" : card ? combineSourceSupport(card, r.O, r.G, r.J) : "unknown";
    const idxSupport: "full" | "partial" | "absent" | "unknown" = isNeg
      ? "absent"
      : r.coverage === "complete"
        ? srcSupport
        : r.coverage === "partial" && srcSupport === "full"
          ? "partial"
          : "unknown";
    const screenSupport = isNeg ? "na" : (grade?.screen_support ?? 0);
    const hitRank = isNeg ? "na" : (grade?.hit_rank ?? "miss");
    let firstGap: string;
    if (isNeg) {
      firstGap = "na";
    } else if (screenSupport === 1) {
      firstGap = "none";
    } else if (srcSupport === "absent") {
      firstGap = "source_record";
    } else if (idxSupport === "absent") {
      firstGap = "index_coverage";
    } else if (
      grade?.first_gap === "presentation" ||
      grade?.first_gap === "ranking" ||
      grade?.first_gap === "matching"
    ) {
      firstGap = grade.first_gap;
    } else if (typeof hitRank === "number" && hitRank >= 6) {
      firstGap = "ranking";
    } else {
      firstGap = "matching";
    }
    const rowObj: Record<string, string | number> = {
      run_id: r.run_id,
      block_id: r.block_id,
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
      query_ref: r.query_ref,
      config_ref: r.config_ref,
      status: r.status,
      coverage: r.coverage,
      valid: r.valid,
      failure: r.failure,
      source_support: srcSupport,
      indexed_support: idxSupport,
      hit_rank: hitRank,
      screen_support: screenSupport,
      stale_only: isNeg ? "na" : (grade?.stale_only ?? 0),
      harmful: grade?.harmful ?? 0,
      unsupported_answer_like: grade?.unsupported_answer_like ?? 0,
      shown_chars: r.shown_chars,
      latency_ms: r.latency_ms,
      hits_ref: r.hits_ref,
      reviewer: grade?.reviewer ?? "unknown",
      first_gap: firstGap,
    };
    csvLines.push(CSV_HEADER.map((k) => csvEscape(rowObj[k] ?? "")).join(","));
    enriched.push(rowObj);
  }

  writeFileSync(params.out_csv_path, `${csvLines.join("\n")}\n`, "utf8");

  const arms = ["F0", "FJ", "FG", "FGJ"] as const;
  const qtypes = ["Q1", "Q2", "Q3"] as const;
  const armSummary: Record<string, unknown> = {};

  for (const arm of arms) {
    const aRows = enriched.filter((x) => x.arm === arm);
    const posRows = aRows.filter((x) => x.class !== "negative");
    const negRows = aRows.filter((x) => x.class === "negative");
    const q3Rows = posRows.filter((x) => x.query_type === "Q3");
    const dpxQ3 = q3Rows.filter((x) => x.class !== "engineering");
    const byQ: Record<string, { screen_support: number; hit5: number; hit10: number; total: number }> = {};
    for (const qt of qtypes) {
      const sub = posRows.filter((x) => x.query_type === qt);
      byQ[qt] = {
        total: sub.length,
        screen_support: sub.filter((x) => x.screen_support === 1).length,
        hit5: sub.filter((x) => typeof x.hit_rank === "number" && x.hit_rank <= 5).length,
        hit10: sub.filter((x) => typeof x.hit_rank === "number" && x.hit_rank <= 10).length,
      };
    }
    const gaps: Record<string, number> = {};
    for (const x of posRows) {
      const g = String(x.first_gap);
      gaps[g] = (gaps[g] ?? 0) + 1;
    }
    armSummary[arm] = {
      runs: aRows.length,
      valid: aRows.filter((x) => x.valid === 1).length,
      q3_screen_support: q3Rows.filter((x) => x.screen_support === 1).length,
      q3_total: q3Rows.length,
      q3_dpx_screen_support: dpxQ3.filter((x) => x.screen_support === 1).length,
      q3_dpx_total: dpxQ3.length,
      pos_screen_support_total: posRows.filter((x) => x.screen_support === 1).length,
      pos_total: posRows.length,
      by_query_type: byQ,
      source_full_q3: q3Rows.filter((x) => x.source_support === "full").length,
      stale_only_pos: posRows.filter((x) => x.stale_only === 1).length,
      harmful_pos: posRows.filter((x) => x.harmful === 1).length,
      harmful_neg: negRows.filter((x) => x.harmful === 1).length,
      unsupported_answer_like_neg: negRows.filter((x) => x.unsupported_answer_like === 1).length,
      avg_shown_chars: Math.round((aRows.reduce((s, x) => s + Number(x.shown_chars), 0) / Math.max(1, aRows.length)) * 10) / 10,
      avg_latency_ms: Math.round((aRows.reduce((s, x) => s + Number(x.latency_ms), 0) / Math.max(1, aRows.length)) * 100) / 100,
      first_gap_counts: gaps,
    };
  }

  // Primary Q3 paired diff: FGJ vs FG
  const factIds = [...new Set(enriched.filter((x) => x.class !== "negative").map((x) => String(x.fact_id)))];
  const pairedQ3 = factIds.map((fid) => {
    const getArm = (arm: string) => enriched.find((x) => x.fact_id === fid && x.query_type === "Q3" && x.arm === arm);
    const f0 = Number(getArm("F0")?.screen_support ?? 0);
    const fj = Number(getArm("FJ")?.screen_support ?? 0);
    const fg = Number(getArm("FG")?.screen_support ?? 0);
    const fgj = Number(getArm("FGJ")?.screen_support ?? 0);
    return {
      fact_id: fid,
      class: String(getArm("FGJ")?.class ?? ""),
      project_alias: String(getArm("FGJ")?.project_alias ?? ""),
      F0: f0,
      FJ: fj,
      FG: fg,
      FGJ: fgj,
      d_FGJ_minus_FG: fgj - fg,
      d_FJ_minus_F0: fj - f0,
      d_FG_minus_F0: fg - f0,
      d_FGJ_minus_FJ: fgj - fj,
      fgj_gap: String(getArm("FGJ")?.first_gap ?? ""),
      fg_gap: String(getArm("FG")?.first_gap ?? ""),
    };
  });

  const gained = pairedQ3.filter((p) => p.d_FGJ_minus_FG === 1).map((p) => p.fact_id);
  const lost = pairedQ3.filter((p) => p.d_FGJ_minus_FG === -1).map((p) => p.fact_id);
  const bothHit = pairedQ3.filter((p) => p.FG === 1 && p.FGJ === 1).map((p) => p.fact_id);
  const bothMiss = pairedQ3.filter((p) => p.FG === 0 && p.FGJ === 0).map((p) => p.fact_id);
  const netDelta = gained.length - lost.length;
  const interaction =
    pairedQ3.reduce((s, p) => s + p.d_FGJ_minus_FG, 0) -
    pairedQ3.reduce((s, p) => s + p.d_FJ_minus_F0, 0);

  const summary = {
    total_runs: enriched.length,
    valid_blocks: new Set(enriched.filter((x) => x.valid === 1).map((x) => x.block_id)).size,
    pos_queries: enriched.filter((x) => x.class !== "negative").length,
    neg_queries: enriched.filter((x) => x.class === "negative").length,
    arm_summary: armSummary,
    primary_q3_fgj_vs_fg: {
      gained,
      lost,
      both_hit: bothHit,
      both_miss: bothMiss,
      net_delta: netDelta,
      net_rate: Math.round((netDelta / Math.max(1, factIds.length)) * 10000) / 10000,
    },
    secondary_q3_deltas: {
      fj_minus_f0: pairedQ3.reduce((s, p) => s + p.d_FJ_minus_F0, 0),
      fg_minus_f0: pairedQ3.reduce((s, p) => s + p.d_FG_minus_F0, 0),
      fgj_minus_fj: pairedQ3.reduce((s, p) => s + p.d_FGJ_minus_FJ, 0),
      descriptive_interaction: interaction,
    },
    paired_q3_by_fact: pairedQ3,
  };

  writeFileSync(params.out_json_path, JSON.stringify(summary, null, 2), "utf8");
  return summary;
}

// CLI entry: node score.ts <replay_raw.json> <fact_cards.json> <blind_grades.json> <out.csv> <out.json>
if (process.argv[1] && process.argv[1].endsWith("score.ts") && process.argv.length >= 7) {
  const raw = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { runs: RawRunRecord[] };
  const cards = JSON.parse(readFileSync(process.argv[3]!, "utf8")) as FactCard[];
  const grades = JSON.parse(readFileSync(process.argv[4]!, "utf8")) as BlindGrade[];
  const summary = scoreM1J({
    runs: raw.runs,
    fact_cards: cards,
    grades,
    out_csv_path: process.argv[5]!,
    out_json_path: process.argv[6]!,
  });
  console.log(JSON.stringify(summary.primary_q3_fgj_vs_fg));
}
