import { BudgetExceededError, TimeoutError } from "../errors.ts";
import { nonCachedTokens, type UsageRecord } from "../telemetry/usage.ts";

export interface ResourceLimit {
  maxRequests?: number;
  maxTotalTokens?: number;
  maxNonCachedTokens?: number;
  maxCostUsd?: number;
}

export interface TaskEnvelopeLimits {
  maxRequests?: number;
  maxAgents?: number;
  maxConcurrency?: number;
  maxTotalTokens?: number;
  maxNonCachedTokens?: number;
  maxCostUsd?: number;
  resourceLimits?: Record<string, ResourceLimit>;
}

export interface TaskEnvelope {
  taskId: string;
  startedAt: number;
  deadlineAt?: number;
  limits: TaskEnvelopeLimits;
}

export interface ResourceEnvelopeUsage {
  requests: number;
  totalTokens: number;
  nonCachedTokens: number;
  costUsd: number;
  unknownTokenEvents: number;
  unknownCostEvents: number;
}

export interface TaskEnvelopeSnapshot {
  taskId: string;
  startedAt: number;
  deadlineAt?: number;
  remainingMs?: number;
  requests: number;
  rootRequests: number;
  childRequests: number;
  agentsSpawned: number;
  totalTokens: number;
  nonCachedTokens: number;
  costUsd: number;
  unknownTokenEvents: number;
  unknownCostEvents: number;
  byResource: Record<string, ResourceEnvelopeUsage>;
  limits: TaskEnvelopeLimits;
}

/**
 * Global task-level budget & deadline envelope (Roadmap §5.4).
 * Covers root turns, child agents, consults, retries, and handoffs under one non-resettable
 * accounting envelope so stage transitions or handoffs cannot reset global limits.
 */
export class TaskEnvelopeTracker {
  readonly envelope: TaskEnvelope;
  readonly #now: () => number;
  #requests = 0;
  #rootRequests = 0;
  #childRequests = 0;
  #agentsSpawned = 0;
  #totalTokens = 0;
  #nonCachedTokens = 0;
  #costUsd = 0;
  #unknownTokenEvents = 0;
  #unknownCostEvents = 0;
  readonly #byResource = new Map<string, ResourceEnvelopeUsage>();

  constructor(envelope: TaskEnvelope, now: () => number = Date.now) {
    this.envelope = {
      taskId: envelope.taskId,
      startedAt: envelope.startedAt,
      ...(envelope.deadlineAt === undefined ? {} : { deadlineAt: envelope.deadlineAt }),
      limits: {
        ...envelope.limits,
        ...(envelope.limits.resourceLimits
          ? { resourceLimits: structuredClone(envelope.limits.resourceLimits) }
          : {}),
      },
    };
    this.#now = now;
  }

  remainingMs(now = this.#now()): number | undefined {
    if (this.envelope.deadlineAt === undefined) return undefined;
    return Math.max(0, this.envelope.deadlineAt - now);
  }

  capTimeoutMs(requestedMs: number, now = this.#now()): number {
    const rem = this.remainingMs(now);
    if (rem === undefined) return requestedMs;
    if (rem <= 0) {
      throw new TimeoutError(Math.max(1, now - this.envelope.startedAt));
    }
    return Math.min(requestedMs, rem);
  }

  assertWithinLimits(resourceId?: string, kind: "root" | "child" | "agent" = "child", now = this.#now()): void {
    const lim = this.envelope.limits;
    if (this.envelope.deadlineAt !== undefined && now >= this.envelope.deadlineAt) {
      throw new TimeoutError(Math.max(1, now - this.envelope.startedAt));
    }
    if (lim.maxRequests !== undefined && this.#requests >= lim.maxRequests) {
      throw new BudgetExceededError("envelope.maxRequests");
    }
    if (kind === "agent" && lim.maxAgents !== undefined && this.#agentsSpawned >= lim.maxAgents) {
      throw new BudgetExceededError("envelope.maxAgents");
    }
    if (lim.maxTotalTokens !== undefined && (this.#unknownTokenEvents > 0 || this.#totalTokens >= lim.maxTotalTokens)) {
      throw new BudgetExceededError("envelope.maxTotalTokens");
    }
    if (
      lim.maxNonCachedTokens !== undefined &&
      (this.#unknownTokenEvents > 0 || this.#nonCachedTokens >= lim.maxNonCachedTokens)
    ) {
      throw new BudgetExceededError("envelope.maxNonCachedTokens");
    }
    if (lim.maxCostUsd !== undefined && (this.#unknownCostEvents > 0 || this.#costUsd >= lim.maxCostUsd)) {
      throw new BudgetExceededError("envelope.maxCostUsd");
    }

    if (resourceId && lim.resourceLimits?.[resourceId]) {
      const rLim = lim.resourceLimits[resourceId]!;
      const rUsage = this.#byResource.get(resourceId);
      if (rUsage) {
        if (rLim.maxRequests !== undefined && rUsage.requests >= rLim.maxRequests) {
          throw new BudgetExceededError(`envelope.resource.${resourceId}.maxRequests`);
        }
        if (
          rLim.maxTotalTokens !== undefined &&
          (rUsage.unknownTokenEvents > 0 || rUsage.totalTokens >= rLim.maxTotalTokens)
        ) {
          throw new BudgetExceededError(`envelope.resource.${resourceId}.maxTotalTokens`);
        }
        if (
          rLim.maxNonCachedTokens !== undefined &&
          (rUsage.unknownTokenEvents > 0 || rUsage.nonCachedTokens >= rLim.maxNonCachedTokens)
        ) {
          throw new BudgetExceededError(`envelope.resource.${resourceId}.maxNonCachedTokens`);
        }
        if (
          rLim.maxCostUsd !== undefined &&
          (rUsage.unknownCostEvents > 0 || rUsage.costUsd >= rLim.maxCostUsd)
        ) {
          throw new BudgetExceededError(`envelope.resource.${resourceId}.maxCostUsd`);
        }
      }
    }
  }

  canResourceProceed(
    resourceId?: string,
    kind: "root" | "child" | "agent" = "root",
    now = this.#now(),
  ): { ok: true } | { ok: false; reason: "deadline_exceeded" | "budget_exceeded"; detail: string; scope: "global" | "resource" } {
    try {
      this.assertWithinLimits(resourceId, kind, now);
      return { ok: true };
    } catch (error) {
      if (error instanceof TimeoutError) {
        return { ok: false, reason: "deadline_exceeded", detail: error.message, scope: "global" };
      }
      if (error instanceof BudgetExceededError) {
        const isResourceScoped = error.message.includes("envelope.resource.");
        return {
          ok: false,
          reason: "budget_exceeded",
          detail: error.message,
          scope: isResourceScoped ? "resource" : "global",
        };
      }
      return {
        ok: false,
        reason: "budget_exceeded",
        detail: error instanceof Error ? error.message : String(error),
        scope: "global",
      };
    }
  }

  static classifyLimitError(
    errorOrMessage: unknown,
    targetResourceId?: string,
  ): "global_deadline" | "global_budget" | "resource_budget" | "other" {
    if (errorOrMessage instanceof TimeoutError) return "global_deadline";
    const msg = errorOrMessage instanceof Error ? errorOrMessage.message : String(errorOrMessage ?? "");
    if (/timed out|deadline/i.test(msg) && errorOrMessage instanceof TimeoutError) {
      return "global_deadline";
    }
    const resMatch = /envelope\.resource\.([^\s:]+)\.(?:maxRequests|maxTotalTokens|maxNonCachedTokens|maxCostUsd)/.exec(msg);
    if (resMatch) {
      if (!targetResourceId || resMatch[1] === targetResourceId) {
        return "resource_budget";
      }
      return "global_budget";
    }
    if (/envelope\.(?:maxRequests|maxAgents|maxTotalTokens|maxNonCachedTokens|maxCostUsd)/.test(msg)) {
      return "global_budget";
    }
    if (errorOrMessage instanceof BudgetExceededError) {
      return "global_budget";
    }
    return "other";
  }

  recordRequest(resourceId: string | undefined, role: "root" | "child" | "agent"): void {
    this.#requests += 1;
    if (role === "root") this.#rootRequests += 1;
    else this.#childRequests += 1;
    if (role === "agent") this.#agentsSpawned += 1;
    if (resourceId) {
      const entry = this.#ensureResource(resourceId);
      entry.requests += 1;
    }
  }

  recordUsage(resourceId: string | undefined, usage: UsageRecord | undefined): void {
    if (!usage) return;
    const total = usage.totalTokens;
    const nc = nonCachedTokens(usage);
    const rEntry = resourceId ? this.#ensureResource(resourceId) : undefined;

    if (total === undefined) {
      this.#unknownTokenEvents += 1;
      if (rEntry) rEntry.unknownTokenEvents += 1;
    } else {
      this.#totalTokens += total;
      if (rEntry) rEntry.totalTokens += total;
    }

    if (nc === undefined) {
      if (total !== undefined) {
        this.#unknownTokenEvents += 1;
        if (rEntry) rEntry.unknownTokenEvents += 1;
      }
    } else {
      this.#nonCachedTokens += nc;
      if (rEntry) rEntry.nonCachedTokens += nc;
    }

    if (usage.costUsd === undefined) {
      this.#unknownCostEvents += 1;
      if (rEntry) rEntry.unknownCostEvents += 1;
    } else {
      this.#costUsd += usage.costUsd;
      if (rEntry) rEntry.costUsd += usage.costUsd;
    }
  }

  snapshot(now = this.#now()): TaskEnvelopeSnapshot {
    const rem = this.remainingMs(now);
    const byResource: Record<string, ResourceEnvelopeUsage> = {};
    for (const [key, val] of this.#byResource) {
      byResource[key] = { ...val };
    }
    return {
      taskId: this.envelope.taskId,
      startedAt: this.envelope.startedAt,
      ...(this.envelope.deadlineAt === undefined ? {} : { deadlineAt: this.envelope.deadlineAt }),
      ...(rem === undefined ? {} : { remainingMs: rem }),
      requests: this.#requests,
      rootRequests: this.#rootRequests,
      childRequests: this.#childRequests,
      agentsSpawned: this.#agentsSpawned,
      totalTokens: this.#totalTokens,
      nonCachedTokens: this.#nonCachedTokens,
      costUsd: this.#costUsd,
      unknownTokenEvents: this.#unknownTokenEvents,
      unknownCostEvents: this.#unknownCostEvents,
      byResource,
      limits: structuredClone(this.envelope.limits),
    };
  }

  #ensureResource(resourceId: string): ResourceEnvelopeUsage {
    let entry = this.#byResource.get(resourceId);
    if (!entry) {
      entry = {
        requests: 0,
        totalTokens: 0,
        nonCachedTokens: 0,
        costUsd: 0,
        unknownTokenEvents: 0,
        unknownCostEvents: 0,
      };
      this.#byResource.set(resourceId, entry);
    }
    return entry;
  }
}
