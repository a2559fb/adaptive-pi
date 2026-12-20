import { randomUUID } from "node:crypto";
import type { FailureCategory } from "../errors.ts";
import { classifyFailure } from "../resources/provider-status.ts";
import { nonCachedTokens, type UsageRecord } from "./usage.ts";

/** One settled executor invocation. spanId is the dispatch id; a logical parent
 * may have several distinct dispatches. No prompt, response or exception text. */
export interface InferenceReceipt {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  taskId: string;
  resourceId: string;
  status: "completed" | "failed" | "timeout" | "cancelled";
  usage?: Omit<UsageRecord, "rawUsage">;
  failureCategory?: FailureCategory;
  statusCode?: number;
}

export interface InferenceBinding {
  parentSpanId?: string;
  /** Host-only observer, not forwarded to the executor or serialized into tool output. */
  onReceipt?: (receipt: InferenceReceipt) => void;
}

/** Keep only normalized counters in host receipts. Legacy tool/trace usage
 * retains its original shape, including optional provider-specific fields. */
export function receiptUsage(usage: UsageRecord): InferenceReceipt["usage"] {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens, costUsd, durationMs } = usage;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens, costUsd, durationMs };
}

export function meteredIO(usage: UsageRecord) {
  const tokens = nonCachedTokens(usage);
  return { ...usage, ...(tokens === undefined ? { unknown: true } : { nonCachedTokens: tokens }) };
}

/** Link a one-shot frame/review summary to its consult without a global 'last
 * request' slot. A preflight rejection never produces an executor receipt. */
export function inferenceSummary() {
  const spanId = randomUUID();
  let receipt: InferenceReceipt | undefined;
  return {
    spanId,
    binding: {
      parentSpanId: spanId,
      onReceipt: (value: InferenceReceipt) => { receipt = value; },
    },
    get span() {
      return { spanId, ...(receipt && { traceId: receipt.traceId }) };
    },
    get metadata() {
      return {
        usageAccounting: "summary",
        ...(receipt && { inferenceSpanId: receipt.spanId }),
      };
    },
    failure(error: unknown) {
      const category = receipt?.failureCategory ?? classifyFailure(error).category;
      return {
        status: !receipt ? "rejected" : receipt.status === "completed" ? "failed" : receipt.status,
        calls: receipt ? 1 : 0,
        metadata: {
          failureCategory: category,
          ...(receipt?.statusCode !== undefined && { statusCode: receipt.statusCode }),
          usageUnknown: Boolean(receipt && nonCachedTokens(receipt.usage) === undefined),
        },
      };
    },
  };
}
