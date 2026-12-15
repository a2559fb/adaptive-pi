export interface UsageRecord {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  durationMs?: number;
  /** Provider-reported usage kept alongside normalized totals. */
  rawUsage?: unknown;
}

export interface ProviderUsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
  cost?: { total?: number };
}

export function normalizeUsage(raw: ProviderUsageLike | undefined, durationMs?: number): UsageRecord {
  if (raw === undefined) return durationMs === undefined ? {} : { durationMs };
  const components = [raw.input, raw.output, raw.cacheRead, raw.cacheWrite];
  const totalTokens =
    raw.totalTokens ??
    (components.every((value): value is number => value !== undefined)
      ? components.reduce((sum, value) => sum + value, 0)
      : undefined);
  return {
    ...(raw.input === undefined ? {} : { inputTokens: raw.input }),
    ...(raw.output === undefined ? {} : { outputTokens: raw.output }),
    ...(raw.cacheRead === undefined ? {} : { cacheReadTokens: raw.cacheRead }),
    ...(raw.cacheWrite === undefined ? {} : { cacheWriteTokens: raw.cacheWrite }),
    ...(raw.reasoning === undefined ? {} : { reasoningTokens: raw.reasoning }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(raw.cost?.total === undefined ? {} : { costUsd: raw.cost.total }),
    ...(durationMs === undefined ? {} : { durationMs }),
    rawUsage: structuredClone(raw),
  };
}

function sumKnown(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined || b === undefined ? undefined : a + b;
}

function appendRawUsage(current: unknown, next: unknown): unknown {
  if (current === undefined) return next;
  if (next === undefined) return current;
  return Array.isArray(current) ? [...current, next] : [current, next];
}

/**
 * Computes billable / non-cached tokens (input + output + cacheWrite, excluding cacheRead).
 * Returns undefined whenever inputTokens or outputTokens is unknown (never assumes zero).
 */
export function nonCachedTokens(usage: UsageRecord | undefined): number | undefined {
  if (!usage) return undefined;
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) return undefined;
  return usage.inputTokens + usage.outputTokens + (usage.cacheWriteTokens ?? 0);
}

export function mergeUsage(current: UsageRecord | undefined, next: UsageRecord): UsageRecord {
  if (current === undefined) return structuredClone(next);
  const merged: UsageRecord = {
    ...(sumKnown(current.inputTokens, next.inputTokens) === undefined
      ? {}
      : { inputTokens: sumKnown(current.inputTokens, next.inputTokens) }),
    ...(sumKnown(current.outputTokens, next.outputTokens) === undefined
      ? {}
      : { outputTokens: sumKnown(current.outputTokens, next.outputTokens) }),
    ...(sumKnown(current.cacheReadTokens, next.cacheReadTokens) === undefined
      ? {}
      : { cacheReadTokens: sumKnown(current.cacheReadTokens, next.cacheReadTokens) }),
    ...(sumKnown(current.cacheWriteTokens, next.cacheWriteTokens) === undefined
      ? {}
      : { cacheWriteTokens: sumKnown(current.cacheWriteTokens, next.cacheWriteTokens) }),
    ...(sumKnown(current.reasoningTokens, next.reasoningTokens) === undefined
      ? {}
      : { reasoningTokens: sumKnown(current.reasoningTokens, next.reasoningTokens) }),
    ...(sumKnown(current.totalTokens, next.totalTokens) === undefined
      ? {}
      : { totalTokens: sumKnown(current.totalTokens, next.totalTokens) }),
    ...(sumKnown(current.costUsd, next.costUsd) === undefined
      ? {}
      : { costUsd: sumKnown(current.costUsd, next.costUsd) }),
    ...(sumKnown(current.durationMs, next.durationMs) === undefined
      ? {}
      : { durationMs: sumKnown(current.durationMs, next.durationMs) }),
  };
  const rawUsage = appendRawUsage(current.rawUsage, next.rawUsage);
  if (rawUsage !== undefined) merged.rawUsage = rawUsage;
  return merged;
}
