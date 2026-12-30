// Read-only validation of the sealed v1.9 U/P batch. Only aggregate/public fields go to stdout.
// node experiments/v1.9/audit_e2.mjs ../adaptive-pi-experiments/rounds
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { runE2 } from "./e2.ts";
import { RENDER_VERSION } from "./render.ts";
import { AuditFailure, check, checkPublicRows, checkReplay, exposureTotals, pageDelta } from "./e2-audit.ts";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const read = (path) => readFileSync(path, "utf8");
const json = (path) => JSON.parse(read(path));
const publicData = (name) => json(new URL(`../data/v1.9/${name}.json`, import.meta.url));
const reason = "independent_rewrite_not_frozen";

// The digest-bound local plan uses plain unquoted cells, including empty placeholders.
// Fail on any format change rather than silently shifting columns.
function frozenBlocks(csv, plan, manifests) {
  const [header, ...lines] = csv.trimEnd().split(/\r?\n/);
  const fields = header.split(",");
  check(!csv.includes('"') && new Set(fields).size === fields.length && lines.length === 45, "plan CSV format");
  const rows = lines.map((line) => {
    const cells = line.split(",");
    check(cells.length === fields.length, "plan row width");
    return Object.fromEntries(fields.map((k, i) => [k, cells[i]]));
  });
  const originals = rows.filter((r) => r.arm === "U");
  check(originals.length === 15 && new Set(originals.map((r) => r.block_id)).size === 15 &&
    new Set(originals.map((r) => r.query_ref)).size === 15 && plan.blocks.length === 15, "plan cardinality");
  for (const project of ["PA", "PB", "PC"]) {
    for (const [suffix, n] of [["-Q3", 4], ["-QN", 1]]) {
      check(originals.filter((r) => r.project_alias === project && r.query_ref.endsWith(suffix)).length === n, "plan strata");
    }
  }
  return originals.map(({ block_id, query_ref, project_alias, snapshot_ref }) => {
    check(/^[GDPXN]\d{2}-Q[3N]$/.test(query_ref), "invalid task reference");
    const [fact_id, query_type] = query_ref.split("-");
    const block = plan.blocks.find((b) => b.block_id === block_id);
    const manifest = manifests[project_alias];
    check(block?.query_ref === query_ref && block.project_alias === project_alias && block.query_type === query_type &&
      manifest.project_alias === project_alias && manifest.snapshot_id === snapshot_ref, "plan block mismatch");
    for (const arm of ["U", "P", "H"]) {
      const matches = rows.filter((r) => r.block_id === block_id && r.arm === arm);
      const r = matches[0], a = block.arms[arm], skipped = arm === "H";
      check(matches.length === 1 && r.project_alias === project_alias && r.query_ref === query_ref &&
        r.snapshot_ref === snapshot_ref && r.attempt_id === "a1" && r.stage === "E2" && r.status === a.status &&
        r.status === (skipped ? "skipped" : "planned") && r.query_frozen === (skipped ? "0" : "1") &&
        r.failure === (skipped ? reason : "") && r.failure === (a.reason ?? "") &&
        a.pages === (arm === "U" ? 1 : 2) && a.max_cp === 2000 * a.pages, "plan arm mismatch");
    }
    return { block_id, query_ref, project_alias, snapshot_ref, query_type, fact_id, as_of_utc: manifest.as_of_utc,
      category: query_type === "QN" ? "negative" : "old-q3", top_k: 5, item_cp: 400, total_cp: 2000 };
  });
}

function checkSheet(sheet, packets) {
  const ids = [...sheet.matchAll(/^## (PKT-[a-f0-9]{24})$/gm)].map((m) => m[1]);
  check(ids.length === packets.length && new Set(ids).size === packets.length, "review sheet ids");
  const lines = ["# E2 local internal review packets (PRIVATE; NOT FOR COMMIT)", ""];
  for (const id of ids) {
    const p = packets.find((packet) => packet.packet_id === id);
    check(p, "unmapped review sheet id");
    lines.push(`## ${id}`, `- Question: ${p.public_task_prompt}`, `- Project: ${p.project_alias}`);
    for (const page of p.pages) lines.push(`### Page ${page.page}`, ...page.items.map((s) => `- ${s}`));
    lines.push("");
  }
  check(lines.join("\n") === sheet, "review sheet text mismatch");
  return ids;
}

function negativeControls(replay, archive, published) {
  // Mutate in-memory copies only. Demand a specific rejection, not just any exception.
  const probes = [
    ["missing_row", "batch cardinality", (a) => a.runs.pop()],
    ["wrong_key", "packet key map mismatch", (a) => {
      const [x, y] = a.packets;
      a.packet_key_map[x.packet_id] = a.packet_key_map[y.packet_id];
    }],
    ["same_length_edit", "packet projection mismatch", (a) => {
      const items = a.packets[0].pages[0].items;
      items[0] = `!${items[0].slice(1)}`;
    }],
    ["invented_grade", "unexpected grade", (_, rows) => { rows[0].harmful = 0; }],
  ];
  return probes.map(([name, expected, mutate]) => {
    const copy = structuredClone(archive), rows = structuredClone(published);
    mutate(copy, rows);
    try {
      checkReplay(replay, copy);
      checkPublicRows(copy.runs, rows);
    } catch (error) {
      if (error instanceof AuditFailure && error.message === expected) return name;
      throw error;
    }
    throw new AuditFailure("missed negative control");
  });
}

function compareScreens(rounds, runs, old) {
  const pages = runs.filter((r) => r.arm === "P");
  const anchors = {};
  const deltas = pages.map((p) => {
    const prior = old.filter((r) => r.query_ref === p.query_ref);
    check(prior.length === 3 && ["U", "B", "C"].every((arm) => prior.some((r) => r.arm === arm)) &&
      prior.every((r) => r.valid === 1 && r.project_alias === p.project_alias && r.snapshot_id === p.snapshot_ref &&
        r.as_of_utc === p.as_of_utc && r.query_type === p.query_type && r.query_hash === p.arm_query_sha256.slice(0, 16)),
      "R1 reference mismatch");
    if (["D01-Q3", "X03-Q3"].includes(p.query_ref)) {
      const card = json(join(rounds, "v1.7/p0c", `${p.fact_id.toLowerCase()}_evidence_card.local.json`));
      const targets = card.full_ranking_by_arm.FGJ.targets_in_full_list;
      const ranks = p.fact_id === "D01" ? [6, 7] : [13, 16, 242];
      check(card.query_ref === p.query_ref && card.project_alias === p.project_alias && card.snapshot_id === p.snapshot_ref &&
        equal(targets.map((t) => t.raw_rank), ranks), "reference anchor mismatch");
      anchors[p.query_ref] = targets.map((t) => {
        const matches = (h) => h.event_id === t.event_id && h.source === t.source && h.at === t.occurred_at;
        const visible = p.private_hits.filter(matches);
        return {
          old_raw_rank: t.raw_rank,
          same_event_time_positions: visible.map((h) => p.private_hits.indexOf(h) + 1),
          exact_old_segment_visible: p.private_hits.some((h) => h.id === t.segment_id),
          exact_r1_visible_item_arms: ["U", "B", "C"].filter((arm) => prior.find((r) => r.arm === arm).hits
            .some((h) => matches(h) && visible.some((v) => v.formatted === h.formatted))),
        };
      });
    }
    return pageDelta(p, prior.flatMap((r) => r.hits));
  });
  const totals = (kind) => {
    const include = (_, i) => kind === "all" || pages[i].query_type === kind;
    return exposureTotals(pages.filter(include), deltas.filter(include));
  };
  return { all: totals("all"), Q3: totals("Q3"), QN: totals("QN"), anchors,
    by_task: pages.map((p, i) => ({ query_ref: p.query_ref, ...deltas[i] })) };
}

function main(rounds) {
  check(rounds, "expected path to local rounds directory");
  const root = join(rounds, "v1.9"), local = (file) => join(root, file);
  const plan = publicData("e2-plan"), results = publicData("e2-results"), decision = publicData("decision");
  const auditPlan = read(new URL("../../docs/v1.9-e2-audit-plan.md", import.meta.url));
  const hashes = results.input_hashes;
  const bound = (file, digest) => {
    const text = read(file);
    check(sha(text) === digest, "frozen input hash mismatch");
    return text;
  };
  const csv = bound(local("inputs/e2_plan.local.csv"), hashes.plan_sha256);
  const manifests = JSON.parse(bound(local("inputs/manifests.local.json"), hashes.manifests_sha256));
  const queries = JSON.parse(bound(local("inputs/queries.json"), hashes.queries_sha256));
  const old = JSON.parse(bound(join(rounds, "v1.7/r1/r1_raw.local.json"), hashes.v17_raw_sha256));
  const raw = json(local("e2_runs.local.json"));
  check(hashes.plan_sha256 === plan.plan_file_sha256 && hashes.plan_sha256 === decision.e2.local_plan_file_sha256 &&
    equal(raw.inputHashes, hashes) && plan.candidate_pool_limit === 50 && plan.render_version === RENDER_VERSION &&
    equal(plan.caller, { kind: "model", provider: "ustc" }) && equal(plan.required_sources, ["O", "G", "J"]) &&
    equal(raw.caller, plan.caller) && equal(raw.required_sources, plan.required_sources) && equal(raw.frozen_rewrites, {}) &&
    sha(JSON.stringify({ config_ref: plan.config_ref, caller: raw.caller, required_sources: raw.required_sources,
      frozen_rewrites: raw.frozen_rewrites })) === plan.config_sha256, "frozen config mismatch");
  const blocks = frozenBlocks(csv, plan, manifests);
  const tasks = Object.fromEntries(blocks.map(({ query_ref }) => [query_ref, queries[query_ref]]));
  const replay = runE2({ caller: plan.caller, required_sources: plan.required_sources, manifests, blocks,
    queries: tasks, public_task_prompts: tasks, config_ref: plan.config_ref, index_dir: local("indexes") }, { readOnlyBuilds: raw.builds });
  checkReplay(replay, raw);
  const summary = replay.summary, execution = results.implementation.execution;
  check(summary.common_original_searches === blocks.length && summary.rewrite_searches === 0 &&
    summary.packets === 2 * blocks.length && summary.skipped_H_blocks === blocks.length &&
    execution.valid_u_p_blocks === summary.valid_blocks && execution.invalid_blocks === 0 &&
    execution.common_original_searches === summary.common_original_searches && execution.rewrite_searches === 0 &&
    execution.H_skipped_blocks === summary.skipped_H_blocks && execution.review_packets_local === summary.packets &&
    results.model_requests === 0 && !results.grading.independent_review_performed &&
    results.grading.positives_assessed === 0 && results.grading.negatives_assessed === 0 &&
    decision.e2.decision === results.decision && decision.e2.no_candidate_selected === true &&
    decision.production_default_change === false, "archived execution or hold mismatch");
  checkPublicRows(raw.runs, results.per_row_sanitized);
  check(equal(raw.packet_key_map, json(local("e2_packet_key_map.local.json"))) &&
    equal(raw.packets, json(local("e2_packets.local.json"))), "standalone packet or mapping mismatch");
  const order = checkSheet(read(local("e2_review_to_grade.local.md")), raw.packets);
  const probes = negativeControls(replay, raw, results.per_row_sanitized);
  const delta = compareScreens(rounds, replay.runs, old.runs);
  check(delta.all.page1_cp === results.structural.U.page1_cp_total && delta.all.page1_cp === results.structural.P.page1_cp_total &&
    delta.all.page2_cp === results.structural.P.page2_cp_total, "cost totals mismatch");
  const adjacent = (ids) => ids.filter((id, i) => i && raw.packet_key_map[id].block_id === raw.packet_key_map[ids[i - 1]].block_id).length;
  return {
    schema: "v1.9-e2-read-only-audit-1", audit_plan_sha256: sha(auditPlan), frozen_plan_sha256: hashes.plan_sha256,
    status: "reproduced_not_graded", replay: replay.summary, rows_matched: replay.runs.length,
    matched_sheet_objects: order.length, adjacent_same_task_pairs: { internal_json: adjacent(raw.packets.map((p) => p.packet_id)), sheet: adjacent(order) },
    rejected_controls: probes, delta, grades_reused: false, independent_reviews: 0,
    decision: decision.e2.decision, production_default_change: decision.production_default_change,
  };
}

try {
  console.log(JSON.stringify(main(process.argv[2]), null, 2));
} catch (error) {
  console.error("E2 audit blocked:", error instanceof AuditFailure ? error.message : "local input or runtime error");
  process.exitCode = 1;
}
