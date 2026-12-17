import type { ArtifactRef } from "../context/context-pack.ts";
import type { Evaluation } from "../telemetry/evaluation.ts";
import type { TraceEvent } from "../telemetry/trace.ts";
import type { MemoryAccessContext } from "./provenance.ts";
import type { MemoryStore } from "./store.ts";

export interface DeterministicIndexerOptions {
  store: MemoryStore;
  projectId: string;
  tracePath?: string;
}

/**
 * Deterministically indexes runtime trace events, artifacts, and independent evaluations
 * into SQLite event/artifact/evaluation tables and trusted `observation` records (DESIGN §15.5).
 * Never invokes any LLM and never duplicates raw JSONL logs.
 */
export class DeterministicIndexer {
  readonly #store: MemoryStore;
  readonly #projectId: string;
  readonly #tracePath?: string;

  constructor(options: DeterministicIndexerOptions) {
    this.#store = options.store;
    this.#projectId = options.projectId;
    if (options.tracePath !== undefined) this.#tracePath = options.tracePath;
  }

  #runtimeAccess(sessionId?: string): MemoryAccessContext {
    return {
      actorType: "runtime",
      actorId: "adaptive-pi-runtime",
      projectId: this.#projectId,
      ...(sessionId === undefined ? {} : { sessionId }),
      allowObservations: true,
    };
  }

  indexTraceEvent(event: TraceEvent): void {
    this.#store.upsertEventIndex(event, {
      projectId: this.#projectId,
      ...(this.#tracePath === undefined ? {} : { tracePath: this.#tracePath }),
    });

    // Only materialize finalized compute/control/evaluation events as searchable observation records
    // to keep memory compact and avoid flooding FTS with transient 'running' or memory-read spans.
    if (event.status === "running") return;
    if (event.type.startsWith("memory_")) return;
    if (event.type === "evaluation") return; // Indexed directly via indexEvaluation().

    const obsId = `obs:span:${event.spanId}`;
    if (this.#store.getByIdUnsafe(obsId)) return;

    const md = event.metadata ?? {};
    const durationMs =
      event.usage?.durationMs ??
      (event.endedAt !== undefined ? Math.max(0, event.endedAt - event.startedAt) : undefined);
    const parts = [
      `event=${event.type}`,
      `status=${event.status}`,
      ...(event.resourceId ? [`resource=${event.resourceId}`] : []),
      ...(typeof md.effort === "string" ? [`effort=${md.effort}`] : []),
      ...(typeof md.workspace === "string" ? [`workspace=${md.workspace}`] : []),
      ...(typeof md.failureCategory === "string" ? [`failureCategory=${md.failureCategory}`] : []),
      ...(durationMs !== undefined ? [`durationMs=${durationMs}`] : []),
      ...(event.usage?.totalTokens !== undefined ? [`totalTokens=${event.usage.totalTokens}`] : []),
      ...(md.usageIncomplete === true ? ["usageIncomplete=true"] : []),
    ];

    const sessionId = typeof md.sessionId === "string" ? md.sessionId : undefined;
    const evidenceRefs = [
      `trace:${event.traceId}:${event.spanId}`,
      ...(event.artifactRefs ?? []),
    ];

    this.#store.write(
      {
        id: obsId,
        kind: "observation",
        content: parts.join(" | "),
        epistemicStatus: "observed",
        eventRef: `trace:${event.traceId}:${event.spanId}`,
        evidenceRefs,
        scope: {
          projectId: this.#projectId,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(event.resourceId === undefined ? {} : { resourceId: event.resourceId }),
        },
        createdAt: event.endedAt ?? event.startedAt,
        metadata: {
          traceId: event.traceId,
          spanId: event.spanId,
          taskId: event.taskId,
          type: event.type,
          status: event.status,
          ...(this.#tracePath === undefined ? {} : { tracePath: this.#tracePath }),
        },
      },
      this.#runtimeAccess(sessionId),
    );
  }

  indexArtifact(artifact: ArtifactRef): void {
    this.#store.upsertArtifactIndex(artifact, this.#projectId);
  }

  indexEvaluation(
    evaluation: Evaluation,
    context?: { sessionId?: string; resourceId?: string },
  ): void {
    this.#store.upsertEvaluation(evaluation, {
      projectId: this.#projectId,
      ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
      ...(context?.resourceId === undefined ? {} : { resourceId: context.resourceId }),
    });

    const obsId = `obs:eval:${evaluation.id}`;
    if (this.#store.getByIdUnsafe(obsId)) return;

    const parts = [
      `evaluation target=${evaluation.targetId}`,
      `outcome=${evaluation.outcome}`,
      `source=${evaluation.source}`,
      ...(evaluation.artifactRevision ? [`revision=${evaluation.artifactRevision}`] : []),
      ...(evaluation.artifactDigest ? [`worktree=${evaluation.artifactDigest.slice(0, 8)}`] : []),
      ...(evaluation.checkSource ? [`checkSource=${evaluation.checkSource}`] : []),
      ...(evaluation.failureKind ? [`failureKind=${evaluation.failureKind}`] : []),
      ...(evaluation.criterionRef ? [`criterion=${evaluation.criterionRef}`] : []),
      ...(context?.resourceId ? [`resource=${context.resourceId}`] : []),
      ...(evaluation.note ? [`note=${evaluation.note}`] : []),
    ];

    this.#store.write(
      {
        id: obsId,
        kind: "observation",
        content: parts.join(" | "),
        epistemicStatus: evaluation.source === "self" ? "reported" : "observed",
        eventRef: `evaluation:${evaluation.id}`,
        evidenceRefs: [`evaluation:${evaluation.id}`, ...evaluation.evidenceRefs],
        scope: {
          projectId: this.#projectId,
          ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
          ...(context?.resourceId === undefined ? {} : { resourceId: context.resourceId }),
        },
        createdAt: evaluation.observedAt,
        metadata: {
          evaluationId: evaluation.id,
          targetId: evaluation.targetId,
          outcome: evaluation.outcome,
          source: evaluation.source,
        },
      },
      this.#runtimeAccess(context?.sessionId),
    );
  }
}
