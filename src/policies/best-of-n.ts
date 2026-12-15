import type { ComputeRuntime, AgentView } from "../runtime/agent-manager.ts";
import type { Effort } from "../runtime/executor.ts";
import type { Evaluation } from "../telemetry/evaluation.ts";
import type { ComputePolicy, PolicyExecutionResult, PolicyTaskInput, VerificationGate } from "./types.ts";

export interface BestOfNPolicyOptions {
  candidateResourceId: string;
  n: number;
  gate: VerificationGate;
  judgeResourceId?: string;
  candidateEffort?: Effort;
  judgeEffort?: Effort;
}

/**
 * Optional Best-of-N Policy (DESIGN §9.4):
 * Generates N parallel candidates in isolated workspaces, filters deterministically first,
 * and consults a judge model only when multiple verified candidates remain.
 */
export class BestOfNPolicy implements ComputePolicy {
  readonly name = "best_of_n";
  readonly #options: BestOfNPolicyOptions;

  constructor(options: BestOfNPolicyOptions) {
    if (!Number.isInteger(options.n) || options.n < 1) {
      throw new Error(`BestOfNPolicy requires n >= 1, got ${options.n}`);
    }
    this.#options = options;
  }

  async run(runtime: ComputeRuntime, task: PolicyTaskInput): Promise<PolicyExecutionResult> {
    const spawnedIds: string[] = [];
    for (let i = 0; i < this.#options.n; i++) {
      const view = runtime.spawn({
        resourceId: this.#options.candidateResourceId,
        objective: task.objective,
        workspace: task.workspace ?? "isolated",
        ...(task.tools === undefined ? {} : { tools: task.tools }),
        ...(this.#options.candidateEffort ?? task.effort
          ? { effort: this.#options.candidateEffort ?? task.effort }
          : {}),
        taskId: task.taskId,
        ...(task.signal === undefined ? {} : { signal: task.signal }),
      });
      spawnedIds.push(view.agentId);
    }

    const candidates = await runtime.wait(spawnedIds, {
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });

    const evaluations: Evaluation[] = [];
    const passing: AgentView[] = [];

    for (const candidate of candidates) {
      const gateResult = await this.#options.gate(candidate, task);
      const evaluation = runtime.recordEvaluation(
        {
          targetId: candidate.agentId,
          outcome: gateResult.outcome,
          source: "test",
          ...(gateResult.criterionRef === undefined ? {} : { criterionRef: gateResult.criterionRef }),
          evidenceRefs: gateResult.evidenceRefs ?? candidate.evidence ?? [],
          evaluatorId: "best-of-n-gate",
          ...(gateResult.note === undefined ? {} : { note: gateResult.note }),
        },
        { taskId: task.taskId, resourceId: candidate.resourceId },
      );
      evaluations.push(evaluation);
      if (candidate.status === "completed" && gateResult.outcome === "pass" && gateResult.acceptableRisk) {
        passing.push(candidate);
      }
    }

    if (passing.length === 0) {
      return {
        policy: this.name,
        accepted: false,
        finalAgent: candidates[0]!,
        attempts: candidates,
        evaluations,
        metadata: { candidateCount: candidates.length, passingCount: 0, judgeInvoked: false },
      };
    }

    if (passing.length === 1 || !this.#options.judgeResourceId) {
      return {
        policy: this.name,
        accepted: true,
        finalAgent: passing[0]!,
        attempts: candidates,
        evaluations,
        metadata: { candidateCount: candidates.length, passingCount: passing.length, judgeInvoked: false },
      };
    }

    const judgePrompt = [
      `Select the best passing candidate index (0 to ${passing.length - 1}) for task: ${task.objective}`,
      "Reply with ONLY the integer index on the first line.",
      ...passing.map(
        (c, idx) =>
          `\nCandidate ${idx} (agent=${c.agentId}, artifacts=${(c.artifacts ?? []).join(",")}):\n${c.summary ?? "(empty summary)"}`,
      ),
    ].join("\n");

    const judgement = await runtime.consult({
      resourceId: this.#options.judgeResourceId,
      prompt: judgePrompt,
      ...(this.#options.judgeEffort === undefined ? {} : { effort: this.#options.judgeEffort }),
      taskId: task.taskId,
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    });

    const match = /\b(\d+)\b/.exec(judgement.summary);
    const chosenIdx = match ? Number(match[1]) : 0;
    const selected = passing[chosenIdx >= 0 && chosenIdx < passing.length ? chosenIdx : 0]!;

    const judgeEval = runtime.recordEvaluation(
      {
        targetId: selected.agentId,
        outcome: "pass",
        source: "judge",
        evidenceRefs: [`trace:${judgement.traceId}:${judgement.spanId}`],
        evaluatorId: this.#options.judgeResourceId,
        note: `Selected candidate ${selected.agentId} out of ${passing.length} verified candidates`,
      },
      { taskId: task.taskId, resourceId: this.#options.judgeResourceId },
    );
    evaluations.push(judgeEval);

    return {
      policy: this.name,
      accepted: true,
      finalAgent: selected,
      attempts: candidates,
      evaluations,
      metadata: {
        candidateCount: candidates.length,
        passingCount: passing.length,
        judgeInvoked: true,
        judgeSpanId: judgement.spanId,
      },
    };
  }
}
