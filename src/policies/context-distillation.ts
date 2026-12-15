import type { ContextPackInput } from "../context/context-pack.ts";
import type { ComputeRuntime, AgentView } from "../runtime/agent-manager.ts";
import type { Effort } from "../runtime/executor.ts";
import type { Evaluation } from "../telemetry/evaluation.ts";
import type { ComputePolicy, PolicyExecutionResult, PolicyTaskInput, VerificationGate } from "./types.ts";

export interface ContextDistillationOptions {
  explorerResourceId: string;
  implementerResourceId: string;
  repositoryRevision?: string;
  explorerEffort?: Effort;
  implementerEffort?: Effort;
  gate?: VerificationGate;
}

/**
 * Optional Context Distillation Policy (DESIGN §9.5):
 * Uses a cheaper readonly explorer agent to gather structured evidence into a ContextPack,
 * then delegates implementation to the stronger resource with that ContextPack attached.
 */
export class ContextDistillationPolicy implements ComputePolicy {
  readonly name = "context_distillation";
  readonly #options: ContextDistillationOptions;

  constructor(options: ContextDistillationOptions) {
    this.#options = options;
  }

  async run(runtime: ComputeRuntime, task: PolicyTaskInput): Promise<PolicyExecutionResult> {
    const attempts: AgentView[] = [];
    const evaluations: Evaluation[] = [];

    const exploreObjective = [
      "Explore the codebase in readonly mode and summarize relevant files, symbols, findings with file/line references, constraints, and unknowns for the following task. Do not edit files.",
      "",
      `Task: ${task.objective}`,
    ].join("\n");

    const explorerSpawned = runtime.spawn({
      resourceId: this.#options.explorerResourceId,
      objective: exploreObjective,
      workspace: "readonly",
      tools: ["read", "grep", "find", "ls"],
      ...(this.#options.explorerEffort === undefined ? {} : { effort: this.#options.explorerEffort }),
      taskId: task.taskId,
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });
    const [explorer] = await runtime.wait([explorerSpawned.agentId], {
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });
    attempts.push(explorer!);

    let contextPackId: string | undefined;
    if (runtime.artifacts) {
      const packInput: ContextPackInput = {
        repositoryRevision: this.#options.repositoryRevision ?? "unknown",
        relevantFiles: (explorer!.artifacts ?? []).map((path) => ({ path })),
        relevantSymbols: [],
        findings: explorer!.summary
          ? [
              {
                claim: explorer!.summary,
                evidenceRefs: explorer!.evidence ?? [],
                epistemicStatus: "reported",
              },
            ]
          : [],
        constraints: ["Verify explorer findings directly against repository files before editing."],
        hypotheses: [],
        unknowns: explorer!.unresolvedIssues ?? [],
        omittedAreas: [],
      };
      const saved = runtime.artifacts.saveContextPack(packInput, { taskId: task.taskId });
      contextPackId = saved.pack.id;
    }

    const implementerSpawned = runtime.spawn({
      resourceId: this.#options.implementerResourceId,
      objective: contextPackId
        ? task.objective
        : `${task.objective}\n\nExplorer notes (verify directly):\n${explorer!.summary ?? ""}`,
      workspace: task.workspace ?? "isolated",
      ...(task.tools === undefined ? {} : { tools: task.tools }),
      ...(this.#options.implementerEffort ?? task.effort
        ? { effort: this.#options.implementerEffort ?? task.effort }
        : {}),
      ...(contextPackId === undefined ? {} : { context: { contextPackId } }),
      taskId: task.taskId,
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });
    const [implementer] = await runtime.wait([implementerSpawned.agentId], {
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });
    attempts.push(implementer!);

    let accepted = implementer!.status === "completed";
    if (this.#options.gate) {
      const gateResult = await this.#options.gate(implementer!, task);
      const evaluation = runtime.recordEvaluation(
        {
          targetId: task.taskId,
          outcome: gateResult.outcome,
          source: "test",
          ...(gateResult.criterionRef === undefined ? {} : { criterionRef: gateResult.criterionRef }),
          evidenceRefs: gateResult.evidenceRefs ?? implementer!.evidence ?? [],
          evaluatorId: "context-distillation-gate",
          ...(gateResult.note === undefined ? {} : { note: gateResult.note }),
        },
        { taskId: task.taskId, resourceId: this.#options.implementerResourceId },
      );
      evaluations.push(evaluation);
      accepted = implementer!.status === "completed" && gateResult.outcome === "pass" && gateResult.acceptableRisk;
    }

    return {
      policy: this.name,
      accepted,
      finalAgent: implementer!,
      attempts,
      evaluations,
      metadata: {
        ...(contextPackId === undefined ? {} : { contextPackId }),
      },
    };
  }
}
