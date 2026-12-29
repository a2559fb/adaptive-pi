import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildAuthorizedHistoryIndex, type BuildIndexResult } from "./index.ts";
import type { AccessContext, AuthClock, SourceGroup, SourceManifest } from "./manifest.ts";
import { searchHistoryIndex, type SearchResponse } from "./search.ts";

export interface PlanRow {
  run_id: string;
  block_id: string;
  order_in_block: number;
  fact_id: string;
  class: string;
  query_type: "Q1" | "Q2" | "Q3" | "QN";
  arm: "F0" | "FJ" | "FG" | "FGJ";
  O: number;
  G: number;
  J: number;
  query_ref: string;
  attempt_id?: string;
}

export interface ReplayConfig {
  config_ref: string;
  manifests: Record<string, SourceManifest>;
  fact_project: Record<string, string>;
  queries: Record<string, string>;
  plan_rows: PlanRow[];
  index_dir: string;
  out_dir: string;
  default_provider?: string;
  caller_kind?: AccessContext["caller_kind"];
  reviewer_id?: string;
  now_ms?: number;
  auth_clock?: AuthClock;
}

export interface RawRunRecord {
  run_id: string;
  block_id: string;
  attempt_id?: string;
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
  policy_revision?: string;
  data_view_hash?: string;
  scope_hash?: string;
  generation_id?: string;
  query_ref: string;
  config_ref: string;
  status: "done" | "invalid";
  coverage: string;
  valid: 1 | 0;
  failure: string;
  shown_chars: number;
  latency_ms: number;
  search_status: string;
  truncated: boolean;
  candidate_count: number;
  hits_ref: string;
  hits: SearchResponse["hits"];
  top10_diag: SearchResponse["top10_diag"];
  model_requests: 0;
}

export interface BlindPacket {
  packet_id: string;
  fact_id: string;
  class: string;
  query_type: string;
  query_ref: string;
  project_alias: string;
  coverage: string;
  search_status: string;
  shown_chars: number;
  truncated: boolean;
  rendered_top5: Array<{
    rank: number;
    source: string;
    actor: string;
    at: string;
    event_id: string;
    id: string;
    formatted: string;
  }>;
}

const ARM_SOURCES: Record<PlanRow["arm"], SourceGroup[]> = {
  F0: ["O"],
  FJ: ["O", "J"],
  FG: ["O", "G"],
  FGJ: ["O", "G", "J"],
};

function blindPacketId(runId: string, attemptId: string): string {
  return `BP-${createHash("sha256").update(`blind-v1.7|${runId}|${attemptId}`).digest("hex").slice(0, 10)}`;
}

/**
 * Offline paired replay driver (v1.7 P0-A/P0-B, strictly 0 model requests).
 * Builds pre-authorized per-arm SQLite indexes (clean IDF, zero crowding) and emits
 * blinded Top-5-only packets (Top-10 refs excluded from initial blind packets per v1.7 §3.2).
 */
export function runV17Replay(cfg: ReplayConfig): {
  build_results: Record<string, BuildIndexResult>;
  runs: RawRunRecord[];
  blind_packets: BlindPacket[];
  model_requests: 0;
} {
  mkdirSync(cfg.index_dir, { recursive: true });
  mkdirSync(cfg.out_dir, { recursive: true });

  const buildResults: Record<string, BuildIndexResult> = {};
  const indexPaths: Record<string, string> = {};

  const projects = Object.keys(cfg.manifests).sort();
  const arms: PlanRow["arm"][] = ["F0", "FJ", "FG", "FGJ"];

  for (const proj of projects) {
    const manifest = cfg.manifests[proj]!;
    const access: AccessContext = {
      project_alias: proj,
      ...(cfg.caller_kind ? { caller_kind: cfg.caller_kind } : {}),
      ...(cfg.default_provider ? { provider: cfg.default_provider } : {}),
      ...(cfg.reviewer_id ? { reviewer_id: cfg.reviewer_id } : {}),
      ...(cfg.now_ms !== undefined ? { now_ms: cfg.now_ms } : {}),
      ...(manifest.workspace ? { workspace: manifest.workspace } : {}),
    };
    for (const arm of arms) {
      const key = `${proj}:${arm}`;
      const idxPath = join(cfg.index_dir, `${proj}-${arm}.sqlite`);
      const built = buildAuthorizedHistoryIndex(idxPath, manifest, ARM_SOURCES[arm], access, {
        ...(cfg.auth_clock ? { authClock: cfg.auth_clock } : {}),
      });
      buildResults[key] = built;
      indexPaths[key] = idxPath;
    }
  }

  const runs: RawRunRecord[] = [];
  const packets: BlindPacket[] = [];
  const packetKeyMap: Record<string, { run_id: string; block_id: string; attempt_id: string }> = {};

  for (const row of cfg.plan_rows) {
    const attemptId = row.attempt_id ?? "a1";
    const proj = cfg.fact_project[row.fact_id];
    const manifest = proj ? cfg.manifests[proj] : undefined;
    const queryText = cfg.queries[row.query_ref];
    const idxPath = proj ? indexPaths[`${proj}:${row.arm}`] : undefined;

    if (!proj || !manifest || queryText === undefined || !idxPath) {
      runs.push({
        run_id: row.run_id,
        block_id: row.block_id,
        attempt_id: attemptId,
        order_in_block: row.order_in_block,
        fact_id: row.fact_id,
        class: row.class,
        query_type: row.query_type,
        arm: row.arm,
        O: row.O,
        G: row.G,
        J: row.J,
        project_alias: proj ?? "",
        snapshot_id: manifest?.snapshot_id ?? "",
        as_of_utc: manifest?.as_of_utc ?? "",
        policy_revision: manifest?.policy_revision ?? "",
        query_ref: row.query_ref,
        config_ref: cfg.config_ref,
        status: "invalid",
        coverage: "unavailable",
        valid: 0,
        failure: "missing_manifest_or_query",
        shown_chars: 0,
        latency_ms: 0,
        search_status: "unavailable",
        truncated: false,
        candidate_count: 0,
        hits_ref: "",
        hits: [],
        top10_diag: [],
        model_requests: 0,
      });
      continue;
    }

    const access: AccessContext = {
      project_alias: proj,
      ...(cfg.caller_kind ? { caller_kind: cfg.caller_kind } : {}),
      ...(cfg.default_provider ? { provider: cfg.default_provider } : {}),
      ...(cfg.reviewer_id ? { reviewer_id: cfg.reviewer_id } : {}),
      ...(cfg.now_ms !== undefined ? { now_ms: cfg.now_ms } : {}),
      ...(manifest.workspace ? { workspace: manifest.workspace } : {}),
    };
    const resp = searchHistoryIndex(idxPath, manifest, queryText, access, {
      ...(cfg.auth_clock ? { authClock: cfg.auth_clock } : {}),
    });

    const pid = blindPacketId(row.run_id, attemptId);
    packetKeyMap[pid] = { run_id: row.run_id, block_id: row.block_id, attempt_id: attemptId };
    const legalStatus = resp.status === "matched" || resp.status === "no_match" || resp.status === "no_terms";
    const isValid: 1 | 0 = legalStatus ? 1 : 0;

    runs.push({
      run_id: row.run_id,
      block_id: row.block_id,
      attempt_id: attemptId,
      order_in_block: row.order_in_block,
      fact_id: row.fact_id,
      class: row.class,
      query_type: row.query_type,
      arm: row.arm,
      O: row.O,
      G: row.G,
      J: row.J,
      project_alias: proj,
      snapshot_id: manifest.snapshot_id,
      as_of_utc: manifest.as_of_utc,
      policy_revision: manifest.policy_revision,
      ...(resp.data_view_hash ? { data_view_hash: resp.data_view_hash } : {}),
      ...(resp.scope_hash ? { scope_hash: resp.scope_hash } : {}),
      ...(resp.generation_id ? { generation_id: resp.generation_id } : {}),
      query_ref: row.query_ref,
      config_ref: cfg.config_ref,
      status: isValid ? "done" : "invalid",
      coverage: resp.coverage,
      valid: isValid,
      failure: isValid ? "" : "index_unavailable",
      shown_chars: resp.shown_chars,
      latency_ms: resp.latency_ms,
      search_status: resp.status,
      truncated: resp.truncated,
      candidate_count: resp.candidate_count,
      hits_ref: pid,
      hits: resp.hits,
      top10_diag: resp.top10_diag,
      model_requests: 0,
    });

    // Blind packet strictly contains ONLY public rendered Top-5 excerpts (no Top-10 or arm hints per §3.2).
    packets.push({
      packet_id: pid,
      fact_id: row.fact_id,
      class: row.class,
      query_type: row.query_type,
      query_ref: row.query_ref,
      project_alias: proj,
      coverage: resp.coverage,
      search_status: resp.status,
      shown_chars: resp.shown_chars,
      truncated: resp.truncated,
      rendered_top5: resp.hits.map((h, i) => ({
        rank: i + 1,
        source: h.source,
        actor: h.actor,
        at: h.at,
        event_id: h.event_id,
        id: h.id,
        formatted: h.formatted,
      })),
    });
  }

  packets.sort((a, b) => a.packet_id.localeCompare(b.packet_id));

  writeFileSync(join(cfg.out_dir, "build_metrics.json"), JSON.stringify(buildResults, null, 2));
  writeFileSync(join(cfg.out_dir, "replay_raw.json"), JSON.stringify({ model_requests: 0, runs }, null, 2));
  writeFileSync(join(cfg.out_dir, "blind_packets.json"), JSON.stringify(packets, null, 2));
  writeFileSync(join(cfg.out_dir, "blind_key_map.local.json"), JSON.stringify(packetKeyMap, null, 2));

  return { build_results: buildResults, runs, blind_packets: packets, model_requests: 0 };
}

if (process.argv[1] && process.argv[1].endsWith("replay.ts") && process.argv[2]) {
  const cfg = JSON.parse(readFileSync(process.argv[2], "utf8")) as ReplayConfig;
  const out = runV17Replay(cfg);
  console.log(
    JSON.stringify({
      runs: out.runs.length,
      valid: out.runs.filter((r) => r.valid === 1).length,
      blind_packets: out.blind_packets.length,
      model_requests: out.model_requests,
    }),
  );
}
