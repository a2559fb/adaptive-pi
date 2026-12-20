import { BudgetExceededError, TimeoutError } from "../errors.ts";
import type { ComputeResource } from "../resources/registry.ts";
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

export interface EnvelopeReservation {
  readonly id: number;
  readonly resourceId?: string;
  readonly role: "root" | "child" | "agent";
  reservedTotalTokens: number;
  reservedNonCachedTokens: number;
  reservedCostUsd: number;
  settled: boolean;
}

export interface EnvelopeReservationEstimate {
  totalTokens?: number;
  nonCachedTokens?: number;
  costUsd?: number;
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
  reservedRequests: number;
  reservedTotalTokens: number;
  reservedNonCachedTokens: number;
  reservedCostUsd: number;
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
  #reservedRequests = 0;
  #reservedAgents = 0;
  #reservedTotalTokens = 0;
  #reservedNonCachedTokens = 0;
  #reservedCostUsd = 0;
  #nextReservationId = 1;
  #diagnosticCutTaken = false;
  readonly #byResource = new Map<string, ResourceEnvelopeUsage>();
  readonly #reservedByResource = new Map<
    string,
    { requests: number; totalTokens: number; nonCachedTokens: number; costUsd: number }
  >();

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

  assertWithinLimits(
    resourceId?: string,
    kind: "root" | "child" | "agent" = "child",
    now = this.#now(),
    additional?: EnvelopeReservationEstimate,
  ): void {
    const lim = this.envelope.limits;
    if (this.envelope.deadlineAt !== undefined && now >= this.envelope.deadlineAt) {
      throw new TimeoutError(Math.max(1, now - this.envelope.startedAt));
    }
    const addTotal = Math.max(0, additional?.totalTokens ?? 0);
    const addNonCached = Math.max(0, additional?.nonCachedTokens ?? 0);
    const addCost = Math.max(0, additional?.costUsd ?? 0);

    const effRequests = this.#requests + this.#reservedRequests;
    const effAgents = this.#agentsSpawned + this.#reservedAgents;
    const effTotalTokens = this.#totalTokens + this.#reservedTotalTokens;
    const effNonCachedTokens = this.#nonCachedTokens + this.#reservedNonCachedTokens;
    const effCostUsd = this.#costUsd + this.#reservedCostUsd;

    if (lim.maxRequests !== undefined && effRequests >= lim.maxRequests) {
      throw new BudgetExceededError("envelope.maxRequests");
    }
    if (kind === "agent" && lim.maxAgents !== undefined && effAgents >= lim.maxAgents) {
      throw new BudgetExceededError("envelope.maxAgents");
    }
    if (
      lim.maxTotalTokens !== undefined &&
      (this.#unknownTokenEvents > 0 ||
        effTotalTokens >= lim.maxTotalTokens ||
        (addTotal > 0 && effTotalTokens + addTotal > lim.maxTotalTokens))
    ) {
      throw new BudgetExceededError("envelope.maxTotalTokens");
    }
    if (
      lim.maxNonCachedTokens !== undefined &&
      (this.#unknownTokenEvents > 0 ||
        effNonCachedTokens >= lim.maxNonCachedTokens ||
        (addNonCached > 0 && effNonCachedTokens + addNonCached > lim.maxNonCachedTokens))
    ) {
      throw new BudgetExceededError("envelope.maxNonCachedTokens");
    }
    if (
      lim.maxCostUsd !== undefined &&
      (this.#unknownCostEvents > 0 ||
        effCostUsd >= lim.maxCostUsd ||
        (addCost > 0 && effCostUsd + addCost > lim.maxCostUsd))
    ) {
      throw new BudgetExceededError("envelope.maxCostUsd");
    }

    if (resourceId && lim.resourceLimits?.[resourceId]) {
      const rLim = lim.resourceLimits[resourceId]!;
      const rUsage = this.#byResource.get(resourceId);
      const rRes = this.#reservedByResource.get(resourceId);
      const rEffReq = (rUsage?.requests ?? 0) + (rRes?.requests ?? 0);
      const rEffTot = (rUsage?.totalTokens ?? 0) + (rRes?.totalTokens ?? 0);
      const rEffNc = (rUsage?.nonCachedTokens ?? 0) + (rRes?.nonCachedTokens ?? 0);
      const rEffCost = (rUsage?.costUsd ?? 0) + (rRes?.costUsd ?? 0);
      const rUnkTok = rUsage?.unknownTokenEvents ?? 0;
      const rUnkCost = rUsage?.unknownCostEvents ?? 0;

      if (rLim.maxRequests !== undefined && rEffReq >= rLim.maxRequests) {
        throw new BudgetExceededError(`envelope.resource.${resourceId}.maxRequests`);
      }
      if (
        rLim.maxTotalTokens !== undefined &&
        (rUnkTok > 0 || rEffTot >= rLim.maxTotalTokens || (addTotal > 0 && rEffTot + addTotal > rLim.maxTotalTokens))
      ) {
        throw new BudgetExceededError(`envelope.resource.${resourceId}.maxTotalTokens`);
      }
      if (
        rLim.maxNonCachedTokens !== undefined &&
        (rUnkTok > 0 ||
          rEffNc >= rLim.maxNonCachedTokens ||
          (addNonCached > 0 && rEffNc + addNonCached > rLim.maxNonCachedTokens))
      ) {
        throw new BudgetExceededError(`envelope.resource.${resourceId}.maxNonCachedTokens`);
      }
      if (
        rLim.maxCostUsd !== undefined &&
        (rUnkCost > 0 || rEffCost >= rLim.maxCostUsd || (addCost > 0 && rEffCost + addCost > rLim.maxCostUsd))
      ) {
        throw new BudgetExceededError(`envelope.resource.${resourceId}.maxCostUsd`);
      }
    }
  }

  /** Conservative dispatch bounds for study requests; never use expected average token counts. */
  reserveModelRequest(resource: ComputeResource, role: "root" | "agent" | "child"): EnvelopeReservation {
    const { contextWindow, maxOutputTokens } = resource.capabilities;
    const limits = this.envelope.limits;
    const local = limits.resourceLimits?.[resource.id];
    const bound = contextWindow + (maxOutputTokens ?? contextWindow);
    if (!Number.isSafeInteger(bound) || bound <= 0) throw new BudgetExceededError("invalid token bound");
    let costUsd = 0;
    if (limits.maxCostUsd !== undefined || local?.maxCostUsd !== undefined) {
      const c = resource.cost;
      const rates = [c?.inputPer1MUsd, c?.cacheReadPer1MUsd, c?.cacheWritePer1MUsd, c?.outputPer1MUsd];
      if (!c || c.estimated || c.simulated || c.basis !== "usd_per_1m_tokens" ||
          rates.some(r => r === undefined || !Number.isFinite(r) || r < 0)) {
        throw new BudgetExceededError("unknown request cost bound");
      }
      costUsd = bound * Math.max(...rates as number[]) / 1_000_000;
    }
    return this.reserveRequest(resource.id, role, { totalTokens: bound, nonCachedTokens: bound, costUsd });
  }

  /**
   * Restores a quiescent study snapshot at a fresh branch start. Elapsed time and remaining
   * budget are preserved; queue/copy time before `resumeAt` is outside the simulated clock and
   * the original deadline is never reset. Only valid for a snapshot with no in-flight reservations.
   */
  static restore(snapshot: TaskEnvelopeSnapshot, resumeAt: number, now: () => number = Date.now): TaskEnvelopeTracker {
    if (!Number.isSafeInteger(resumeAt) || resumeAt <= 0) throw new BudgetExceededError("invalid restore clock");
    const nonNegativeInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
    const fields = [
      snapshot.requests, snapshot.rootRequests, snapshot.childRequests, snapshot.agentsSpawned,
      snapshot.totalTokens, snapshot.nonCachedTokens, snapshot.unknownTokenEvents, snapshot.unknownCostEvents,
    ] as const;
    if (fields.some((v) => !nonNegativeInt(v)) || !Number.isFinite(snapshot.costUsd) || snapshot.costUsd < 0 ||
        snapshot.reservedRequests !== 0 || snapshot.reservedTotalTokens !== 0 ||
        snapshot.reservedNonCachedTokens !== 0 || snapshot.reservedCostUsd !== 0 ||
        snapshot.requests !== snapshot.rootRequests + snapshot.childRequests) {
      throw new BudgetExceededError("unsafe restored envelope snapshot");
    }
    if (snapshot.deadlineAt !== undefined) {
      if (!Number.isSafeInteger(snapshot.startedAt) || !Number.isSafeInteger(snapshot.deadlineAt) ||
          snapshot.deadlineAt <= snapshot.startedAt || !nonNegativeInt(snapshot.remainingMs)) {
        throw new BudgetExceededError("unsafe restored deadline snapshot");
      }
      if (snapshot.remainingMs > snapshot.deadlineAt - snapshot.startedAt || snapshot.remainingMs <= 0) {
        throw new BudgetExceededError("unsafe restored remaining time");
      }
    }
    const elapsedAtCut = snapshot.deadlineAt === undefined
      ? 0
      : (snapshot.deadlineAt - snapshot.startedAt) - (snapshot.remainingMs as number);
    const startedAt = resumeAt - elapsedAtCut;
    const tracker = new TaskEnvelopeTracker({
      taskId: snapshot.taskId,
      startedAt,
      ...(snapshot.deadlineAt === undefined || snapshot.remainingMs === undefined
        ? {}
        : { deadlineAt: resumeAt + snapshot.remainingMs }),
      limits: snapshot.limits,
    }, now);
    tracker.#diagnosticCutTaken = true;
    tracker.#requests = snapshot.requests;
    tracker.#rootRequests = snapshot.rootRequests;
    tracker.#childRequests = snapshot.childRequests;
    tracker.#agentsSpawned = snapshot.agentsSpawned;
    tracker.#totalTokens = snapshot.totalTokens;
    tracker.#nonCachedTokens = snapshot.nonCachedTokens;
    tracker.#costUsd = snapshot.costUsd;
    tracker.#unknownTokenEvents = snapshot.unknownTokenEvents;
    tracker.#unknownCostEvents = snapshot.unknownCostEvents;
    for (const [key, usage] of Object.entries(snapshot.byResource)) {
      tracker.#byResource.set(key, { ...usage });
    }
    return tracker;
  }

  /** 032-B only: fork at a quiescent tool boundary, charging the prefix to both simulated paths.
   * Queue/copy time is outside the simulated clock. This is not a new production deadline. */
  diagnosticFork(): (now?: () => number) => TaskEnvelopeTracker {
    const cut = this.#now();
    const saved = this.snapshot(cut);
    const elapsed = cut - saved.startedAt;
    if (this.#diagnosticCutTaken || !saved.rootRequests || elapsed < 60_000 || elapsed > 90_000 ||
        !saved.remainingMs || saved.reservedRequests ||
        saved.unknownTokenEvents || saved.agentsSpawned || saved.childRequests) {
      throw new BudgetExceededError("unsafe diagnostic snapshot");
    }
    this.#diagnosticCutTaken = true;
    let remainingBranches = 2;
    return (now = Date.now) => {
      if (remainingBranches-- <= 0) throw new BudgetExceededError("diagnostic branch limit");
      const resume = now();
      const branch = new TaskEnvelopeTracker({ taskId: saved.taskId, startedAt: resume - elapsed,
        deadlineAt: resume + saved.remainingMs!, limits: saved.limits }, now);
      branch.#diagnosticCutTaken = true;
      branch.#requests = saved.requests;
      branch.#rootRequests = saved.rootRequests;
      branch.#totalTokens = saved.totalTokens;
      branch.#nonCachedTokens = saved.nonCachedTokens;
      branch.#costUsd = saved.costUsd;
      branch.#unknownCostEvents = saved.unknownCostEvents;
      for (const [key, usage] of Object.entries(saved.byResource)) branch.#byResource.set(key, { ...usage });
      return branch;
    };
  }

  /**
   * Atomically checks limits (including in-flight reservations) and reserves a request slot
   * plus optional estimated token/cost headroom so concurrent peers cannot oversell a shared envelope.
   */
  reserveRequest(
    resourceId: string | undefined,
    role: "root" | "child" | "agent",
    estimates?: EnvelopeReservationEstimate,
    now = this.#now(),
  ): EnvelopeReservation {
    if (this.envelope.limits.maxConcurrency !== undefined && this.#reservedRequests >= this.envelope.limits.maxConcurrency) {
      throw new BudgetExceededError("envelope.maxConcurrency");
    }
    const reservedTotalTokens = Math.max(0, estimates?.totalTokens ?? 0);
    const reservedNonCachedTokens = Math.max(0, estimates?.nonCachedTokens ?? 0);
    const reservedCostUsd = Math.max(0, estimates?.costUsd ?? 0);

    this.assertWithinLimits(resourceId, role, now, {
      totalTokens: reservedTotalTokens,
      nonCachedTokens: reservedNonCachedTokens,
      costUsd: reservedCostUsd,
    });

    this.#reservedRequests += 1;
    if (role === "agent") this.#reservedAgents += 1;
    this.#reservedTotalTokens += reservedTotalTokens;
    this.#reservedNonCachedTokens += reservedNonCachedTokens;
    this.#reservedCostUsd += reservedCostUsd;

    if (resourceId) {
      const rRes = this.#ensureReservedResource(resourceId);
      rRes.requests += 1;
      rRes.totalTokens += reservedTotalTokens;
      rRes.nonCachedTokens += reservedNonCachedTokens;
      rRes.costUsd += reservedCostUsd;
    }

    return {
      id: this.#nextReservationId++,
      ...(resourceId === undefined ? {} : { resourceId }),
      role,
      reservedTotalTokens,
      reservedNonCachedTokens,
      reservedCostUsd,
      settled: false,
    };
  }

  /** Commit the child lifecycle independently of its first request. Transfer
   * the reserved slot and headroom unchanged; later turns cannot spawn again. */
  activateAgent(reservation: EnvelopeReservation): EnvelopeReservation {
    if (reservation.role !== "agent" || reservation.settled) throw new Error("Expected an active agent reservation");
    this.#reservedAgents -= 1;
    this.#agentsSpawned += 1;
    reservation.settled = true;
    return { ...reservation, role: "child", settled: false };
  }

  /**
   * Records incremental turn usage against an active reservation without double-counting
   * against the reservation's reserved headroom.
   */
  recordTurnUsageOnReservation(reservation: EnvelopeReservation, usage?: UsageRecord): void {
    if (!usage) return;
    if (!reservation.settled) {
      const total = usage.totalTokens ?? 0;
      const nc = nonCachedTokens(usage) ?? 0;
      const cost = usage.costUsd ?? 0;
      const decTotal = Math.min(reservation.reservedTotalTokens, Math.max(0, total));
      const decNc = Math.min(reservation.reservedNonCachedTokens, Math.max(0, nc));
      const decCost = Math.min(reservation.reservedCostUsd, Math.max(0, cost));
      reservation.reservedTotalTokens -= decTotal;
      reservation.reservedNonCachedTokens -= decNc;
      reservation.reservedCostUsd -= decCost;
      this.#reservedTotalTokens = Math.max(0, this.#reservedTotalTokens - decTotal);
      this.#reservedNonCachedTokens = Math.max(0, this.#reservedNonCachedTokens - decNc);
      this.#reservedCostUsd = Math.max(0, this.#reservedCostUsd - decCost);
      if (reservation.resourceId) {
        const rRes = this.#reservedByResource.get(reservation.resourceId);
        if (rRes) {
          rRes.totalTokens = Math.max(0, rRes.totalTokens - decTotal);
          rRes.nonCachedTokens = Math.max(0, rRes.nonCachedTokens - decNc);
          rRes.costUsd = Math.max(0, rRes.costUsd - decCost);
        }
      }
      this.recordUsage(reservation.resourceId, usage);
    }
  }

  settleReservation(reservation: EnvelopeReservation, usage?: UsageRecord): void {
    if (reservation.settled) return;
    this.#releaseReservationCounters(reservation);
    reservation.settled = true;
    this.recordRequest(reservation.resourceId, reservation.role);
    this.recordUsage(reservation.resourceId, usage);
  }

  releaseReservation(reservation: EnvelopeReservation): void {
    if (reservation.settled) return;
    this.#releaseReservationCounters(reservation);
    reservation.settled = true;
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
      reservedRequests: this.#reservedRequests,
      reservedTotalTokens: this.#reservedTotalTokens,
      reservedNonCachedTokens: this.#reservedNonCachedTokens,
      reservedCostUsd: this.#reservedCostUsd,
      unknownTokenEvents: this.#unknownTokenEvents,
      unknownCostEvents: this.#unknownCostEvents,
      byResource,
      limits: structuredClone(this.envelope.limits),
    };
  }

  #ensureReservedResource(resourceId: string): {
    requests: number;
    totalTokens: number;
    nonCachedTokens: number;
    costUsd: number;
  } {
    let entry = this.#reservedByResource.get(resourceId);
    if (!entry) {
      entry = { requests: 0, totalTokens: 0, nonCachedTokens: 0, costUsd: 0 };
      this.#reservedByResource.set(resourceId, entry);
    }
    return entry;
  }

  #releaseReservationCounters(reservation: EnvelopeReservation): void {
    this.#reservedRequests = Math.max(0, this.#reservedRequests - 1);
    if (reservation.role === "agent") {
      this.#reservedAgents = Math.max(0, this.#reservedAgents - 1);
    }
    this.#reservedTotalTokens = Math.max(0, this.#reservedTotalTokens - reservation.reservedTotalTokens);
    this.#reservedNonCachedTokens = Math.max(0, this.#reservedNonCachedTokens - reservation.reservedNonCachedTokens);
    this.#reservedCostUsd = Math.max(0, this.#reservedCostUsd - reservation.reservedCostUsd);
    if (reservation.resourceId) {
      const rRes = this.#reservedByResource.get(reservation.resourceId);
      if (rRes) {
        rRes.requests = Math.max(0, rRes.requests - 1);
        rRes.totalTokens = Math.max(0, rRes.totalTokens - reservation.reservedTotalTokens);
        rRes.nonCachedTokens = Math.max(0, rRes.nonCachedTokens - reservation.reservedNonCachedTokens);
        rRes.costUsd = Math.max(0, rRes.costUsd - reservation.reservedCostUsd);
      }
    }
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
