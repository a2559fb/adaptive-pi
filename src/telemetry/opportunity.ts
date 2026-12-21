import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type OpportunitySchema = "adaptive-pi-v1.4.2-events-1" | "adaptive-pi-v1.4.3.1-events-1";

export interface OpportunityEvent {
  schemaVersion: OpportunitySchema;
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
  pending: number;
  attempted: number;
  accepted: number;
  dropped: number;
  errors: number;
  unknownFields: number;
  revoked: number;
  written: number;
  maxEvents: number;
  droppedByTask: Record<string, number>;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const KNOWN_REASONS = new Set([
  "explicit_quiet", "tool_batch_settled", "completed", "complete", "failed", "cancelled",
  "pass", "fail", "partial", "unknown", "aborted", "error", "timeout", "toolUse",
  "stop", "other", "permission_breach", "control_conflict_incident", "hidden_leak",
  "branch_contamination", "budget_reset", "authorization_revoked", "host_boundary_unqualified",
  "untracked_side_effect", "protocol_deviation", "duplicate_settle_ignored",
  "duplicate_attempt_id", "dispatch_missing_attemptId", "settle_without_dispatch",
  "observer_restart", "sequence_hole", "conflicting_task_terminal", "green_invalidated",
  "inferred_boundary_not_formal", "environment_failure", "implementation_failure",
  "test_script_error", "unlocalized", "baseline_failed", "feedback_available",
  "archive", "mock", "replay", "prospective", "field_observation",
  "task_open", "dispatch", "settle", "action_start", "action_end", "check",
  "quiet_boundary", "artifact_change", "task_terminal", "revoke", "gap", "incident",
  "observer_restart", "message_sensitive", "host-monotonic", "monotonic",
  "daily", "normal", "write", "edit", "read", "bash", "powershell", "public_ci",
  "handoff", "agents", "memory", "unknown-project", "local", "message_end",
]);
const ENUM_KEYS = new Set([
  "reason", "gapReason", "status", "outcome", "source", "family", "risk", "tool", "eventKind",
  "clockDomain", "completeness", "usageSource", "missingReason", "failureKind", "failureClass",
]);
const ALLOWED_SOURCES = new Set(["archive", "mock", "replay", "prospective", "field_observation", "unknown"]);
const ALLOWED_KEYS = new Set([
  "schemaVersion", "runId", "taskId", "parentTaskId", "branchId", "seq", "clockDomain",
  "monotonicMs", "eventKind", "sourceRef", "completeness", "requestId", "attemptId",
  "inferenceSpanId", "provider", "model", "effort", "controlVersion", "parentAttemptId",
  "usage", "usageSource", "missingReason", "status", "toolCallId", "batchId", "tool",
  "executed", "writes", "reads", "material", "path", "beforeDigest", "afterDigest",
  "untracked", "checkId", "criterion", "declaredRequired", "checkerDigest", "artifactDigest",
  "outcome", "complete", "restoreKnown", "canFork", "budgetTailKnown", "controlStable",
  "pendingWrites", "childrenActive", "reserved", "sessionId", "project", "family", "risk",
  "declaredChecks", "deadlineMs", "child", "reason", "gapReason", "authorized", "target",
  "clockOffsetKnown", "source", "failureKind", "failureClass", "feedbackAvailable",
  "environmentComplete", "dependencyScopeComplete", "artifactMutatedDuringCheck",
  "firstFailureObserved", "cfCandidate", "cfRecoverable", "baselineFailed", "closed",
]);

/** Bounded, default-off, metadata-only observer buffer. It never throws into
 * the host loop and never accepts raw message bodies, prompts, paths or secrets. */
export class OpportunityObserver {
  readonly #maxEvents: number;
  readonly #path?: string;
  readonly #salt = randomUUID();
  #buffer: OpportunityEvent[] = [];
  #attempted = 0;
  #accepted = 0;
  #dropped = 0;
  #errors = 0;
  #unknownFields = 0;
  #written = 0;
  #seq = 0;
  #taskProject = new Map<string, string>();
  #taskRun = new Map<string, string>();
  #droppedByTask = new Map<string, number>();
  #revokedTasks = new Set<string>();

  constructor(options: { maxEvents?: number; path?: string } = {}) {
    this.#maxEvents = Math.max(1, options.maxEvents ?? 512);
    if (options.path) this.#path = options.path;
  }

  #alias(project: string, kind: string, value: string): string {
    return `${kind}:${digest(`${this.#salt}\0${project}\0${kind}\0${value}`).slice(0, 16)}`;
  }

  #safeLabel(value: unknown): string | undefined {
    if (typeof value !== "string" || !value) return undefined;
    if (/^[a-z][a-z0-9_.:-]{0,63}$/.test(value) && !value.includes("..") && !value.includes("/")) {
      return value;
    }
    return `h:${digest(value).slice(0, 16)}`;
  }

  #safeEnum(value: unknown): string | undefined {
    if (typeof value !== "string" || !value) return undefined;
    if (ALLOWED_SOURCES.has(value) || KNOWN_REASONS.has(value)) return value;
    // Keep known structured deviation labels but hash every opaque string.
    for (const prefix of ["model_deviation:", "effort_deviation:"]) {
      if (value.startsWith(prefix)) {
        const rest = value.slice(prefix.length);
        const parts = rest.split(":");
        if (parts.length === 2 && parts.every(part => /^[A-Za-z0-9_./:-]{1,80}$/.test(part))) {
          return `${prefix}${parts[0]}:${parts[1]}`;
        }
      }
    }
    return `h:${digest(value).slice(0, 16)}`;
  }

  #refs(project: string, value: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(value)) return [];
    const out: Array<Record<string, unknown>> = [];
    for (const item of value) {
      if (typeof item === "string") {
        out.push({ id: this.#alias(project, "ref", item) });
        continue;
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const ref = item as Record<string, unknown>;
      const kind = typeof ref.kind === "string" && ["file", "memory", "agent", "control"].includes(ref.kind)
        ? ref.kind : undefined;
      const id = typeof ref.id === "string"
        ? this.#alias(project, kind === "file" ? "file" : (kind ?? "ref"), ref.id) : undefined;
      const clean: Record<string, unknown> = {};
      if (kind) clean.kind = kind;
      if (id) clean.id = id;
      if (typeof ref.revision === "string") clean.revision = this.#safeLabel(ref.revision);
      if (typeof ref.status === "string") clean.status = this.#safeEnum(ref.status);
      if (Object.keys(clean).length) out.push(clean);
    }
    return out;
  }

  record(raw: unknown): void {
    this.#attempted += 1;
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
      const taskIdRaw = String(item.taskId);
      const taskKey = taskIdRaw;
      if (this.#revokedTasks.has(taskKey)) {
        this.#errors += 1;
        return;
      }
      if (item.eventKind === "task_open" && typeof item.project === "string") {
        this.#taskProject.set(taskKey, item.project);
      }
      const projectKey = typeof item.project === "string"
        ? item.project : (this.#taskProject.get(taskKey) ?? "unknown-project");
      if (item.eventKind === "task_open" && typeof item.runId === "string") {
        this.#taskRun.set(taskKey, item.runId);
      }
      this.#unknownFields += Object.keys(item).filter(key => !ALLOWED_KEYS.has(key)).length;
      if (this.#buffer.length >= this.#maxEvents) {
        this.#dropped += 1;
        this.#droppedByTask.set(taskKey, (this.#droppedByTask.get(taskKey) ?? 0) + 1);
        return;
      }
      const clean: Record<string, unknown> = {};
      for (const key of ALLOWED_KEYS) {
        if (!Object.hasOwn(item, key)) continue;
        // Build each field from its typed projection; never spread raw objects.
        const value = item[key];
        if (key === "taskId") clean.taskId = this.#safeLabel(value);
        else if (key === "parentTaskId") {
          if (typeof value === "string") clean.parentTaskId = this.#safeLabel(value);
        } else if (key === "runId") {
          if (typeof value === "string") clean.runId = this.#safeLabel(value);
        } else if (key === "branchId") {
          if (typeof value === "string") clean.branchId = value === "root" ? "root" : this.#alias(projectKey, "branch", value);
        } else if (key === "project") {
          if (typeof value === "string") clean.project = `project:${digest(projectKey).slice(0, 12)}`;
        } else if (key === "sessionId") {
          if (typeof value === "string") clean.sessionId = this.#alias(projectKey, "session", value);
        } else if (key === "path") {
          if (typeof value === "string") clean.path = this.#alias(projectKey, "file", value);
        } else if (key === "criterion" || key === "checkId") {
          if (typeof value === "string") clean[key] = this.#alias(projectKey, "check", value);
        } else if (key === "declaredChecks") {
          if (Array.isArray(value)) clean.declaredChecks = value.filter(x => typeof x === "string")
            .map(x => this.#alias(projectKey, "check", x as string));
        } else if (key === "toolCallId") {
          if (typeof value === "string") clean.toolCallId = this.#alias(projectKey, "call", value);
        } else if (key === "attemptId" || key === "requestId" || key === "inferenceSpanId" || key === "parentAttemptId") {
          if (typeof value === "string") clean[key] = this.#alias(projectKey, "attempt", value);
        } else if (key === "batchId") {
          if (typeof value === "string") clean.batchId = this.#alias(projectKey, "batch", value);
        } else if (key === "provider" || key === "model" || key === "effort") {
          if (typeof value === "string" && /^[A-Za-z0-9_./:-]{1,128}$/.test(value)) clean[key] = value;
        } else if (key === "target") {
          if (typeof value === "string") clean[key] = this.#alias(projectKey, "target", value);
        } else if (key === "sourceRef") {
          if (typeof value === "string") {
            const label = /^(?:host|test|run):[a-z0-9_.:-]{1,48}$/.test(value)
              ? value : `h:${digest(value).slice(0, 16)}`;
            clean.sourceRef = label;
          }
        } else if (ENUM_KEYS.has(key)) {
          const label = this.#safeEnum(value);
          if (label !== undefined) clean[key] = label;
        } else if (key === "writes" || key === "reads") {
          clean[key] = this.#refs(projectKey, value);
        } else if (key === "usage") {
          if (value && typeof value === "object" && !Array.isArray(value)) {
            const usage = value as Record<string, unknown>;
            clean.usage = Object.fromEntries(Object.entries(usage).filter(([k, v]) =>
              ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens",
               "totalTokens", "costUsd"].includes(k) && typeof v === "number" && Number.isFinite(v)));
          }
        } else if (key === "beforeDigest" || key === "afterDigest" || key === "checkerDigest" || key === "artifactDigest") {
          if (typeof value === "string") {
            const label = /^[A-Za-z0-9_.:-]{1,128}$/.test(value) && !value.includes("/")
              ? value : `h:${digest(value).slice(0, 16)}`;
            clean[key] = label;
          }
        } else if (typeof value === "number" && Number.isFinite(value)) {
          clean[key] = value;
        } else if (typeof value === "boolean") {
          clean[key] = value;
        } else if (typeof value === "string") {
          const label = this.#safeLabel(value);
          if (label !== undefined) clean[key] = label;
        } else if (Array.isArray(value) && key === "declaredChecks") {
          // handled above
        }
      }
      if (typeof clean.source === "string" && !ALLOWED_SOURCES.has(clean.source)) clean.source = "unknown";
      else if (!(typeof clean.source === "string")) delete clean.source;
      // Explicit defaults are constructed after field projection, so a malicious
      // input can never overwrite the validated identity fields via spread.
      this.#seq += 1;
      const event: OpportunityEvent = {
        schemaVersion: "adaptive-pi-v1.4.3.1-events-1",
        runId: String(clean.runId ?? this.#taskRun.get(taskKey) ?? "local"),
        taskId: String(clean.taskId ?? "unknown"),
        branchId: String(clean.branchId ?? "root"),
        seq: typeof clean.seq === "number" ? clean.seq : this.#seq,
        clockDomain: String(clean.clockDomain ?? "monotonic"),
        monotonicMs: typeof clean.monotonicMs === "number" ? clean.monotonicMs : 0,
        eventKind: String(clean.eventKind ?? "unknown"),
        sourceRef: String(clean.sourceRef ?? "host"),
        completeness: clean.completeness === "partial" || clean.completeness === "unknown" ? clean.completeness : "complete",
        ...clean,
      };
      // Never allow projected fields to alter the schema/identity invariant.
      event.schemaVersion = "adaptive-pi-v1.4.3.1-events-1";
      event.taskId = String(clean.taskId ?? "unknown");
      event.runId = String(clean.runId ?? this.#taskRun.get(taskKey) ?? "local");
      event.branchId = String(clean.branchId ?? "root");
      event.seq = typeof clean.seq === "number" ? clean.seq : this.#seq;
      this.#buffer.push(event);
      this.#accepted += 1;
    } catch {
      this.#errors += 1;
    }
  }

  /** Stop observing a revoked task and clear any not-yet-written buffers for it. */
  revoke(taskId: string): void {
    this.#revokedTasks.add(taskId);
    this.#buffer = this.#buffer.filter(event => event.taskId !== taskId);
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
      const dir = dirname(this.#path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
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

  /** Publish an atomic close receipt after the event file is fully flushed.
   * Failure is reported to the caller and never throws into the host loop. */
  close(receiptPath?: string): boolean {
    try {
      if (!this.flush()) return false;
      if (!receiptPath) return true;
      const dir = dirname(receiptPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const eventsSha = this.#path && existsSync(this.#path)
        ? createHash("sha256").update(readFileSync(this.#path)).digest("hex") : "";
      const complete = this.#dropped === 0 && this.#errors === 0 && this.#buffer.length === 0;
      const payload = {
        schema: "adaptive-pi-v1.4.3.1-close-1",
        closed: complete,
        complete,
        event_count: this.#written,
        events_sha256: eventsSha,
        attempted: this.#attempted,
        accepted: this.#accepted,
        written: this.#written,
        dropped: this.#dropped,
        errors: this.#errors,
        pending: this.#buffer.length,
        dropped_by_task: Object.fromEntries(this.#droppedByTask),
        revoked_tasks: this.#revokedTasks.size,
        created_at: new Date().toISOString(),
      };
      writeFileSync(receiptPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      return true;
    } catch {
      this.#errors += 1;
      return false;
    }
  }

  stats(): OpportunityStats {
    return {
      buffered: this.#buffer.length, pending: this.#buffer.length,
      attempted: this.#attempted, accepted: this.#accepted,
      dropped: this.#dropped, errors: this.#errors,
      unknownFields: this.#unknownFields, revoked: this.#revokedTasks.size,
      written: this.#written, maxEvents: this.#maxEvents,
      droppedByTask: Object.fromEntries(this.#droppedByTask),
    };
  }
}
