import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { buildSafeFtsQuery } from "../../src/memory/tokenize.ts";
import {
  buildAuthorizedHistoryIndex, isSegmentAuthorized, verifyIndexMeta,
  type BuildIndexResult, type SegmentAuthRow,
} from "./history/index.ts";
import {
  normalizeCallerKey,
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
  end_cp: number; content_hash: string;
}
type AuthOptions = { authClock: AuthClock; ignoreCallerNowMs: true };

function dedup(rows: Row[]): Row[] {
  const kept: Row[] = [];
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
    kept.push(row);
    ranges.push([row.start_cp, row.end_cp]); rangesByEvent.set(key, ranges);
    if (!existing) hashCarrier.set(row.content_hash, { source: row.source });
  }
  return kept;
}

function queryPool(
  db: DatabaseSync, manifest: SourceManifest, access: AccessContext, authOpts: AuthOptions,
  queryText: string, limit: number,
): Row[] {
  const fts = buildSafeFtsQuery(queryText);
  if (!fts) return [];
  const asOfMs = Date.parse(manifest.as_of_utc);
  const matched = db.prepare(
    `SELECT s.*
     FROM segments_fts f JOIN segments s ON s.segment_id = f.segment_id
     WHERE s.project_alias = ? AND s.state = 'available' AND s.occurred_at_ms <= ?
       AND f.segments_fts MATCH ?
     ORDER BY bm25(segments_fts) ASC, s.segment_id ASC`,
  ).all(access.project_alias, asOfMs, fts) as unknown as Row[];
  const raw: Row[] = [];
  for (const row of matched) {
    if (isSegmentAuthorized(row, manifest, access, asOfMs, authOpts).ok) {
      raw.push(row);
      if (raw.length >= limit) break;
    }
  }
  return dedup(raw);
}

// An index can be atomically replaced by another build of the *same* manifest.
// Bind both reads to the build for this batch, not just to the manifest hashes.
function checkView(
  db: DatabaseSync, build: BuildIndexResult, required: SourceGroup[],
  manifest: SourceManifest, access: AccessContext, auth: AuthOptions,
) {
  const rows = db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
  const meta = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  const view = verifyIndexMeta(meta, manifest, access, auth);
  const caller = normalizeCallerKey(access);
  let failure = "";
  if (!view.ok) failure = `index_invalid:${view.reason}`;
  else if (view.needs_rebuild_for_idf) failure = "needs_rebuild_for_idf";
  else if (!view.generation_id || view.generation_id !== build.generation_id) failure = "generation_changed";
  else if (view.data_view_hash !== build.data_view_hash || view.scope_hash !== build.scope_hash ||
    meta.snapshot_id !== manifest.snapshot_id || meta.as_of_utc !== manifest.as_of_utc ||
    meta.policy_revision !== build.policy_revision || meta.policy_revision !== manifest.policy_revision) failure = "view_changed";
  else if (!caller.ok || meta.effective_caller_key !== caller.key || caller.key !== build.effective_caller_key) failure = "caller_changed";
  else if (view.coverage !== "complete" || meta.allowed_sources !== JSON.stringify(required) ||
    !isDeepStrictEqual(build.allowed_sources, required)) failure = "source_coverage_changed";
  return { view, failure };
}

function validateConfig(config: E2Config): string {
  if (!config.caller || !["model", "local_reviewer"].includes(config.caller.kind)) {
    throw new Error("caller identity is required; no default provider");
  }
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
    if (b.top_k !== 5 || b.item_cp !== 400 || b.total_cp !== 2000) throw new Error(`invalid E2 budget: ${b.block_id}`);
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
  callerKind: E2Caller["kind"]; callerKey: string; coverage: CoverageStatus; searchCalls?: number;
  configRef: string; status?: "invalid" | "skipped"; armQueryRef?: string; armQueryHash?: string;
}): E2Run {
  const runId = `${block.block_id}-${arm}`;

  return {
    run_id: runId, block_id: block.block_id, attempt_id: attempt, is_primary_attempt: true, arm, stage: "E2",
    status: opts.status ?? "invalid", valid: 0, failure, fact_id: block.fact_id, category: block.category,
    query_type: block.query_type, query_ref: block.query_ref, project_alias: block.project_alias,
    snapshot_ref: block.snapshot_ref, as_of_utc: block.as_of_utc, policy_revision: "", data_view_hash: "",
    scope_hash: "", generation_id: "", caller_kind: opts.callerKind, caller_key: opts.callerKey,
    coverage: opts.coverage, arm_query_ref: opts.armQueryRef ?? block.query_ref, arm_query_sha256: opts.armQueryHash ?? "",
    render_version: RENDER_VERSION, config_ref: opts.configRef, search_calls: opts.searchCalls ?? 0,
    page1_cp: 0, page2_cp: 0, page1_hit_count: 0, page2_hit_count: 0, duplicate_segment_count: 0,
    same_segment_different_excerpt_count: 0, new_segment_count: 0, block_timing_ms: 0, hits_ref: "", packet_ref: "",
    private_hits: [], model_requests: 0,
  };
}

/** A read-only replay must never fall back to rebuilding a missing index. */
export function runE2(config: E2Config, replay?: { readOnlyBuilds: Record<string, BuildIndexResult> }): E2Result {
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
      if (replay) {
        const build = replay.readOnlyBuilds[proj];
        if (!build) throw new Error("missing frozen build");
        builds[proj] = build;
      } else {
        builds[proj] = buildAuthorizedHistoryIndex(path, manifest, config.required_sources, access, {
          ...(config.auth_clock ? { authClock: config.auth_clock } : {}),
        });
      }
      if (builds[proj]!.coverage !== "complete") buildFailures[proj] = `required_source_coverage:${builds[proj]!.coverage}`;
    } catch (e) {
      buildFailures[proj] = `build_failed:${e instanceof Error ? e.message : String(e)}`;
    }
  }

  const runs: E2Run[] = [];
  const packets: ReviewPacket[] = [];
  const packetKeyMap: Record<string, { run_id: string; block_id: string; arm: E2Arm }> = {};
  let executedBlocks = 0, commonOriginalSearches = 0, rewriteSearches = 0, skippedH = 0;
  const failureOpts = { callerKind: config.caller.kind, callerKey, configRef };
  for (const block of config.blocks) {
    const project = block.project_alias;
    const manifest = config.manifests[project]!;
    const build = builds[project];
    let searched = false, rewritten = false;
    const invalidate = (reason: string, coverage: CoverageStatus = "unavailable") => {
      for (const arm of ["U", "P", "H"] as const) {
        const searchCalls = arm === "H" ? (rewritten ? 2 : 0) : Number(searched);
        runs.push(invalidRun(block, arm, attempt, reason, { ...failureOpts, coverage, searchCalls }));
      }
    };
    if (buildFailures[project]) {
      invalidate(buildFailures[project]!, build?.coverage);
      continue;
    }
    const access = accessFor(project, manifest);
    const caller = normalizeCallerKey(access);
    if (!caller.ok) throw new Error(`caller normalization failed: ${caller.reason}`);
    const authOpts: AuthOptions = { authClock: config.auth_clock ?? Date.now, ignoreCallerNowMs: true };
    const path = paths[project]!;
    let db: DatabaseSync | undefined;
    let phase = "pre_query";
    try {
      db = new DatabaseSync(path, { readOnly: true });
      const tBlock = performance.now();
      const pre = checkView(db, build, config.required_sources, manifest, access, authOpts);
      if (pre.failure) {
        invalidate(`pre_query_${pre.failure}`, pre.view.coverage);
        continue;
      }
      const original = queryPool(db, manifest, access, authOpts, config.queries[block.query_ref]!, limit);
      commonOriginalSearches++;
      searched = true;
      const originalHash = createHash("sha256").update(config.queries[block.query_ref]!).digest("hex");
      const page1 = renderPage(original, config.queries[block.query_ref]!, {
        topK: block.top_k, itemCp: block.item_cp, totalCp: block.total_cp, pageIndex: 1,
      });
      const page2Original = renderPage(original.slice(block.top_k, block.top_k * 2), config.queries[block.query_ref]!, {
        topK: block.top_k, itemCp: block.item_cp, totalCp: block.total_cp, pageIndex: 2,
      });
      const frozen = config.frozen_rewrites?.[block.query_ref];
      let hPage2: ReturnType<typeof renderPage> | null = null;
      let hHash = "";
      const selected = original.slice(0, block.top_k * 2);
      if (frozen) {
        const rewrite = queryPool(db, manifest, access, authOpts, frozen.query, limit);
        rewriteSearches++;
        rewritten = true;
        selected.push(...rewrite.slice(0, block.top_k));
        hHash = frozen.query_sha256;
        hPage2 = renderPage(rewrite, frozen.query, {
          topK: block.top_k, itemCp: block.item_cp, totalCp: block.total_cp, pageIndex: 2,
        });
      }
      // Re-open by path: re-reading even fresh metadata through the old handle
      // would still see the previous inode after an atomic rename.
      db.close();
      db = undefined;
      phase = "emit";
      const emitManifest = config.before_emit?.({ block_id: block.block_id }) ?? manifest;
      const emitReAccess = accessFor(project, emitManifest);
      db = new DatabaseSync(path, { readOnly: true });
      const { view: emitVerified, failure } = checkView(db, build, config.required_sources, emitManifest, emitReAccess, authOpts);
      if (failure) {
        invalidate(`emit_${failure}`);
        continue;
      }
      const readBack = db.prepare("SELECT * FROM segments WHERE segment_id = ?");
      const asOfMs = Date.parse(emitManifest.as_of_utc);
      const unchanged = selected.every((row) => {
        const live = readBack.get(row.segment_id) as Row | undefined;
        return live && isDeepStrictEqual(live, row) &&
          isSegmentAuthorized(live, emitManifest, emitReAccess, asOfMs, authOpts).ok;
      });
      if (!unchanged) {
        invalidate("emit_visible_segment_changed_or_unauthorized");
        continue;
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
      const makeRun = (arm: E2Arm, pages: RenderedPageHit[][], searchCalls: number, armQueryRef: string, armQueryHash: string) => {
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
        if (Object.hasOwn(packetKeyMap, packetId)) throw new Error("duplicate packet id");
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
      };
      makeRun("U", [page1.hits], 1, block.query_ref, originalHash);
      makeRun("P", [page1.hits, page2Original.hits], 1, block.query_ref, originalHash);
      if (frozen && hPage2) {
        makeRun("H", [page1.hits, hPage2.hits], 2, `${block.query_ref}#H`, hHash);
      } else {
        skippedH++;
        const skipped = invalidRun(block, "H", attempt, "independent_rewrite_not_frozen", {
          ...failureOpts, coverage: emitVerified.coverage, status: "skipped",
        });
        skipped.policy_revision = emitManifest.policy_revision;
        skipped.data_view_hash = emitVerified.data_view_hash;
        skipped.scope_hash = emitVerified.scope_hash;
        skipped.generation_id = emitVerified.generation_id;
        skipped.arm_query_ref = `${block.query_ref}#H`;
        runs.push(skipped);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ERR_SQLITE_ERROR") throw error;
      invalidate(`${phase}_index_unavailable`);
    } finally {
      db?.close();
    }
  }
  return {
    runs, packets, packet_key_map: packetKeyMap, builds,
    summary: {
      blocks: config.blocks.length, executed_blocks: executedBlocks,
      common_original_searches: commonOriginalSearches, rewrite_searches: rewriteSearches,
      valid_blocks: executedBlocks, invalid_blocks: config.blocks.length - executedBlocks,
      skipped_H_blocks: skippedH, packets: packets.length, model_requests: 0,
    },
  };
}
