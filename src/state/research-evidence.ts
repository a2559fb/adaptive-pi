/** Research-only v1.4.2 evidence adapters for file slices and scoped checks.
 * Authorization is checked before any content or metadata is returned. The
 * production assessEvidence memory/check behavior remains unchanged. */

export interface ResearchViewer {
  allowed: boolean;
  scope: string;
}

export interface FileSliceRecord {
  id: string;
  scope: string;
  path: string;
  contentDigest?: string;
  lineRange?: [number, number];
  anchorAmbiguous?: boolean;
  complete: boolean;
  dependencies?: string[];
}

export interface CurrentWorkspace {
  scope: string;
  files: Record<string, { digest?: string } | undefined>;
  changedFiles: string[];
  digestComplete: boolean;
  digestFailure?: string;
  worktreeDigest?: string;
  checkerDigest?: string;
  checkerDigests?: Record<string, string>;
}

export interface ScopedPublicCheckRecord {
  id: string;
  scope: string;
  criterion: string;
  executed: boolean;
  outcome: "pass" | "fail" | "partial" | "unknown" | "completed";
  artifactDigest?: string;
  checkerDigest?: string;
  dependencyPaths?: string[];
  dependencyDigests?: Record<string, string>;
  dependencyScopeComplete: boolean;
  environmentComplete: boolean;
  truncated?: boolean;
  digestComplete?: boolean;
  artifactMutatedDuringCheck?: boolean;
}

export interface ResearchEvidenceResult {
  status: "current" | "changed" | "unknown";
  kind: "file_slice" | "public_check";
  id: string;
  outcome?: ScopedPublicCheckRecord["outcome"];
  reason?: string;
  coverage?: "complete" | "partial" | "unknown";
}

export function assessFileSlice(
  viewer: ResearchViewer,
  record: FileSliceRecord,
  current: CurrentWorkspace,
): ResearchEvidenceResult | undefined {
  if (!viewer.allowed || viewer.scope !== record.scope || current.scope !== record.scope) return undefined;
  if (!record.complete || !current.digestComplete || !record.contentDigest) {
    return { status: "unknown", kind: "file_slice", id: record.id, reason: "incomplete_digest", coverage: "unknown" };
  }
  if (record.anchorAmbiguous) {
    return { status: "unknown", kind: "file_slice", id: record.id, reason: "ambiguous_anchor", coverage: "unknown" };
  }
  const file = current.files[record.path];
  if (!file || file.digest === undefined) {
    return { status: "unknown", kind: "file_slice", id: record.id, reason: "file_unavailable", coverage: "unknown" };
  }
  if (file.digest === record.contentDigest) {
    return { status: "current", kind: "file_slice", id: record.id, coverage: "complete" };
  }
  return { status: "changed", kind: "file_slice", id: record.id, reason: "content_changed", coverage: "complete" };
}

export function assessScopedPublicCheck(
  viewer: ResearchViewer,
  record: ScopedPublicCheckRecord,
  current: CurrentWorkspace,
): ResearchEvidenceResult | undefined {
  if (!viewer.allowed || viewer.scope !== record.scope || current.scope !== record.scope) return undefined;
  if (!record.executed) {
    return { status: "unknown", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "not_executed", coverage: "unknown" };
  }
  if (record.truncated || record.digestComplete === false || !current.digestComplete ||
      record.artifactMutatedDuringCheck) {
    return { status: "unknown", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: record.artifactMutatedDuringCheck ? "artifact_mutated_during_check" : "incomplete_digest",
      coverage: "unknown" };
  }
  if (record.outcome !== "pass" && record.outcome !== "fail" && record.outcome !== "partial") {
    return { status: "unknown", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "outcome_unknown", coverage: "unknown" };
  }
  if (typeof record.artifactDigest !== "string" || !record.artifactDigest) {
    return { status: "unknown", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "artifact_digest_missing", coverage: "unknown" };
  }
  if (!record.environmentComplete || !record.dependencyScopeComplete) {
    return { status: "unknown", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "incomplete_dependency_scope", coverage: "unknown" };
  }
  if (!record.checkerDigest || !current.checkerDigest) {
    return { status: "unknown", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "checker_digest_missing", coverage: "unknown" };
  }
  if (record.dependencyPaths === undefined || record.dependencyDigests === undefined) {
    return { status: "unknown", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "scope_unavailable", coverage: "unknown" };
  }
  // V2: changes explicitly outside the complete dependency domain do not
  // invalidate this scoped check. Any changed dependency does.
  for (const path of record.dependencyPaths) {
    const expected = record.dependencyDigests[path];
    const actual = current.files[path]?.digest;
    if (expected === undefined || actual === undefined || expected !== actual) {
      return { status: "changed", kind: "public_check", id: record.id, outcome: record.outcome,
        reason: "dependency_changed", coverage: "complete" };
    }
  }
  if (current.worktreeDigest !== undefined && record.artifactDigest !== current.worktreeDigest) {
    return { status: "changed", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "artifact_changed", coverage: "complete" };
  }
  const expectedChecker = current.checkerDigests?.[record.criterion] ?? current.checkerDigest;
  if (!expectedChecker) {
    return { status: "unknown", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "checker_digest_missing", coverage: "unknown" };
  }
  if (record.checkerDigest !== expectedChecker) {
    return { status: "changed", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "checker_changed", coverage: "complete" };
  }
  return { status: "current", kind: "public_check", id: record.id, outcome: record.outcome,
    coverage: "complete" };
}

export interface PublicCheckSuiteResult {
  status: "current" | "changed" | "unknown";
  results: Record<string, ResearchEvidenceResult | undefined>;
  reason?: string;
  required: string[];
}

/** Evaluate a frozen declared check suite. Different required criteria may
 * legitimately carry different checker digests; membership is authoritative
 * and undeclared checks cannot activate or invalidate the suite. */
export function assessScopedPublicCheckSuite(
  viewer: ResearchViewer,
  records: ScopedPublicCheckRecord[],
  required: string[],
  current: CurrentWorkspace,
): PublicCheckSuiteResult | undefined {
  if (!viewer.allowed) return undefined;
  if (current.scope !== viewer.scope) return undefined;
  const normalized = [...new Set(required)];
  if (normalized.length === 0) {
    return { status: "unknown", results: {}, reason: "empty_declared_suite", required: [] };
  }
  const results: Record<string, ResearchEvidenceResult | undefined> = {};
  let worst: PublicCheckSuiteResult["status"] = "current";
  let reason: string | undefined;
  const artifacts = new Set<string>();
  for (const criterion of normalized) {
    const record = records.find(item => item.criterion === criterion && item.scope === viewer.scope);
    if (!record) {
      results[criterion] = undefined;
      worst = "unknown";
      reason = reason ?? "required_check_missing";
      continue;
    }
    const scopedCurrent: CurrentWorkspace = {
      ...current,
      checkerDigest: current.checkerDigests?.[criterion] ?? current.checkerDigest,
    };
    const result = assessScopedPublicCheck(viewer, record, scopedCurrent);
    results[criterion] = result;
    if (!result) {
      worst = "unknown";
      reason = reason ?? "unauthorized_scope";
      continue;
    }
    if (result.outcome === "fail" || result.outcome === "partial") {
      worst = "changed";
      reason = reason ?? "check_failed";
    } else if (result.outcome === "pass" && result.status === "current" && record.artifactDigest) {
      artifacts.add(record.artifactDigest);
    }
    if (result.status !== "current" && worst === "current") {
      worst = result.status;
      reason = reason ?? result.reason;
    }
    if (result.status === "unknown" || result.outcome !== "pass") {
      if (worst === "current" && result.status === "unknown") worst = "unknown";
      reason = reason ?? result.reason ?? "check_not_passing";
      if (result.status === "unknown") worst = "unknown";
    }
  }
  if (worst === "current" && artifacts.size !== 1) {
    return { status: "unknown", results, required: normalized, reason: "artifact_digest_mismatch" };
  }
  guard_undeclared(records, normalized);
  return { status: worst, results, required: normalized, ...(reason ? { reason } : {}) };
}

function guard_undeclared(_records: ScopedPublicCheckRecord[], _required: string[]): void {
  // Undeclared records are intentionally ignored by the suite assessment.
}
