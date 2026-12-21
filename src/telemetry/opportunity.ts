import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface OpportunityEvent {
  schemaVersion: "adaptive-pi-v1.4.2-events-1";
  runId: string;
  taskId: string;
  branchId: string;
  seq: number;
  clockDomain: string;
  monotonicMs: number;
  eventKind: string;
  sourceRef: string;
  completeness: "complete" | "partial" | "unknown";
  [key: string]: unknown;
}

export interface OpportunityStats {
  buffered: number;
  dropped: number;
  errors: number;
  written: number;
  maxEvents: number;
}

const ALLOWED_KEYS = new Set([
  "schemaVersion", "runId", "taskId", "branchId", "seq", "clockDomain", "monotonicMs",
  "eventKind", "sourceRef", "completeness", "requestId", "attemptId", "inferenceSpanId",
  "provider", "model", "effort", "controlVersion", "parentAttemptId", "usage", "usageSource",
  "missingReason", "status", "toolCallId", "batchId", "tool", "executed", "writes", "reads",
  "material", "path", "beforeDigest", "afterDigest", "untracked", "checkId", "criterion",
  "declaredRequired", "checkerDigest", "artifactDigest", "outcome", "complete", "restoreKnown",
  "canFork", "budgetTailKnown", "controlStable", "pendingWrites", "childrenActive", "reserved",
  "sessionId", "project", "family", "risk", "declaredChecks", "deadlineMs", "child", "reason",
  "gapReason", "authorized", "target", "clockOffsetKnown",
]);

/** Bounded, default-off, metadata-only observer buffer. It never throws into
 * the host loop or accepts raw message bodies, prompts, paths or secrets. */
export class OpportunityObserver {
  readonly #maxEvents: number;
  readonly #path?: string;
  #buffer: OpportunityEvent[] = [];
  #dropped = 0;
  #errors = 0;
  #written = 0;
  #seq = 0;

  constructor(options: { maxEvents?: number; path?: string } = {}) {
    this.#maxEvents = Math.max(1, options.maxEvents ?? 512);
    if (options.path) this.#path = options.path;
  }

  record(raw: unknown): void {
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        this.#errors += 1;
        return;
      }
      const item = raw as Record<string, unknown>;
      if (!item.taskId || !item.eventKind) {
        this.#errors += 1;
        return;
      }
      if (this.#buffer.length >= this.#maxEvents) {
        this.#dropped += 1;
        return;
      }
      const clean: Record<string, unknown> = {};
      for (const key of ALLOWED_KEYS) if (Object.hasOwn(item, key)) clean[key] = item[key];
      if (clean.usage && typeof clean.usage === "object" && !Array.isArray(clean.usage)) {
        const usage = clean.usage as Record<string, unknown>;
        clean.usage = Object.fromEntries(Object.entries(usage).filter(([key]) =>
          ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens",
           "totalTokens", "costUsd"].includes(key) && typeof usage[key] === "number"));
      }
      this.#seq += 1;
      const event: OpportunityEvent = {
        schemaVersion: "adaptive-pi-v1.4.2-events-1",
        runId: String(clean.runId ?? "local"),
        taskId: String(clean.taskId),
        branchId: String(clean.branchId ?? "root"),
        seq: typeof clean.seq === "number" ? clean.seq : this.#seq,
        clockDomain: String(clean.clockDomain ?? "monotonic"),
        monotonicMs: typeof clean.monotonicMs === "number" ? clean.monotonicMs : 0,
        eventKind: String(clean.eventKind),
        sourceRef: String(clean.sourceRef ?? "host"),
        completeness: clean.completeness === "partial" || clean.completeness === "unknown" ? clean.completeness : "complete",
        ...clean,
      };
      this.#buffer.push(event);
    } catch {
      this.#errors += 1;
    }
  }

  drain(): OpportunityEvent[] {
    const out = this.#buffer;
    this.#buffer = [];
    return out;
  }

  flush(): boolean {
    if (!this.#path) return true;
    if (this.#buffer.length === 0) return true;
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      const lines = this.#buffer.map(event => `${JSON.stringify(event)}\n`).join("");
      appendFileSync(this.#path, lines, { encoding: "utf8", mode: 0o600 });
      this.#written += this.#buffer.length;
      this.#buffer = [];
      return true;
    } catch {
      this.#errors += 1;
      return false;
    }
  }

  stats(): OpportunityStats {
    return { buffered: this.#buffer.length, dropped: this.#dropped, errors: this.#errors,
      written: this.#written, maxEvents: this.#maxEvents };
  }
}
