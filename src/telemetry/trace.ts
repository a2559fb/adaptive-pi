import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { mergeUsage, type UsageRecord } from "./usage.ts";

export interface TraceEvent {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  taskId: string;
  agentId?: string;
  resourceId?: string;
  type: string;
  startedAt: number;
  endedAt?: number;
  usage?: UsageRecord;
  status: string;
  artifactRefs?: string[];
  metadata?: Record<string, unknown>;
}

export interface TraceRecorder {
  append(event: TraceEvent): void;
  read(): TraceEvent[];
}

export class JsonlTraceRecorder implements TraceRecorder {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  append(event: TraceEvent): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, `${JSON.stringify(event)}\n`, "utf8");
  }

  read(): TraceEvent[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as TraceEvent);
  }
}

export interface ResourceStats {
  requests: number;
  completed: number;
  failed: number;
  cancelled: number;
  timeout: number;
  usage: UsageRecord;
  missingUsageEvents: number;
}

/** Derived frame/review observations retain usage for legacy readers, but are
 * not new dispatches. Replays can repeat a terminal line; retries have new ids. */
export function* accountingEvents(events: readonly TraceEvent[]): IterableIterator<TraceEvent> {
  const settled = new Set<string>();
  for (const event of events) {
    if (event.metadata?.usageAccounting === "summary") continue;
    if (event.type === "inference" && event.status !== "running") {
      if (settled.has(event.spanId)) continue;
      settled.add(event.spanId);
    }
    yield event;
  }
}

export function summarizeTrace(events: readonly TraceEvent[]): Map<string, ResourceStats> {
  const collected = new Map<string, ResourceStats>();
  const usageSeen = new Set<string>();
  for (const event of accountingEvents(events)) {
    if (!event.resourceId || event.status === "running") continue;
    const stats = collected.get(event.resourceId) ?? {
      requests: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      timeout: 0,
      usage: {},
      missingUsageEvents: 0,
    };
    stats.requests += 1;
    if (event.status === "completed") stats.completed += 1;
    else if (event.status === "timeout") stats.timeout += 1;
    else if (event.status === "cancelled") stats.cancelled += 1;
    else stats.failed += 1;
    if (event.type === "inference" && event.usage &&
        (event.usage.inputTokens === undefined || event.usage.outputTokens === undefined)) stats.missingUsageEvents += 1;
    if (event.usage) {
      stats.usage = usageSeen.has(event.resourceId)
        ? mergeUsage(stats.usage, event.usage)
        : structuredClone(event.usage);
      usageSeen.add(event.resourceId);
    } else {
      stats.missingUsageEvents += 1;
    }
    collected.set(event.resourceId, stats);
  }
  return collected;
}
