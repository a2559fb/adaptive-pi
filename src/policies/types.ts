import type { ComputeRuntime, AgentView } from "../runtime/agent-manager.ts";
import type { Effort, WorkspaceMode } from "../runtime/executor.ts";
import type { Evaluation } from "../telemetry/evaluation.ts";

export interface PolicyTaskInput {
  taskId: string;
  objective: string;
  workspace?: WorkspaceMode;
  tools?: string[];
  effort?: Effort;
  signal?: AbortSignal;
}

export interface PolicyExecutionResult {
  policy: string;
  accepted: boolean;
  finalAgent: AgentView;
  attempts: AgentView[];
  evaluations: Evaluation[];
  escalated?: boolean;
  metadata?: Record<string, unknown>;
}

export interface VerificationGateResult {
  outcome: "pass" | "partial" | "fail" | "unknown";
  acceptableRisk: boolean;
  criterionRef?: string;
  evidenceRefs?: string[];
  note?: string;
}

/**
 * Independent verification gate used by optional policies (DESIGN §9.3, §14.3).
 * Cannot be weakened or bypassed by the executing model.
 */
export type VerificationGate = (
  agent: AgentView,
  task: PolicyTaskInput,
) => Promise<VerificationGateResult> | VerificationGateResult;

export interface ComputePolicy {
  readonly name: string;
  run(runtime: ComputeRuntime, task: PolicyTaskInput): Promise<PolicyExecutionResult>;
}
