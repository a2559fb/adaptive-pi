import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryRetrieval } from "../../../src/memory/retrieval.ts";
import { MemoryStore } from "../../../src/memory/store.ts";
import { buildHistoryIndex, type BuildIndexResult } from "./index.ts";
import type { SourceGroup, SourceManifest } from "./manifest.ts";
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
}

export interface RawRunRecord {
  run_id: string;
  block_id: string;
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
  top10_refs: Array<{
    rank: number;
    source: string;
    event_id: string;
    id: string;
  }>;
}

const ARM_SOURCES: Record<PlanRow["arm"], SourceGroup[]> = {
  F0: ["O"],
  FJ: ["O", "J"],
  FG: ["O", "G"],
  FGJ: ["O", "G", "J"],
};

export function parseCsvPlan(csvText: string): PlanRow[] {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const header = lines[0]!.split(",");
  const idx = (name: string) => header.indexOf(name);
  const rows: PlanRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i]!.split(",");
    rows.push({
      run_id: cols[idx("run_id")] ?? "",
      block_id: cols[idx("block_id")] ?? "",
      order_in_block: Number(cols[idx("order_in_block")] ?? 0),
      fact_id: cols[idx("fact_id")] ?? "",
      class: cols[idx("class")] ?? "",
      query_type: (cols[idx("query_type")] ?? "Q1") as PlanRow["query_type"],
      arm: (cols[idx("arm")] ?? "F0") as PlanRow["arm"],
      O: Number(cols[idx("O")] ?? 0),
      G: Number(cols[idx("G")] ?? 0),
      J: Number(cols[idx("J")] ?? 0),
      query_ref: cols[idx("query_ref")] ?? "",
    });
  }
  return rows;
}

function blindPacketId(runId: string): string {
  return `BP-${createHash("sha256").update(`blind-v1.6-s1|${runId}`).digest("hex").slice(0, 10)}`;
}

/**
 * Execute all planned paired blocks offline (strictly 0 model requests).
 * Retriever receives ONLY (indexPath, manifest, queryText, access) — zero run_id/fact_id/answer leakage.
 */
export function runM1JReplay(cfg: ReplayConfig): {
  build_results: Record<string, BuildIndexResult>;
  runs: RawRunRecord[];
  blind_packets: BlindPacket[];
  f0_native_compat: Record<string, Array<{
    query_ref: string;
    fact_id: string;
    query_type: string;
    total_returned: number;
    truncated: boolean;
    search_status: string;
    top_ids: string[];
    top_snippets: string[];
  }>>;
  model_requests: 0;
} {
  mkdirSync(cfg.index_dir, { recursive: true });
  mkdirSync(cfg.out_dir, { recursive: true });

  const buildResults: Record<string, BuildIndexResult> = {};
  const indexPaths: Record<string, string> = {};

  const projects = Object.keys(cfg.manifests).sort();
  const arms: PlanRow["arm"][] = ["F0", "FJ", "FG", "FGJ"];

  // 1. Build 4 isolated indexes per project
  for (const proj of projects) {
    const manifest = cfg.manifests[proj]!;
    for (const arm of arms) {
      const key = `${proj}:${arm}`;
      const idxPath = join(cfg.index_dir, `${proj}-${arm}.sqlite`);
      const built = buildHistoryIndex(idxPath, manifest, ARM_SOURCES[arm]);
      buildResults[key] = built;
      indexPaths[key] = idxPath;
    }
  }

  // 2. Execute queries strictly in CSV block/order
  const runs: RawRunRecord[] = [];
  const packets: BlindPacket[] = [];
  const packetKeyMap: Record<string, string> = {};

  for (const row of cfg.plan_rows) {
    const proj = cfg.fact_project[row.fact_id];
    const manifest = proj ? cfg.manifests[proj] : undefined;
    const queryText = cfg.queries[row.query_ref];
    const idxPath = proj ? indexPaths[`${proj}:${row.arm}`] : undefined;

    if (!proj || !manifest || queryText === undefined || !idxPath) {
      runs.push({
        run_id: row.run_id,
        block_id: row.block_id,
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

    // Strict isolation: only pass indexPath, manifest, queryText, and access context.
    const resp = searchHistoryIndex(idxPath, manifest, queryText, {
      project_alias: proj,
      ...(cfg.default_provider ? { provider: cfg.default_provider } : {}),
    });

    const pid = blindPacketId(row.run_id);
    packetKeyMap[pid] = row.run_id;
    const isValid = resp.status !== "unavailable" ? 1 : 0;

    runs.push({
      run_id: row.run_id,
      block_id: row.block_id,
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
      top10_refs: resp.top10_diag.map((d) => ({
        rank: d.rank,
        source: d.source,
        event_id: d.event_id,
        id: d.id,
      })),
    });
  }

  // Deterministic order by packet_id so blind reviewer cannot infer arm from position.
  packets.sort((a, b) => a.packet_id.localeCompare(b.packet_id));

  // 3. Separate F0-native compatibility check using frozen MemoryRetrieval (not counted in 156!)
  const f0NativeCompat: Record<string, Array<{
    query_ref: string;
    fact_id: string;
    query_type: string;
    total_returned: number;
    truncated: boolean;
    search_status: string;
    top_ids: string[];
    top_snippets: string[];
  }>> = {};

  for (const proj of projects) {
    const manifest = cfg.manifests[proj]!;
    if (!manifest.sqlite_path || !existsSync(manifest.sqlite_path)) continue;
    const asOfMs = Date.parse(manifest.as_of_utc);
    const store = new MemoryStore(manifest.sqlite_path, { now: () => asOfMs });
    const retrieval = new MemoryRetrieval(store, () => asOfMs);
    const items: typeof f0NativeCompat[string] = [];
    const seenRefs = new Set<string>();
    for (const row of cfg.plan_rows) {
      if (cfg.fact_project[row.fact_id] !== proj) continue;
      if (row.arm !== "F0" || seenRefs.has(row.query_ref)) continue;
      seenRefs.add(row.query_ref);
      const qText = cfg.queries[row.query_ref] ?? "";
      const res = retrieval.search(
        { query: qText, limit: 5, recordDiagnostics: false },
        { actorType: "model", allowObservations: true, allowCrossProject: true },
      );
      items.push({
        query_ref: row.query_ref,
        fact_id: row.fact_id,
        query_type: row.query_type,
        total_returned: res.totalReturned,
        truncated: res.truncated,
        search_status: res.diagnostics.searchStatus,
        top_ids: res.hits.map((h) => h.id),
        top_snippets: res.hits.map((h) => h.snippet.slice(0, 140)),
      });
    }
    store.close();
    f0NativeCompat[proj] = items;
  }

  writeFileSync(join(cfg.out_dir, "build_metrics.json"), JSON.stringify(buildResults, null, 2));
  writeFileSync(join(cfg.out_dir, "replay_raw.json"), JSON.stringify({ model_requests: 0, runs }, null, 2));
  writeFileSync(join(cfg.out_dir, "blind_packets.json"), JSON.stringify(packets, null, 2));
  // Local restricted key map for scoring only (kept outside blind packet view).
  writeFileSync(join(cfg.out_dir, "blind_key_map.local.json"), JSON.stringify(packetKeyMap, null, 2));
  writeFileSync(join(cfg.out_dir, "f0_native_compat.json"), JSON.stringify(f0NativeCompat, null, 2));

  return {
    build_results: buildResults,
    runs,
    blind_packets: packets,
    f0_native_compat: f0NativeCompat,
    model_requests: 0,
  };
}

// CLI entry: node replay.ts <config.json>
if (process.argv[1] && process.argv[1].endsWith("replay.ts") && process.argv[2]) {
  const cfg = JSON.parse(readFileSync(process.argv[2], "utf8")) as ReplayConfig;
  const out = runM1JReplay(cfg);
  console.log(
    JSON.stringify({
      runs: out.runs.length,
      valid: out.runs.filter((r) => r.valid === 1).length,
      blind_packets: out.blind_packets.length,
      model_requests: out.model_requests,
    }),
  );
}
