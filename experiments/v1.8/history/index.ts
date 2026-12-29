import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { indexableFtsText } from "../../../src/memory/tokenize.ts";
import {
  PIPELINE_VERSIONS,
  combineCoverage,
  computeDataViewHash,
  computeScopeHash,
  getRevocationSnapshot,
  normalizeCallerKey,
  resolveAuthNowMs,
  validateManifest,
  type AccessContext,
  type AuditCounter,
  type AuthClock,
  type CoverageStatus,
  type SourceGroup,
  type SourceManifest,
} from "./manifest.ts";
import { segmentEvents, toCodePoints } from "./segments.ts";
import { loadGitEngineering, loadObservations, loadSessionHistory } from "./sources.ts";

export interface BuildIndexResult {
  index_path: string;
  generation_id: string;
  data_view_hash: string;
  scope_hash: string;
  manifest_hash: string;
  policy_revision: string;
  effective_caller_key: string | null;
  coverage: CoverageStatus;
  allowed_sources: SourceGroup[];
  event_count: number;
  segment_count: number;
  pre_insert_excluded_count: number;
  source_text_bytes: number;
  index_bytes: number;
  build_wall_ms: number;
  peak_rss_mb: number;
  audits: Partial<Record<SourceGroup, AuditCounter>>;
  warnings: string[];
}

export interface ReadBackResponse {
  status: "ok" | "unavailable";
  coverage: CoverageStatus;
  id: string;
  data_only: true;
  source?: string;
  actor?: string;
  at?: string;
  content?: string;
  range_cp?: [number, number];
  truncated?: boolean;
  neighbors_included?: number;
  /** Local-reviewer-only audit detail; never emitted to model callers. */
  audit_reason?: string;
}

export interface SegmentAuthRow {
  project_alias: string;
  source?: string;
  session_alias: string | null;
  event_id: string;
  occurred_at_ms: number;
  allowed_providers_json: string | null;
  retention_until_ms: number | null;
  policy_revision: string;
  state: string;
}

export interface IndexVerifyResult {
  ok: boolean;
  reason?: string;
  coverage: CoverageStatus;
  generation_id: string;
  data_view_hash: string;
  scope_hash: string;
  needs_rebuild_for_idf: boolean;
}

const cacheInvalidators = new Set<(indexPath?: string) => void>();

export function registerSearchCacheInvalidator(fn: (indexPath?: string) => void): void {
  cacheInvalidators.add(fn);
}

function notifyCacheInvalidators(indexPath?: string): void {
  for (const fn of cacheInvalidators) fn(indexPath);
}

export function destroyHistoryIndex(indexPath: string): void {
  notifyCacheInvalidators(indexPath);
  const candidates = [
    indexPath,
    `${indexPath}-wal`,
    `${indexPath}-shm`,
    `${indexPath}.building.sqlite`,
    `${indexPath}.building.sqlite-wal`,
    `${indexPath}.building.sqlite-shm`,
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      rmSync(p, { force: true });
    }
  }
}

export function isSegmentAuthorized(
  row: SegmentAuthRow,
  manifest: SourceManifest,
  access: AccessContext,
  asOfMs: number,
  options?: { authClock?: AuthClock; ignoreCallerNowMs?: boolean },
): { ok: boolean; reason?: string } {
  const caller = normalizeCallerKey(access);
  if (!caller.ok) {
    return { ok: false, reason: caller.reason };
  }
  const clk = resolveAuthNowMs(access, options?.authClock, { ignoreCallerNowMs: options?.ignoreCallerNowMs });
  if (!clk.ok) {
    return { ok: false, reason: clk.reason };
  }
  const authNowMs = clk.now_ms;
  if (access.workspace !== undefined && manifest.workspace !== undefined && access.workspace !== manifest.workspace) {
    return { ok: false, reason: "workspace_mismatch" };
  }
  if (row.state !== "available") return { ok: false, reason: "state_not_available" };
  if (row.project_alias !== access.project_alias || row.project_alias !== manifest.project_alias) {
    return { ok: false, reason: "project_scope_mismatch" };
  }
  if (!Number.isFinite(row.occurred_at_ms)) {
    return { ok: false, reason: "invalid_timestamp" };
  }
  if (Number.isFinite(asOfMs) && row.occurred_at_ms > asOfMs) {
    return { ok: false, reason: "after_as_of" };
  }
  if (row.retention_until_ms !== null && row.retention_until_ms <= authNowMs) {
    return { ok: false, reason: "expired" };
  }

  const rev = getRevocationSnapshot(manifest);
  const revokedSessions = new Set(rev.revoked_sessions);
  const revokedEvents = new Set(rev.revoked_event_ids);

  const isSession = row.source === "session" || (row.source === undefined && Boolean(row.session_alias));
  if (isSession) {
    if (!row.session_alias) return { ok: false, reason: "session_alias_missing" };
    const spec = manifest.allowed_sessions.find((s) => s.session_alias === row.session_alias);
    if (!spec) {
      return { ok: false, reason: "session_not_in_manifest" };
    }
    if (spec.revoked || revokedSessions.has(row.session_alias)) {
      return { ok: false, reason: "session_revoked" };
    }
    const rawEid = row.event_id.includes(":") ? row.event_id.slice(row.event_id.lastIndexOf(":") + 1) : row.event_id;
    if (spec.excluded_leaves?.includes(rawEid)) {
      return { ok: false, reason: "leaf_excluded" };
    }
    // Check live retention from manifest spec in addition to indexed column.
    if (spec.retention_until_ms !== undefined && spec.retention_until_ms <= authNowMs) {
      return { ok: false, reason: "expired" };
    }
  } else if (row.session_alias && revokedSessions.has(row.session_alias)) {
    return { ok: false, reason: "session_revoked" };
  }

  const rawEventId = row.event_id.includes(":") ? row.event_id.slice(row.event_id.lastIndexOf(":") + 1) : row.event_id;
  if (revokedEvents.has(row.event_id) || revokedEvents.has(rawEventId)) {
    return { ok: false, reason: "event_revoked" };
  }

  // Fail-closed provider ACL enforcement (v1.7 §2.2 rule 2, H15).
  let allowed: string[] | null = null;
  if (row.allowed_providers_json !== null) {
    try {
      const parsed = JSON.parse(row.allowed_providers_json) as unknown;
      if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
        return { ok: false, reason: "invalid_provider_acl" };
      }
      allowed = parsed;
    } catch {
      return { ok: false, reason: "invalid_provider_acl" };
    }
  } else if (manifest.default_allowed_providers !== undefined) {
    allowed = manifest.default_allowed_providers;
  }

  if (allowed !== null) {
    if (caller.caller_kind !== "local_reviewer") {
      if (!access.provider?.trim()) {
        return { ok: false, reason: "caller_identity_missing" };
      }
      if (!allowed.includes(access.provider)) {
        return { ok: false, reason: "provider_not_allowed" };
      }
    }
  }

  return { ok: true };
}

/**
 * Unified index-level verifier shared by search, read-back, neighbors, and cache hits (v1.7 §2.2 rule 3 & 4).
 */
export function verifyIndexMeta(
  meta: Record<string, string>,
  manifest: SourceManifest,
  access: AccessContext,
  options?: { authClock?: AuthClock; ignoreCallerNowMs?: boolean },
): IndexVerifyResult {
  const empty: IndexVerifyResult = {
    ok: false,
    coverage: "unavailable",
    generation_id: meta.generation_id ?? "",
    data_view_hash: meta.data_view_hash ?? "",
    scope_hash: meta.scope_hash ?? "",
    needs_rebuild_for_idf: false,
  };
  if (meta.status !== "complete") {
    return { ...empty, reason: "index_incomplete" };
  }
  const coverage = (meta.coverage as CoverageStatus) ?? "unavailable";
  const caller = normalizeCallerKey(access);
  if (!caller.ok) {
    return { ...empty, reason: caller.reason };
  }
  const clk = resolveAuthNowMs(access, options?.authClock, { ignoreCallerNowMs: options?.ignoreCallerNowMs });
  if (!clk.ok) {
    return { ...empty, reason: clk.reason };
  }
  if (meta.project_alias !== access.project_alias || meta.project_alias !== manifest.project_alias) {
    return { ...empty, reason: "project_scope_mismatch" };
  }
  if (access.workspace !== undefined && manifest.workspace !== undefined && access.workspace !== manifest.workspace) {
    return { ...empty, reason: "workspace_mismatch" };
  }
  const expectedDataViewHash = computeDataViewHash(manifest);
  if (meta.data_view_hash !== expectedDataViewHash) {
    return { ...empty, reason: "stale_view:data_view_hash" };
  }
  const expectedScopeHash = computeScopeHash(manifest);
  if (meta.scope_hash !== expectedScopeHash) {
    return { ...empty, reason: "stale_view:scope_hash" };
  }
  // Monotonic revocation check: pure additions allow instant-deny (H05), removals require rebuild.
  // Also flag `needs_rebuild_for_idf` (v1.7 review A2) whenever revocations were added post-build.
  const currentRev = getRevocationSnapshot(manifest);
  const currentRevEvents = new Set(currentRev.revoked_event_ids);
  const currentRevSessions = new Set(currentRev.revoked_sessions);
  let revocationsAddedSinceBuild = false;
  try {
    const builtRevEvents = JSON.parse(meta.build_revoked_events_json ?? "[]") as string[];
    const builtRevSessions = JSON.parse(meta.build_revoked_sessions_json ?? "[]") as string[];
    if (builtRevEvents.some((id) => !currentRevEvents.has(id))) {
      return { ...empty, reason: "stale_view:event_unrevoked" };
    }
    if (builtRevSessions.some((id) => !currentRevSessions.has(id))) {
      return { ...empty, reason: "stale_view:session_unrevoked" };
    }
    revocationsAddedSinceBuild =
      currentRevEvents.size > new Set(builtRevEvents).size ||
      currentRevSessions.size > new Set(builtRevSessions).size;
  } catch {
    return { ...empty, reason: "stale_view:invalid_revocation_meta" };
  }
  const rawNextExpiry = meta.next_retention_ms;
  let expiredSinceBuild = false;
  if (rawNextExpiry === undefined || rawNextExpiry === "") {
    // v1.8 indexes must carry an explicit expiry ledger (even when there is no finite expiry).
    return { ...empty, reason: "stale_view:missing_retention_meta" };
  }
  if (rawNextExpiry !== "none") {
    const nextExpiry = Number(rawNextExpiry);
    if (!Number.isFinite(nextExpiry) || nextExpiry < 0) {
      return { ...empty, reason: "stale_view:invalid_retention_meta" };
    }
    expiredSinceBuild = nextExpiry <= clk.now_ms;
  }
  if (meta.effective_caller_key && meta.effective_caller_key !== caller.key) {
    return { ...empty, reason: "caller_view_mismatch" };
  }
  return {
    ok: true,
    coverage,
    generation_id: meta.generation_id ?? "",
    data_view_hash: meta.data_view_hash,
    scope_hash: meta.scope_hash,
    needs_rebuild_for_idf: revocationsAddedSinceBuild || expiredSinceBuild,
  };
}

/**
 * Rebuildable offline SQLite/FTS5 index builder (v1.7 P0-A).
 * When `options.access` is supplied, authorizes every segment BEFORE FTS5 insert (zero crowding & clean IDF).
 * Publishes atomically via temp file + rename and invalidates query cache.
 */
export function buildHistoryIndex(
  indexPath: string,
  manifest: SourceManifest,
  allowedSources: SourceGroup[],
  options?: {
    simulateCrashAfterInsert?: boolean;
    access?: AccessContext;
    authClock?: AuthClock;
    ignoreCallerNowMs?: boolean;
  },
): BuildIndexResult {
  const t0 = performance.now();
  const validation = validateManifest(manifest);
  if (!validation.valid) {
    throw new Error(`Invalid manifest: ${validation.errors.join("; ")}`);
  }

  const clk = options?.access
    ? resolveAuthNowMs(options.access, options.authClock, { ignoreCallerNowMs: options.ignoreCallerNowMs })
    : resolveAuthNowMs({ project_alias: manifest.project_alias }, options?.authClock);
  if (!clk.ok) {
    throw new Error(`Invalid auth clock: ${clk.reason}`);
  }
  const buildAuthNowMs = clk.now_ms;
  const pinnedClock: AuthClock = () => buildAuthNowMs;

  let effectiveCallerKey: string | null = null;
  if (options?.access) {
    const caller = normalizeCallerKey(options.access);
    if (!caller.ok) {
      throw new Error(`Invalid access context: ${caller.reason}`);
    }
    effectiveCallerKey = caller.key;
  }

  mkdirSync(dirname(indexPath), { recursive: true });
  const buildingPath = `${indexPath}.building.sqlite`;
  for (const p of [buildingPath, `${buildingPath}-wal`, `${buildingPath}-shm`]) {
    if (existsSync(p)) rmSync(p, { force: true });
  }

  const audits: Partial<Record<SourceGroup, AuditCounter>> = {};
  const coverages: CoverageStatus[] = [];
  const allEvents = [];
  let gitAncestorsHash: string | undefined;

  for (const group of allowedSources) {
    const res =
      group === "O"
        ? loadObservations(manifest, { authNowMs: buildAuthNowMs })
        : group === "G"
          ? loadGitEngineering(manifest)
          : loadSessionHistory(manifest, { authNowMs: buildAuthNowMs });
    audits[group] = res.audit;
    coverages.push(res.coverage);
    allEvents.push(...res.events);
    if (res.git_ancestors_hash) gitAncestorsHash = res.git_ancestors_hash;
  }

  const allSegments = segmentEvents(allEvents);
  let preInsertExcludedCount = 0;
  const segments = options?.access
    ? allSegments.filter((seg) => {
        const auth = isSegmentAuthorized(
          {
            project_alias: seg.project_alias,
            source: seg.source,
            session_alias: seg.session_alias,
            event_id: seg.event_id,
            occurred_at_ms: seg.occurred_at_ms,
            allowed_providers_json: seg.allowed_providers !== null ? JSON.stringify(seg.allowed_providers) : null,
            retention_until_ms: seg.retention_until_ms,
            policy_revision: seg.policy_revision,
            state: seg.state,
          },
          manifest,
          options.access!,
          validation.as_of_ms,
          { authClock: pinnedClock, ignoreCallerNowMs: true },
        );
        if (!auth.ok) {
          preInsertExcludedCount++;
          return false;
        }
        return true;
      })
    : allSegments;

  const coverage = combineCoverage(coverages);
  let sourceTextBytes = 0;
  for (const seg of segments) {
    sourceTextBytes += Buffer.byteLength(seg.text, "utf8");
  }

  const generationId = randomUUID();
  const versions = manifest.pipeline_versions ?? PIPELINE_VERSIONS;
  const db = new DatabaseSync(buildingPath);
  try {
    db.exec(`
      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE segments (
        segment_id TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL,
        project_alias TEXT NOT NULL,
        branch_id TEXT NOT NULL,
        session_alias TEXT,
        event_id TEXT NOT NULL,
        parent_event_id TEXT,
        sequence INTEGER NOT NULL,
        occurred_at TEXT NOT NULL,
        occurred_at_ms INTEGER NOT NULL,
        source TEXT NOT NULL,
        source_group TEXT NOT NULL,
        actor TEXT NOT NULL,
        field TEXT NOT NULL,
        source_revision TEXT NOT NULL,
        policy_revision TEXT NOT NULL,
        start_cp INTEGER NOT NULL,
        end_cp INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        allowed_providers_json TEXT,
        retention_until_ms INTEGER,
        state TEXT NOT NULL,
        locator TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX idx_segments_event ON segments (source, event_id, sequence);
      CREATE INDEX idx_segments_session_seq ON segments (session_alias, sequence);
      CREATE VIRTUAL TABLE segments_fts USING fts5(
        segment_id UNINDEXED,
        searchable_text,
        source,
        actor,
        project_alias
      );
    `);

    const insMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    insMeta.run("status", "building");
    insMeta.run("generation_id", generationId);
    insMeta.run("snapshot_id", manifest.snapshot_id);
    insMeta.run("project_alias", manifest.project_alias);
    insMeta.run("as_of_utc", manifest.as_of_utc);
    insMeta.run("policy_revision", manifest.policy_revision);
    insMeta.run("built_auth_now_ms", String(buildAuthNowMs));
    insMeta.run("data_view_hash", validation.data_view_hash);
    insMeta.run("scope_hash", validation.scope_hash);
    insMeta.run("manifest_hash", validation.manifest_hash);
    insMeta.run("build_revoked_events_json", JSON.stringify(validation.revocations.revoked_event_ids));
    insMeta.run("build_revoked_sessions_json", JSON.stringify(validation.revocations.revoked_sessions));
    // Include both indexed rows and future session deadlines. Expiry is time-dependent (not a hash input).
    const futureRetention = segments
      .map((s) => s.retention_until_ms)
      .concat(
        manifest.allowed_sessions
          .filter((s) => !s.revoked && s.retention_until_ms !== undefined && s.retention_until_ms > buildAuthNowMs)
          .map((s) => s.retention_until_ms!),
      )
      .filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > buildAuthNowMs);
    insMeta.run("next_retention_ms", futureRetention.length > 0 ? String(Math.min(...futureRetention)) : "none");
    insMeta.run("pipeline_versions_json", JSON.stringify(versions));
    insMeta.run("effective_caller_key", effectiveCallerKey ?? "");
    insMeta.run("git_ancestors_hash", gitAncestorsHash ?? manifest.git_ancestors_hash ?? "");
    insMeta.run("allowed_sources", JSON.stringify(allowedSources));
    insMeta.run("coverage", coverage);

    const insSeg = db.prepare(`
      INSERT OR REPLACE INTO segments (
        segment_id, snapshot_id, project_alias, branch_id, session_alias, event_id, parent_event_id,
        sequence, occurred_at, occurred_at_ms, source, source_group, actor, field, source_revision,
        policy_revision, start_cp, end_cp, content_hash, allowed_providers_json, retention_until_ms,
        state, locator, text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insFts = db.prepare(
      "INSERT INTO segments_fts (segment_id, searchable_text, source, actor, project_alias) VALUES (?, ?, ?, ?, ?)",
    );

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const seg of segments) {
        insSeg.run(
          seg.segment_id,
          seg.snapshot_id,
          seg.project_alias,
          seg.branch_id,
          seg.session_alias,
          seg.event_id,
          seg.parent_event_id,
          seg.sequence,
          seg.occurred_at,
          seg.occurred_at_ms,
          seg.source,
          seg.source_group,
          seg.actor,
          seg.field,
          seg.source_revision,
          seg.policy_revision,
          seg.start_cp,
          seg.end_cp,
          seg.content_hash,
          seg.allowed_providers !== null ? JSON.stringify(seg.allowed_providers) : null,
          seg.retention_until_ms,
          seg.state,
          seg.locator,
          seg.text,
        );
        insFts.run(
          seg.segment_id,
          indexableFtsText(seg.text),
          seg.source,
          seg.actor,
          seg.project_alias,
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }

    if (options?.simulateCrashAfterInsert) {
      throw new Error("SIMULATED_BUILD_CRASH");
    }

    const buildWallMs = Math.round((performance.now() - t0) * 100) / 100;
    insMeta.run("event_count", String(new Set(segments.map((s) => `${s.source}|${s.event_id}`)).size));
    insMeta.run("segment_count", String(segments.length));
    insMeta.run("pre_insert_excluded_count", String(preInsertExcludedCount));
    insMeta.run("source_text_bytes", String(sourceTextBytes));
    insMeta.run("build_wall_ms", String(buildWallMs));
    insMeta.run("status", "complete");
  } finally {
    db.close();
  }

  renameSync(buildingPath, indexPath);
  for (const p of [`${buildingPath}-wal`, `${buildingPath}-shm`, `${indexPath}-wal`, `${indexPath}-shm`]) {
    if (existsSync(p)) rmSync(p, { force: true });
  }
  notifyCacheInvalidators(indexPath);

  const indexBytes = statSync(indexPath).size;
  const buildWallMs = Math.round((performance.now() - t0) * 100) / 100;
  const peakRssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100;

  return {
    index_path: indexPath,
    generation_id: generationId,
    data_view_hash: validation.data_view_hash,
    scope_hash: validation.scope_hash,
    manifest_hash: validation.manifest_hash,
    policy_revision: manifest.policy_revision,
    effective_caller_key: effectiveCallerKey,
    coverage,
    allowed_sources: allowedSources,
    event_count: new Set(segments.map((s) => `${s.source}|${s.event_id}`)).size,
    segment_count: segments.length,
    pre_insert_excluded_count: preInsertExcludedCount,
    source_text_bytes: sourceTextBytes,
    index_bytes: indexBytes,
    build_wall_ms: buildWallMs,
    peak_rss_mb: peakRssMb,
    audits,
    warnings: validation.warnings,
  };
}

export function buildAuthorizedHistoryIndex(
  indexPath: string,
  manifest: SourceManifest,
  allowedSources: SourceGroup[],
  access: AccessContext,
  options?: { simulateCrashAfterInsert?: boolean; authClock?: AuthClock; ignoreCallerNowMs?: boolean },
): BuildIndexResult {
  return buildHistoryIndex(indexPath, manifest, allowedSources, { ...options, access });
}

function unavailableReadBack(
  segmentId: string,
  coverage: CoverageStatus,
  access: AccessContext,
  auditReason: string,
): ReadBackResponse {
  const isReviewer = access.caller_kind === "local_reviewer" && Boolean(access.reviewer_id?.trim());
  return {
    status: "unavailable",
    coverage,
    id: segmentId,
    data_only: true,
    ...(isReviewer ? { audit_reason: auditReason } : {}),
  };
}

/**
 * Local evidence read-back verifier (v1.7 P0-A).
 * Checks data_view_hash, scope_hash, monotonic revocations, caller identity, retention, and neighbors.
 * Model callers always receive a uniform unavailable response without existence leakage.
 */
export function readSourceSegment(
  indexPath: string,
  manifest: SourceManifest,
  segmentId: string,
  access: AccessContext,
  options?: {
    includeNeighbors?: boolean;
    maxTotalCp?: number;
    authClock?: AuthClock;
    ignoreCallerNowMs?: boolean;
    onBeforeEmit?: () => SourceManifest | void;
  },
): ReadBackResponse {
  const maxTotalCp = options?.maxTotalCp ?? 2000;
  if (!existsSync(indexPath)) {
    return unavailableReadBack(segmentId, "unavailable", access, "index_missing");
  }
  const clk = resolveAuthNowMs(access, options?.authClock, { ignoreCallerNowMs: options?.ignoreCallerNowMs });
  if (!clk.ok) {
    return unavailableReadBack(segmentId, "unavailable", access, clk.reason);
  }
  const pinnedClock: AuthClock = () => clk.now_ms;
  const authOpts = { authClock: pinnedClock, ignoreCallerNowMs: true };
  const asOfMs = Date.parse(manifest.as_of_utc);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(indexPath, { readOnly: true });
    const metaRows = db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
    const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
    const verified = verifyIndexMeta(meta, manifest, access, authOpts);
    if (!verified.ok) {
      return unavailableReadBack(segmentId, "unavailable", access, verified.reason ?? "index_invalid");
    }

    const row = db.prepare("SELECT * FROM segments WHERE segment_id = ?").get(segmentId) as {
      segment_id: string;
      project_alias: string;
      session_alias: string | null;
      event_id: string;
      sequence: number;
      occurred_at: string;
      occurred_at_ms: number;
      source: string;
      actor: string;
      policy_revision: string;
      start_cp: number;
      end_cp: number;
      allowed_providers_json: string | null;
      retention_until_ms: number | null;
      state: string;
      text: string;
    } | undefined;

    if (!row) {
      return unavailableReadBack(segmentId, verified.coverage, access, "not_found");
    }

    const auth = isSegmentAuthorized(row, manifest, access, asOfMs, authOpts);
    if (!auth.ok) {
      return unavailableReadBack(segmentId, verified.coverage, access, auth.reason ?? "unauthorized");
    }

    const neighborRows: Array<{ seq: number; row: typeof row }> = [];
    if (options?.includeNeighbors && row.source === "session" && row.session_alias) {
      for (const targetSeq of [row.sequence - 1, row.sequence + 1]) {
        if (targetSeq <= 0) continue;
        const nRow = db
          .prepare(
            `SELECT * FROM segments WHERE source = 'session' AND session_alias = ? AND sequence = ? ORDER BY start_cp ASC LIMIT 1`,
          )
          .get(row.session_alias, targetSeq) as typeof row | undefined;
        if (!nRow) continue;
        if (!isSegmentAuthorized(nRow, manifest, access, asOfMs, authOpts).ok) continue;
        neighborRows.push({ seq: targetSeq, row: nRow });
      }
    }

    // Re-verify before emit (guards mid-read policy switches and clock advances, H18/H26).
    let emitManifest = manifest;
    let emitAuthOpts = authOpts;
    if (options?.onBeforeEmit) {
      const updated = options.onBeforeEmit();
      const emitClk = resolveAuthNowMs(access, options?.authClock, { ignoreCallerNowMs: options?.ignoreCallerNowMs });
      if (!emitClk.ok) {
        return unavailableReadBack(segmentId, "unavailable", access, emitClk.reason);
      }
      emitAuthOpts = { authClock: () => emitClk.now_ms, ignoreCallerNowMs: true };
      if (updated) emitManifest = updated;
      const reVerified = verifyIndexMeta(meta, emitManifest, access, emitAuthOpts);
      if (!reVerified.ok) {
        return unavailableReadBack(segmentId, "unavailable", access, reVerified.reason ?? "stale_view_on_emit");
      }
      const reAuth = isSegmentAuthorized(row, emitManifest, access, Date.parse(emitManifest.as_of_utc), emitAuthOpts);
      if (!reAuth.ok) {
        return unavailableReadBack(segmentId, reVerified.coverage, access, reAuth.reason ?? "revoked_on_emit");
      }
    }

    const parts: string[] = [row.text];
    let neighborsIncluded = 0;
    const emitAsOfMs = Date.parse(emitManifest.as_of_utc);
    for (const n of neighborRows) {
      if (!isSegmentAuthorized(n.row, emitManifest, access, emitAsOfMs, emitAuthOpts).ok) continue;
      const snippet = toCodePoints(n.row.text).slice(0, 320).join("");
      if (n.seq < row.sequence) {
        parts.unshift(`[prev ${n.row.actor} ${n.row.occurred_at}] ${snippet}`);
      } else {
        parts.push(`[next ${n.row.actor} ${n.row.occurred_at}] ${snippet}`);
      }
      neighborsIncluded++;
    }

    const joined = parts.join("\n---\n");
    const cps = toCodePoints(joined);
    const truncated = cps.length > maxTotalCp;
    const content = truncated ? cps.slice(0, maxTotalCp).join("") : joined;

    return {
      status: "ok",
      coverage: verified.coverage,
      id: row.segment_id,
      data_only: true,
      source: row.source,
      actor: row.actor,
      at: row.occurred_at,
      content,
      range_cp: [row.start_cp, row.end_cp],
      truncated,
      neighbors_included: neighborsIncluded,
    };
  } finally {
    db?.close();
  }
}
