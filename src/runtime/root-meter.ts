import { randomUUID } from "node:crypto";
import type { TraceEvent } from "../telemetry/trace.ts";
import { hasMeteredTokens, nonCachedTokens, terminalCompletionsUsage, terminalResponsesUsage, type UsageRecord } from "../telemetry/usage.ts";
import type { TaskControlState } from "./handoff.ts";
import type { EnvelopeReservation, TaskEnvelopeTracker } from "./task-envelope.ts";

interface RootDispatch {
  spanId: string;
  resourceId: string;
  startedAt: number;
  controlVersion: number;
  handoffId?: string;
  reservation?: EnvelopeReservation;
  terminal?: UsageRecord;
}

function dispatch(resourceId: string, control: TaskControlState): RootDispatch {
  return { spanId: randomUUID(), resourceId, startedAt: Date.now(), controlVersion: control.controlVersion,
    ...(control.activeHandoffId ? { handoffId: control.activeHandoffId } : {}) };
}

/** Pi serializes root turns. Bind the controller and the budget hold at header
 * admission, not at handoff commit, payload audit, or the next message_end. */
export class RootMeter {
  readonly #envelope?: TaskEnvelopeTracker;
  #sawHeader = false;
  #pending?: RootDispatch;

  constructor(envelope?: TaskEnvelopeTracker) { this.#envelope = envelope; }

  get spanId() { return this.#pending?.spanId; }

  begin(resourceId: string, control: TaskControlState, reserveBounded?: (envelope: TaskEnvelopeTracker) => EnvelopeReservation): void {
    if (this.#pending) throw new Error("Unsettled root dispatch");
    this.#sawHeader = true;
    // Failure leaves no claim for Pi's synthetic abort message.
    const reservation = this.#envelope && (reserveBounded
      ? reserveBounded(this.#envelope) : this.#envelope.reserveRequest(resourceId, "root"));
    this.#pending = { ...dispatch(resourceId, control), reservation };
  }

  observeStream(resourceId: string, api: string, data: unknown): void {
    const pending = this.#pending;
    if (!pending || pending.resourceId !== resourceId) return;
    const usage = api === "openai-responses" ? terminalResponsesUsage(data)
      : api === "openai-completions" ? terminalCompletionsUsage(data) : undefined;
    if (usage) pending.terminal = usage;
  }

  rejectPayload(): void {
    if (this.#pending?.reservation) this.#envelope!.releaseReservation(this.#pending.reservation);
    this.#pending = undefined;
  }

  finish(resourceId: string, control: TaskControlState, message: UsageRecord) {
    // Passive hosts without header hooks retain the old message-only path.
    // Once headers are observed, a replay or a refused turn is never a charge.
    if (!this.#pending && !this.#sawHeader) this.#pending = dispatch(resourceId, control);
    if (this.#pending?.resourceId !== resourceId || this.#pending.controlVersion !== control.controlVersion) return;
    return this.#settle(message);
  }

  /** A new header, the end of the run, or shutdown can be the only indication
   * that Pi has abandoned a request. Keep it visible without inventing usage. */
  interrupt(taskId: string, reason: "retry" | "settled" | "shutdown"): Omit<TraceEvent, "traceId"> | undefined {
    if (!this.#pending) return;
    const { startedAt, spanId, resourceId } = this.#pending;
    const { usage, metadata } = this.#settle();
    return { taskId, spanId, resourceId, type: "root_inference", startedAt, endedAt: Date.now(),
      status: reason === "retry" ? "failed" : "cancelled", usage,
      metadata: { ...metadata, sessionId: taskId, missingMessageEnd: reason } };
  }

  #settle(message?: UsageRecord) {
    const pending = this.#pending!;
    this.#pending = undefined;
    // Pi initializes failed streams with all counters (including price) at zero.
    const partial = message && [message.inputTokens, message.outputTokens, message.totalTokens,
      message.cacheReadTokens, message.cacheWriteTokens].some(value => value !== undefined && value > 0);
    const usage = message && hasMeteredTokens(message) ? message : pending.terminal ?? (partial ? message : undefined);
    if (pending.reservation) this.#envelope!.settleReservation(pending.reservation, usage ?? {});
    else if (!this.#sawHeader) {
      this.#envelope?.recordRequest(pending.resourceId, "root");
      this.#envelope?.recordUsage(pending.resourceId, usage ?? {});
    }
    return { spanId: pending.spanId, usage, metadata: {
      controlVersion: pending.controlVersion,
      ...(pending.handoffId ? { handoffId: pending.handoffId } : {}),
      usageSource: !usage ? "unknown" : usage === message ? "message_end" : "terminal_receipt",
      ...(usage?.totalTokens === undefined || nonCachedTokens(usage) === undefined ? { usageIncomplete: true } : {}),
    } };
  }
}
