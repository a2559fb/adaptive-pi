import { PermissionError, RuntimeError } from "../errors.ts";
import { INVOCATION_TYPES } from "../telemetry/trace.ts";
import type { MemoryAccessContext } from "./provenance.ts";
import type { MemoryStore } from "./store.ts";

export type AggregationDataset = "events" | "evaluations";
export type EventGroupBy = "resourceId" | "provider" | "model" | "effort" | "type" | "status" | "failureCategory";
export type EvaluationGroupBy = "resourceId" | "outcome" | "source" | "targetId";

export interface MemoryAggregateQuery {
  dataset?: AggregationDataset;
  groupBy?: EventGroupBy | EvaluationGroupBy;
  filters?: {
    projectId?: string;
    resourceId?: string;
    provider?: string;
    model?: string;
    effort?: string;
    type?: string;
    status?: string;
    source?: string;
    since?: number;
  };
  limit?: number;
  includeSampleRefs?: boolean;
}

export interface EventAggregateBucket {
  groupKey: string;
  count: number;
  completed: number;
  failed: number;
  timeout: number;
  cancelled: number;
  rejected: number;
  unknownStatus: number;
  providerFailureCount: number;
  failureRate?: number;
  reworkCount: number;
  knownUsageCount: number;
  missingUsageCount: number;
  incompleteUsageCount: number;
  totalTokensSum?: number;
  nonCachedTokensSum?: number;
  medianTotalTokens?: number;
  medianNonCachedTokens?: number;
  costUsdSum?: number;
  medianDurationMs?: number;
  p90DurationMs?: number;
  p95DurationMs?: number;
  smallSampleWarning: boolean;
  sampleRefs?: string[];
}

export interface EvaluationAggregateBucket {
  groupKey: string;
  count: number;
  pass: number;
  partial: number;
  fail: number;
  unknown: number;
  passRate?: number;
  reworkCount: number;
  smallSampleWarning: boolean;
  sampleRefs?: string[];
}

export interface MemoryAggregateResult {
  dataset: AggregationDataset;
  groupBy: string;
  scope: {
    projectId?: string;
    since?: number;
    resourceId?: string;
    provider?: string;
  };
  dataSources: string[];
  denominator: number;
  unknownCount: number;
  missingUsageCount: number;
  smallSampleWarning: boolean;
  note: string;
  buckets: Array<EventAggregateBucket | EvaluationAggregateBucket>;
}

const EVENT_GROUP_COLUMNS: Record<EventGroupBy, string> = {
  resourceId: "resource_id",
  provider: "provider",
  model: "model",
  effort: "effort",
  type: "type",
  status: "status",
  failureCategory: "failure_category",
};

const EVAL_GROUP_COLUMNS: Record<EvaluationGroupBy, string> = {
  resourceId: "resource_id",
  outcome: "outcome",
  source: "source",
  targetId: "target_id",
};

// The index keeps summary rows available for explicit type queries. Avoid
// parsing unrelated telemetry JSON on the latency and general aggregation paths.
const EXCLUDE_INFERENCE_SUMMARIES = `CASE WHEN type IN ('inference_frame', 'pre_delivery_review')
  THEN json_extract(metadata_json, '$.usageAccounting') IS NOT 'summary' ELSE 1 END`;

const SMALL_SAMPLE_THRESHOLD = 5;
const MAX_BUCKETS = 30;

function percentile(sorted: readonly number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

/**
 * Deterministic read-only statistics over whitelisted objective tables (DESIGN §15.4, §16).
 * Never accepts arbitrary SQL; always reports sample size, unknown/missing counts, scope,
 * small-sample warnings, and 1-2 representative references.
 */
export class MemoryAggregation {
  readonly #store: MemoryStore;

  constructor(store: MemoryStore) {
    this.#store = store;
  }

  /**
   * Read recent completed invocation latencies per resource_id from objective `event_index`
   * so `ResourceRegistry` can expose truthful historical p50/p90 latency without a separate DB (v0.8, §11.2).
   */
  resourceLatencySamples(scope?: { projectId?: string; maxPerResource?: number }): Map<string, number[]> {
    const maxPerResource = Math.max(1, Math.min(scope?.maxPerResource ?? 200, 500));
    const conditions = [
      "status = 'completed'",
      "resource_id IS NOT NULL",
      "duration_ms IS NOT NULL",
      "duration_ms >= 0",
      `type IN (${INVOCATION_TYPES.map(() => "?").join(",")})`,
      EXCLUDE_INFERENCE_SUMMARIES,
    ];
    const params: Array<string | number> = [...INVOCATION_TYPES];
    if (scope?.projectId !== undefined) {
      conditions.push("project_id = ?");
      params.push(scope.projectId);
    }
    const rows = this.#store.db
      .prepare(
        `SELECT resource_id, duration_ms
         FROM event_index
         WHERE ${conditions.join(" AND ")}
         ORDER BY started_at DESC`,
      )
      .all(...params) as Array<{ resource_id: string; duration_ms: number }>;

    const out = new Map<string, number[]>();
    for (const row of rows) {
      let arr = out.get(row.resource_id);
      if (!arr) {
        arr = [];
        out.set(row.resource_id, arr);
      }
      if (arr.length < maxPerResource) {
        arr.push(row.duration_ms);
      }
    }
    return out;
  }

  aggregate(query: MemoryAggregateQuery, access: MemoryAccessContext): MemoryAggregateResult {
    if (access.allowObservations === false && access.actorType === "model") {
      throw new PermissionError("Aggregate statistics over runtime observations are disabled in current memory mode");
    }

    const dataset: AggregationDataset = query.dataset ?? "events";
    const limit = Math.max(1, Math.min(query.limit ?? 15, MAX_BUCKETS));
    const includeSampleRefs = query.includeSampleRefs ?? true;

    const effectiveProject =
      access.projectId !== undefined && !access.allowCrossProject
        ? access.projectId
        : query.filters?.projectId;

    if (dataset === "events") {
      return this.#aggregateEvents(query, effectiveProject, limit, includeSampleRefs);
    }
    return this.#aggregateEvaluations(query, effectiveProject, limit, includeSampleRefs);
  }

  #aggregateEvents(
    query: MemoryAggregateQuery,
    effectiveProject: string | undefined,
    limit: number,
    includeSampleRefs: boolean,
  ): MemoryAggregateResult {
    const groupBy = (query.groupBy ?? "resourceId") as EventGroupBy;
    const col = EVENT_GROUP_COLUMNS[groupBy];
    if (!col) {
      throw new RuntimeError(
        "invalid_argument",
        `Unsupported groupBy '${String(query.groupBy)}' for events. Allowed: ${Object.keys(EVENT_GROUP_COLUMNS).join(", ")}`,
      );
    }

    const conditions: string[] = ["status != 'running'"];
    const params: Array<string | number> = [];

    if (effectiveProject !== undefined) {
      conditions.push("project_id = ?");
      params.push(effectiveProject);
    }
    if (query.filters?.resourceId !== undefined) {
      conditions.push("resource_id = ?");
      params.push(query.filters.resourceId);
    }
    if (query.filters?.provider !== undefined) {
      conditions.push("provider = ?");
      params.push(query.filters.provider);
    }
    if (query.filters?.model !== undefined) {
      conditions.push("model = ?");
      params.push(query.filters.model);
    }
    if (query.filters?.effort !== undefined) {
      conditions.push("effort = ?");
      params.push(query.filters.effort);
    }
    if (query.filters?.type !== undefined) {
      conditions.push("type = ?");
      params.push(query.filters.type);
    } else {
      // Parent frame/review events are queryable by explicit type, but their
      // usage belongs to the inference span already present in this index.
      conditions.push("type NOT LIKE 'memory_%'", EXCLUDE_INFERENCE_SUMMARIES);
    }
    if (query.filters?.status !== undefined) {
      conditions.push("status = ?");
      params.push(query.filters.status);
    }
    if (query.filters?.since !== undefined) {
      conditions.push("started_at >= ?");
      params.push(query.filters.since);
    }

    const sql = `
      SELECT span_id, trace_id, task_id, type, ${col} AS grp, status, failure_category,
             duration_ms, input_tokens, output_tokens, cache_write_tokens, total_tokens, cost_usd, usage_incomplete
      FROM event_index
      WHERE ${conditions.join(" AND ")}
      ORDER BY started_at DESC
    `;

    const rows = this.#store.db.prepare(sql).all(...params) as Array<{
      span_id: string;
      trace_id: string;
      task_id: string;
      type: string;
      grp: string | null;
      status: string;
      failure_category: string | null;
      duration_ms: number | null;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      cost_usd: number | null;
      usage_incomplete: number;
    }>;

    const grouped = new Map<
      string,
      {
        count: number;
        completed: number;
        failed: number;
        timeout: number;
        cancelled: number;
        rejected: number;
        unknownStatus: number;
        providerFailureCount: number;
        knownUsageCount: number;
        missingUsageCount: number;
        incompleteUsageCount: number;
        tokensSum: number;
        hasTokens: boolean;
        tokenSamples: number[];
        nonCachedSum: number;
        hasNonCached: boolean;
        nonCachedSamples: number[];
        costSum: number;
        hasCost: boolean;
        durations: number[];
        taskOutcomes: Map<string, { attempts: number; hadFailure: boolean }>;
        sampleRefs: string[];
      }
    >();

    let unknownCount = 0;
    let missingUsageCount = 0;

    for (const row of rows) {
      const key = row.grp ?? "(unknown)";
      let entry = grouped.get(key);
      if (!entry) {
        entry = {
          count: 0,
          completed: 0,
          failed: 0,
          timeout: 0,
          cancelled: 0,
          rejected: 0,
          unknownStatus: 0,
          providerFailureCount: 0,
          knownUsageCount: 0,
          missingUsageCount: 0,
          incompleteUsageCount: 0,
          tokensSum: 0,
          hasTokens: false,
          tokenSamples: [],
          nonCachedSum: 0,
          hasNonCached: false,
          nonCachedSamples: [],
          costSum: 0,
          hasCost: false,
          durations: [],
          taskOutcomes: new Map(),
          sampleRefs: [],
        };
        grouped.set(key, entry);
      }
      entry.count += 1;
      if (row.status === "completed") entry.completed += 1;
      else if (row.status === "failed") entry.failed += 1;
      else if (row.status === "timeout") entry.timeout += 1;
      else if (row.status === "cancelled") entry.cancelled += 1;
      else if (row.status === "rejected") entry.rejected += 1;
      else {
        entry.unknownStatus += 1;
        unknownCount += 1;
      }

      if (row.failure_category !== null && row.failure_category.length > 0) {
        entry.providerFailureCount += 1;
      }

      // Track objective rework: non-root compute/delegation attempts on the same task_id with at least one failure/timeout/cancel + retry.
      if (row.type !== "root_inference" && row.type !== "evaluation" && row.type !== "workspace_guard_blocked") {
        const taskStat = entry.taskOutcomes.get(row.task_id) ?? { attempts: 0, hadFailure: false };
        taskStat.attempts += 1;
        if (row.status === "failed" || row.status === "timeout" || row.status === "cancelled") {
          taskStat.hadFailure = true;
        }
        entry.taskOutcomes.set(row.task_id, taskStat);
      }

      if (row.usage_incomplete === 1) entry.incompleteUsageCount += 1;
      if (row.total_tokens === null) {
        entry.missingUsageCount += 1;
        missingUsageCount += 1;
      } else {
        entry.knownUsageCount += 1;
        entry.tokensSum += row.total_tokens;
        entry.hasTokens = true;
        entry.tokenSamples.push(row.total_tokens);
      }
      if (row.input_tokens !== null && row.output_tokens !== null) {
        const nc = row.input_tokens + row.output_tokens + (row.cache_write_tokens ?? 0);
        entry.nonCachedSum += nc;
        entry.hasNonCached = true;
        entry.nonCachedSamples.push(nc);
      }
      if (row.cost_usd !== null) {
        entry.costSum += row.cost_usd;
        entry.hasCost = true;
      }
      if (row.duration_ms !== null) {
        entry.durations.push(row.duration_ms);
      }
      if (includeSampleRefs && entry.sampleRefs.length < 2) {
        entry.sampleRefs.push(`obs:span:${row.span_id}`);
      }
    }

    const buckets: EventAggregateBucket[] = [...grouped.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, limit)
      .map(([groupKey, g]) => {
        const sortedDurations = [...g.durations].sort((a, b) => a - b);
        const sortedTokens = [...g.tokenSamples].sort((a, b) => a - b);
        const sortedNonCached = [...g.nonCachedSamples].sort((a, b) => a - b);
        const medianDurationMs = percentile(sortedDurations, 0.5);
        const p90DurationMs = percentile(sortedDurations, 0.9);
        const p95DurationMs = percentile(sortedDurations, 0.95);
        const medianTotalTokens = percentile(sortedTokens, 0.5);
        const medianNonCachedTokens = percentile(sortedNonCached, 0.5);
        let reworkCount = 0;
        for (const stat of g.taskOutcomes.values()) {
          if (stat.hadFailure && stat.attempts >= 2) reworkCount += 1;
        }
        const failureRate = g.count > 0 ? Number(((g.failed + g.timeout) / g.count).toFixed(4)) : undefined;
        return {
          groupKey,
          count: g.count,
          completed: g.completed,
          failed: g.failed,
          timeout: g.timeout,
          cancelled: g.cancelled,
          rejected: g.rejected,
          unknownStatus: g.unknownStatus,
          providerFailureCount: g.providerFailureCount,
          ...(failureRate === undefined ? {} : { failureRate }),
          reworkCount,
          knownUsageCount: g.knownUsageCount,
          missingUsageCount: g.missingUsageCount,
          incompleteUsageCount: g.incompleteUsageCount,
          ...(g.hasTokens ? { totalTokensSum: g.tokensSum } : {}),
          ...(g.hasNonCached ? { nonCachedTokensSum: g.nonCachedSum } : {}),
          ...(medianTotalTokens === undefined ? {} : { medianTotalTokens }),
          ...(medianNonCachedTokens === undefined ? {} : { medianNonCachedTokens }),
          ...(g.hasCost ? { costUsdSum: Number(g.costSum.toFixed(6)) } : {}),
          ...(medianDurationMs === undefined ? {} : { medianDurationMs }),
          ...(p90DurationMs === undefined ? {} : { p90DurationMs }),
          ...(p95DurationMs === undefined ? {} : { p95DurationMs }),
          smallSampleWarning: g.count < SMALL_SAMPLE_THRESHOLD,
          ...(includeSampleRefs ? { sampleRefs: g.sampleRefs } : {}),
        };
      });

    return {
      dataset: "events",
      groupBy,
      scope: {
        ...(effectiveProject === undefined ? {} : { projectId: effectiveProject }),
        ...(query.filters?.since === undefined ? {} : { since: query.filters.since }),
        ...(query.filters?.resourceId === undefined ? {} : { resourceId: query.filters.resourceId }),
        ...(query.filters?.provider === undefined ? {} : { provider: query.filters.provider }),
      },
      dataSources: ["event_index (trusted runtime telemetry)"],
      denominator: rows.length,
      unknownCount,
      missingUsageCount,
      smallSampleWarning: rows.length < SMALL_SAMPLE_THRESHOLD,
      note: "Observed historical counts only; selection bias applies and execution completion does not prove task correctness.",
      buckets,
    };
  }

  #aggregateEvaluations(
    query: MemoryAggregateQuery,
    effectiveProject: string | undefined,
    limit: number,
    includeSampleRefs: boolean,
  ): MemoryAggregateResult {
    const groupBy = (query.groupBy ?? "resourceId") as EvaluationGroupBy;
    const col = EVAL_GROUP_COLUMNS[groupBy];
    if (!col) {
      throw new RuntimeError(
        "invalid_argument",
        `Unsupported groupBy '${String(query.groupBy)}' for evaluations. Allowed: ${Object.keys(EVAL_GROUP_COLUMNS).join(", ")}`,
      );
    }

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (effectiveProject !== undefined) {
      conditions.push("project_id = ?");
      params.push(effectiveProject);
    }
    if (query.filters?.resourceId !== undefined) {
      conditions.push("resource_id = ?");
      params.push(query.filters.resourceId);
    }
    if (query.filters?.source !== undefined) {
      conditions.push("source = ?");
      params.push(query.filters.source);
    }
    if (query.filters?.since !== undefined) {
      conditions.push("observed_at >= ?");
      params.push(query.filters.since);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `
      SELECT id, target_id, ${col} AS grp, outcome
      FROM evaluations
      ${where}
      ORDER BY observed_at DESC
    `;

    const rows = this.#store.db.prepare(sql).all(...params) as Array<{
      id: string;
      target_id: string;
      grp: string | null;
      outcome: string;
    }>;

    const grouped = new Map<
      string,
      {
        count: number;
        pass: number;
        partial: number;
        fail: number;
        unknown: number;
        targetOutcomes: Map<string, { attempts: number; hadNegative: boolean }>;
        sampleRefs: string[];
      }
    >();
    let unknownCount = 0;

    for (const row of rows) {
      const key = row.grp ?? "(unknown)";
      let entry = grouped.get(key);
      if (!entry) {
        entry = {
          count: 0,
          pass: 0,
          partial: 0,
          fail: 0,
          unknown: 0,
          targetOutcomes: new Map(),
          sampleRefs: [],
        };
        grouped.set(key, entry);
      }
      entry.count += 1;
      if (row.outcome === "pass") entry.pass += 1;
      else if (row.outcome === "partial") entry.partial += 1;
      else if (row.outcome === "fail") entry.fail += 1;
      else {
        entry.unknown += 1;
        unknownCount += 1;
      }
      const targetStat = entry.targetOutcomes.get(row.target_id) ?? { attempts: 0, hadNegative: false };
      targetStat.attempts += 1;
      if (row.outcome === "fail" || row.outcome === "partial") targetStat.hadNegative = true;
      entry.targetOutcomes.set(row.target_id, targetStat);
      if (includeSampleRefs && entry.sampleRefs.length < 2) {
        entry.sampleRefs.push(`obs:eval:${row.id}`);
      }
    }

    const buckets: EvaluationAggregateBucket[] = [...grouped.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, limit)
      .map(([groupKey, g]) => {
        const decided = g.pass + g.partial + g.fail;
        const passRate = decided > 0 ? Number((g.pass / decided).toFixed(4)) : undefined;
        let reworkCount = 0;
        for (const stat of g.targetOutcomes.values()) {
          if (stat.hadNegative && stat.attempts >= 2) reworkCount += 1;
        }
        return {
          groupKey,
          count: g.count,
          pass: g.pass,
          partial: g.partial,
          fail: g.fail,
          unknown: g.unknown,
          ...(passRate === undefined ? {} : { passRate }),
          reworkCount,
          smallSampleWarning: g.count < SMALL_SAMPLE_THRESHOLD,
          ...(includeSampleRefs ? { sampleRefs: g.sampleRefs } : {}),
        };
      });

    return {
      dataset: "evaluations",
      groupBy,
      scope: {
        ...(effectiveProject === undefined ? {} : { projectId: effectiveProject }),
        ...(query.filters?.since === undefined ? {} : { since: query.filters.since }),
        ...(query.filters?.resourceId === undefined ? {} : { resourceId: query.filters.resourceId }),
      },
      dataSources: ["evaluations (observed test/human/judge/self signals, not merged into one reward)"],
      denominator: rows.length,
      unknownCount,
      missingUsageCount: 0,
      smallSampleWarning: rows.length < SMALL_SAMPLE_THRESHOLD,
      note: "Conflicting evaluations on the same target are counted independently; check source and evidenceRefs before acting.",
      buckets,
    };
  }
}
