import { randomUUID } from "node:crypto";

export type EvaluationOutcome = "pass" | "partial" | "fail" | "unknown";
export type EvaluationSource = "test" | "human" | "judge" | "self";

/**
 * Independent evaluation record (DESIGN §14.2).
 * Conflicting signals on the same target are preserved separately rather than collapsed
 * into a single scalar reward.
 */
export interface Evaluation {
  id: string;
  targetId: string;
  artifactRevision?: string;
  artifactDigest?: string;
  checkerDigest?: string;
  checkSource?: string;
  executed?: boolean;
  exitCode?: number | null;
  failureKind?: string;
  coverageScope?: string;
  outcome: EvaluationOutcome;
  source: EvaluationSource;
  criterionRef?: string;
  evidenceRefs: string[];
  evaluatorId?: string;
  evaluatorVersion?: string;
  observedAt: number;
  note?: string;
}

export interface CreateEvaluationInput {
  targetId: string;
  artifactRevision?: string;
  artifactDigest?: string;
  checkerDigest?: string;
  checkSource?: string;
  executed?: boolean;
  exitCode?: number | null;
  failureKind?: string;
  coverageScope?: string;
  outcome: EvaluationOutcome;
  source: EvaluationSource;
  criterionRef?: string;
  evidenceRefs?: string[];
  evaluatorId?: string;
  evaluatorVersion?: string;
  observedAt?: number;
  note?: string;
}

export function createEvaluation(input: CreateEvaluationInput): Evaluation {
  return {
    id: randomUUID(),
    targetId: input.targetId,
    ...(input.artifactRevision === undefined ? {} : { artifactRevision: input.artifactRevision }),
    ...(input.artifactDigest === undefined ? {} : { artifactDigest: input.artifactDigest }),
    ...(input.checkerDigest === undefined ? {} : { checkerDigest: input.checkerDigest }),
    ...(input.checkSource === undefined ? {} : { checkSource: input.checkSource }),
    ...(input.executed === undefined ? {} : { executed: input.executed }),
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
    ...(input.failureKind === undefined ? {} : { failureKind: input.failureKind }),
    ...(input.coverageScope === undefined ? {} : { coverageScope: input.coverageScope }),
    outcome: input.outcome,
    source: input.source,
    ...(input.criterionRef === undefined ? {} : { criterionRef: input.criterionRef }),
    evidenceRefs: [...(input.evidenceRefs ?? [])],
    ...(input.evaluatorId === undefined ? {} : { evaluatorId: input.evaluatorId }),
    ...(input.evaluatorVersion === undefined ? {} : { evaluatorVersion: input.evaluatorVersion }),
    observedAt: input.observedAt ?? Date.now(),
    ...(input.note === undefined ? {} : { note: input.note }),
  };
}
