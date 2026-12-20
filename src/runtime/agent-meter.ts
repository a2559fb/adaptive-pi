import type { BudgetReservation, RuntimeBudget } from "../resources/budget.ts";
import type { ComputeResource } from "../resources/registry.ts";
import { mergeUsage, nonCachedTokens, type UsageRecord } from "../telemetry/usage.ts";
import type { TurnUsageSource } from "./executor.ts";
import type { EnvelopeReservation, TaskEnvelopeTracker } from "./task-envelope.ts";

interface MeterOptions {
  resource: ComputeResource;
  budget: RuntimeBudget;
  reservation: BudgetReservation;
  envelope?: TaskEnvelopeTracker;
  initial?: EnvelopeReservation;
  perDispatch: boolean;
}

function hasCounters(turn: UsageRecord): boolean {
  return turn.totalTokens !== undefined || turn.inputTokens !== undefined || turn.outputTokens !== undefined ||
    turn.costUsd !== undefined || turn.cacheReadTokens !== undefined || turn.cacheWriteTokens !== undefined;
}

/** Keep the same lower bounds as the ledgers. Total and I+O are independent:
 * never manufacture an I+O pair from two half-reported turns. */
function mergeTurn(prior: UsageRecord | undefined, turn: UsageRecord): UsageRecord | undefined {
  if (!hasCounters(turn)) return prior;
  const merged = mergeUsage(prior, turn);
  if (!prior) return merged;
  const total = prior.totalTokens ?? turn.totalTokens;
  if (total !== undefined) merged.totalTokens ??= total;
  const metered = [prior, turn].filter(u => nonCachedTokens(u) !== undefined);
  if (metered.length === 1) {
    merged.inputTokens = metered[0]!.inputTokens;
    merged.outputTokens = metered[0]!.outputTokens;
  }
  for (const key of ["cacheReadTokens", "cacheWriteTokens"] as const) {
    const values = metered.flatMap(u => u[key] === undefined ? [] : [u[key]]);
    if (values.length) merged[key] = values.reduce((sum, value) => sum + value);
  }
  return merged;
}

/** Serial claim/receipt pairs within one child. Ordinary agents keep their slot
 * between turns; restricted peers release it during tool execution. Neither
 * path charges a separate model request just for creating the session. */
export class AgentMeter {
  readonly #options: MeterOptions;
  #slot?: EnvelopeReservation;
  #phase: "initial" | "reserved" | "pending" | "reported" | "closed" = "initial";
  #usage?: UsageRecord;
  #claims = 0;
  #unknown = 0;

  constructor(options: MeterOptions) {
    this.#options = options;
    if (options.initial) this.#slot = options.envelope!.activateAgent(options.initial);
  }

  get usage() { return this.#usage; }
  get claims() { return this.#claims; }
  get unknownUsageRequests() { return this.#unknown; }

  reserveNextRequest(): void {
    if (this.#phase === "reserved") throw new Error("Next request already reserved");
    this.#admit("reserve");
    this.#phase = "reserved";
  }

  claimRequest(): void {
    this.#admit("dispatch");
    this.#phase = "pending";
    this.#claims++;
  }

  #admit(mode: "reserve" | "dispatch"): void {
    if (this.#phase === "closed") throw new Error("Agent meter already closed");
    // A retry without a preceding terminal report closes an unknown turn.
    if (this.#phase === "pending") this.report({}, "unknown");
    const { resource, envelope, budget, reservation, perDispatch } = this.#options;
    const previous = this.#slot;
    if (envelope) {
      // Exchange the slot synchronously to recheck deadline and limits without
      // competing with our own reservation (including when maxConcurrency=1).
      this.#slot = undefined;
      if (previous) {
        if (this.#phase === "reported") envelope.settleReservation(previous);
        else envelope.releaseReservation(previous);
      }
      this.#slot = perDispatch ? envelope.reserveModelRequest(resource, "child")
        : envelope.reserveRequest(resource.id, "child", {
          totalTokens: previous?.reservedTotalTokens,
          nonCachedTokens: previous?.reservedNonCachedTokens,
          costUsd: previous?.reservedCostUsd,
        });
    }
    try {
      if (mode === "reserve") budget.reserveNextRequest(reservation);
      else budget.chargeRequest(reservation);
    } catch (error) {
      if (this.#slot) envelope!.releaseReservation(this.#slot);
      this.#slot = undefined;
      throw error;
    }
  }

  report(usage: UsageRecord, source?: TurnUsageSource): void {
    // One-shot legacy executors may supply a single receipt without a claim.
    if (this.#phase === "initial") this.claimRequest();
    if (this.#phase !== "pending") return;
    this.#phase = "reported";
    const { envelope, budget, reservation, perDispatch } = this.#options;
    const counters = source === "unknown" ? {} : usage;
    if (nonCachedTokens(counters) === undefined || counters.totalTokens === undefined) this.#unknown++;
    budget.recordTurnUsageOnReservation(reservation, counters);
    if (this.#slot) {
      if (perDispatch) {
        envelope!.settleReservation(this.#slot, counters);
        this.#slot = undefined;
      } else {
        envelope!.recordTurnUsageOnReservation(this.#slot, counters);
      }
    }
    this.#usage = mergeTurn(this.#usage, counters);
  }

  /** The executor's final aggregate is not another turn. Only use it as a
   * fallback when there is exactly one claim with no incremental report. */
  complete(aggregate: UsageRecord): void {
    if (this.#phase === "initial" && hasCounters(aggregate)) this.claimRequest();
    if (this.#phase === "pending" && this.#claims === 1) this.report(aggregate);
  }

  close(): void {
    if (this.#phase === "closed") return;
    const { envelope, budget, reservation } = this.#options;
    if (this.#phase === "pending") this.report({}, "unknown");
    if (this.#slot) {
      if (this.#phase === "reported") envelope!.settleReservation(this.#slot);
      else envelope!.releaseReservation(this.#slot);
    }
    this.#phase = "closed";
    budget.releaseReservation(reservation);
    budget.release();
  }
}
