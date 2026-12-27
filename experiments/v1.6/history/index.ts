import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { indexableFtsText } from "../../../src/memory/tokenize.ts";
import {
  combineCoverage,
  validateManifest,
  type AccessContext,
  type AuditCounter,
  type CoverageStatus,
  type SourceGroup,
  type SourceManifest,
} from "./manifest.ts";
import { segmentEvents, toCodePoints } from "./segments.ts";
import { loadGitEngineering, loadObservations, loadSessionHistory } from "./sources.ts";

export interface BuildIndexResult {
  index_path: string;
  manifest_hash: string;
  coverage: CoverageStatus;
  allowed_sources: SourceGroup[];
  event_count: number;
  segment_count: number;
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
  diagnostic_reason?: string;
}

export function destroyHistoryIndex(indexPath: string): void {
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
  row: {
    project_alias: string;
    session_alias: string | null;
    event_id: string;
    occurred_at_ms: number;
    allowed_providers_json: string | null;
    retention_until_ms: number | null;
    policy_revision: string;
    state: string;
  },
  manifest: SourceManifest,
  access: AccessContext,
  asOfMs: number,
): { ok: boolean; reason?: string } {
  if (row.state !== "available") return { ok: false, reason: "state_not_available" };
  if (row.project_alias !== access.project_alias || row.project_alias !== manifest.project_alias) {
    return { ok: false, reason: "project_scope_mismatch" };
  }
  if (Number.isFinite(asOfMs) && row.occurred_at_ms > asOfMs) {
    return { ok: false, reason: "after_as_of" };
  }
  const nowMs = access.now_ms ?? asOfMs;
  if (row.retention_until_ms !== null && Number.isFinite(nowMs) && row.retention_until_ms <= nowMs) {
    return { ok: false, reason: "expired" };
  }
  const revokedSessions = new Set(manifest.revoked_sessions ?? []);
  if (row.session_alias && revokedSessions.has(row.session_alias)) {
    return { ok: false, reason: "session_revoked" };
  }
  const revokedSessionSpecs = manifest.allowed_sessions.filter((s) => s.revoked).map((s) => s.session_alias);
  if (row.session_alias && revokedSessionSpecs.includes(row.session_alias)) {
    return { ok: false, reason: "session_revoked" };
  }
  const revokedEvents = new Set(manifest.revoked_event_ids ?? []);
  const rawEventId = row.event_id.includes(":") ? row.event_id.slice(row.event_id.lastIndexOf(":") + 1) : row.event_id;
  if (revokedEvents.has(row.event_id) || revokedEvents.has(rawEventId)) {
    return { ok: false, reason: "event_revoked" };
  }
  if (access.provider && row.allowed_providers_json) {
    try {
      const allowed = JSON.parse(row.allowed_providers_json) as unknown;
      if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes(access.provider)) {
        return { ok: false, reason: "provider_not_allowed" };
      }
    } catch {
      return { ok: false, reason: "invalid_provider_acl" };
    }
  }
  return { ok: true };
}

/**
 * Rebuildable offline SQLite/FTS5 index builder (S1b).
 * Writes atomically via temp file + rename so crashed builds never masquerade as complete (H11).
 */
export function buildHistoryIndex(
  indexPath: string,
  manifest: SourceManifest,
  allowedSources: SourceGroup[],
  options?: { simulateCrashAfterInsert?: boolean },
): BuildIndexResult {
  const t0 = performance.now();
  const validation = validateManifest(manifest);
  if (!validation.valid) {
    throw new Error(`Invalid manifest: ${validation.errors.join("; ")}`);
  }

  mkdirSync(dirname(indexPath), { recursive: true });
  const buildingPath = `${indexPath}.building.sqlite`;
  for (const p of [buildingPath, `${buildingPath}-wal`, `${buildingPath}-shm`]) {
    if (existsSync(p)) rmSync(p, { force: true });
  }

  const audits: Partial<Record<SourceGroup, AuditCounter>> = {};
  const coverages: CoverageStatus[] = [];
  const allEvents = [];

  for (const group of allowedSources) {
    const res =
      group === "O"
        ? loadObservations(manifest)
        : group === "G"
          ? loadGitEngineering(manifest)
          : loadSessionHistory(manifest);
    audits[group] = res.audit;
    coverages.push(res.coverage);
    allEvents.push(...res.events);
  }

  const segments = segmentEvents(allEvents);
  const coverage = combineCoverage(coverages);
  let sourceTextBytes = 0;
  for (const seg of segments) {
    sourceTextBytes += Buffer.byteLength(seg.text, "utf8");
  }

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
    insMeta.run("snapshot_id", manifest.snapshot_id);
    insMeta.run("project_alias", manifest.project_alias);
    insMeta.run("as_of_utc", manifest.as_of_utc);
    insMeta.run("policy_revision", manifest.policy_revision);
    insMeta.run("manifest_hash", validation.manifest_hash);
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
          seg.allowed_providers ? JSON.stringify(seg.allowed_providers) : null,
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
      // Simulate unclean abort before marking complete or renaming (H11).
      throw new Error("SIMULATED_BUILD_CRASH");
    }

    const buildWallMs = Math.round((performance.now() - t0) * 100) / 100;
    insMeta.run("event_count", String(allEvents.length));
    insMeta.run("segment_count", String(segments.length));
    insMeta.run("source_text_bytes", String(sourceTextBytes));
    insMeta.run("build_wall_ms", String(buildWallMs));
    insMeta.run("status", "complete");
  } finally {
    db.close();
  }

  // Atomic publish
  renameSync(buildingPath, indexPath);
  for (const p of [`${buildingPath}-wal`, `${buildingPath}-shm`, `${indexPath}-wal`, `${indexPath}-shm`]) {
    if (existsSync(p)) rmSync(p, { force: true });
  }

  const indexBytes = statSync(indexPath).size;
  const buildWallMs = Math.round((performance.now() - t0) * 100) / 100;
  const peakRssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100;

  return {
    index_path: indexPath,
    manifest_hash: validation.manifest_hash,
    coverage,
    allowed_sources: allowedSources,
    event_count: allEvents.length,
    segment_count: segments.length,
    source_text_bytes: sourceTextBytes,
    index_bytes: indexBytes,
    build_wall_ms: buildWallMs,
    peak_rss_mb: peakRssMb,
    audits,
    warnings: validation.warnings,
  };
}

/**
 * Local evidence read-back verifier (§2.2, §4.2).
 * Re-validates project, provider, retention, and live revocation list before returning any text.
 * Never leaks unauthorized details on failure (uniform unavailable payload).
 */
export function readSourceSegment(
  indexPath: string,
  manifest: SourceManifest,
  segmentId: string,
  access: AccessContext,
  options?: { includeNeighbors?: boolean; maxTotalCp?: number },
): ReadBackResponse {
  const maxTotalCp = options?.maxTotalCp ?? 2000;
  if (!existsSync(indexPath)) {
    return { status: "unavailable", coverage: "unavailable", id: segmentId, data_only: true, diagnostic_reason: "index_missing" };
  }
  const asOfMs = Date.parse(manifest.as_of_utc);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(indexPath, { readOnly: true });
    const metaRows = db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
    const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
    const coverage = (meta.coverage as CoverageStatus) ?? "unavailable";
    if (meta.status !== "complete") {
      return { status: "unavailable", coverage: "unavailable", id: segmentId, data_only: true, diagnostic_reason: "index_incomplete" };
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
      return { status: "unavailable", coverage, id: segmentId, data_only: true, diagnostic_reason: "not_found" };
    }

    const auth = isSegmentAuthorized(row, manifest, access, asOfMs);
    if (!auth.ok) {
      return { status: "unavailable", coverage, id: segmentId, data_only: true, diagnostic_reason: auth.reason };
    }

    const parts: string[] = [row.text];
    let neighborsIncluded = 0;

    if (options?.includeNeighbors && row.source === "session" && row.session_alias) {
      for (const targetSeq of [row.sequence - 1, row.sequence + 1]) {
        if (targetSeq <= 0) continue;
        const nRow = db
          .prepare(
            `SELECT * FROM segments WHERE source = 'session' AND session_alias = ? AND sequence = ? ORDER BY start_cp ASC LIMIT 1`,
          )
          .get(row.session_alias, targetSeq) as typeof row | undefined;
        if (!nRow) continue;
        if (!isSegmentAuthorized(nRow, manifest, access, asOfMs).ok) continue;
        const snippet = toCodePoints(nRow.text).slice(0, 320).join("");
        if (targetSeq < row.sequence) {
          parts.unshift(`[prev ${nRow.actor} ${nRow.occurred_at}] ${snippet}`);
        } else {
          parts.push(`[next ${nRow.actor} ${nRow.occurred_at}] ${snippet}`);
        }
        neighborsIncluded++;
      }
    }

    const joined = parts.join("\n---\n");
    const cps = toCodePoints(joined);
    const truncated = cps.length > maxTotalCp;
    const content = truncated ? cps.slice(0, maxTotalCp).join("") : joined;

    return {
      status: "ok",
      coverage,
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
