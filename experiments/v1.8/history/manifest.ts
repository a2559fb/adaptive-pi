import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";

export type SourceKind = "observation" | "git" | "doc" | "session";
export type SourceGroup = "O" | "G" | "J";
export type CoverageStatus = "complete" | "partial" | "unavailable";
export type ActorKind = "runtime" | "engineering" | "user" | "assistant" | "tool";
export type CallerKind = "model" | "local_reviewer";

export const PIPELINE_VERSIONS = {
  source_adapter: "v1.8.0",
  parser_redactor: "v1.8.0",
  segmenter: "v1.8.0",
  retriever: "v1.8.0",
  scorer: "v1.8.0",
} as const;

export type PipelineVersions = {
  readonly source_adapter: string;
  readonly parser_redactor: string;
  readonly segmenter: string;
  readonly retriever: string;
  readonly scorer: string;
};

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
  workspace?: string;
  sqlite_path?: string;
  git_dir?: string;
  git_head?: string;
  git_ancestors_hash?: string;
  excluded_commits?: string[];
  excluded_globs?: string[];
  include_docs?: boolean;
  include_tool_summaries?: boolean;
  allowed_sessions: SessionSourceSpec[];
  revoked_event_ids?: string[];
  revoked_sessions?: string[];
  default_allowed_providers?: string[];
  pipeline_versions?: PipelineVersions;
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

/** Mutually exclusive per-source reconciliation counts. */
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
  caller_kind?: CallerKind;
  provider?: string;
  reviewer_id?: string;
  now_ms?: number;
  workspace?: string;
}

export type AuthClock = () => number;

/**
 * Resolve trusted authorization time (v1.7 review A1).
 * NEVER falls back to snapshot `as_of_utc` / `asOfMs`.
 * Omitting `access.now_ms` (or setting `ignoreCallerNowMs`) reads the trusted clock (default `Date.now`).
 * Non-finite or negative timestamps fail closed.
 */
export function resolveAuthNowMs(
  access: AccessContext,
  clock?: AuthClock,
  options?: { ignoreCallerNowMs?: boolean },
): { ok: true; now_ms: number; clock_source: "host_clock" | "injected_test_clock" } | { ok: false; reason: string } {
  const useClock = Boolean(options?.ignoreCallerNowMs) || access.now_ms === undefined;
  const raw = useClock ? (clock ?? Date.now)() : access.now_ms;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return { ok: false, reason: "invalid_auth_clock" };
  }
  const clockSource: "host_clock" | "injected_test_clock" =
    useClock && !clock ? "host_clock" : "injected_test_clock";
  return { ok: true, now_ms: raw, clock_source: clockSource };
}

export interface RevocationSnapshot {
  revoked_event_ids: string[];
  revoked_sessions: string[];
}

export interface SourceLoadResult {
  events: SourceEvent[];
  audit: AuditCounter;
  coverage: CoverageStatus;
  git_ancestors_hash?: string;
}

export interface ManifestValidation {
  valid: boolean;
  as_of_ms: number;
  data_view_hash: string;
  scope_hash: string;
  manifest_hash: string;
  revocations: RevocationSnapshot;
  errors: string[];
  warnings: string[];
  source_coverage: Record<SourceGroup, CoverageStatus>;
}

export function computeFileSha256(filePath: string): string {
  if (!existsSync(filePath)) return "MISSING";
  try {
    const hash = createHash("sha256");
    hash.update(readFileSync(filePath));
    const walPath = `${filePath}-wal`;
    if (existsSync(walPath) && statSync(walPath).size > 0) {
      hash.update(Buffer.from("\0WAL\0"));
      hash.update(readFileSync(walPath));
    }
    return hash.digest("hex");
  } catch (err) {
    return `UNREADABLE:${err instanceof Error ? err.message : String(err)}`;
  }
}

export function resolveGitHeadCommit(gitDir: string | undefined, gitHead: string | undefined): string | null {
  if (!gitHead) return null;
  if (!gitDir || !existsSync(gitDir)) return gitHead;
  try {
    return execFileSync("git", ["-C", gitDir, "rev-parse", "--verify", `${gitHead}^{commit}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return gitHead;
  }
}

export function computeGitAncestorsHash(gitDir: string | undefined, gitHead: string | undefined): string | null {
  if (!gitDir || !gitHead || !existsSync(gitDir)) return null;
  try {
    const headFull = execFileSync("git", ["-C", gitDir, "rev-parse", "--verify", `${gitHead}^{commit}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const list = execFileSync("git", ["-C", gitDir, "rev-list", "--topo-order", headFull], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return createHash("sha256").update(list).digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

export function getRevocationSnapshot(manifest: SourceManifest): RevocationSnapshot {
  const revokedEvents = new Set(manifest.revoked_event_ids ?? []);
  const revokedSessions = new Set(manifest.revoked_sessions ?? []);
  for (const s of manifest.allowed_sessions) {
    if (s.revoked) revokedSessions.add(s.session_alias);
  }
  return {
    revoked_event_ids: [...revokedEvents].sort(),
    revoked_sessions: [...revokedSessions].sort(),
  };
}

export function normalizeCallerKey(access: AccessContext): {
  ok: boolean;
  caller_kind: CallerKind;
  key: string;
  reason?: string;
} {
  const callerKind: CallerKind = access.caller_kind ?? "model";
  const ws = access.workspace?.trim() ?? "";
  if (callerKind === "local_reviewer") {
    const rid = access.reviewer_id?.trim() ?? "";
    if (!rid) {
      return { ok: false, caller_kind: callerKind, key: "", reason: "reviewer_id_missing" };
    }
    return { ok: true, caller_kind: callerKind, key: `local_reviewer:${rid}|ws:${ws}` };
  }
  const prov = access.provider?.trim() ?? "";
  return { ok: true, caller_kind: callerKind, key: `model:${prov || "<unidentified>"}|ws:${ws}` };
}

/**
 * Frozen data-view digest (v1.7 §2.2 rule 1).
 * Covers source content hashes, git head/ancestors, session tree leaves, exclusions, and pipeline versions.
 * Deliberately excludes pure revocation additions and policy_revision so H05 monotonic instant-deny works
 * while any source content, session-set, leaf, exclusion, or pipeline change forces stale_view + rebuild.
 */
export function computeDataViewHash(manifest: SourceManifest): string {
  const versions = manifest.pipeline_versions ?? PIPELINE_VERSIONS;
  const resolvedHead = resolveGitHeadCommit(manifest.git_dir, manifest.git_head);
  const ancestorsHash = manifest.git_ancestors_hash ?? computeGitAncestorsHash(manifest.git_dir, manifest.git_head);
  const canonical = JSON.stringify({
    pipeline_versions: {
      source_adapter: versions.source_adapter,
      parser_redactor: versions.parser_redactor,
      segmenter: versions.segmenter,
      retriever: versions.retriever,
      scorer: versions.scorer,
    },
    snapshot_id: manifest.snapshot_id,
    project_alias: manifest.project_alias,
    as_of_utc: manifest.as_of_utc,
    workspace: manifest.workspace ?? null,
    sqlite_sha256: manifest.sqlite_path ? computeFileSha256(manifest.sqlite_path) : null,
    git_head: resolvedHead,
    git_ancestors_hash: ancestorsHash,
    excluded_commits: [...(manifest.excluded_commits ?? [])].sort(),
    excluded_globs: [...(manifest.excluded_globs ?? [])].sort(),
    include_docs: manifest.include_docs ?? true,
    include_tool_summaries: manifest.include_tool_summaries ?? true,
    allowed_sessions: [...manifest.allowed_sessions]
      .sort((a, b) => a.session_alias.localeCompare(b.session_alias))
      .map((s) => ({
        session_alias: s.session_alias,
        branch_id: s.branch_id,
        allowed_leaf_id: s.allowed_leaf_id,
        excluded_leaves: [...(s.excluded_leaves ?? [])].sort(),
        file_sha256: computeFileSha256(s.file_path),
      })),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * Access-policy scope digest (v1.7 §2.2 rule 2 & 4).
 * Covers project/workspace, session set/branches/leaves, provider ACLs (distinguishing undefined vs []),
 * and retention boundaries. Deliberately excludes monotonic explicit revocation lists (checked separately
 * as a superset invariant so removing a revocation triggers stale_view while adding one denies immediately).
 */
export function computeScopeHash(manifest: SourceManifest): string {
  const canonical = JSON.stringify({
    project_alias: manifest.project_alias,
    workspace: manifest.workspace ?? null,
    default_allowed_providers:
      manifest.default_allowed_providers === undefined ? null : [...manifest.default_allowed_providers].sort(),
    allowed_sessions: [...manifest.allowed_sessions]
      .sort((a, b) => a.session_alias.localeCompare(b.session_alias))
      .map((s) => ({
        session_alias: s.session_alias,
        branch_id: s.branch_id,
        allowed_leaf_id: s.allowed_leaf_id,
        excluded_leaves: [...(s.excluded_leaves ?? [])].sort(),
        allowed_providers: s.allowed_providers === undefined ? null : [...s.allowed_providers].sort(),
        retention_until_ms: s.retention_until_ms ?? null,
      })),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** Full manifest hash combining data view, access scope, revocations, and policy_revision. */
export function computeManifestHash(manifest: SourceManifest): string {
  const canonical = JSON.stringify({
    data_view_hash: computeDataViewHash(manifest),
    scope_hash: computeScopeHash(manifest),
    policy_revision: manifest.policy_revision,
    revocations: getRevocationSnapshot(manifest),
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
    as_of_ms: Number.isFinite(as_of_ms) ? as_of_ms : NaN,
    data_view_hash: computeDataViewHash(manifest),
    scope_hash: computeScopeHash(manifest),
    manifest_hash: computeManifestHash(manifest),
    revocations: getRevocationSnapshot(manifest),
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
