import type { ArtifactRef } from "../context/context-pack.ts";
import type { Evaluation } from "../telemetry/evaluation.ts";
import type { TraceEvent } from "../telemetry/trace.ts";
import type { MemoryAccessContext } from "./provenance.ts";
import type { MemoryStore } from "./store.ts";

export interface DeterministicIndexerOptions {
  store: MemoryStore;
  projectId: string;
  tracePath?: string;
  /** Opt-in bounded passive queue used by production/daily paths. */
  asyncPassive?: boolean;
  queueMax?: number;
  batchLimit?: number;
  retryDelaysMs?: readonly number[];
}

interface PassiveTask {
  run: () => void;
}

export interface PassiveIndexMetrics {
  attempted: number;
  completed: number;
  failed: number;
  dropped: number;
  queued: number;
  batches: number;
  retries: number;
  maxLagMs: number;
  lastError?: string;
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
  readonly #asyncPassive: boolean;
  readonly #queueMax: number;
  readonly #batchLimit: number;
  readonly #retryDelaysMs: readonly number[];
  #queue: Array<PassiveTask & { enqueuedAt: number }> = [];
  #draining: Promise<void> | undefined;
  #timer?: ReturnType<typeof setTimeout>;
  #metrics: PassiveIndexMetrics = {
    attempted: 0, completed: 0, failed: 0, dropped: 0, queued: 0,
    batches: 0, retries: 0, maxLagMs: 0,
  };

  constructor(options: DeterministicIndexerOptions) {
    this.#store = options.store;
    this.#projectId = options.projectId;
    if (options.tracePath !== undefined) this.#tracePath = options.tracePath;
    this.#asyncPassive = options.asyncPassive === true;
    this.#queueMax = Math.max(1, options.queueMax ?? 1024);
    this.#batchLimit = Math.max(1, options.batchLimit ?? 32);
    this.#retryDelaysMs = options.retryDelaysMs ?? [50, 150, 450];
  }

  metrics(): PassiveIndexMetrics {
    return { ...this.#metrics, queued: this.#queue.length };
  }

  #enqueue(task: () => void): void {
    this.#metrics.attempted += 1;
    if (this.#queue.length >= this.#queueMax) {
      this.#metrics.dropped += 1;
      this.#metrics.lastError = "passive_queue_full";
      return;
    }
    this.#queue.push({ run: task, enqueuedAt: Date.now() });
    this.#scheduleDrain();
  }

  #scheduleDrain(): void {
    if (this.#draining || this.#timer !== undefined) return;
    const timer = setTimeout(() => {
      this.#timer = undefined;
      void this.drainPassive();
    }, 0);
    timer.unref?.();
    this.#timer = timer;
  }

  /** Drain queued passive indexing work. Bounded retries use delays outside
   * transactions; non-lock failures are recorded and never propagated. */
  async drainPassive(): Promise<void> {
    if (this.#draining) return this.#draining;
    this.#draining = (async () => {
      while (this.#queue.length > 0) {
        const batch = this.#queue.splice(0, this.#batchLimit);
        this.#metrics.batches += 1;
        let failedTasks: Array<PassiveTask & { enqueuedAt: number }> = [];
        try {
          // Run each task's existing transaction atomically; a lock failure is
          // retried as a batch after a delay outside the transaction.
          for (const task of batch) task.run();
          for (const task of batch) {
            this.#metrics.completed += 1;
            const lag = Date.now() - task.enqueuedAt;
            if (lag > this.#metrics.maxLagMs) this.#metrics.maxLagMs = lag;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/locked|busy/i.test(message)) {
            failedTasks = batch;
          } else {
            this.#metrics.failed += batch.length;
            this.#metrics.lastError = error instanceof Error ? error.name : "unknown";
          }
        }
        if (failedTasks.length > 0) {
          let done = false;
          for (let attempt = 0; attempt < this.#retryDelaysMs.length && !done; attempt += 1) {
            const delay = this.#retryDelaysMs[attempt] ?? 450;
            await new Promise(resolve => {
              const timer = setTimeout(resolve, delay);
              timer.unref?.();
            });
            this.#metrics.retries += 1;
            try {
              for (const task of failedTasks) task.run();
              for (const task of failedTasks) {
                this.#metrics.completed += 1;
                const lag = Date.now() - task.enqueuedAt;
                if (lag > this.#metrics.maxLagMs) this.#metrics.maxLagMs = lag;
              }
              done = true;
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if (!/locked|busy/i.test(message)) {
                this.#metrics.failed += failedTasks.length;
                this.#metrics.lastError = error instanceof Error ? error.name : "unknown";
                done = true;
              }
            }
          }
          if (!done) {
            this.#metrics.failed += failedTasks.length;
            this.#metrics.lastError = "passive_index_lock_timeout";
          }
        }
      }
    })().finally(() => { this.#draining = undefined; });
    return this.#draining;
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
    if (this.#asyncPassive) {
      const snapshot = structuredClone(event);
      this.#enqueue(() => this.#indexTraceEventNow(snapshot));
      return;
    }
    this.#indexTraceEventNow(event);
  }

  #indexTraceEventNow(event: TraceEvent): void {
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
    if (this.#asyncPassive) {
      const snapshot = structuredClone(artifact);
      this.#enqueue(() => this.#store.upsertArtifactIndex(snapshot, this.#projectId));
      return;
    }
    this.#store.upsertArtifactIndex(artifact, this.#projectId);
  }

  indexEvaluation(
    evaluation: Evaluation,
    context?: { sessionId?: string; resourceId?: string },
  ): void {
    if (this.#asyncPassive) {
      const evalSnapshot = structuredClone(evaluation);
      const ctxSnapshot = context ? { ...context } : undefined;
      this.#enqueue(() => this.#indexEvaluationNow(evalSnapshot, ctxSnapshot));
      return;
    }
    this.#indexEvaluationNow(evaluation, context);
  }

  #indexEvaluationNow(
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
