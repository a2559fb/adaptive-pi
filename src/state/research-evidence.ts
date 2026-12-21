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
}

export interface ScopedPublicCheckRecord {
  id: string;
  scope: string;
  criterion: string;
  executed: boolean;
  outcome: "pass" | "fail" | "partial" | "unknown";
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
  if (record.checkerDigest !== current.checkerDigest) {
    return { status: "changed", kind: "public_check", id: record.id, outcome: record.outcome,
      reason: "checker_changed", coverage: "complete" };
  }
  return { status: "current", kind: "public_check", id: record.id, outcome: record.outcome,
    coverage: "complete" };
}
