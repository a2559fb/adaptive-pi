import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildSafeFtsQuery } from "../../src/memory/tokenize.ts";
import {
  buildAuthorizedHistoryIndex, isSegmentAuthorized, verifyIndexMeta,
  type BuildIndexResult, type SegmentAuthRow,
} from "./history/index.ts";
import {
  normalizeCallerKey, resolveAuthNowMs,
  type AccessContext, type AuthClock, type CoverageStatus, type SourceGroup, type SourceManifest,
} from "./history/manifest.ts";
import { buildReviewPacket, renderPage, RENDER_VERSION, type RenderedPageHit, type ReviewPacket } from "./render.ts";

export type E2Arm = "U" | "P" | "H";
export type E2Caller =
  | { kind: "model"; provider: string }
  | { kind: "local_reviewer"; reviewerId: string };

export interface E2Block {
  block_id: string;
  fact_id: string;
  category: string;
  query_type: "Q3" | "QN";
  query_ref: string;
  project_alias: string;
  snapshot_ref: string;
  as_of_utc: string;
  top_k: number;
  item_cp: number;
  total_cp: number;
}

export interface E2FrozenRewrite {
  query: string;
  writer_mode: "independent";
  writer_id_alias: string;
  frozen_at_utc: string;
  query_sha256: string;
}

export interface E2Config {
  caller: E2Caller;
  required_sources: SourceGroup[];
  manifests: Record<string, SourceManifest>;
  queries: Record<string, string>;
  public_task_prompts: Record<string, string>;
  blocks: E2Block[];
  index_dir: string;
  frozen_rewrites?: Record<string, E2FrozenRewrite>;
  auth_clock?: AuthClock;
  candidate_limit?: number;
  attempt_id?: string;
  config_ref?: string;
  packet_id_factory?: () => string;
  /** Test/local caller may change manifest or clock between query and final emit. */
  before_emit?: (ctx: { block_id: string }) => SourceManifest | void;
}

export interface E2RawHit extends RenderedPageHit {}
export interface E2Run {
  run_id: string;
  block_id: string;
  attempt_id: string;
  is_primary_attempt: true;
  arm: E2Arm;
  stage: "E2";
  status: "done" | "invalid" | "skipped";
  valid: 1 | 0;
  failure: string;
  fact_id: string;
  category: string;
  query_type: "Q3" | "QN";
  query_ref: string;
  project_alias: string;
  snapshot_ref: string;
  as_of_utc: string;
  policy_revision: string;
  data_view_hash: string;
  scope_hash: string;
  generation_id: string;
  caller_kind: E2Caller["kind"];
  caller_key: string;
  coverage: CoverageStatus;
  arm_query_ref: string;
  arm_query_sha256: string;
  render_version: string;
  config_ref: string;
  search_calls: number;
  page1_cp: number;
  page2_cp: number;
  page1_hit_count: number;
  page2_hit_count: number;
  duplicate_segment_count: number;
  same_segment_different_excerpt_count: number;
  new_segment_count: number;
  block_timing_ms: number;
  hits_ref: string;
  packet_ref: string;
  private_hits: E2RawHit[];
  model_requests: 0;
}

export interface E2Result {
  runs: E2Run[];
  packets: ReviewPacket[];
  packet_key_map: Record<string, { run_id: string; block_id: string; arm: E2Arm }>;
  builds: Record<string, BuildIndexResult>;
  summary: {
    blocks: number; executed_blocks: number; common_original_searches: number; rewrite_searches: number;
    valid_blocks: number; invalid_blocks: number; skipped_H_blocks: number; packets: number; model_requests: 0;
  };
}

interface Row extends SegmentAuthRow {
  segment_id: string; occurred_at: string; source: string; source_group: SourceGroup;
  actor: string; field: string; source_revision: string; text: string; start_cp: number;
  end_cp: number; content_hash: string; rank_score: number;
}
interface DedupItem { row: Row; also_in: Array<{ ref: string; row: SegmentAuthRow }> }

function dedup(rows: Row[]): DedupItem[] {
  const kept: DedupItem[] = [];
  const rangesByEvent = new Map<string, Array<[number, number]>>();
  const hashCarrier = new Map<string, { source: string }>();
  for (const row of rows) {
    const key = `${row.source}|${row.event_id}`;
    const ranges = rangesByEvent.get(key) ?? [];
    if (ranges.some(([s, e]) => row.start_cp < e && s < row.end_cp)) continue;
    const existing = hashCarrier.get(row.content_hash);
    if (existing && existing.source !== row.source) {
      ranges.push([row.start_cp, row.end_cp]); rangesByEvent.set(key, ranges); continue;
    }
    kept.push({ row, also_in: [] });
    ranges.push([row.start_cp, row.end_cp]); rangesByEvent.set(key, ranges);
    if (!existing) hashCarrier.set(row.content_hash, { source: row.source });
  }
  return kept;
}

function queryPool(
  db: DatabaseSync, manifest: SourceManifest, access: AccessContext, authOpts: { authClock: AuthClock; ignoreCallerNowMs: true },
  queryText: string, limit: number,
): { status: "matched" | "no_match" | "no_terms"; rows: Row[]; ftsMs: number; authMs: number; dedupMs: number } {
  const t0 = performance.now();
  const fts = buildSafeFtsQuery(queryText);
  if (!fts) return { status: "no_terms", rows: [], ftsMs: 0, authMs: 0, dedupMs: performance.now() - t0 };
  const asOfMs = Date.parse(manifest.as_of_utc);
  const tf = performance.now();
  const matched = db.prepare(
    `SELECT s.*, bm25(segments_fts) AS rank_score
     FROM segments_fts f JOIN segments s ON s.segment_id = f.segment_id
     WHERE s.project_alias = ? AND s.state = 'available' AND s.occurred_at_ms <= ?
       AND f.segments_fts MATCH ?
     ORDER BY rank_score ASC, s.segment_id ASC`,
  ).all(access.project_alias, asOfMs, fts) as unknown as Row[];
  const ftsMs = performance.now() - tf;
  const ta = performance.now();
  const raw: Row[] = [];
  for (const row of matched) {
    if (isSegmentAuthorized(row, manifest, access, asOfMs, authOpts).ok) {
      raw.push(row);
      if (raw.length >= limit) break;
    }
  }
  const authMs = performance.now() - ta;
  const td = performance.now();
  const rows = dedup(raw).map((d) => d.row);
  return { status: rows.length > 0 ? "matched" : "no_match", rows, ftsMs, authMs, dedupMs: performance.now() - td };
}

function validateConfig(config: E2Config): string {
  if (!config.caller) throw new Error("caller identity is required; no default provider");
  if (config.caller.kind === "model" && !config.caller.provider?.trim()) throw new Error("model caller requires explicit provider");
  if (config.caller.kind === "local_reviewer" && !config.caller.reviewerId?.trim()) throw new Error("local_reviewer caller requires reviewerId");
  if (!Array.isArray(config.required_sources) || config.required_sources.length === 0) {
    throw new Error("required_sources must be explicitly declared");
  }
  if (new Set(config.required_sources).size !== config.required_sources.length ||
    config.required_sources.some((x) => !["O", "G", "J"].includes(x))) throw new Error("invalid required_sources");
  if (config.blocks.length === 0) throw new Error("E2 requires explicit blocks");
  const ids = new Set<string>();
  for (const b of config.blocks) {
    if (ids.has(b.block_id)) throw new Error(`duplicate E2 block_id: ${b.block_id}`);
    ids.add(b.block_id);
    const m = config.manifests[b.project_alias];
    if (!m) throw new Error(`missing manifest for ${b.project_alias}`);
    if (m.snapshot_id !== b.snapshot_ref || m.as_of_utc !== b.as_of_utc) throw new Error(`snapshot mismatch: ${b.block_id}`);
    if (!config.queries[b.query_ref]) throw new Error(`unknown original query_ref: ${b.query_ref}`);
    if (!config.public_task_prompts[b.query_ref]) throw new Error(`missing public task prompt: ${b.query_ref}`);
    if (b.query_type !== "Q3" && b.query_type !== "QN") throw new Error(`E2 only permits Q3/QN: ${b.block_id}`);
    if (!Number.isInteger(b.top_k) || b.top_k < 1 || b.item_cp < 48 || b.total_cp < b.item_cp) throw new Error(`invalid budget: ${b.block_id}`);
  }
  for (const [ref, w] of Object.entries(config.frozen_rewrites ?? {})) {
    if (!config.queries[ref]) throw new Error(`rewrite for unknown query_ref: ${ref}`);
    if (w.writer_mode !== "independent" || !w.writer_id_alias?.trim() || !w.frozen_at_utc?.trim() || !w.query?.trim()) {
      throw new Error(`invalid frozen rewrite provenance: ${ref}`);
    }
    const actual = createHash("sha256").update(w.query).digest("hex");
    if (actual !== w.query_sha256) throw new Error(`frozen rewrite hash mismatch: ${ref}`);
  }
  return config.caller.kind === "model" ? `model:${config.caller.provider.trim()}` : `local_reviewer:${config.caller.reviewerId.trim()}`;
}

function invalidRun(block: E2Block, arm: E2Arm, attempt: string, failure: string, opts: {
  callerKind: E2Caller["kind"]; callerKey: string; coverage: CoverageStatus; packetFactory: () => string;
  configRef: string; status?: "invalid" | "skipped"; armQueryRef?: string; armQueryHash?: string;
}): E2Run {
  const runId = `${block.block_id}-${arm}`;
  const packetRef = arm === "H" && opts.status === "skipped" ? "" : opts.packetFactory();
  return {
    run_id: runId, block_id: block.block_id, attempt_id: attempt, is_primary_attempt: true, arm, stage: "E2",
    status: opts.status ?? "invalid", valid: 0, failure, fact_id: block.fact_id, category: block.category,
    query_type: block.query_type, query_ref: block.query_ref, project_alias: block.project_alias,
    snapshot_ref: block.snapshot_ref, as_of_utc: block.as_of_utc, policy_revision: "", data_view_hash: "",
    scope_hash: "", generation_id: "", caller_kind: opts.callerKind, caller_key: opts.callerKey,
    coverage: opts.coverage, arm_query_ref: opts.armQueryRef ?? block.query_ref, arm_query_sha256: opts.armQueryHash ?? "",
    render_version: RENDER_VERSION, config_ref: opts.configRef, search_calls: arm === "H" && opts.status === "skipped" ? 0 : (arm === "H" ? 2 : 1),
    page1_cp: 0, page2_cp: 0, page1_hit_count: 0, page2_hit_count: 0, duplicate_segment_count: 0,
    same_segment_different_excerpt_count: 0, new_segment_count: 0, block_timing_ms: 0, hits_ref: "", packet_ref: packetRef,
    private_hits: [], model_requests: 0,
  };
}

export function runE2(config: E2Config): E2Result {
  const callerKey = validateConfig(config);
  const packetFactory = config.packet_id_factory ?? (() => `PKT-${randomBytes(12).toString("hex")}`);
  const attempt = config.attempt_id ?? "a1";
  const configRef = config.config_ref ?? `${RENDER_VERSION};k5;i400;p2000;pool50;dedup1`;
  const limit = config.candidate_limit ?? 50;
  if (limit !== 50) throw new Error("E2 freezes authorized top-50 candidate window");
  const blocksByProject = new Map<string, E2Block[]>();
  for (const b of config.blocks) {
    const arr = blocksByProject.get(b.project_alias) ?? []; arr.push(b); blocksByProject.set(b.project_alias, arr);
  }
  const builds: Record<string, BuildIndexResult> = {};
  const paths: Record<string, string> = {};
  const buildFailures: Record<string, string> = {};
  const accessFor = (proj: string, manifest: SourceManifest): AccessContext => ({
    project_alias: proj,
    caller_kind: config.caller.kind,
    ...(config.caller.kind === "model" ? { provider: config.caller.provider.trim() } : { reviewer_id: config.caller.reviewerId.trim() }),
    ...(manifest.workspace ? { workspace: manifest.workspace } : {}),
  });
  for (const proj of [...blocksByProject.keys()].sort()) {
    const manifest = config.manifests[proj]!;
    const access = accessFor(proj, manifest);
    const path = join(config.index_dir, `${proj}-required.sqlite`);
    paths[proj] = path;
    try {
      builds[proj] = buildAuthorizedHistoryIndex(path, manifest, config.required_sources, access, {
        ...(config.auth_clock ? { authClock: config.auth_clock } : {}),
      });
      if (builds[proj]!.coverage !== "complete") buildFailures[proj] = `required_source_coverage:${builds[proj]!.coverage}`;
    } catch (e) {
      buildFailures[proj] = `build_failed:${e instanceof Error ? e.message : String(e)}`;
    }
  }

  const runs: E2Run[] = [];
  const packets: ReviewPacket[] = [];
  const packetKeyMap: Record<string, { run_id: string; block_id: string; arm: E2Arm }> = {};
  let executedBlocks = 0, commonOriginalSearches = 0, rewriteSearches = 0, validBlocks = 0, invalidBlocks = 0, skippedH = 0;
  const failureOpts = (b: E2Block) => ({
    callerKind: config.caller.kind, callerKey, coverage: "unavailable" as CoverageStatus,
    packetFactory, configRef,
  });
  for (const block of config.blocks) {
    const project = block.project_alias;
    const manifest = config.manifests[project]!;
    if (buildFailures[project]) {
      for (const arm of ["U", "P", "H"] as const) runs.push(invalidRun(block, arm, attempt, buildFailures[project]!, failureOpts(block)));
      invalidBlocks++; continue;
    }
    const access = accessFor(project, manifest);
    const caller = normalizeCallerKey(access);
    if (!caller.ok) throw new Error(`caller normalization failed: ${caller.reason}`);
    const clock = config.auth_clock ?? Date.now;
    const authOpts: { authClock: AuthClock; ignoreCallerNowMs: true } = { authClock: clock, ignoreCallerNowMs: true };
    const preClock = resolveAuthNowMs(access, clock, { ignoreCallerNowMs: true });
    if (!preClock.ok) throw new Error(preClock.reason);
    const db = new DatabaseSync(paths[project]!, { readOnly: true });
    try {
      const tBlock = performance.now();
      const readMeta = () => Object.fromEntries(
        (db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]),
      );
      const meta = readMeta();
      const preVerified = verifyIndexMeta(meta, manifest, access, authOpts);
      if (!preVerified.ok || preVerified.needs_rebuild_for_idf) {
        const failure = `pre_query_index_invalid:${preVerified.reason ?? "needs_rebuild_for_idf"}`;
        for (const arm of ["U", "P", "H"] as const) runs.push({ ...invalidRun(block, arm, attempt, failure, failureOpts(block)), coverage: preVerified.coverage });
        invalidBlocks++; continue;
      }
      const original = queryPool(db, manifest, access, authOpts, config.queries[block.query_ref]!, limit);
      commonOriginalSearches++;
      const originalHash = createHash("sha256").update(config.queries[block.query_ref]!).digest("hex");
      const page1 = renderPage(original.rows, config.queries[block.query_ref]!, {
        topK: block.top_k, itemCp: block.item_cp, totalCp: block.total_cp, pageIndex: 1,
      });
      const page2Original = renderPage(original.rows.slice(block.top_k, block.top_k * 2), config.queries[block.query_ref]!, {
        topK: block.top_k, itemCp: block.item_cp, totalCp: block.total_cp, pageIndex: 2,
      });
      const frozen = config.frozen_rewrites?.[block.query_ref];
      let hPage2: ReturnType<typeof renderPage> | null = null;
      let hHash = "";
      let extraTiming = 0;
      if (frozen) {
        const rewrite = queryPool(db, manifest, access, authOpts, frozen.query, limit);
        rewriteSearches++;
        extraTiming = rewrite.ftsMs + rewrite.authMs + rewrite.dedupMs;
        hHash = frozen.query_sha256;
        hPage2 = renderPage(rewrite.rows, frozen.query, {
          topK: block.top_k, itemCp: block.item_cp, totalCp: block.total_cp, pageIndex: 2,
        });
      }
      // Unified pre-emit revalidation: same generation, current clock/revocation/expiry, every visible segment authorized.
      const emitManifest = config.before_emit?.({ block_id: block.block_id }) ?? manifest;
      const emitReAccess = accessFor(project, emitManifest);
      const emitMeta = meta;
      const emitVerified = verifyIndexMeta(emitMeta, emitManifest, emitReAccess, authOpts);
      const allSelectedRows = [
        ...original.rows.slice(0, block.top_k * 2),
      ];
      let emitFailure = "";
      if (!emitVerified.ok) emitFailure = `emit_index_invalid:${emitVerified.reason}`;
      else if (emitVerified.needs_rebuild_for_idf) emitFailure = "emit_needs_rebuild_for_idf";
      else {
        const bad = allSelectedRows.find((r) =>
          !isSegmentAuthorized(r, emitManifest, emitReAccess, Date.parse(emitManifest.as_of_utc), authOpts).ok);
        if (bad) emitFailure = "emit_visible_segment_unauthorized";
        else if (hPage2 && hPage2.hits.length > 0) {
          const originalIds = new Set(page1.hits.map((h) => h.id));
          const hRows = hPage2.hits.map((h) => allSelectedRows.find((r) => r.segment_id === h.id)).filter(Boolean) as Row[];
          // Every H-visible hit must be authorized in the same emit view, even if absent from original page rows.
          const hAllRows = hPage2.hits.map((hit) => {
            if (hRows.some((r) => r.segment_id === hit.id)) return hRows.find((r) => r.segment_id === hit.id)!;
            return null;
          });
          // Use DB read-back for segments not in the original page selection.
          const missing = hPage2.hits.filter((hit) => !hAllRows.some((r) => r && r.segment_id === hit.id));
          for (const hit of missing) {
            const r = db.prepare("SELECT * FROM segments WHERE segment_id = ?").get(hit.id) as Row | undefined;
            if (!r || !isSegmentAuthorized(r, emitManifest, emitReAccess, Date.parse(emitManifest.as_of_utc), authOpts).ok) {
              emitFailure = "emit_rewrite_segment_unauthorized"; break;
            }
          }
          void originalIds;
        }
      }
      if (emitFailure) {
        for (const arm of ["U", "P", "H"] as const) runs.push(invalidRun(block, arm, attempt, emitFailure, failureOpts(block)));
        invalidBlocks++; continue;
      }
      executedBlocks++;
      const base = {
        block_id: block.block_id, attempt_id: attempt, is_primary_attempt: true as const, stage: "E2" as const,
        fact_id: block.fact_id, category: block.category, query_type: block.query_type, query_ref: block.query_ref,
        project_alias: block.project_alias, snapshot_ref: block.snapshot_ref, as_of_utc: block.as_of_utc,
        policy_revision: emitManifest.policy_revision, data_view_hash: emitVerified.data_view_hash,
        scope_hash: emitVerified.scope_hash, generation_id: emitVerified.generation_id,
        caller_kind: config.caller.kind, caller_key: caller.key, coverage: emitVerified.coverage,
        render_version: RENDER_VERSION, config_ref: configRef, block_timing_ms: Math.round((performance.now() - tBlock) * 100) / 100,
      };
      const makeRun = (arm: E2Arm, pages: RenderedPageHit[][], searchCalls: number, armQueryRef: string, armQueryHash: string): E2Run => {
        const all = pages.flat();
        const ids1 = new Set((pages[0] ?? []).map((h) => h.id));
        const second = pages[1] ?? [];
        const duplicateIds = second.filter((h) => ids1.has(h.id)).map((h) => h.id);
        const dupCount = new Set(duplicateIds).size;
        const sameDifferent = second.filter((h) => {
          const first = (pages[0] ?? []).find((x) => x.id === h.id);
          return first && first.excerpt !== h.excerpt;
        }).length;
        const newCount = new Set(second.filter((h) => !ids1.has(h.id)).map((h) => h.id)).size;
        const page1Cp = pages[0]?.reduce((n, h) => n + Array.from(h.formatted).length, 0) ?? 0;
        const page2Cp = second.reduce((n, h) => n + Array.from(h.formatted).length, 0);
        const packetId = packetFactory();
        const packet = buildReviewPacket({
          randomPacketId: packetId,
          publicPrompt: config.public_task_prompts[block.query_ref]!,
          projectAlias: block.project_alias,
          pagesHits: pages,
        });
        packetKeyMap[packetId] = { run_id: `${block.block_id}-${arm}`, block_id: block.block_id, arm };
        const runId = `${block.block_id}-${arm}`;
        const hash = createHash("sha256").update(JSON.stringify(pages.map((pg) => pg.map((h) => h.formatted)))).digest("hex").slice(0, 16);
        runs.push({
          ...base, run_id: runId, arm, status: "done", valid: 1, failure: "", arm_query_ref: armQueryRef,
          arm_query_sha256: armQueryHash, search_calls: searchCalls, page1_cp: page1Cp, page2_cp: page2Cp,
          page1_hit_count: pages[0]?.length ?? 0, page2_hit_count: second.length,
          duplicate_segment_count: dupCount, same_segment_different_excerpt_count: sameDifferent,
          new_segment_count: newCount, hits_ref: hash, packet_ref: packetId, private_hits: all, model_requests: 0,
        });
        packets.push(packet);
        return runs[runs.length - 1]!;
      };
      makeRun("U", [page1.hits], 1, block.query_ref, originalHash);
      makeRun("P", [page1.hits, page2Original.hits], 1, block.query_ref, originalHash);
      if (frozen && hPage2) {
        makeRun("H", [page1.hits, hPage2.hits], 2, `${block.query_ref}#H`, hHash);
        rewriteSearches += 0; // search counted above once per frozen rewrite
      } else {
        skippedH++;
        const skipped = invalidRun(block, "H", attempt, "independent_rewrite_not_frozen", {
          ...failureOpts(block), coverage: emitVerified.coverage, status: "skipped",
        });
        skipped.policy_revision = emitManifest.policy_revision;
        skipped.data_view_hash = emitVerified.data_view_hash;
        skipped.scope_hash = emitVerified.scope_hash;
        skipped.generation_id = emitVerified.generation_id;
        skipped.arm_query_ref = `${block.query_ref}#H`;
        runs.push(skipped);
      }
      // A block is valid only when all planned arms are done; H absence is explicit skipped (U/P-only batch).
      const u = runs.find((r) => r.block_id === block.block_id && r.arm === "U");
      const p = runs.find((r) => r.block_id === block.block_id && r.arm === "P");
      if (u?.valid === 1 && p?.valid === 1) validBlocks++;
      void original.ftsMs; void extraTiming;
    } finally {
      db.close();
    }
  }
  invalidBlocks = config.blocks.length - executedBlocks;
  return {
    runs, packets, packet_key_map: packetKeyMap, builds,
    summary: {
      blocks: config.blocks.length, executed_blocks: executedBlocks,
      common_original_searches: commonOriginalSearches, rewrite_searches: rewriteSearches,
      valid_blocks: config.blocks.filter((b) => runs.some((r) => r.block_id === b.block_id && r.arm === "U" && r.valid === 1)).length,
      invalid_blocks: invalidBlocks, skipped_H_blocks: skippedH, packets: packets.length, model_requests: 0,
    },
  };
}
