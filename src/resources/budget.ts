import { randomUUID } from "node:crypto";
import { BudgetExceededError, ConcurrencyLimitError } from "../errors.ts";
import { nonCachedTokens, type UsageRecord } from "../telemetry/usage.ts";

export type TokenBudgetBasis = "total" | "non_cached";

export interface RuntimeConstraints {
  maxConcurrency: number;
  maxRequests: number;
  maxAgents: number;
  maxRecursion: number;
  maxTokens?: number;
  /** Accounting basis for maxTokens enforcement: 'total' (default, includes cacheRead) or 'non_cached' (input+output+cacheWrite). */
  tokenBudgetBasis?: TokenBudgetBasis;
  maxCostUsd?: number;
  defaultTimeoutMs: number;
  /** Optional ceiling for caller-requested timeoutMs. Defaults to defaultTimeoutMs when omitted. */
  maxTimeoutMs?: number;
}

export const DEFAULT_CONSTRAINTS: RuntimeConstraints = {
  maxConcurrency: 4,
  maxRequests: 64,
  maxAgents: 16,
  maxRecursion: 0,
  defaultTimeoutMs: 120_000,
};

export type BudgetGuaranteeLevel = "exact" | "reserved_upper_bound" | "settled_only" | "unbounded";

export interface BudgetReservationRequest {
  requests?: number;
  tokens?: number;
  costUsd?: number;
}

export interface BudgetReservation {
  readonly id: string;
  readonly requests: number;
  readonly tokens: number;
  readonly costUsd: number;
  settled: boolean;
}

export interface BudgetSnapshot {
  active: number;
  requestsUsed: number;
  agentsSpawned: number;
  tokensSettled: number;
  nonCachedTokensSettled: number;
  tokenBudgetBasis: TokenBudgetBasis;
  costSettled: number;
  reservedRequests: number;
  reservedTokens: number;
  reservedCostUsd: number;
  outstandingReservations: number;
  unknownTokenSettlements: number;
  unknownNonCachedTokenSettlements: number;
  unknownCostSettlements: number;
  maxConcurrency: number;
  maxRequests: number;
  maxAgents: number;
  maxTokens?: number;
  maxCostUsd?: number;
  availableConcurrency: number;
  availableRequests: number;
  availableAgents: number;
  availableTokens?: number;
  availableCostUsd?: number;
  guarantees: {
    concurrency: BudgetGuaranteeLevel;
    requests: BudgetGuaranteeLevel;
    agents: BudgetGuaranteeLevel;
    tokens: BudgetGuaranteeLevel;
    costUsd: BudgetGuaranteeLevel;
  };
}

export class RuntimeBudget {
  readonly constraints: RuntimeConstraints;
  readonly #tokenBasis: TokenBudgetBasis;
  #active = 0;
  #requestsUsed = 0;
  #agentsSpawned = 0;
  #tokensSettled = 0;
  #nonCachedTokensSettled = 0;
  #costSettled = 0;
  #unknownTokenSettlements = 0;
  #unknownNonCachedTokenSettlements = 0;
  #unknownCostSettlements = 0;
  readonly #reservations = new Map<string, BudgetReservation>();

  constructor(constraints: RuntimeConstraints) {
    for (const key of ["maxConcurrency", "maxRequests", "maxAgents", "defaultTimeoutMs"] as const) {
      const value = constraints[key];
      if (!Number.isInteger(value) || value <= 0) throw new Error(`Invalid runtime constraint ${key}: ${value}`);
    }
    if (!Number.isInteger(constraints.maxRecursion) || constraints.maxRecursion < 0) {
      throw new Error(`Invalid runtime constraint maxRecursion: ${constraints.maxRecursion}`);
    }
    if (constraints.maxTokens !== undefined && constraints.maxTokens <= 0) throw new Error("maxTokens must be positive");
    if (constraints.maxCostUsd !== undefined && constraints.maxCostUsd <= 0) throw new Error("maxCostUsd must be positive");
    if (
      constraints.maxTimeoutMs !== undefined &&
      (!Number.isInteger(constraints.maxTimeoutMs) || constraints.maxTimeoutMs < constraints.defaultTimeoutMs)
    ) {
      throw new Error(`Invalid runtime constraint maxTimeoutMs: ${constraints.maxTimeoutMs}`);
    }
    this.constraints = { ...constraints };
    this.#tokenBasis = constraints.tokenBudgetBasis ?? "total";
  }

  get active(): number {
    return this.#active;
  }

  get requestsUsed(): number {
    return this.#requestsUsed;
  }

  get agentsSpawned(): number {
    return this.#agentsSpawned;
  }

  get tokensSettled(): number {
    return this.#tokensSettled;
  }

  get nonCachedTokensSettled(): number {
    return this.#nonCachedTokensSettled;
  }

  get costSettled(): number {
    return this.#costSettled;
  }

  #effectiveTokensSettled(): number {
    return this.#tokenBasis === "non_cached" ? this.#nonCachedTokensSettled : this.#tokensSettled;
  }

  #effectiveUnknownTokens(): number {
    return this.#tokenBasis === "non_cached" ? this.#unknownNonCachedTokenSettlements : this.#unknownTokenSettlements;
  }

  get reservedRequests(): number {
    let total = 0;
    for (const r of this.#reservations.values()) total += r.requests;
    return total;
  }

  get reservedTokens(): number {
    let total = 0;
    for (const r of this.#reservations.values()) total += r.tokens;
    return total;
  }

  get reservedCostUsd(): number {
    let total = 0;
    for (const r of this.#reservations.values()) total += r.costUsd;
    return total;
  }

  /**
   * Reserves budget ahead of concurrent execution (DESIGN §11.4):
   * Available = Total - Settled - OutstandingReservations.
   */
  reserve(request: BudgetReservationRequest): BudgetReservation {
    const requests = request.requests ?? 0;
    const tokens = request.tokens ?? 0;
    const costUsd = request.costUsd ?? 0;

    if (requests < 0 || !Number.isInteger(requests)) {
      throw new Error(`Invalid request reservation: ${requests}`);
    }
    if (tokens < 0 || !Number.isFinite(tokens)) {
      throw new Error(`Invalid token reservation: ${tokens}`);
    }
    if (costUsd < 0 || !Number.isFinite(costUsd)) {
      throw new Error(`Invalid cost reservation: ${costUsd}`);
    }

    if (this.#requestsUsed + this.reservedRequests + requests > this.constraints.maxRequests) {
      throw new BudgetExceededError("maxRequests");
    }
    if (this.constraints.maxTokens !== undefined) {
      if (this.#effectiveUnknownTokens() > 0) throw new BudgetExceededError("maxTokens");
      if (tokens > 0 && this.#effectiveTokensSettled() + this.reservedTokens + tokens > this.constraints.maxTokens) {
        throw new BudgetExceededError("maxTokens");
      }
      if (this.#effectiveTokensSettled() + this.reservedTokens >= this.constraints.maxTokens) {
        throw new BudgetExceededError("maxTokens");
      }
    }
    if (this.constraints.maxCostUsd !== undefined) {
      if (this.#unknownCostSettlements > 0) throw new BudgetExceededError("maxCostUsd");
      if (costUsd > 0 && this.#costSettled + this.reservedCostUsd + costUsd > this.constraints.maxCostUsd) {
        throw new BudgetExceededError("maxCostUsd");
      }
      if (this.#costSettled + this.reservedCostUsd >= this.constraints.maxCostUsd) {
        throw new BudgetExceededError("maxCostUsd");
      }
    }

    const reservation: BudgetReservation = {
      id: randomUUID(),
      requests,
      tokens,
      costUsd,
      settled: false,
    };
    this.#reservations.set(reservation.id, reservation);
    return reservation;
  }

  /** Settles an outstanding reservation against actual usage and releases it. */
  settleReservation(reservation: BudgetReservation | undefined, usage: UsageRecord | undefined): void {
    if (reservation?.settled) return;
    this.releaseReservation(reservation);
    this.settle(usage);
  }

  /** Cancels an outstanding reservation without settling usage. */
  releaseReservation(reservation: BudgetReservation | undefined): void {
    if (reservation && !reservation.settled) {
      reservation.settled = true;
      this.#reservations.delete(reservation.id);
    }
  }

  startOperation(kind: "consult" | "spawn", reserveHint?: { tokens?: number; costUsd?: number }): BudgetReservation {
    if (this.#active >= this.constraints.maxConcurrency) {
      throw new ConcurrencyLimitError(this.constraints.maxConcurrency);
    }
    if (kind === "spawn" && this.#agentsSpawned >= this.constraints.maxAgents) {
      throw new BudgetExceededError("maxAgents");
    }
    this.assertRequestAvailable();
    const reservation = this.reserve({
      requests: 0,
      ...(reserveHint?.tokens === undefined ? {} : { tokens: reserveHint.tokens }),
      ...(reserveHint?.costUsd === undefined ? {} : { costUsd: reserveHint.costUsd }),
    });
    this.#active += 1;
    if (kind === "spawn") {
      // The executor claims each provider dispatch against the request budget.
      this.#agentsSpawned += 1;
    } else {
      this.#requestsUsed += 1;
    }
    return reservation;
  }

  /** Consume only the caller's reserved headroom. Other concurrent operations
   * continue to see the full remaining reservation plus the settled counters. */
  recordTurnUsageOnReservation(reservation: BudgetReservation, usage: UsageRecord): void {
    const active = this.#reservations.get(reservation.id);
    if (!active || active.settled) return;
    const tokens = this.#tokenBasis === "non_cached" ? nonCachedTokens(usage) : usage.totalTokens;
    this.#reservations.set(reservation.id, {
      ...active,
      tokens: Math.max(0, active.tokens - (tokens ?? 0)),
      costUsd: Math.max(0, active.costUsd - (usage.costUsd ?? 0)),
    });
    this.settle(usage);
  }

  /** Hold the next tool-loop turn without charging it until dispatch. */
  reserveNextRequest(reservation: BudgetReservation): void {
    const active = this.#reservations.get(reservation.id);
    if (!active || active.requests !== 0) throw new Error("Expected a live agent without a pending request");
    this.assertRequestAvailable(reservation);
    this.#reservations.set(active.id, { ...active, requests: 1 });
  }

  chargeRequest(reservation?: BudgetReservation): void {
    this.assertRequestAvailable(reservation);
    const active = reservation && this.#reservations.get(reservation.id);
    if (active?.requests) this.#reservations.set(active.id, { ...active, requests: active.requests - 1 });
    this.#requestsUsed += 1;
  }

  assertRequestAvailable(reservation?: BudgetReservation): void {
    const own = reservation && this.#reservations.get(reservation.id);
    if (this.#requestsUsed + this.reservedRequests - (own?.requests ?? 0) >= this.constraints.maxRequests) {
      throw new BudgetExceededError("maxRequests");
    }
    if (
      this.constraints.maxTokens !== undefined &&
      (this.#effectiveUnknownTokens() > 0 || this.#effectiveTokensSettled() + this.reservedTokens - (own?.tokens ?? 0) >= this.constraints.maxTokens)
    ) {
      throw new BudgetExceededError("maxTokens");
    }
    if (
      this.constraints.maxCostUsd !== undefined &&
      (this.#unknownCostSettlements > 0 || this.#costSettled + this.reservedCostUsd - (own?.costUsd ?? 0) >= this.constraints.maxCostUsd)
    ) {
      throw new BudgetExceededError("maxCostUsd");
    }
  }

  settle(usage: UsageRecord | undefined): void {
    if (!usage) return;
    if (usage.totalTokens === undefined) this.#unknownTokenSettlements += 1;
    else this.#tokensSettled += usage.totalTokens;
    const nc = nonCachedTokens(usage);
    if (nc === undefined) this.#unknownNonCachedTokenSettlements += 1;
    else this.#nonCachedTokensSettled += nc;
    if (usage.costUsd === undefined) this.#unknownCostSettlements += 1;
    else this.#costSettled += usage.costUsd;
  }

  abortStart(kind: "consult" | "spawn", reservation?: BudgetReservation): void {
    this.releaseReservation(reservation);
    this.#active -= 1;
    if (this.#active < 0) throw new Error("Runtime slot accounting underflow");
    if (kind === "spawn") this.#agentsSpawned -= 1;
    else this.#requestsUsed -= 1;
  }

  release(): void {
    this.#active -= 1;
    if (this.#active < 0) throw new Error("Runtime slot accounting underflow");
  }

  snapshot(): BudgetSnapshot {
    const reservedRequests = this.reservedRequests;
    const reservedTokens = this.reservedTokens;
    const reservedCostUsd = this.reservedCostUsd;
    return {
      active: this.#active,
      requestsUsed: this.#requestsUsed,
      agentsSpawned: this.#agentsSpawned,
      tokensSettled: this.#tokensSettled,
      nonCachedTokensSettled: this.#nonCachedTokensSettled,
      tokenBudgetBasis: this.#tokenBasis,
      costSettled: this.#costSettled,
      reservedRequests,
      reservedTokens,
      reservedCostUsd,
      outstandingReservations: this.#reservations.size,
      unknownTokenSettlements: this.#unknownTokenSettlements,
      unknownNonCachedTokenSettlements: this.#unknownNonCachedTokenSettlements,
      unknownCostSettlements: this.#unknownCostSettlements,
      maxConcurrency: this.constraints.maxConcurrency,
      maxRequests: this.constraints.maxRequests,
      maxAgents: this.constraints.maxAgents,
      ...(this.constraints.maxTokens === undefined
        ? {}
        : {
            maxTokens: this.constraints.maxTokens,
            availableTokens: Math.max(0, this.constraints.maxTokens - this.#effectiveTokensSettled() - reservedTokens),
          }),
      ...(this.constraints.maxCostUsd === undefined
        ? {}
        : {
            maxCostUsd: this.constraints.maxCostUsd,
            availableCostUsd: Math.max(0, this.constraints.maxCostUsd - this.#costSettled - reservedCostUsd),
          }),
      availableConcurrency: Math.max(0, this.constraints.maxConcurrency - this.#active),
      availableRequests: Math.max(0, this.constraints.maxRequests - this.#requestsUsed - reservedRequests),
      availableAgents: Math.max(0, this.constraints.maxAgents - this.#agentsSpawned),
      guarantees: {
        concurrency: "exact",
        requests: "exact",
        agents: "exact",
        tokens:
          this.constraints.maxTokens === undefined
            ? "unbounded"
            : reservedTokens > 0
              ? "reserved_upper_bound"
              : "settled_only",
        costUsd:
          this.constraints.maxCostUsd === undefined
            ? "unbounded"
            : reservedCostUsd > 0
              ? "reserved_upper_bound"
              : "settled_only",
      },
    };
  }
}
