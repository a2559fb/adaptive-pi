import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

export type SourceKind = "observation" | "git" | "doc" | "session";
export type SourceGroup = "O" | "G" | "J";
export type CoverageStatus = "complete" | "partial" | "unavailable";
export type ActorKind = "runtime" | "engineering" | "user" | "assistant" | "tool";

export interface SessionSourceSpec {
  session_alias: string;
  file_path: string;
  branch_id: string;
  allowed_leaf_id: string;
  excluded_leaves?: string[];
  allowed_providers?: string[];
  retention_until_ms?: number;
  revoked?: boolean;
}

export interface SourceManifest {
  snapshot_id: string;
  project_alias: string;
  as_of_utc: string;
  policy_revision: string;
  sqlite_path?: string;
  git_dir?: string;
  git_head?: string;
  excluded_commits?: string[];
  excluded_globs?: string[];
  include_docs?: boolean;
  include_tool_summaries?: boolean;
  allowed_sessions: SessionSourceSpec[];
  revoked_event_ids?: string[];
  revoked_sessions?: string[];
  default_allowed_providers?: string[];
}

export interface SourceEvent {
  snapshot_id: string;
  project_alias: string;
  branch_id: string;
  session_alias?: string;
  event_id: string;
  parent_event_id: string | null;
  sequence: number;
  occurred_at: string;
  occurred_at_ms: number;
  source: SourceKind;
  source_group: SourceGroup;
  actor: ActorKind;
  field: string;
  source_revision: string;
  policy_revision: string;
  allowed_providers?: string[];
  retention_until_ms?: number;
  locator: string;
  state: "available" | "revoked" | "expired" | "incomplete";
  raw_text: string;
  redaction_count: number;
}

export interface SegmentRecord {
  segment_id: string;
  snapshot_id: string;
  project_alias: string;
  branch_id: string;
  session_alias: string | null;
  event_id: string;
  parent_event_id: string | null;
  sequence: number;
  occurred_at: string;
  occurred_at_ms: number;
  source: SourceKind;
  source_group: SourceGroup;
  actor: ActorKind;
  field: string;
  source_revision: string;
  policy_revision: string;
  start_cp: number;
  end_cp: number;
  content_hash: string;
  allowed_providers: string[] | null;
  retention_until_ms: number | null;
  state: "available";
  locator: string;
  text: string;
}

/** Mutually exclusive per-source reconciliation counts (§3.1). */
export interface AuditCounter {
  source_group: SourceGroup;
  discovered: number;
  authorized: number;
  parsed: number;
  included: number;
  excluded_by_policy: number;
  revoked_or_expired: number;
  failed: number;
  incomplete: number;
  excluded_reasons: Record<string, number>;
  notes: string[];
}

export function createAuditCounter(source_group: SourceGroup): AuditCounter {
  return {
    source_group,
    discovered: 0,
    authorized: 0,
    parsed: 0,
    included: 0,
    excluded_by_policy: 0,
    revoked_or_expired: 0,
    failed: 0,
    incomplete: 0,
    excluded_reasons: {},
    notes: [],
  };
}

export function recordExcluded(counter: AuditCounter, reason: string, count = 1): void {
  counter.excluded_by_policy += count;
  counter.excluded_reasons[reason] = (counter.excluded_reasons[reason] ?? 0) + count;
}

export interface AccessContext {
  project_alias: string;
  provider?: string;
  now_ms?: number;
}

export interface SourceLoadResult {
  events: SourceEvent[];
  audit: AuditCounter;
  coverage: CoverageStatus;
}

export interface ManifestValidation {
  valid: boolean;
  as_of_ms: number;
  manifest_hash: string;
  errors: string[];
  warnings: string[];
  source_coverage: Record<SourceGroup, CoverageStatus>;
}

export function computeManifestHash(manifest: SourceManifest): string {
  const canonical = JSON.stringify({
    snapshot_id: manifest.snapshot_id,
    project_alias: manifest.project_alias,
    as_of_utc: manifest.as_of_utc,
    policy_revision: manifest.policy_revision,
    git_head: manifest.git_head ?? null,
    excluded_commits: [...(manifest.excluded_commits ?? [])].sort(),
    excluded_globs: [...(manifest.excluded_globs ?? [])].sort(),
    include_docs: manifest.include_docs ?? true,
    include_tool_summaries: manifest.include_tool_summaries ?? true,
    allowed_sessions: manifest.allowed_sessions.map((s) => ({
      session_alias: s.session_alias,
      branch_id: s.branch_id,
      allowed_leaf_id: s.allowed_leaf_id,
      allowed_providers: s.allowed_providers ?? null,
      retention_until_ms: s.retention_until_ms ?? null,
      revoked: Boolean(s.revoked),
    })),
    revoked_event_ids: [...(manifest.revoked_event_ids ?? [])].sort(),
    revoked_sessions: [...(manifest.revoked_sessions ?? [])].sort(),
    default_allowed_providers: manifest.default_allowed_providers ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function validateManifest(manifest: SourceManifest): ManifestValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!manifest.snapshot_id?.trim()) errors.push("snapshot_id is required");
  if (!manifest.project_alias?.trim()) errors.push("project_alias is required");
  if (!manifest.policy_revision?.trim()) errors.push("policy_revision is required");

  const as_of_ms = Date.parse(manifest.as_of_utc);
  if (!Number.isFinite(as_of_ms)) {
    errors.push(`invalid as_of_utc timestamp: ${manifest.as_of_utc}`);
  }

  let oCov: CoverageStatus = "unavailable";
  if (manifest.sqlite_path) {
    if (existsSync(manifest.sqlite_path)) {
      oCov = "complete";
    } else {
      warnings.push("authorized sqlite_path is missing");
      oCov = "unavailable";
    }
  }

  let gCov: CoverageStatus = "unavailable";
  if (manifest.git_dir && manifest.git_head) {
    if (existsSync(manifest.git_dir)) {
      gCov = "complete";
    } else {
      warnings.push("authorized git_dir is missing");
      gCov = "unavailable";
    }
  }

  let jCov: CoverageStatus = "unavailable";
  if (manifest.allowed_sessions.length > 0) {
    let present = 0;
    let missing = 0;
    let invalidBranch = 0;
    for (const s of manifest.allowed_sessions) {
      if (s.revoked) continue;
      if (!s.allowed_leaf_id?.trim()) {
        invalidBranch++;
        warnings.push(`session ${s.session_alias} lacks allowed_leaf_id`);
        continue;
      }
      if (existsSync(s.file_path)) {
        present++;
      } else {
        missing++;
        warnings.push(`authorized session file missing: ${s.session_alias}`);
      }
    }
    if (present === 0 && (missing > 0 || invalidBranch > 0)) {
      jCov = "unavailable";
    } else if (missing > 0 || invalidBranch > 0) {
      jCov = "partial";
    } else {
      jCov = "complete";
    }
  }

  return {
    valid: errors.length === 0,
    as_of_ms: Number.isFinite(as_of_ms) ? as_of_ms : 0,
    manifest_hash: computeManifestHash(manifest),
    errors,
    warnings,
    source_coverage: { O: oCov, G: gCov, J: jCov },
  };
}

export function combineCoverage(statuses: CoverageStatus[]): CoverageStatus {
  if (statuses.length === 0) return "unavailable";
  const anyComplete = statuses.some((s) => s === "complete");
  const anyPartial = statuses.some((s) => s === "partial");
  const anyUnavailable = statuses.some((s) => s === "unavailable");
  if (!anyComplete && !anyPartial) return "unavailable";
  if (anyPartial || anyUnavailable) return "partial";
  return "complete";
}

export function redactHistoryText(raw: string): { text: string; redactions: number } {
  let count = 0;
  let text = raw;
  const patterns: Array<[RegExp, (...args: string[]) => string]> = [
    [/\bBearer\s+[A-Za-z0-9._\-+=]{12,}/gi, () => { count++; return "Bearer [REDACTED]"; }],
    [/\bsk-[A-Za-z0-9_\-]{12,}/g, () => { count++; return "[REDACTED_KEY]"; }],
    [/(X-[A-Za-z-]*Token\s*[:=]\s*)[^\s"',;}{]+/gi, (_m, p1) => { count++; return `${p1}[REDACTED]`; }],
    [/(refresh[_-]?token\s*["']?\s*[:=]\s*["']?)[^\s"',;}{]+/gi, (_m, p1) => { count++; return `${p1}[REDACTED]`; }],
    [/(access[_-]?token\s*["']?\s*[:=]\s*["']?)[^\s"',;}{]+/gi, (_m, p1) => { count++; return `${p1}[REDACTED]`; }],
    [/(api[_-]?key\s*["']?\s*[:=]\s*["']?)[^\s"',;}{]+/gi, (_m, p1) => { count++; return `${p1}[REDACTED]`; }],
  ];
  for (const [re, repl] of patterns) {
    text = text.replace(re, repl);
  }
  return { text, redactions: count };
}
