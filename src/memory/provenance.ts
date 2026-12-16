import { MemoryAuthorityError, PermissionError } from "../errors.ts";

export type MemoryKind = "observation" | "episodic" | "semantic" | "procedural";
export type MemorySourceType = "runtime" | "user" | "model" | "external";
export type EpistemicStatus = "observed" | "reported" | "hypothesis" | "unknown";
export type MemoryRecordStatus = "active" | "superseded" | "retracted" | "obsolete";

export interface MemorySource {
  type: MemorySourceType;
  actorId?: string;
  eventRef?: string;
}

export interface MemoryScope {
  projectId?: string;
  sessionId?: string;
  resourceId?: string;
  /** Optional provider allowlist restricting cross-provider transmission (DESIGN §20.1, §20.4). */
  allowedProviders?: string[];
}

/**
 * Structured temporal & environment applicability (v0.7, Roadmap §9.2).
 * Separates provenance/epistemic status from where and when a record applies without
 * collapsing them into a single trust score.
 */
export interface MemoryApplicability {
  projectId?: string;
  repositoryRevision?: string;
  branch?: string;
  resourceId?: string;
  providerId?: string;
  effectiveFrom?: number;
  effectiveUntil?: number;
  context?: string;
}

export interface MemoryRecord {
  id: string;
  kind: MemoryKind;
  content: string;
  source: MemorySource;
  epistemicStatus: EpistemicStatus;
  scope: MemoryScope;
  applicability?: MemoryApplicability;
  evidenceRefs: string[];
  createdAt: number;
  validUntil?: number;
  revisionOf?: string;
  supersedes?: string[];
  status: MemoryRecordStatus;
  metadata?: Record<string, unknown>;
}

export function isWithinApplicabilityWindow(applicability: MemoryApplicability | undefined, now: number): boolean {
  if (!applicability) return true;
  if (applicability.effectiveFrom !== undefined && now < applicability.effectiveFrom) return false;
  if (applicability.effectiveUntil !== undefined && now >= applicability.effectiveUntil) return false;
  return true;
}

export interface MemoryLink {
  fromId: string;
  toId: string;
  relation: string;
  createdAt: number;
}

export interface MemoryRevisionEntry {
  revisionId: string;
  targetId: string;
  action: "supersede" | "retract" | "mark_obsolete" | "link";
  reason?: string;
  actorType: MemorySourceType;
  actorId?: string;
  createdAt: number;
}

export interface MemoryAccessContext {
  actorType: MemorySourceType;
  actorId?: string;
  projectId?: string;
  sessionId?: string;
  provider?: string;
  /** Controls M1 (false) vs M2–M4 (true) visibility of runtime observations (DESIGN §21.3). */
  allowObservations?: boolean;
  allowCrossProject?: boolean;
}

export function assertCanWriteKind(access: MemoryAccessContext, kind: MemoryKind): void {
  if (kind === "observation" && access.actorType !== "runtime") {
    throw new MemoryAuthorityError("Only the trusted runtime may write observation records");
  }
}

export function enforceWriteMetadata(
  access: MemoryAccessContext,
  requestedEpistemicStatus?: EpistemicStatus,
): { source: MemorySource; epistemicStatus: EpistemicStatus } {
  // Server-enforced provenance (DESIGN §15.3, v0.5):
  // - runtime defaults to 'observed' (sole authority for factual runtime observations)
  // - user defaults to 'reported' and cannot forge 'observed'
  // - model defaults to 'hypothesis' and can only emit 'hypothesis' or 'unknown'
  //   (prevents model writes from spoofing user 'reported' or runtime 'observed' authority)
  // - external is always 'unknown' (untrusted imported data)
  const source: MemorySource = {
    type: access.actorType,
    ...(access.actorId === undefined ? {} : { actorId: access.actorId }),
  };

  if (access.actorType === "runtime") {
    return { source, epistemicStatus: requestedEpistemicStatus ?? "observed" };
  }

  if (access.actorType === "external") {
    return { source, epistemicStatus: "unknown" };
  }

  if (access.actorType === "model") {
    const epistemicStatus: EpistemicStatus = requestedEpistemicStatus === "unknown" ? "unknown" : "hypothesis";
    return { source, epistemicStatus };
  }

  // actorType === "user"
  let epistemicStatus: EpistemicStatus = requestedEpistemicStatus ?? "reported";
  if (epistemicStatus === "observed") {
    epistemicStatus = "reported";
  }
  return { source, epistemicStatus };
}

export function assertCanReviseRecord(access: MemoryAccessContext, record: MemoryRecord): void {
  if (record.kind === "observation" || record.source.type === "runtime") {
    if (access.actorType !== "runtime") {
      throw new MemoryAuthorityError("Trusted runtime observations are read-only and cannot be revised by models or users");
    }
  }
  assertCanReadRecord(access, record);
}

export function assertCanDeleteRecord(access: MemoryAccessContext): void {
  // Authorized deletion (DESIGN §15.2, §20.4): only user or runtime administrative channels.
  if (access.actorType !== "user" && access.actorType !== "runtime") {
    throw new MemoryAuthorityError("Models cannot hard-delete memory records; use memory_revise to retract editable records");
  }
}

export function canReadRecord(access: MemoryAccessContext, record: MemoryRecord): boolean {
  if (record.kind === "observation" && access.allowObservations === false && access.actorType === "model") {
    return false;
  }
  if (!access.allowCrossProject && access.projectId !== undefined && record.scope.projectId !== undefined) {
    if (record.scope.projectId !== access.projectId) return false;
  }
  if (
    access.provider !== undefined &&
    record.scope.allowedProviders &&
    record.scope.allowedProviders.length > 0 &&
    !record.scope.allowedProviders.includes(access.provider)
  ) {
    return false;
  }
  return true;
}

export function assertCanReadRecord(access: MemoryAccessContext, record: MemoryRecord): void {
  if (!canReadRecord(access, record)) {
    throw new PermissionError(`Memory record '${record.id}' is outside the authorized scope`);
  }
}

const SENSITIVE_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: "[REDACTED_PRIVATE_KEY]" },
  { pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, replacement: "$1[REDACTED_TOKEN]" },
  { pattern: /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{12,}|(?:ghp|gho|ghu|ghs)_[A-Za-z0-9_]{12,}|(?:glpat|xoxb|xoxp)-[A-Za-z0-9_-]{12,})\b/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\b((?:API_KEY|ACCESS_TOKEN|SECRET_KEY|AUTH_TOKEN|PRIVATE_KEY|PASSWORD)\s*[:=]\s*["']?)[^\s"';,]{6,}(["']?)/gi, replacement: "$1[REDACTED]$2" },
];

/** Redacts credentials, bearer tokens, and private keys before persisting memory/telemetry (DESIGN §20.4). */
export function redactSensitiveText(input: string): string {
  let output = input;
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}
