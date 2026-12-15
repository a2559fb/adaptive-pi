import { BudgetExceededError, ConcurrencyLimitError } from "../errors.ts";
import type { UsageRecord } from "../telemetry/usage.ts";

export interface RuntimeConstraints {
  maxConcurrency: number;
  maxRequests: number;
  maxAgents: number;
  maxRecursion: number;
  maxTokens?: number;
  maxCostUsd?: number;
  defaultTimeoutMs: number;
}

export const DEFAULT_CONSTRAINTS: RuntimeConstraints = {
  maxConcurrency: 4,
  maxRequests: 64,
  maxAgents: 16,
  maxRecursion: 0,
  defaultTimeoutMs: 120_000,
};

export class RuntimeBudget {
  readonly constraints: RuntimeConstraints;
  #active = 0;
  #requestsUsed = 0;
  #agentsSpawned = 0;
  #tokensSettled = 0;
  #costSettled = 0;
  #unknownTokenSettlements = 0;
  #unknownCostSettlements = 0;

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
    this.constraints = { ...constraints };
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

  get costSettled(): number {
    return this.#costSettled;
  }

  startOperation(kind: "consult" | "spawn"): void {
    if (this.#active >= this.constraints.maxConcurrency) {
      throw new ConcurrencyLimitError(this.constraints.maxConcurrency);
    }
    if (kind === "spawn" && this.#agentsSpawned >= this.constraints.maxAgents) {
      throw new BudgetExceededError("maxAgents");
    }
    this.assertRequestAvailable();
    this.#active += 1;
    if (kind === "spawn") {
      // The executor claims each provider dispatch against the request budget.
      this.#agentsSpawned += 1;
    } else {
      this.#requestsUsed += 1;
    }
  }

  chargeRequest(): void {
    this.assertRequestAvailable();
    this.#requestsUsed += 1;
  }

  assertRequestAvailable(): void {
    if (this.#requestsUsed >= this.constraints.maxRequests) throw new BudgetExceededError("maxRequests");
    if (
      this.constraints.maxTokens !== undefined &&
      (this.#unknownTokenSettlements > 0 || this.#tokensSettled >= this.constraints.maxTokens)
    ) {
      throw new BudgetExceededError("maxTokens");
    }
    if (
      this.constraints.maxCostUsd !== undefined &&
      (this.#unknownCostSettlements > 0 || this.#costSettled >= this.constraints.maxCostUsd)
    ) {
      throw new BudgetExceededError("maxCostUsd");
    }
  }

  settle(usage: UsageRecord | undefined): void {
    if (!usage) return;
    if (usage.totalTokens === undefined) this.#unknownTokenSettlements += 1;
    else this.#tokensSettled += usage.totalTokens;
    if (usage.costUsd === undefined) this.#unknownCostSettlements += 1;
    else this.#costSettled += usage.costUsd;
  }

  abortStart(kind: "consult" | "spawn"): void {
    this.#active -= 1;
    if (this.#active < 0) throw new Error("Runtime slot accounting underflow");
    if (kind === "spawn") this.#agentsSpawned -= 1;
    else this.#requestsUsed -= 1;
  }

  release(): void {
    this.#active -= 1;
    if (this.#active < 0) throw new Error("Runtime slot accounting underflow");
  }

  snapshot(): Record<string, number | undefined> {
    return {
      active: this.#active,
      requestsUsed: this.#requestsUsed,
      agentsSpawned: this.#agentsSpawned,
      tokensSettled: this.#tokensSettled,
      costSettled: this.#costSettled,
      unknownTokenSettlements: this.#unknownTokenSettlements,
      unknownCostSettlements: this.#unknownCostSettlements,
      maxConcurrency: this.constraints.maxConcurrency,
      maxRequests: this.constraints.maxRequests,
      maxAgents: this.constraints.maxAgents,
      maxTokens: this.constraints.maxTokens,
      maxCostUsd: this.constraints.maxCostUsd,
    };
  }
}
