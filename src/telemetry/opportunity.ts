import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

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
  maxBytes: number;
  bufferedBytes: number;
  rejected: number;
  highWaterEvents: number;
  highWaterBytes: number;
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
  "authorization_scope_changed", "artifact_digest_unknown", "ambiguous_intake",
  "settled_with_pending_work", "observer_shutdown_open_task", "missing_tail",
  "retry_interrupted", "superseded_by_retry", "aborted_or_error_without_receipt",
  "child_usage", "consult", "spawn",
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
  "materialUnknown",
]);

export interface OpportunityEventSink {
  readonly runId: string;
  readonly closePath?: string;
  readonly configError?: boolean;
  readonly pathConflict?: boolean;
  record(raw: unknown): void;
  drain(): OpportunityEvent[];
  flush(): boolean;
  close(receiptPath?: string): boolean;
  revoke(taskId: string): void;
  stats(): OpportunityStats;
}

export interface OpportunityObserverOptions {
  maxEvents?: number;
  maxBytes?: number;
  flushEvents?: number;
  flushBytes?: number;
  flushIntervalMs?: number;
  autoFlush?: boolean;
  path?: string;
  cycleDir?: string;
  cycleId?: string;
  runId?: string;
}

/** Bounded, default-off, metadata-only observer buffer. It never throws into
 * the host loop and never accepts raw message bodies, prompts, paths or secrets. */
export class OpportunityObserver implements OpportunityEventSink {
  readonly #maxEvents: number;
  readonly #maxBytes: number;
  readonly #flushEvents: number;
  readonly #flushBytes: number;
  readonly #flushIntervalMs: number;
  readonly #autoFlush: boolean;
  readonly #path?: string;
  readonly #defaultReceiptPath?: string;
  readonly #cycleDir?: string;
  readonly #cycleId?: string;
  readonly #salt = randomUUID();
  #runId?: string;
  #configError = false;
  #pathChecked = false;
  #ownsPath = false;
  #pathConflict = false;
  #closed = false;
  #closedReceipt?: string;
  #buffer: OpportunityEvent[] = [];
  #bufferBytes = 0;
  #timer?: ReturnType<typeof setTimeout>;
  #timerImmediate = false;
  #attempted = 0;
  #accepted = 0;
  #rejected = 0;
  #dropped = 0;
  #highWaterEvents = 0;
  #highWaterBytes = 0;
  #errors = 0;
  #unknownFields = 0;
  #written = 0;
  #seq = 0;
  #lastSeq = 0;
  #terminalWritten = 0;
  #taskProject = new Map<string, string>();
  #taskRun = new Map<string, string>();
  #droppedByTask = new Map<string, number>();
  #revokedTasks = new Set<string>();
  #writtenTaskIds = new Set<string>();
  #revokedAfterFlush = false;

  constructor(options: OpportunityObserverOptions = {}) {
    this.#maxEvents = Math.max(1, options.maxEvents ?? 4096);
    this.#maxBytes = Math.max(1, options.maxBytes ?? 8 * 1024 * 1024);
    this.#flushEvents = Math.max(1, options.flushEvents ?? 64);
    this.#flushBytes = Math.max(1, options.flushBytes ?? 256 * 1024);
    this.#flushIntervalMs = Math.max(1, options.flushIntervalMs ?? 2000);
    this.#autoFlush = options.autoFlush !== false;
    if (options.runId) this.#runId = options.runId;
    if (options.path && options.cycleDir) {
      this.#configError = true;
      return;
    }
    if (options.cycleDir) {
      this.#cycleDir = options.cycleDir;
      const runId = options.runId ?? this.#runId ?? `run:${randomUUID()}`;
      this.#runId = runId;
      this.#cycleId = options.cycleId ?? "cycle";
      this.#path = join(options.cycleDir, "runs", runId, "events.jsonl");
      this.#defaultReceiptPath = join(options.cycleDir, "runs", runId, "close.json");
    } else if (options.path) {
      this.#path = options.path;
      this.#defaultReceiptPath = `${options.path}.close.json`;
    }
  }

  get runId(): string {
    if (!this.#runId) this.#runId = `run:${randomUUID()}`;
    return this.#runId;
  }

  get cycleId(): string | undefined { return this.#cycleId; }
  get eventsPath(): string | undefined { return this.#path; }
  get closePath(): string | undefined { return this.#defaultReceiptPath; }
  get pathConflict(): boolean { return this.#pathConflict; }
  get configError(): boolean { return this.#configError; }

  #safeDirectory(path: string): boolean {
    try {
      const stat = lstatSync(path);
      return stat.isDirectory() && !stat.isSymbolicLink();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  #ensureParentDir(path: string): boolean {
    try {
      const dir = dirname(path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      return true;
    } catch {
      return false;
    }
  }

  #ensurePath(): boolean {
    if (this.#configError) return false;
    if (!this.#path) return true;
    if (this.#ownsPath) return true;
    if (this.#pathChecked) return !this.#pathConflict && false;
    this.#pathChecked = true;
    try {
      if (this.#cycleDir) {
        const cyclePath = this.#cycleDir;
        if (!existsSync(cyclePath)) {
          try { mkdirSync(cyclePath, { recursive: true, mode: 0o700 }); } catch { /* handled below */ }
        }
        if (!this.#safeDirectory(cyclePath) || !existsSync(cyclePath)) {
          this.#pathConflict = true; this.#errors += 1; return false;
        }
        const runs = join(cyclePath, "runs");
        if (!existsSync(runs)) {
          try { mkdirSync(runs, { recursive: false, mode: 0o700 }); } catch { /* handled below */ }
        }
        if (!this.#safeDirectory(runs) || !existsSync(runs)) {
          this.#pathConflict = true; this.#errors += 1; return false;
        }
        const runDir = dirname(this.#path);
        if (!existsSync(runDir)) {
          try { mkdirSync(runDir, { recursive: false, mode: 0o700 }); } catch { /* handled below */ }
        }
        if (!this.#safeDirectory(runDir) || !existsSync(runDir)) {
          this.#pathConflict = true; this.#errors += 1; return false;
        }
      } else if (!this.#ensureParentDir(this.#path)) {
        this.#pathConflict = true; this.#errors += 1; return false;
      }
      if (existsSync(this.#path) || (this.#defaultReceiptPath && existsSync(this.#defaultReceiptPath))) {
        // A compatible single-file path is exclusive to the first run. Never
        // append to, truncate, overwrite or relabel another instance's file.
        this.#pathConflict = true;
        this.#errors += 1;
        return false;
      }
      const fd = openSync(this.#path, "wx", 0o600);
      closeSync(fd);
      this.#ownsPath = true;
      return true;
    } catch {
      this.#errors += 1;
      this.#pathConflict = true;
      return false;
    }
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

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#timerImmediate = false;
    }
  }

  #scheduleFlush(): void {
    if (!this.#autoFlush || !this.#path || this.#configError || this.#closed || this.#pathConflict) return;
    if (this.#buffer.length === 0) return;
    const immediate = this.#buffer.length >= this.#flushEvents || this.#bufferBytes >= this.#flushBytes;
    if (this.#timer !== undefined) {
      if (!immediate || this.#timerImmediate) return;
      this.#clearTimer();
    }
    const timer = setTimeout(() => {
      this.#timer = undefined;
      this.#timerImmediate = false;
      if (this.#closed || this.#pathConflict || this.#configError) return;
      try { this.flush(); } catch { this.#errors += 1; }
    }, immediate ? 0 : this.#flushIntervalMs);
    timer.unref?.();
    this.#timer = timer;
    this.#timerImmediate = immediate;
  }

  async flushAsync(): Promise<boolean> {
    this.#clearTimer();
    return Promise.resolve().then(() => this.flush());
  }

  async closeAsync(receiptPath?: string): Promise<boolean> {
    this.#clearTimer();
    return Promise.resolve().then(() => this.close(receiptPath));
  }

  record(raw: unknown): void {
    this.#attempted += 1;
    try {
      if (this.#configError || this.#closed) {
        this.#errors += 1;
        return;
      }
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
      const incomingRun = typeof item.runId === "string" ? this.#safeLabel(item.runId) : undefined;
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
        runId: String(clean.runId ?? this.#runId ?? this.#taskRun.get(taskKey) ?? "local"),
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
      if (!this.#runId) this.#runId = incomingRun ?? String(clean.runId ?? this.#taskRun.get(taskKey) ?? "local");
      event.runId = this.#runId;
      event.branchId = String(clean.branchId ?? "root");
      event.seq = typeof clean.seq === "number" ? clean.seq : this.#seq;
      const approximateBytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 1;
      if (approximateBytes > this.#maxBytes) {
        this.#rejected += 1;
        this.#errors += 1;
        return;
      }
      if (this.#bufferBytes + approximateBytes > this.#maxBytes) {
        this.#dropped += 1;
        this.#droppedByTask.set(taskKey, (this.#droppedByTask.get(taskKey) ?? 0) + 1);
        return;
      }
      this.#buffer.push(event);
      this.#bufferBytes += approximateBytes;
      this.#accepted += 1;
      this.#highWaterEvents = Math.max(this.#highWaterEvents, this.#buffer.length);
      this.#highWaterBytes = Math.max(this.#highWaterBytes, this.#bufferBytes);
      this.#scheduleFlush();
    } catch {
      this.#errors += 1;
    }
  }

  /** Stop observing a revoked task and clear any not-yet-written buffers for it. */
  revoke(taskId: string): void {
    this.#revokedTasks.add(taskId);
    if (this.#writtenTaskIds.has(taskId)) this.#revokedAfterFlush = true;
    this.#buffer = this.#buffer.filter(event => event.taskId !== taskId);
    this.#bufferBytes = this.#buffer.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event), "utf8") + 1, 0);
    if (this.#buffer.length === 0) this.#clearTimer();
  }

  drain(): OpportunityEvent[] {
    this.#clearTimer();
    const out = this.#buffer;
    this.#buffer = [];
    this.#bufferBytes = 0;
    return out;
  }

  flush(): boolean {
    this.#clearTimer();
    if (this.#configError) return false;
    if (!this.#path) return this.#buffer.length === 0;
    if (this.#pathConflict || !this.#ensurePath()) return false;
    if (this.#buffer.length === 0) return true;
    try {
      const batch = this.#buffer;
      const lines = batch.map(event => `${JSON.stringify(event)}\n`).join("");
      appendFileSync(this.#path, lines, { encoding: "utf8", mode: 0o600 });
      this.#written += batch.length;
      for (const event of batch) {
        if (typeof event.seq === "number" && event.seq > this.#lastSeq) this.#lastSeq = event.seq;
        if (event.eventKind === "task_terminal") this.#terminalWritten += 1;
        this.#writtenTaskIds.add(event.taskId);
      }
      if (!this.#runId) this.#runId = batch[0]?.runId;
      this.#buffer = [];
      this.#bufferBytes = 0;
      return true;
    } catch {
      this.#errors += 1;
      return false;
    }
  }

  /** Publish an atomic close receipt after the event file is fully flushed.
   * The return value distinguishes safe publication (true) from an ownership,
   * write or honesty failure (false); the receipt's closed/complete fields
   * separately describe whether the run itself is complete. */
  close(receiptPath?: string): boolean {
    try {
      this.#clearTimer();
      if (this.#configError || this.#pathConflict) return false;
      if (!this.flush()) return false;
      const target = receiptPath ?? this.#defaultReceiptPath;
      if (this.#closed) return !target || this.#closedReceipt === target;
      if (!target) {
        this.#closed = true;
        return true;
      }
      if (!this.#ensureParentDir(target)) {
        this.#errors += 1;
        return false;
      }
      if (existsSync(target)) {
        this.#pathConflict = true;
        this.#errors += 1;
        return false;
      }
      let actualCount = 0;
      let eventsSha = "";
      let parseFailures = 0;
      if (this.#path && existsSync(this.#path)) {
        const raw = readFileSync(this.#path);
        eventsSha = createHash("sha256").update(raw).digest("hex");
        const lines = raw.toString("utf8").split("\n").filter(line => line.trim().length > 0);
        actualCount = lines.length;
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as { runId?: unknown };
            if (!parsed || typeof parsed !== "object" || parsed.runId !== this.#runId) parseFailures += 1;
          } catch {
            parseFailures += 1;
          }
        }
      }
      const idle = this.#attempted === 0 && this.#accepted === 0 && this.#written === 0
        && actualCount === 0 && this.#dropped === 0 && this.#errors === 0
        && this.#buffer.length === 0 && !this.#revokedAfterFlush;
      const complete = idle || (this.#dropped === 0 && this.#errors === 0 && this.#buffer.length === 0
        && parseFailures === 0 && this.#rejected === 0
        && this.#attempted === this.#accepted
        && this.#accepted === this.#written && this.#written === actualCount
        && this.#written > 0 && !this.#revokedAfterFlush);
      const payload = {
        schema: "adaptive-pi-v1.4.3.2-close-1",
        closed: complete,
        complete,
        runId: this.#runId,
        ...(this.#cycleId ? { cycleId: this.#cycleId } : {}),
        event_count: actualCount,
        last_seq: this.#lastSeq,
        terminal_count: this.#terminalWritten,
        events_sha256: eventsSha,
        attempted: this.#attempted,
        accepted: this.#accepted,
        rejected: this.#rejected,
        written: this.#written,
        dropped: this.#dropped,
        errors: this.#errors,
        pending: this.#buffer.length,
        parse_failures: parseFailures,
        dropped_by_task: Object.fromEntries(this.#droppedByTask),
        revoked_tasks: this.#revokedTasks.size,
        revoked_after_write: this.#revokedAfterFlush,
        created_at: new Date().toISOString(),
      };
      const temp = `${target}.tmp-${process.pid}-${randomUUID()}`;
      try {
        const fd = openSync(temp, "wx", 0o600);
        try {
          writeSync(fd, JSON.stringify(payload, null, 2) + "\n");
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        try {
          linkSync(temp, target);
        } catch {
          // Another instance published first; never overwrite its receipt.
          this.#pathConflict = true;
          this.#errors += 1;
          return false;
        }
      } finally {
        try { if (existsSync(temp)) unlinkSync(temp); } catch { /* best effort */ }
      }
      this.#closed = true;
      this.#closedReceipt = target;
      return true;
    } catch {
      this.#errors += 1;
      return false;
    }
  }

  stats(): OpportunityStats {
    return {
      buffered: this.#buffer.length, pending: this.#buffer.length,
      attempted: this.#attempted, accepted: this.#accepted, rejected: this.#rejected,
      dropped: this.#dropped, errors: this.#errors,
      unknownFields: this.#unknownFields, revoked: this.#revokedTasks.size,
      written: this.#written, maxEvents: this.#maxEvents, maxBytes: this.#maxBytes,
      bufferedBytes: this.#bufferBytes, highWaterEvents: this.#highWaterEvents,
      highWaterBytes: this.#highWaterBytes,
      droppedByTask: Object.fromEntries(this.#droppedByTask),
    };
  }
}
