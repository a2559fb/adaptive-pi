import type { ComputeRuntime, AgentView } from "../runtime/agent-manager.ts";
import type { Effort } from "../runtime/executor.ts";
import type { Evaluation } from "../telemetry/evaluation.ts";
import type { ComputePolicy, PolicyExecutionResult, PolicyTaskInput, VerificationGate } from "./types.ts";

export interface CascadePolicyOptions {
  primaryResourceId: string;
  escalationResourceId: string;
  gate: VerificationGate;
  primaryEffort?: Effort;
  escalationEffort?: Effort;
  maxRequestsPerStage?: number;
}

/**
 * Optional Cascade Policy (DESIGN §9.3):
 * Runs the cheaper resource first, validates via an independent verification gate,
 * delivers only when outcome is 'pass' with acceptable risk, and escalates otherwise.
 */
export class CascadePolicy implements ComputePolicy {
  readonly name = "cascade";
  readonly #options: CascadePolicyOptions;

  constructor(options: CascadePolicyOptions) {
    this.#options = options;
  }

  async run(runtime: ComputeRuntime, task: PolicyTaskInput): Promise<PolicyExecutionResult> {
    const attempts: AgentView[] = [];
    const evaluations: Evaluation[] = [];

    const primarySpawned = runtime.spawn({
      resourceId: this.#options.primaryResourceId,
      objective: task.objective,
      workspace: task.workspace ?? "isolated",
      ...(task.tools === undefined ? {} : { tools: task.tools }),
      ...(this.#options.primaryEffort ?? task.effort ? { effort: this.#options.primaryEffort ?? task.effort } : {}),
      ...(this.#options.maxRequestsPerStage === undefined ? {} : { limits: { maxRequests: this.#options.maxRequestsPerStage } }),
      taskId: task.taskId,
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });
    const [primary] = await runtime.wait([primarySpawned.agentId], {
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });
    attempts.push(primary!);

    const primaryGate = await this.#options.gate(primary!, task);
    const primaryEval = runtime.recordEvaluation(
      {
        targetId: task.taskId,
        outcome: primaryGate.outcome,
        source: "test",
        ...(primaryGate.criterionRef === undefined ? {} : { criterionRef: primaryGate.criterionRef }),
        evidenceRefs: primaryGate.evidenceRefs ?? primary!.evidence ?? [],
        evaluatorId: "cascade-gate",
        ...(primaryGate.note === undefined ? {} : { note: primaryGate.note }),
      },
      { taskId: task.taskId, resourceId: this.#options.primaryResourceId },
    );
    evaluations.push(primaryEval);

    if (primary!.status === "completed" && primaryGate.outcome === "pass" && primaryGate.acceptableRisk) {
      return {
        policy: this.name,
        accepted: true,
        finalAgent: primary!,
        attempts,
        evaluations,
        escalated: false,
      };
    }

    const escalationObjective = [
      task.objective,
      "",
      `Previous attempt by ${this.#options.primaryResourceId} did not pass verification (execution=${primary!.status}, gate=${primaryGate.outcome}, acceptableRisk=${primaryGate.acceptableRisk}).`,
      ...(primaryGate.note ? [`Verification note: ${primaryGate.note}`] : []),
      ...(primary!.unresolvedIssues && primary!.unresolvedIssues.length > 0
        ? [`Unresolved issues: ${primary!.unresolvedIssues.join("; ")}`]
        : []),
    ].join("\n");

    const escalatedSpawned = runtime.spawn({
      resourceId: this.#options.escalationResourceId,
      objective: escalationObjective,
      workspace: task.workspace ?? "isolated",
      ...(task.tools === undefined ? {} : { tools: task.tools }),
      ...(this.#options.escalationEffort ?? task.effort ? { effort: this.#options.escalationEffort ?? task.effort } : {}),
      ...(this.#options.maxRequestsPerStage === undefined ? {} : { limits: { maxRequests: this.#options.maxRequestsPerStage } }),
      taskId: task.taskId,
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });
    const [escalated] = await runtime.wait([escalatedSpawned.agentId], {
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });
    attempts.push(escalated!);

    const escalatedGate = await this.#options.gate(escalated!, task);
    const escalatedEval = runtime.recordEvaluation(
      {
        targetId: task.taskId,
        outcome: escalatedGate.outcome,
        source: "test",
        ...(escalatedGate.criterionRef === undefined ? {} : { criterionRef: escalatedGate.criterionRef }),
        evidenceRefs: escalatedGate.evidenceRefs ?? escalated!.evidence ?? [],
        evaluatorId: "cascade-gate",
        ...(escalatedGate.note === undefined ? {} : { note: escalatedGate.note }),
      },
      { taskId: task.taskId, resourceId: this.#options.escalationResourceId },
    );
    evaluations.push(escalatedEval);

    return {
      policy: this.name,
      accepted: escalated!.status === "completed" && escalatedGate.outcome === "pass" && escalatedGate.acceptableRisk,
      finalAgent: escalated!,
      attempts,
      evaluations,
      escalated: true,
    };
  }
}
