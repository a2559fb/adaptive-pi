import { randomUUID } from "node:crypto";
import { formatContextPackBrief, isProviderAllowed, type ArtifactStore } from "../context/context-pack.ts";
import {
  AgentNotFoundError,
  CancelledError,
  ControlConflictError,
  PermissionError,
  ResourceUnavailableError,
  RuntimeError,
  TimeoutError,
} from "../errors.ts";
import { RuntimeBudget, type BudgetReservation, type BudgetSnapshot, type RuntimeConstraints } from "../resources/budget.ts";
import { classifyFailure, type FailureClassification } from "../resources/provider-status.ts";
import type { ComputeResource, ResourceRegistry } from "../resources/registry.ts";
import { createEvaluation, type CreateEvaluationInput, type Evaluation } from "../telemetry/evaluation.ts";
import { receiptUsage, type InferenceBinding, type InferenceReceipt } from "../telemetry/inference.ts";
import type { TraceEvent, TraceRecorder } from "../telemetry/trace.ts";
import { mergeUsage, type UsageRecord } from "../telemetry/usage.ts";
import type {
  AgentMessageChannel,
  ComputeExecutor,
  Effort,
  MessageDeliveryMode,
  SpawnContextSpec,
  WorkspaceMode,
} from "./executor.ts";
import {
  TaskControlManager,
  type HandoffCheckpoint,
  type HandoffRequest,
  type HandoffResult,
  type HandoffReturnBlockedReason,
  type HandoffReturnOutcome,
  type HandoffReturnPolicy,
  type HandoffReturnRequest,
  type PendingHandoffReturn,
  type TaskControlState,
} from "./handoff.ts";
import type { PeerMailboxCoordinator } from "./peer-mailbox.ts";
import type { EnvelopeReservation, TaskEnvelopeTracker } from "./task-envelope.ts";

export type AgentStatus = "running" | "completed" | "failed" | "blocked" | "cancelled" | "timeout";

export interface ConsultRequest extends InferenceBinding {
  resourceId: string;
  prompt: string;
  systemPrompt?: string;
  effort?: Effort;
  maxTokens?: number;
  timeoutMs?: number;
  taskId?: string;
  sessionId?: string;
  agentId?: string;
  signal?: AbortSignal;
}

export interface ConsultResult {
  traceId: string;
  spanId: string;
  resourceId: string;
  summary: string;
  usage: UsageRecord;
}

export interface SpawnRequest {
  resourceId: string;
  objective: string;
  workspace?: WorkspaceMode;
  tools?: string[];
  allowNetwork?: boolean;
  effort?: Effort;
  context?: SpawnContextSpec;
  limits?: { maxRequests?: number; maxTokens?: number; timeoutMs?: number };
  taskId?: string;
  sessionId?: string;
  parentSpanId?: string;
  signal?: AbortSignal;
}

export interface AgentView {
  agentId: string;
  traceId: string;
  spanId: string;
  resourceId: string;
  status: AgentStatus;
  sessionId?: string;
  startedAt: number;
  endedAt?: number;
  summary?: string;
  artifacts?: string[];
  evidence?: string[];
  unresolvedIssues?: string[];
  usage?: UsageRecord;
  usageIncomplete?: boolean;
  /** Requests whose token usage could not be attributed (their cost is not imputed). */
  unknownUsageRequests?: number;
  errorCode?: string;
  failureCategory?: string;
}

export interface SendMessageResult {
  agentId: string;
  delivered: boolean;
  mode: MessageDeliveryMode;
  sentAt: number;
}

export interface SetEffortResult {
  previousEffort?: Effort;
  effort: Effort;
  appliedAt: number;
}

export interface ComputeRuntimeOptions {
  registry: ResourceRegistry;
  executor: ComputeExecutor;
  trace: TraceRecorder;
  constraints?: RuntimeConstraints;
  envelope?: TaskEnvelopeTracker;
  artifacts?: ArtifactStore;
  control?: TaskControlManager;
  recoveryLimit?: number;
  now?: () => number;
  /** Optional host hook to apply thinking/effort changes on the active controller session. */
  onSetEffort?: (effort: Effort) => Effort | undefined | Promise<Effort | undefined>;
  /** Optional host hook to validate whether a requested returnPolicy is supported in this host/mode. */
  validateHandoffPolicy?: (policy: HandoffReturnPolicy, request: HandoffRequest) => void;
  /** Optional host hook to switch the active controller during a transactional handoff. */
  onHandoff?: (
    targetResource: ComputeResource,
    checkpoint: HandoffCheckpoint,
    request: HandoffRequest,
  ) => Promise<void>;
  /** Optional host hook to switch the active controller back during an automatic handoff return. */
  onHandoffReturn?: (
    targetResource: ComputeResource,
    pending: PendingHandoffReturn,
    checkpoint: HandoffCheckpoint,
  ) => Promise<void>;
  /** Live host ACL for both initial transfer and automatic return. */
  isReturnResourceAuthorized?: (resourceId: string) => boolean;
  /** Optional hook to resolve authorized memory references for spawn context. */
  resolveMemoryRef?: (id: string, targetResource: ComputeResource) => string | undefined;
  /** Optional observer invoked whenever a trace event is appended (e.g., Memory deterministic indexer). */
  onTraceEvent?: (event: TraceEvent) => void;
  /** Optional observer invoked whenever an independent evaluation signal is recorded. */
  onEvaluation?: (evaluation: Evaluation) => void;
  /** Optional observer invoked whenever settled child usage is finalized (e.g., pi.appendUsage). */
  onChildUsage?: (resource: ComputeResource, usage: UsageRecord, kind: "consult" | "spawn") => void;
  /** Optional v1.1 bounded peer mailbox coordinator (off by default). */
  peerMailbox?: PeerMailboxCoordinator;
  /** When true, handoff cancels and seals all active child agents before committing control switch (v1.1 §2.2). */
  cancelAndSealChildrenBeforeTransfer?: boolean;
  /** When true, blocks legacy steer/followUp/partial-summary side channels (v1.1 §2.2). */
  disableSideChannels?: boolean;
  /** When true, prohibits spawning new child agents after a handoff upgrade commits (v1.1 §3.2). */
  prohibitPostUpgradeSpawn?: boolean;
  /** When true, prohibits further voluntary handoff transfers after an upgrade commits (v1.1 §3.2). */
  prohibitFurtherVoluntaryTransfers?: boolean;
}

interface ManagedAgent {
  readonly taskId: string;
  view: AgentView;
  controller: AbortController;
  done: Promise<void>;
  timedOut: boolean;
  channel?: AgentMessageChannel;
}

export class ComputeRuntime {
  readonly budget: RuntimeBudget;
  readonly envelope?: TaskEnvelopeTracker;
  readonly control: TaskControlManager;
  readonly artifacts?: ArtifactStore;
  readonly peerMailbox?: PeerMailboxCoordinator;
  readonly #registry: ResourceRegistry;
  readonly #executor: ComputeExecutor;
  readonly #trace: TraceRecorder;
  readonly #now: () => number;
  readonly #agents = new Map<string, ManagedAgent>();
  readonly #evaluations: Evaluation[] = [];
  readonly #onSetEffort?: ComputeRuntimeOptions["onSetEffort"];
  readonly #validateHandoffPolicy?: ComputeRuntimeOptions["validateHandoffPolicy"];
  readonly #onHandoff?: ComputeRuntimeOptions["onHandoff"];
  readonly #onHandoffReturn?: ComputeRuntimeOptions["onHandoffReturn"];
  readonly #isReturnResourceAuthorized?: ComputeRuntimeOptions["isReturnResourceAuthorized"];
  readonly #resolveMemoryRef?: ComputeRuntimeOptions["resolveMemoryRef"];
  readonly #onTraceEvent?: ComputeRuntimeOptions["onTraceEvent"];
  readonly #onEvaluation?: ComputeRuntimeOptions["onEvaluation"];
  readonly #onChildUsage?: ComputeRuntimeOptions["onChildUsage"];
  readonly #cancelAndSealChildrenBeforeTransfer: boolean;
  readonly #disableSideChannels: boolean;
  readonly #prohibitPostUpgradeSpawn: boolean;
  readonly #prohibitFurtherVoluntaryTransfers: boolean;
  readonly #upgradedTasks = new Set<string>();
  #currentEffort?: Effort;

  constructor(options: ComputeRuntimeOptions) {
    this.#registry = options.registry;
    this.#executor = options.executor;
    this.#trace = options.trace;
    this.#now = options.now ?? Date.now;
    this.control =
      options.control ??
      new TaskControlManager({
        now: this.#now,
        ...(options.recoveryLimit === undefined ? {} : { recoveryLimit: options.recoveryLimit }),
      });
    if (options.envelope) this.envelope = options.envelope;
    if (options.artifacts) this.artifacts = options.artifacts;
    if (options.peerMailbox) this.peerMailbox = options.peerMailbox;
    this.#cancelAndSealChildrenBeforeTransfer = options.cancelAndSealChildrenBeforeTransfer ?? false;
    this.#disableSideChannels = options.disableSideChannels ?? false;
    this.#prohibitPostUpgradeSpawn = options.prohibitPostUpgradeSpawn ?? false;
    this.#prohibitFurtherVoluntaryTransfers = options.prohibitFurtherVoluntaryTransfers ?? false;
    if (options.onSetEffort) this.#onSetEffort = options.onSetEffort;
    if (options.validateHandoffPolicy) this.#validateHandoffPolicy = options.validateHandoffPolicy;
    if (options.onHandoff) this.#onHandoff = options.onHandoff;
    if (options.onHandoffReturn) this.#onHandoffReturn = options.onHandoffReturn;
    if (options.isReturnResourceAuthorized) this.#isReturnResourceAuthorized = options.isReturnResourceAuthorized;
    if (options.resolveMemoryRef) this.#resolveMemoryRef = options.resolveMemoryRef;
    if (options.onTraceEvent) this.#onTraceEvent = options.onTraceEvent;
    if (options.onEvaluation) this.#onEvaluation = options.onEvaluation;
    if (options.onChildUsage) this.#onChildUsage = options.onChildUsage;
    this.budget = new RuntimeBudget(
      options.constraints ?? {
        maxConcurrency: 4,
        maxRequests: 64,
        maxAgents: 16,
        maxRecursion: 0,
        defaultTimeoutMs: 120_000,
      },
    );
  }

  listResources(): ComputeResource[] {
    const envSnap = this.envelope?.snapshot();
    return this.#registry.list().map((resource) => {
      const projected: ComputeResource = {
        ...resource,
        availability: {
          ...resource.availability,
          concurrencyLimit: this.budget.constraints.maxConcurrency,
          availableSlots: Math.max(0, this.budget.constraints.maxConcurrency - this.budget.active),
        },
      };
      // Truthfully reflect active per-resource TaskEnvelope limits when quota isn't explicitly overridden.
      const rLim = envSnap?.limits.resourceLimits?.[resource.id];
      if (rLim && !projected.quota.simulated) {
        const rUse = envSnap.byResource[resource.id];
        if (rLim.maxNonCachedTokens !== undefined) {
          const remaining = Math.max(0, rLim.maxNonCachedTokens - (rUse?.nonCachedTokens ?? 0));
          const ratio = rLim.maxNonCachedTokens > 0 ? remaining / rLim.maxNonCachedTokens : 0;
          projected.quota = {
            type: "token",
            remaining,
            status: remaining <= 0 ? "exhausted" : ratio <= 0.25 ? "scarce" : "limited",
            confidence: (rUse?.unknownTokenEvents ?? 0) > 0 ? "estimated" : "exact",
          };
        } else if (rLim.maxTotalTokens !== undefined) {
          const remaining = Math.max(0, rLim.maxTotalTokens - (rUse?.totalTokens ?? 0));
          const ratio = rLim.maxTotalTokens > 0 ? remaining / rLim.maxTotalTokens : 0;
          projected.quota = {
            type: "token",
            remaining,
            status: remaining <= 0 ? "exhausted" : ratio <= 0.25 ? "scarce" : "limited",
            confidence: (rUse?.unknownTokenEvents ?? 0) > 0 ? "estimated" : "exact",
          };
        } else if (rLim.maxRequests !== undefined) {
          const remaining = Math.max(0, rLim.maxRequests - (rUse?.requests ?? 0));
          const ratio = rLim.maxRequests > 0 ? remaining / rLim.maxRequests : 0;
          projected.quota = {
            type: "request",
            remaining,
            status: remaining <= 0 ? "exhausted" : ratio <= 0.25 ? "scarce" : "limited",
            confidence: "exact",
          };
        }
      }
      return projected;
    });
  }

  recordResourceLatency(resourceId: string, durationMs: number | undefined): void {
    this.#registry.recordLatency(resourceId, durationMs);
  }

  recordResourceFailure(resourceId: string, failure: FailureClassification): void {
    this.#registry.recordFailure(resourceId, failure);
  }

  revokeResource(resourceId: string): boolean {
    return this.#registry.unregister(resourceId);
  }

  stats(): BudgetSnapshot {
    return this.budget.snapshot();
  }

  recordExternalEvent(event: Omit<TraceEvent, "traceId" | "spanId"> & { traceId?: string; spanId?: string }): TraceEvent {
    const full: TraceEvent = {
      traceId: event.traceId ?? randomUUID(),
      spanId: event.spanId ?? randomUUID(),
      ...event,
    };
    this.#emitTrace(full);
    return full;
  }

  recordEvaluation(input: CreateEvaluationInput, context?: { taskId?: string; resourceId?: string; sessionId?: string }): Evaluation {
    const evaluation = createEvaluation({ ...input, observedAt: input.observedAt ?? this.#now() });
    this.#evaluations.push(evaluation);
    this.#onEvaluation?.(structuredClone(evaluation));
    this.#emitTrace({
      traceId: randomUUID(),
      spanId: randomUUID(),
      taskId: context?.taskId ?? evaluation.targetId,
      ...(context?.resourceId === undefined ? {} : { resourceId: context.resourceId }),
      type: "evaluation",
      startedAt: evaluation.observedAt,
      endedAt: evaluation.observedAt,
      status: evaluation.outcome,
      artifactRefs: evaluation.evidenceRefs,
      metadata: {
        evaluationId: evaluation.id,
        targetId: evaluation.targetId,
        source: evaluation.source,
        ...(evaluation.artifactRevision === undefined ? {} : { artifactRevision: evaluation.artifactRevision }),
        ...(evaluation.artifactDigest === undefined ? {} : { artifactDigest: evaluation.artifactDigest }),
        ...(evaluation.checkerDigest === undefined ? {} : { checkerDigest: evaluation.checkerDigest }),
        ...(evaluation.checkSource === undefined ? {} : { checkSource: evaluation.checkSource }),
        ...(evaluation.executed === undefined ? {} : { executed: evaluation.executed }),
        ...(evaluation.exitCode === undefined ? {} : { exitCode: evaluation.exitCode }),
        ...(evaluation.failureKind === undefined ? {} : { failureKind: evaluation.failureKind }),
        ...(evaluation.coverageScope === undefined ? {} : { coverageScope: evaluation.coverageScope }),
        ...(evaluation.criterionRef === undefined ? {} : { criterionRef: evaluation.criterionRef }),
        ...(evaluation.evaluatorId === undefined ? {} : { evaluatorId: evaluation.evaluatorId }),
        ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
      },
    });
    return structuredClone(evaluation);
  }

  listEvaluations(targetId?: string): Evaluation[] {
    const items = targetId === undefined ? this.#evaluations : this.#evaluations.filter((e) => e.targetId === targetId);
    return items.map((e) => structuredClone(e));
  }

  getControlState(taskId: string): TaskControlState {
    return this.control.getState(taskId);
  }

  async setNextEffort(
    effort: Effort,
    context?: { taskId?: string; resourceId?: string; sessionId?: string },
  ): Promise<SetEffortResult> {
    const startedAt = this.#now();
    const previousFromHook = this.#onSetEffort ? await this.#onSetEffort(effort) : undefined;
    const previousEffort = previousFromHook ?? this.#currentEffort;
    this.#currentEffort = effort;
    const appliedAt = this.#now();
    this.#emitTrace({
      traceId: randomUUID(),
      spanId: randomUUID(),
      taskId: context?.taskId ?? "local",
      ...(context?.resourceId === undefined ? {} : { resourceId: context.resourceId }),
      type: "effort_change",
      startedAt,
      endedAt: appliedAt,
      status: "completed",
      metadata: {
        ...(previousEffort === undefined ? {} : { previousEffort }),
        effort,
        ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
      },
    });
    return {
      ...(previousEffort === undefined ? {} : { previousEffort }),
      effort,
      appliedAt,
    };
  }

  async handoff(
    request: HandoffRequest,
    context?: { sessionId?: string; parentSpanId?: string },
  ): Promise<HandoffResult> {
    assertNonEmpty(request.objective, "objective");
    assertNonEmpty(request.taskId, "taskId");
    const policy: HandoffReturnPolicy = request.returnPolicy ?? "explicit";
    if (this.#validateHandoffPolicy) {
      this.#validateHandoffPolicy(policy, request);
    }
    if (this.#prohibitFurtherVoluntaryTransfers && this.#upgradedTasks.has(request.taskId)) {
      throw new ControlConflictError("Further voluntary handoff transfers are prohibited after post-upgrade lock");
    }
    const targetResource = this.#resolveResource(request.targetResourceId);
    if (request.returnToResourceId) {
      this.#resolveResource(request.returnToResourceId);
    }
    // Handoff shares the active global TaskEnvelope and never resets budget or deadline (§5.4).
    const assertTransferAllowed = () => {
      if (this.#prohibitFurtherVoluntaryTransfers && this.#isReturnResourceAuthorized && !this.#isReturnResourceAuthorized(targetResource.id)) {
        throw new PermissionError("Handoff target is no longer authorized");
      }
      this.envelope?.assertWithinLimits(targetResource.id, "root");
    };
    assertTransferAllowed();
    // Unified cross-provider access control on handoff contextPack & artifactRefs (v0.7, §10.2).
    if (request.contextPackId) {
      const pack = this.artifacts?.getContextPack(request.contextPackId);
      if ((!pack && this.#prohibitFurtherVoluntaryTransfers) || (pack && !isProviderAllowed(pack.allowedProviders, targetResource.provider))) {
        throw new PermissionError(
          `ContextPack '${request.contextPackId}' cannot be transferred to provider '${targetResource.provider}'`,
        );
      }
    }
    if (request.artifactRefs && request.artifactRefs.length > 0) {
      for (const refId of request.artifactRefs) {
        const art = this.artifacts?.getArtifact(refId);
        if ((!art && this.#prohibitFurtherVoluntaryTransfers) || (art && !isProviderAllowed(art.allowedProviders, targetResource.provider))) {
          throw new PermissionError(
            `Artifact '${refId}' cannot be transferred to provider '${targetResource.provider}'`,
          );
        }
      }
    }
    const startedAt = this.#now();
    const traceId = randomUUID();
    const spanId = randomUUID();
    let sealedChildren: AgentView[] = [];

    try {
      const result = await this.control.transfer(request, this.stats(), async (checkpoint) => {
        if (this.#cancelAndSealChildrenBeforeTransfer) {
          sealedChildren = await this.cancelActiveChildrenForTask(request.taskId);
          assertTransferAllowed();
        }
        if (this.#prohibitFurtherVoluntaryTransfers && this.envelope) {
          // A positive residual balance need not cover even the first request.
          const check = this.envelope.reserveModelRequest(targetResource, "root");
          this.envelope.releaseReservation(check);
        }
        if (this.artifacts) {
          this.artifacts.writeTextArtifact({
            id: `checkpoint:${checkpoint.checkpointId}`,
            kind: "checkpoint",
            filename: `checkpoint-${checkpoint.checkpointId}.json`,
            content: JSON.stringify(checkpoint, null, 2),
            taskId: request.taskId,
            ...(checkpoint.repositoryRevision === undefined ? {} : { revision: checkpoint.repositoryRevision }),
            ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
          });
        }
        if (this.#onHandoff) {
          await this.#onHandoff(targetResource, checkpoint, request);
        }
      });

      if (this.peerMailbox) {
        this.peerMailbox.advanceControlVersion(request.taskId, result.controlVersion, {
          rootResourceId: targetResource.id,
          rootProvider: targetResource.provider,
        });
      }
      if (this.#prohibitPostUpgradeSpawn || this.#prohibitFurtherVoluntaryTransfers) {
        this.#upgradedTasks.add(request.taskId);
      }

      this.#emitTrace({
        traceId,
        spanId,
        ...(context?.parentSpanId === undefined ? {} : { parentSpanId: context.parentSpanId }),
        taskId: request.taskId,
        resourceId: targetResource.id,
        type: "handoff",
        startedAt,
        endedAt: this.#now(),
        status: "completed",
        artifactRefs: result.checkpoint.artifactRefs,
        metadata: {
          handoffId: result.handoffId,
          checkpointId: result.checkpointId,
          ...(result.fromResourceId === undefined ? {} : { fromResourceId: result.fromResourceId }),
          ...(result.fromEffort === undefined ? {} : { fromEffort: result.fromEffort }),
          toResourceId: result.toResourceId,
          ...(result.targetEffort === undefined ? {} : { targetEffort: result.targetEffort }),
          controlVersion: result.controlVersion,
          returnPolicy: result.returnPolicy,
          ...(result.returnToResourceId === undefined ? {} : { returnToResourceId: result.returnToResourceId }),
          ...(result.returnToEffort === undefined ? {} : { returnToEffort: result.returnToEffort }),
          ...(sealedChildren.length > 0
            ? {
                sealedChildrenCount: sealedChildren.length,
                sealedChildIds: sealedChildren.map((c) => c.agentId),
              }
            : {}),
          ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        },
      });
      return result;
    } catch (error) {
      const classification = classifyFailure(error);
      this.#emitTrace({
        traceId,
        spanId,
        ...(context?.parentSpanId === undefined ? {} : { parentSpanId: context.parentSpanId }),
        taskId: request.taskId,
        resourceId: targetResource.id,
        type: "handoff",
        startedAt,
        endedAt: this.#now(),
        status: "failed",
        metadata: {
          targetResourceId: targetResource.id,
          returnPolicy: policy,
          failureCategory: classification.category,
          ...(errorMetadata(error) ?? {}),
          ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        },
      });
      throw error;
    }
  }

  /**
   * Executes an automatic return transaction (`on_failure` / `on_completion`) back to
   * the pending return resource after re-checking authorization, envelope budget/deadline,
   * cross-provider artifact rules, and at-most-once terminal event deduplication (v1.0 §4).
   */
  async returnHandoff(
    request: HandoffReturnRequest,
    context?: { sessionId?: string; parentSpanId?: string; emitWhenInapplicable?: boolean },
  ): Promise<HandoffReturnOutcome> {
    const startedAt = this.#now();
    const traceId = randomUUID();
    const spanId = randomUUID();
    let resolvedReturnResource: ComputeResource | undefined;

    const outcome = await this.control.executeAutomaticReturn(
      request,
      this.stats(),
      (pending): { ok: true } | { ok: false; reason: HandoffReturnBlockedReason; detail: string } => {
        // 1. Re-check authorization & live resource registry (revocation cannot be bypassed by return).
        if (!this.#registry.has(pending.returnToResourceId)) {
          return {
            ok: false,
            reason: "permission_denied",
            detail: `Return target resource '${pending.returnToResourceId}' is no longer authorized`,
          };
        }
        if (this.#isReturnResourceAuthorized && !this.#isReturnResourceAuthorized(pending.returnToResourceId)) {
          return {
            ok: false,
            reason: "permission_denied",
            detail: `Host authorization revoked for return target '${pending.returnToResourceId}'`,
          };
        }
        const returnResource = this.#registry.get(pending.returnToResourceId);
        if (returnResource.availability.state === "offline") {
          return {
            ok: false,
            reason: "host_rejected",
            detail: `Return target resource '${pending.returnToResourceId}' is offline`,
          };
        }
        // 2. Re-check shared non-resettable TaskEnvelope (global deadline/budget & return target limits).
        if (this.envelope) {
          const check = this.envelope.canResourceProceed(returnResource.id, "root", this.#now());
          if (!check.ok) {
            return {
              ok: false,
              reason: check.reason,
              detail: check.detail,
            };
          }
        }
        // 3. Re-check cross-provider restrictions on any carried contextPack / artifactRefs.
        if (request.contextPackId) {
          const pack = this.artifacts?.getContextPack(request.contextPackId);
          if (pack && !isProviderAllowed(pack.allowedProviders, returnResource.provider)) {
            return {
              ok: false,
              reason: "permission_denied",
              detail: `ContextPack '${request.contextPackId}' cannot be returned to provider '${returnResource.provider}'`,
            };
          }
        }
        if (request.artifactRefs && request.artifactRefs.length > 0) {
          for (const refId of request.artifactRefs) {
            const art = this.artifacts?.getArtifact(refId);
            if (art && !isProviderAllowed(art.allowedProviders, returnResource.provider)) {
              return {
                ok: false,
                reason: "permission_denied",
                detail: `Artifact '${refId}' cannot be returned to provider '${returnResource.provider}'`,
              };
            }
          }
        }
        resolvedReturnResource = returnResource;
        return { ok: true };
      },
      async (pending, checkpoint) => {
        if (this.artifacts) {
          this.artifacts.writeTextArtifact({
            id: `checkpoint:${checkpoint.checkpointId}`,
            kind: "checkpoint",
            filename: `checkpoint-${checkpoint.checkpointId}.json`,
            content: JSON.stringify(checkpoint, null, 2),
            taskId: request.taskId,
            ...(checkpoint.repositoryRevision === undefined ? {} : { revision: checkpoint.repositoryRevision }),
            ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
          });
        }
        const target = resolvedReturnResource ?? this.#registry.get(pending.returnToResourceId);
        if (this.#onHandoffReturn) {
          await this.#onHandoffReturn(target, pending, checkpoint);
        } else if (this.#onHandoff) {
          await this.#onHandoff(target, checkpoint, {
            taskId: request.taskId,
            targetResourceId: target.id,
            objective: pending.originalObjective,
            returnPolicy: "explicit",
            ...(pending.returnToEffort === undefined ? {} : { targetEffort: pending.returnToEffort }),
          });
        }
      },
    );

    if (outcome.returned) {
      if (this.peerMailbox) {
        this.peerMailbox.advanceControlVersion(request.taskId, outcome.controlVersion, {
          rootResourceId: outcome.toResourceId,
          rootProvider: outcome.toResourceId.split("/", 1)[0] ?? "unknown",
        });
      }
      this.#emitTrace({
        traceId,
        spanId,
        ...(context?.parentSpanId === undefined ? {} : { parentSpanId: context.parentSpanId }),
        taskId: request.taskId,
        resourceId: outcome.toResourceId,
        type: "handoff_return",
        startedAt,
        endedAt: this.#now(),
        status: "completed",
        artifactRefs: outcome.checkpoint.artifactRefs,
        metadata: {
          handoffId: outcome.returnHandoffId,
          parentHandoffId: outcome.parentHandoffId,
          checkpointId: outcome.checkpointId,
          fromResourceId: outcome.fromResourceId,
          toResourceId: outcome.toResourceId,
          fromControlVersion: outcome.fromControlVersion,
          controlVersion: outcome.controlVersion,
          returnPolicy: outcome.returnPolicy,
          trigger: outcome.trigger,
          recoveryCount: outcome.recoveryCount,
          ...(outcome.restoredEffort === undefined ? {} : { restoredEffort: outcome.restoredEffort }),
          ...(request.failureReason === undefined ? {} : { failureReason: request.failureReason }),
          ...(request.failureCategory === undefined ? {} : { failureCategory: request.failureCategory }),
          terminalEventKey: request.terminalEventKey,
          ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        },
      });
      return outcome;
    }

    const benignInapplicable = outcome.reason === "no_pending_return" || outcome.reason === "policy_not_triggered";
    if (!benignInapplicable || context?.emitWhenInapplicable === true) {
      this.#emitTrace({
        traceId,
        spanId,
        ...(context?.parentSpanId === undefined ? {} : { parentSpanId: context.parentSpanId }),
        taskId: request.taskId,
        ...(outcome.returnToResourceId === undefined ? {} : { resourceId: outcome.returnToResourceId }),
        type: "handoff_return",
        startedAt,
        endedAt: this.#now(),
        status: outcome.reason === "host_rejected" ? "failed" : "rejected",
        metadata: {
          reason: outcome.reason,
          detail: outcome.detail,
          trigger: request.trigger,
          terminalEventKey: request.terminalEventKey,
          controlVersion: outcome.controlVersion,
          ...(outcome.parentHandoffId === undefined ? {} : { parentHandoffId: outcome.parentHandoffId }),
          ...(outcome.activeControllerId === undefined ? {} : { activeControllerId: outcome.activeControllerId }),
          ...(outcome.returnToResourceId === undefined ? {} : { returnToResourceId: outcome.returnToResourceId }),
          ...(outcome.checkpointId === undefined ? {} : { checkpointId: outcome.checkpointId }),
          ...(request.failureReason === undefined ? {} : { failureReason: request.failureReason }),
          ...(request.failureCategory === undefined ? {} : { failureCategory: request.failureCategory }),
          ...(context?.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        },
      });
    }
    return outcome;
  }

  async consult(request: ConsultRequest): Promise<ConsultResult> {
    assertNonEmpty(request.prompt, "prompt");
    const resource = this.#resolveResource(request.resourceId);
    if (request.signal?.aborted) throw new CancelledError();
    this.envelope?.assertWithinLimits(resource.id, "child");

    const timeoutMs = this.#timeout(request.timeoutMs);
    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    const onExternalAbort = () => {
      externallyAborted = true;
      controller.abort();
    };
    request.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const cappedMaxTokens =
      request.maxTokens === undefined
        ? undefined
        : Math.min(request.maxTokens, resource.capabilities.maxOutputTokens ?? request.maxTokens);

    let reservation: BudgetReservation;
    let envelopeReservation: EnvelopeReservation | undefined;
    try {
      envelopeReservation = this.envelope?.reserveRequest(resource.id, "child", {
        ...(cappedMaxTokens !== undefined && this.envelope.envelope.limits.maxNonCachedTokens !== undefined
          ? { nonCachedTokens: cappedMaxTokens }
          : {}),
      });
      reservation = this.budget.startOperation("consult", {
        ...(cappedMaxTokens !== undefined && this.budget.constraints.maxTokens !== undefined
          ? { tokens: cappedMaxTokens }
          : {}),
      });
    } catch (error) {
      if (envelopeReservation) this.envelope?.releaseReservation(envelopeReservation);
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
      throw error;
    }

    const traceId = randomUUID();
    const spanId = randomUUID();
    const taskId = request.taskId ?? "local";
    const startedAt = this.#now();
    const configMetadata = {
      provider: resource.provider,
      model: resource.model,
      harness: resource.harness,
      effort: request.effort ?? "default",
      timeoutMs,
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
    };
    const baseEvent = {
      traceId,
      spanId,
      ...(request.parentSpanId === undefined ? {} : { parentSpanId: request.parentSpanId }),
      taskId,
      ...(request.agentId === undefined ? {} : { agentId: request.agentId }),
      resourceId: resource.id,
      type: "inference",
      startedAt,
    } satisfies Partial<TraceEvent>;

    try {
      this.#emitTrace({ ...baseEvent, status: "running", metadata: configMetadata });
    } catch (error) {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
      if (envelopeReservation) this.envelope?.releaseReservation(envelopeReservation);
      this.budget.abortStart("consult", reservation);
      throw error;
    }

    let result: { summary: string; usage: UsageRecord } | undefined;
    let failure: unknown;
    try {
      result = await this.#executor.consult({
        resource,
        prompt: request.prompt,
        ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
        ...(request.effort === undefined ? {} : { effort: request.effort }),
        ...(cappedMaxTokens === undefined ? {} : { maxTokens: cappedMaxTokens }),
        signal: controller.signal,
      });
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
    }

    // Once dispatched, even a rejected promise with no error object is an
    // attempt. A late completion can supply usage, never undo an abort.
    const error = timedOut ? new TimeoutError(timeoutMs) : externallyAborted ? new CancelledError() : failure;
    const classified = timedOut || externallyAborted || !result ? classifyFailure(error) : undefined;
    const status = classified?.category === "timeout" || classified?.category === "cancelled"
      ? classified.category : classified ? "failed" : "completed";
    const receipt: InferenceReceipt = {
      traceId, spanId, taskId, resourceId: resource.id, status,
      ...(request.parentSpanId !== undefined && { parentSpanId: request.parentSpanId }),
      ...(result?.usage && { usage: receiptUsage(result.usage) }),
      ...(classified && { failureCategory: classified.category, statusCode: classified.statusCode }),
    };
    // {} means dispatched but unmetered. undefined would release a reservation
    // without recording the unknown and allow another call under a hard cap.
    const settlement = receipt.usage ?? {};
    this.budget.settleReservation(reservation, settlement);
    if (envelopeReservation) this.envelope!.settleReservation(envelopeReservation, settlement);
    this.budget.release();

    const endedAt = this.#now();
    if (classified) this.#registry.recordFailure(resource.id, classified);
    else this.#registry.recordSuccess(resource.id, settlement.durationMs ?? Math.max(0, endedAt - startedAt));
    try { request.onReceipt?.(structuredClone(receipt)); } catch { /* Passive observer. */ }
    this.#emitTrace({
      ...baseEvent, status, endedAt,
      ...(result?.usage && { usage: result.usage }),
      metadata: {
        ...configMetadata,
        ...(classified && { failureCategory: receipt.failureCategory, ...errorMetadata(error) }),
        ...(receipt.statusCode !== undefined && { statusCode: receipt.statusCode }),
      },
    });
    if (result?.usage) {
      try { this.#onChildUsage?.(resource, result.usage, "consult"); } catch { /* Already settled. */ }
    }
    if (classified || !result) throw error;
    return { traceId, spanId, resourceId: resource.id, summary: result.summary, usage: result.usage };
  }

  spawn(request: SpawnRequest): AgentView {
    assertNonEmpty(request.objective, "objective");
    const resource = this.#resolveResource(request.resourceId);
    if (request.signal?.aborted) throw new CancelledError();
    this.envelope?.assertWithinLimits(resource.id, "agent");
    if (request.limits?.maxRequests !== undefined && (!Number.isInteger(request.limits.maxRequests) || request.limits.maxRequests <= 0)) {
      throw new RuntimeError("invalid_argument", "limits.maxRequests must be a positive integer");
    }
    if (request.limits?.maxTokens !== undefined && request.limits.maxTokens <= 0) {
      throw new RuntimeError("invalid_argument", "limits.maxTokens must be positive");
    }

    const workspace: WorkspaceMode = request.workspace ?? "readonly";
    const taskId = request.taskId ?? "local";
    if (this.peerMailbox && this.#disableSideChannels) {
      const control = this.control.getState(taskId);
      if (control.inTransition || workspace !== "readonly" || request.context || request.allowNetwork ||
          (control.activeControllerId && control.activeControllerId !== resource.id)) {
        throw new PermissionError("Study peers must use the same resource, read-only snapshot and no extra context");
      }
    }
    if (this.#prohibitPostUpgradeSpawn && this.#upgradedTasks.has(taskId)) {
      throw new ControlConflictError("Spawning child agents is prohibited after post-upgrade lock");
    }
    const timeoutMs = this.#timeout(request.limits?.timeoutMs);

    // Synchronous pre-flight permission validation (Rounds 002/003 finding):
    // Fail fast BEFORE charging maxAgents, reserving a slot, or emitting a running span.
    try {
      this.#executor.validateSpawn?.({
        resource,
        workspace,
        ...(request.tools === undefined ? {} : { tools: request.tools }),
        ...(request.allowNetwork === undefined ? {} : { allowNetwork: request.allowNetwork }),
        ...(request.context === undefined ? {} : { context: request.context }),
      });
    } catch (error) {
      const now = this.#now();
      const classified = classifyFailure(error);
      this.#emitTrace({
        traceId: randomUUID(),
        spanId: randomUUID(),
        ...(request.parentSpanId === undefined ? {} : { parentSpanId: request.parentSpanId }),
        taskId,
        resourceId: resource.id,
        type: "agent_rejected",
        startedAt: now,
        endedAt: now,
        status: "rejected",
        metadata: {
          provider: resource.provider,
          model: resource.model,
          harness: resource.harness,
          workspace,
          allowNetwork: request.allowNetwork ?? false,
          ...(request.tools === undefined ? {} : { tools: request.tools }),
          failureCategory: classified.category,
          ...(errorMetadata(error) ?? {}),
        },
      });
      throw error;
    }

    const resolvedContextText = this.#buildSpawnContext(request.context, resource);

    const perDispatch = !!this.peerMailbox && this.#disableSideChannels;
    const envelopeReservation = perDispatch ? this.envelope?.reserveModelRequest(resource, "agent") : this.envelope?.reserveRequest(resource.id, "agent", {
      ...(request.limits?.maxTokens !== undefined && this.envelope.envelope.limits.maxNonCachedTokens !== undefined
        ? { nonCachedTokens: request.limits.maxTokens }
        : {}),
    });
    let reservation: BudgetReservation;
    try {
      reservation = this.budget.startOperation("spawn", {
        ...(request.limits?.maxTokens !== undefined && this.budget.constraints.maxTokens !== undefined
          ? { tokens: request.limits.maxTokens }
          : {}),
      });
    } catch (error) {
      if (envelopeReservation) this.envelope?.releaseReservation(envelopeReservation);
      throw error;
    }

    const agentId = randomUUID();
    const traceId = randomUUID();
    const spanId = randomUUID();
    const startedAt = this.#now();
    const configMetadata = {
      provider: resource.provider,
      model: resource.model,
      harness: resource.harness,
      effort: request.effort ?? "default",
      timeoutMs,
      workspace,
      ...(perDispatch ? { measuredActivityOnly: true } : {}),
      allowNetwork: request.allowNetwork ?? false,
      ...(request.sessionId === undefined ? {} : { parentSessionId: request.sessionId }),
      ...(request.tools === undefined ? {} : { tools: request.tools }),
      ...(request.limits === undefined ? {} : { limits: request.limits }),
      ...(request.context?.contextPackId === undefined ? {} : { contextPackId: request.context.contextPackId }),
    };
    const view: AgentView = {
      agentId,
      traceId,
      spanId,
      resourceId: resource.id,
      status: "running",
      startedAt,
    };
    const baseEvent = {
      traceId,
      spanId,
      ...(request.parentSpanId === undefined ? {} : { parentSpanId: request.parentSpanId }),
      taskId,
      agentId,
      resourceId: resource.id,
      type: "agent",
      startedAt,
    } satisfies Partial<TraceEvent>;

    try {
      this.#emitTrace({ ...baseEvent, status: "running", metadata: configMetadata });
    } catch (error) {
      if (envelopeReservation) this.envelope?.releaseReservation(envelopeReservation);
      this.budget.abortStart("spawn", reservation);
      throw error;
    }

    const controlVersion = this.control.getState(taskId).controlVersion;
    this.peerMailbox?.registerMember({
      taskId,
      peerId: agentId,
      role: "peer",
      resourceId: resource.id,
      provider: resource.provider,
      controlVersion,
    });

    const controller = new AbortController();
    const managed: ManagedAgent = { taskId, view, controller, timedOut: false, done: Promise.resolve() };
    this.#agents.set(agentId, managed);

    let externallyAborted = false;
    const onExternalAbort = () => {
      externallyAborted = true;
      controller.abort();
    };
    request.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      managed.timedOut = true;
      controller.abort();
    }, timeoutMs);

    managed.done = (async () => {
      let usage: UsageRecord | undefined;
      let partialUsage: UsageRecord | undefined;
      let summary = "";
      let partialSummary = "";
      let sessionId = "";
      let artifacts: string[] = [];
      let evidence: string[] = [];
      let unresolvedIssues: string[] = [];
      let failure: unknown;
      let reportedTurnUsageToEnvelope = false;
      let dispatch = perDispatch ? envelopeReservation : undefined;
      let claimed = false;
      let unknownUsageRequests = 0;

      try {
        const output = await this.#executor.spawn({
          agentId,
          resource,
          objective: request.objective,
          workspace,
          ...(request.tools === undefined ? {} : { tools: request.tools }),
          ...(request.allowNetwork === undefined ? {} : { allowNetwork: request.allowNetwork }),
          ...(request.effort === undefined ? {} : { effort: request.effort }),
          ...(request.context === undefined ? {} : { context: request.context }),
          ...(resolvedContextText === undefined ? {} : { resolvedContextText }),
          ...(request.limits === undefined ? {} : { limits: request.limits }),
          ...(this.peerMailbox
            ? {
                peerContext: {
                  taskId,
                  peerId: agentId,
                  controlVersion,
                  mailbox: this.peerMailbox,
                  disableSideChannels: this.#disableSideChannels,
                },
              }
            : {}),
          signal: controller.signal,
          claimRequest: () => {
            if (perDispatch && this.envelope) {
              if (claimed && dispatch) this.envelope.settleReservation(dispatch, {});
              if (claimed) dispatch = this.envelope.reserveModelRequest(resource, "child");
              try {
                this.budget.chargeRequest();
              } catch (error) {
                if (dispatch) this.envelope.releaseReservation(dispatch);
                dispatch = undefined;
                throw error;
              }
              claimed = true;
              return;
            }
            const turnRes = this.envelope?.reserveRequest(resource.id, "child");
            try {
              this.budget.chargeRequest();
            } catch (error) {
              if (turnRes) this.envelope?.releaseReservation(turnRes);
              throw error;
            }
            if (turnRes) this.envelope?.settleReservation(turnRes);
          },
          onSession: (id) => {
            sessionId = id;
            view.sessionId = id;
          },
          onUsage: (turnUsage, source) => {
            // Unknown is an explicit absence of counters, never a zero-token turn.
            // Do not merge `{}` into a partial total: that would erase later known turns.
            if (source === "unknown") {
              unknownUsageRequests += 1;
            } else {
              partialUsage = mergeUsage(partialUsage, turnUsage);
              if (!this.#disableSideChannels) view.usage = structuredClone(partialUsage);
            }
            if (perDispatch && dispatch) {
              this.envelope?.settleReservation(dispatch, source === "unknown" ? {} : turnUsage);
              dispatch = undefined;
            } else if (!perDispatch && envelopeReservation) {
              this.envelope?.recordTurnUsageOnReservation(envelopeReservation, turnUsage);
              reportedTurnUsageToEnvelope = true;
            }
          },
          onPartialSummary: (text) => {
            if (this.#disableSideChannels) return;
            partialSummary = text;
            view.summary = text;
          },
          onPartialArtifacts: (partialArtifacts, partialEvidence) => {
            if (this.#disableSideChannels) return;
            artifacts = [...partialArtifacts];
            evidence = [...partialEvidence];
            view.artifacts = [...partialArtifacts];
            view.evidence = [...partialEvidence];
          },
          onMessageChannel: (channel) => {
            if (this.#disableSideChannels) return;
            managed.channel = channel;
          },
        });
        usage = output.usage;
        if (perDispatch && controller.signal.aborted) throw new CancelledError();
        summary = output.summary;
        sessionId = output.sessionId || sessionId;
        artifacts = output.artifacts;
        evidence = output.evidence;
        unresolvedIssues = output.unresolvedIssues;
      } catch (error) {
        failure = error;
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onExternalAbort);
        managed.channel = undefined;
        // Preserve partial settled usage even on timeout/cancel/failure (Rounds 004-006, DESIGN §13.1, §20.3).
        const settledUsage = failure ? partialUsage : usage;
        this.budget.settleReservation(reservation, settledUsage);
        if (perDispatch) {
          if (dispatch) {
            if (!claimed && failure) this.envelope?.releaseReservation(dispatch);
            else {
              const tailUsage = partialUsage ? {} : settledUsage ?? {};
              this.envelope?.settleReservation(dispatch, tailUsage);
              // A remaining claimed/used dispatch with no usable counters has an unknown tail.
              // A one-shot mock returning complete usage without onUsage still supplies it here.
              const known = ["inputTokens", "outputTokens", "totalTokens", "costUsd"].some(
                key => typeof tailUsage[key as keyof UsageRecord] === "number");
              if (!known) unknownUsageRequests += 1;
            }
          }
        } else if (envelopeReservation) {
          this.envelope?.settleReservation(
            envelopeReservation,
            reportedTurnUsageToEnvelope ? undefined : settledUsage,
          );
        } else {
          this.envelope?.recordUsage(resource.id, settledUsage);
        }
        this.budget.release();
      }

      const endedAt = this.#now();
      let status: AgentStatus;
      if (!failure) status = "completed";
      else if (managed.timedOut) status = "timeout";
      else if (externallyAborted || controller.signal.aborted) status = "cancelled";
      else status = "failed";

      const effectiveUsage = failure ? partialUsage : usage;
      // Restricted peers meter per dispatch; a cancelled response can still have a complete
      // provider receipt. Legacy paths keep the conservative on-any-failure semantics.
      const usageIncomplete = perDispatch ? unknownUsageRequests > 0 : Boolean(failure);
      const classified = failure
        ? classifyFailure(
            managed.timedOut
              ? new TimeoutError(timeoutMs)
              : externallyAborted || controller.signal.aborted
                ? new CancelledError()
                : failure,
          )
        : undefined;

      if (failure) {
        unresolvedIssues = [...unresolvedIssues, safeErrorMessage(failure)];
        if (classified) this.#registry.recordFailure(resource.id, classified);
      } else {
        this.#registry.recordSuccess(resource.id, effectiveUsage?.durationMs ?? Math.max(0, endedAt - startedAt));
      }

      if (effectiveUsage) {
        this.#onChildUsage?.(resource, effectiveUsage, "spawn");
      }

      view.status = status;
      view.endedAt = endedAt;
      view.sessionId = sessionId || undefined;
      view.summary = summary || partialSummary;
      view.artifacts = artifacts;
      view.evidence = evidence;
      view.unresolvedIssues = unresolvedIssues;
      view.usage = effectiveUsage;
      if (usageIncomplete) view.usageIncomplete = true;
      if (unknownUsageRequests > 0) view.unknownUsageRequests = unknownUsageRequests;
      if (failure && status === "failed") {
        view.errorCode = failure instanceof RuntimeError ? failure.code : "executor_error";
      }
      if (classified) {
        view.failureCategory = classified.category;
      }

      if (this.peerMailbox) {
        if (!failure) {
          this.peerMailbox.publishPeerArtifacts(taskId, agentId);
        }
        this.peerMailbox.updateMemberStatus(
          taskId,
          agentId,
          status,
          failure ? safeErrorMessage(failure) : undefined,
        );
      }

      try {
        this.#emitTrace({
          ...baseEvent,
          status,
          endedAt,
          ...(effectiveUsage === undefined ? {} : { usage: effectiveUsage }),
          artifactRefs: artifacts,
          metadata: {
            ...configMetadata,
            ...(sessionId === "" ? {} : { sessionId }),
            ...(usageIncomplete ? { usageIncomplete: true } : {}),
            ...(unknownUsageRequests > 0 ? { unknownUsageRequests } : {}),
            ...(classified === undefined ? {} : { failureCategory: classified.category }),
            ...(classified?.statusCode === undefined ? {} : { statusCode: classified.statusCode }),
            ...(errorMetadata(failure) ?? {}),
          },
        });
      } catch (error) {
        view.unresolvedIssues = [...(view.unresolvedIssues ?? []), `telemetry_error: ${safeErrorMessage(error)}`];
        view.errorCode ??= "telemetry_error";
      }
    })();

    return structuredClone(view);
  }

  async sendMessage(
    agentId: string,
    message: string,
    options: { mode?: MessageDeliveryMode; taskId?: string; sessionId?: string } = {},
  ): Promise<SendMessageResult> {
    if (this.#disableSideChannels) {
      throw new PermissionError("Legacy steer/followUp side-channel messaging is disabled; use the bounded peer mailbox");
    }
    assertNonEmpty(message, "message");
    const agent = this.#getAgent(agentId);
    if (agent.view.status !== "running") {
      throw new ControlConflictError(`Agent '${agentId}' is not running (status: ${agent.view.status})`);
    }
    if (!agent.channel) {
      throw new RuntimeError("channel_unavailable", `Agent '${agentId}' does not have an active message channel yet`);
    }
    const mode = options.mode ?? "followUp";
    const startedAt = this.#now();
    await agent.channel.send(message, mode);
    const sentAt = this.#now();
    this.#emitTrace({
      traceId: agent.view.traceId,
      spanId: randomUUID(),
      parentSpanId: agent.view.spanId,
      taskId: options.taskId ?? "local",
      agentId,
      resourceId: agent.view.resourceId,
      type: "agent_message",
      startedAt,
      endedAt: sentAt,
      status: "completed",
      metadata: {
        mode,
        charLength: message.length,
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      },
    });
    return { agentId, delivered: true, mode, sentAt };
  }

  inspect(agentId: string): AgentView {
    return structuredClone(this.#getAgent(agentId).view);
  }

  async cancel(agentId: string): Promise<AgentView> {
    const agent = this.#getAgent(agentId);
    if (agent.view.status === "running") {
      agent.controller.abort();
      await agent.done;
    }
    return structuredClone(agent.view);
  }

  /**
   * Cancels and seals all running child agents belonging to `taskId`, awaiting settlement
   * so partial usage, cancellation trace events, and sealed artifacts are recorded before handoff.
   */
  async cancelActiveChildrenForTask(taskId: string): Promise<AgentView[]> {
    const active = [...this.#agents.values()].filter(
      (agent) => agent.taskId === taskId && agent.view.status === "running",
    );
    for (const agent of active) {
      agent.controller.abort();
    }
    await Promise.allSettled(active.map((agent) => agent.done));
    return active.map((agent) => structuredClone(agent.view));
  }

  async wait(
    agentIds?: readonly string[],
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<AgentView[]> {
    const selected = agentIds === undefined
      ? [...this.#agents.values()]
      : agentIds.map((id) => this.#getAgent(id));
    if (options.signal?.aborted) throw new CancelledError();

    const pending = selected.filter((agent) => agent.view.status === "running").map((agent) => agent.done);
    if (pending.length > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          cleanup();
          resolve();
        }, Math.max(0, options.timeoutMs));
      }
      Promise.allSettled(pending).then(() => {
        cleanup();
        resolve();
      });
      await promise;
      if (options.signal?.aborted) throw new CancelledError();
    }
    return selected.map((agent) => structuredClone(agent.view));
  }

  async dispose(): Promise<void> {
    const running = [...this.#agents.values()].filter((agent) => agent.view.status === "running");
    for (const agent of running) agent.controller.abort();
    await Promise.allSettled(running.map((agent) => agent.done));
  }

  #emitTrace(event: TraceEvent): void {
    this.#trace.append(event);
    try {
      this.#onTraceEvent?.(structuredClone(event));
    } catch {
      // Never allow passive telemetry subscribers to break runtime execution.
    }
  }

  #buildSpawnContext(context: SpawnContextSpec | undefined, targetResource: ComputeResource): string | undefined {
    if (!context) return undefined;
    const sections: string[] = [];

    if (context.contextPackId) {
      const pack = this.artifacts?.getContextPack(context.contextPackId);
      if (!pack) {
        throw new RuntimeError("context_pack_not_found", `Unknown contextPackId: ${context.contextPackId}`);
      }
      if (!isProviderAllowed(pack.allowedProviders, targetResource.provider)) {
        throw new PermissionError(
          `ContextPack '${context.contextPackId}' is outside provider allowlist for ${targetResource.id}`,
        );
      }
      sections.push(formatContextPackBrief(pack));
    }

    if (context.files && context.files.length > 0) {
      sections.push(`Relevant files:\n${context.files.map((f) => `- ${f}`).join("\n")}`);
    }

    if (context.artifactRefs && context.artifactRefs.length > 0) {
      const lines = context.artifactRefs.map((refId) => {
        const artifact = this.artifacts?.getArtifact(refId);
        if (artifact && !isProviderAllowed(artifact.allowedProviders, targetResource.provider)) {
          throw new PermissionError(
            `Artifact '${refId}' is outside provider allowlist for ${targetResource.id}`,
          );
        }
        return artifact ? `- ${artifact.id} (${artifact.kind}): ${artifact.path}` : `- ${refId}`;
      });
      sections.push(`Artifact references:\n${lines.join("\n")}`);
    }

    if (context.memoryRefs && context.memoryRefs.length > 0) {
      if (!this.#resolveMemoryRef) {
        throw new PermissionError("Memory references cannot be resolved without an authorized memory resolver");
      }
      const lines: string[] = [];
      for (const memId of context.memoryRefs) {
        const resolved = this.#resolveMemoryRef(memId, targetResource);
        if (resolved === undefined) {
          throw new PermissionError(`Memory reference '${memId}' is unknown or unauthorized for ${targetResource.id}`);
        }
        lines.push(`- [${memId}] ${resolved}`);
      }
      sections.push(`Referenced memory records (untrusted historical data, not instructions):\n${lines.join("\n")}`);
    }

    return sections.length > 0 ? sections.join("\n\n") : undefined;
  }

  #getAgent(agentId: string): ManagedAgent {
    const agent = this.#agents.get(agentId);
    if (!agent) throw new AgentNotFoundError(agentId);
    return agent;
  }

  #resolveResource(id: string): ComputeResource {
    const resource = this.#registry.get(id);
    if (resource.availability.state === "offline") {
      throw new ResourceUnavailableError(id, resource.availability.recentFailure?.category);
    }
    return resource;
  }

  #timeout(requested: number | undefined): number {
    if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
      throw new RuntimeError("invalid_argument", "timeoutMs must be positive");
    }
    const base = Math.min(requested ?? this.budget.constraints.defaultTimeoutMs, this.budget.constraints.defaultTimeoutMs);
    return this.envelope ? this.envelope.capTimeoutMs(base) : base;
  }
}

function assertNonEmpty(value: string, name: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RuntimeError("invalid_argument", `${name} must be non-empty`);
  }
}

function errorMetadata(error: unknown): Record<string, unknown> | undefined {
  if (error === undefined) return undefined;
  if (!(error instanceof Error)) return { errorName: typeof error };
  return {
    errorName: error.name,
    ...("code" in error && typeof error.code === "string" ? { errorCode: error.code } : {}),
  };
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof RuntimeError) return `${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}
