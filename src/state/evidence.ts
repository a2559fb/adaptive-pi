import type { MemorySource } from "../memory/provenance.ts";
import type { MemoryReadResponse } from "../memory/retrieval.ts";
import type { MemoryStore } from "../memory/store.ts";
import { readRevisionSnapshot, type Viewer } from "../memory/revisions.ts";
import type { VerificationLedger, VerificationRecord, WorkspaceIdentity } from "../telemetry/verification.ts";

export interface StateRef {
  readonly kind: "memory" | "check" | "worktree" | "checker";
  readonly scope: string;
  readonly id: string;
  readonly revision: string;
}

export type Validity = "current" | "changed" | "unknown";

/** Coverage concerns version evidence, not correctness or requirement coverage. */
export interface Evidence {
  readonly subject: StateRef;
  readonly observedAt: number;
  readonly source: MemorySource | { type: "check"; checkSource: VerificationRecord["source"] };
  readonly dependencies: readonly StateRef[] | null;
  readonly coverage: "complete" | "partial" | "unknown";
  readonly validity: Validity;
  readonly reason?: string;
  readonly currentRevision?: string;
  readonly check?: Pick<VerificationRecord, "outcome" | "coverageScope" | "executed">;
}

interface MemoryQuery {
  kind: "memory";
  store: MemoryStore;
  viewer: Viewer;
  /** Trusted memory_read result and time, not a search hit or conversation text. */
  read: MemoryReadResponse;
  observedAt: number;
  now?: number;
}

interface CheckQuery {
  kind: "check";
  /** Host-bound project/workspace/session scope for both ledger and current. */
  scope: string;
  ledger: VerificationLedger;
  checkId: string;
  current: WorkspaceIdentity;
  allow: (scope: string, checkId: string) => boolean;
}

/** Host-only. No result is disclosed for an inaccessible or unresolvable subject.
 * Call again with live authorization and a fresh snapshot before reusing evidence. */
export function assessEvidence(query: MemoryQuery | CheckQuery): Evidence | undefined {
  return query.kind === "check" ? assessCheck(query) : assessRead(query);
}

function assessRead({ store, viewer, read, observedAt, now = Date.now() }: MemoryQuery): Evidence | undefined {
  if (!Number.isFinite(now) || !Number.isFinite(observedAt)) return;
  const snapshot = readRevisionSnapshot(store, viewer, read.record, now);
  if (!snapshot) return;
  const { lineage, revision, source, currentRevision, state } = snapshot;
  const reason = state !== "active" ? state : revision !== currentRevision ? "superseded" : undefined;
  return {
    subject: { kind: "memory", scope: viewer.project, id: lineage, revision },
    observedAt, source, currentRevision,
    // The claim is only about the explicit revision, not the truth of its content.
    // Opaque evidenceRefs are authorization inputs, not versioned dependencies.
    dependencies: null, coverage: "complete", validity: reason ? "changed" : "current",
    ...(reason && { reason }),
  };
}

function assessCheck({ scope, ledger, checkId, current, allow }: CheckQuery): Evidence | undefined {
  if (!scope || !checkId || !allow(scope, checkId)) return;
  const matches = ledger.assess(current).filter(item => item.record.checkId === checkId);
  if (matches.length !== 1) return;
  const { record, validity, reason } = matches[0]!;
  const { preWorktreeDigest, postWorktreeDigest, preCheckerDigest, postCheckerDigest } = record;
  const missingDigest = (d: string) => !d || d === "unknown";
  const missingPost = [postWorktreeDigest, postCheckerDigest].some(missingDigest);
  const missing = missingPost || [preWorktreeDigest, preCheckerDigest, current.worktreeDigest, current.testDigest].some(missingDigest);
  // Legacy records may omit completeness or pre-checker information. The adapter
  // cannot certify those dependencies, even if the historical ledger allowed it.
  const incomplete = missing || record.digestComplete !== true || current.digestComplete !== true ||
    record.truncated || current.truncated;
  const unknown = !record.executed || incomplete || validity === "needs_reverification";
  return {
    subject: { kind: "check", scope, id: record.criterionRef, revision: record.checkId },
    observedAt: record.observedAt, source: { type: "check", checkSource: record.source },
    check: { executed: record.executed, outcome: record.outcome, coverageScope: record.coverageScope },
    dependencies: missingPost ? null : [
      { kind: "worktree", scope, id: "workspace", revision: postWorktreeDigest },
      { kind: "checker", scope, id: "tests", revision: postCheckerDigest },
    ],
    coverage: missing || !record.executed ? "unknown" : incomplete ? "partial" : "complete",
    validity: unknown ? "unknown" : validity === "current" ? "current" : "changed",
    reason: !record.executed ? "not_executed" : incomplete && validity !== "needs_reverification" ? "incomplete_digest" : reason,
  };
}
