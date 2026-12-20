import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RuntimeError } from "../errors.ts";
import type { ComputeRuntime } from "../runtime/agent-manager.ts";
import type { Effort } from "../runtime/executor.ts";
import type { TaskControlState } from "../runtime/handoff.ts";
import type { TaskEnvelopeSnapshot } from "../runtime/task-envelope.ts";
import { getGitRepoInfo } from "../runtime/worktree.ts";
import type { VerificationRecord } from "../telemetry/verification.ts";

/** Runner-only study state snapshot schema (ADAPTIVE_PI_STUDY_STATE_FILE). */
export interface StudyStateFile {
  schema: "adaptive-pi-study-state-v1";
  sessionId: string;
  taskId: string;
  publishedAt: number;
  originalObjective?: string;
  control: TaskControlState;
  envelope?: TaskEnvelopeSnapshot;
  verification: { records: VerificationRecord[] };
}

/** Minimal host state surface needed by study-only hooks. */
export interface StudyHookState {
  sessionId: string;
  originalObjective?: string;
  forcedStudyHandoff?: boolean;
  studyStateFile?: string;
  runtime: ComputeRuntime;
  verificationLedger: {
    listAll(): VerificationRecord[];
  };
}

export function studyStateFileFromEnv(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = env.ADAPTIVE_PI_STUDY_STATE_FILE?.trim();
  return raw ? raw : undefined;
}

/** Resolve and validate an optional restored study snapshot for a branch start. */
export function readStudyRestoreState(
  sessionId: string,
  env: Record<string, string | undefined> = process.env,
): StudyStateFile | undefined {
  const path = env.ADAPTIVE_PI_RESTORE_STATE_FILE?.trim();
  if (!path) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new RuntimeError("invalid_config", `ADAPTIVE_PI_RESTORE_STATE_FILE could not be read: ${String(error)}`);
  }
  const state = parsed as Partial<StudyStateFile> | undefined;
  if (!state || state.schema !== "adaptive-pi-study-state-v1" || state.taskId !== sessionId ||
      state.sessionId !== sessionId || !state.control || state.control.taskId !== sessionId ||
      !state.verification || !Array.isArray(state.verification.records)) {
    throw new RuntimeError("invalid_config", "Invalid study restore state");
  }
  if (state.envelope && state.envelope.taskId !== sessionId) {
    throw new RuntimeError("invalid_config", "Study restore envelope task mismatch");
  }
  return state as StudyStateFile;
}

/** Atomically publish the study snapshot at quiescent message/control boundaries. */
export function publishStudyState(current: StudyHookState): void {
  const file = current.studyStateFile;
  if (!file) return;
  const payload: StudyStateFile = {
    schema: "adaptive-pi-study-state-v1",
    sessionId: current.sessionId,
    taskId: current.sessionId,
    publishedAt: Date.now(),
    ...(current.originalObjective === undefined ? {} : { originalObjective: current.originalObjective }),
    control: current.runtime.getControlState(current.sessionId),
    ...(current.runtime.envelope === undefined
      ? {}
      : { envelope: current.runtime.envelope.snapshot() }),
    verification: { records: current.verificationLedger.listAll() },
  };
  const temp = `${file}.${process.pid}.tmp`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, file);
}

/** Publish study state after each assistant message and settlement when enabled. */
export function registerStudyStatePublishing(
  pi: ExtensionAPI,
  getState: (ctx: ExtensionContext) => StudyHookState | undefined,
): void {
  if (!studyStateFileFromEnv()) return;
  const publish = (ctx: ExtensionContext): void => {
    const current = getState(ctx);
    if (current?.studyStateFile && current.sessionId === ctx.sessionManager.getSessionId()) {
      publishStudyState(current);
    }
  };
  pi.on("message_end", (_event, ctx) => publish(ctx));
  pi.on("agent_settled", (_event, ctx) => publish(ctx));
}

/**
 * Runner-only one-shot forced upgrade handoff command. Registered only when both
 * ADAPTIVE_PI_STUDY_FORCE_HANDOFF=1 and an upgrade target are configured.
 */
export function registerForcedStudyHandoff(
  pi: ExtensionAPI,
  options: {
    upgradeTarget: string | undefined;
    upgradeEffort: Effort;
    getState: (ctx: ExtensionContext) => StudyHookState;
    getFromEffort: (ctx: ExtensionContext) => string | undefined;
  },
): void {
  if (!options.upgradeTarget || process.env.ADAPTIVE_PI_STUDY_FORCE_HANDOFF !== "1") return;
  pi.registerCommand("__adaptive-pi-study-force-handoff", {
    description: "Runner-only one-shot forced upgrade handoff (study diagnostics)",
    handler: async (_args, ctx) => {
      const current = options.getState(ctx);
      if (
        !options.upgradeTarget ||
        current.forcedStudyHandoff ||
        current.runtime.getControlState(current.sessionId).controlVersion !== 1 ||
        !current.originalObjective
      ) {
        throw new RuntimeError("control_conflict", "Runner forced handoff is not available in this state");
      }
      const fromEffort = options.getFromEffort(ctx);
      const git = getGitRepoInfo(ctx.cwd);
      current.forcedStudyHandoff = true;
      try {
        await current.runtime.handoff(
          {
            taskId: current.sessionId,
            targetResourceId: options.upgradeTarget,
            objective: current.originalObjective,
            expectedControlVersion: current.runtime.getControlState(current.sessionId).controlVersion,
            ...(fromEffort === undefined ? {} : { fromEffort }),
            ...(git?.revision === undefined ? {} : { repositoryRevision: git.revision }),
            workspace: ctx.cwd,
            returnPolicy: "on_failure",
            targetEffort: options.upgradeEffort,
          },
          { sessionId: current.sessionId },
        );
      } finally {
        current.forcedStudyHandoff = false;
      }
      publishStudyState(current);
    },
  });
}

/** Monotonic study clock: one origin from intake acceptance to final delivery/expiry.
 * Root inference, frames, review, handoff/queue/wait all share this clock in v1.3 runners.
 * External hidden-evaluation time is recorded separately by the caller. */
export interface StudyClockPhase {
  name: string;
  startedAtMs: number;
  endedAtMs?: number;
  elapsedMs?: number;
  metadata?: Record<string, unknown>;
}

export class StudyMonotonicClock {
  readonly originMonoMs: number;
  readonly deadlineMonoMs?: number;
  readonly #now: () => number;
  readonly #phases: StudyClockPhase[] = [];
  readonly #marks: Array<{ name: string; atMs: number; metadata?: Record<string, unknown> }> = [];
  #deliveredAtMs?: number;

  constructor(options: { now?: () => number; originMonoMs?: number; deadlineMs?: number } = {}) {
    this.#now = options.now ?? (() => performance.now());
    this.originMonoMs = options.originMonoMs ?? this.#now();
    this.deadlineMonoMs = options.deadlineMs === undefined ? undefined : this.originMonoMs + options.deadlineMs;
  }

  elapsedMs(atMs = this.#now()): number {
    return Math.max(0, atMs - this.originMonoMs);
  }

  remainingMs(atMs = this.#now()): number | undefined {
    return this.deadlineMonoMs === undefined ? undefined : Math.max(0, this.deadlineMonoMs - atMs);
  }

  expired(atMs = this.#now()): boolean {
    return this.deadlineMonoMs !== undefined && atMs >= this.deadlineMonoMs;
  }

  mark(name: string, metadata?: Record<string, unknown>): number {
    const atMs = this.#now();
    this.#marks.push({ name, atMs: this.elapsedMs(atMs), ...(metadata === undefined ? {} : { metadata }) });
    return atMs;
  }

  startPhase(name: string, metadata?: Record<string, unknown>): number {
    const startedAtMs = this.elapsedMs();
    this.#phases.push({ name, startedAtMs, ...(metadata === undefined ? {} : { metadata }) });
    return startedAtMs;
  }

  endPhase(name: string): StudyClockPhase | undefined {
    const phase = [...this.#phases].reverse().find(item => item.name === name && item.endedAtMs === undefined);
    if (!phase) return;
    phase.endedAtMs = this.elapsedMs();
    phase.elapsedMs = Math.max(0, phase.endedAtMs - phase.startedAtMs);
    return phase;
  }

  deliver(atMs = this.#now()): void {
    if (this.#deliveredAtMs !== undefined) return;
    this.#deliveredAtMs = this.elapsedMs(atMs);
  }

  snapshot(atMs = this.#now()) {
    const elapsed = this.#deliveredAtMs ?? this.elapsedMs(atMs);
    return {
      originMonoMs: this.originMonoMs,
      ...(this.deadlineMonoMs === undefined ? {} : { deadlineMonoMs: this.deadlineMonoMs }),
      elapsedMs: elapsed,
      ...(this.deadlineMonoMs === undefined ? {} : { remainingMs: Math.max(0, this.deadlineMonoMs - (this.originMonoMs + elapsed)) }),
      delivered: this.#deliveredAtMs !== undefined,
      phases: this.#phases.map(phase => ({ ...phase })),
      marks: this.#marks.map(mark => ({ ...mark })),
    };
  }
}

/** Stable digest for frozen prefix messages; used to verify copied branches share one prefix. */
export function studyPrefixDigest(messages: unknown): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

/** Final-request verification: compare the planned outbound history digest to the request observed on wire. */
export function verifyFinalRequestDigest(
  plannedDigest: string,
  payload: { messages?: unknown; input?: unknown },
  historyMapper?: (payload: { messages?: unknown; input?: unknown }) => unknown,
): { ok: boolean; actualDigest: string } {
  const observed = historyMapper ? historyMapper(payload) : (payload.messages ?? payload.input);
  const actualDigest = studyPrefixDigest(observed);
  return { ok: actualDigest === plannedDigest, actualDigest };
}

// ---------------------------------------------------------------------------
// v1.3 045 causal write-link ledger. Events are correlated by IDs on one
// monotonic timeline; timestamps only verify ordering. Never infer a write's
// producing request from the next request or from polling alone.
// ---------------------------------------------------------------------------

export type StudyAttributionStatus = "linked" | "unknown";
export type StudyAttributionConfidence = "unique" | "ambiguous" | "none";

export interface StudyRequestEvent {
  cellId: string;
  logicalRequestId: string;
  attemptId: number;
  monotonicMs: number;
  originalDigest: string;
  finalDigest: string;
  updatePresent: boolean;
  wireUpdateHash?: string;
  usageKey?: string;
}

export interface StudyAssistantResponseEvent {
  cellId: string;
  logicalRequestId: string;
  assistantMessageId: string;
  toolCallIds: string[];
  monotonicMs: number;
  attemptId?: number;
}

export interface StudyToolStartEvent {
  cellId: string;
  toolCallId: string;
  toolName: string;
  monotonicMs?: number;
  files?: Record<string, string>;
}

export interface StudyToolEndEvent {
  cellId: string;
  toolCallId: string;
  monotonicMs?: number;
  files?: Record<string, string>;
  error?: boolean;
}

export interface StudyRelevantChange {
  cellId: string;
  path: string;
  beforeDigest: string;
  afterDigest: string;
  observedAtMs: number;
  toolCallId?: string;
  logicalRequestId?: string;
  attemptId?: number;
  assistantMessageId?: string;
  attributionStatus: StudyAttributionStatus;
  confidence: StudyAttributionConfidence;
  relevant: boolean;
  satisfiesTarget: boolean;
  source: "tool" | "polling";
}

interface ToolRecordInternal extends StudyToolStartEvent {
  monotonicMs: number;
  beforeContents: Record<string, string | undefined>;
  beforeDigests: Record<string, string>;
  afterDigests?: Record<string, string>;
  endMs?: number;
  error?: boolean;
  logicalRequestId?: string;
  attemptId?: number;
  assistantMessageId?: string;
}

function contentDigest(value: string | undefined): string {
  return value === undefined ? "absent" : createHash("sha256").update(value).digest("hex");
}

/** Correlates outbound requests, assistant tool calls, tool start/end file
 * snapshots and frozen target assertions into a first-relevant-change link.
 * Callers pass the monotonic timeline (or clock); no wall-clock ordering is used
 * to decide attribution. Overlapping/background writers become unknown. */
export class StudyCausalWriteLinker {
  readonly cellId: string;
  readonly relevantPaths: string[];
  readonly #readFile?: (path: string) => string | undefined;
  readonly #satisfiesTarget: (path: string, before: string, after: string) => boolean;
  readonly #isRelevantChange: (path: string, before: string, after: string) => boolean;
  readonly #possibleWriters: Set<string>;
  readonly #now: () => number;
  readonly #requests: StudyRequestEvent[] = [];
  readonly #responses: StudyAssistantResponseEvent[] = [];
  readonly #tools = new Map<string, ToolRecordInternal>();
  readonly #responseByToolCall = new Map<string, { logicalRequestId: string; attemptId?: number; assistantMessageId: string }>();
  readonly #toolChanges: StudyRelevantChange[] = [];
  readonly #pollingChanges: StudyRelevantChange[] = [];
  readonly #pollingBaselines = new Map<string, { content: string | undefined; digest: string }>();
  readonly #events: Array<Record<string, unknown>> = [];

  constructor(options: {
    cellId: string;
    relevantPaths: string[];
    readFile?: (path: string) => string | undefined;
    satisfiesTarget?: (path: string, before: string, after: string) => boolean;
    isRelevantChange?: (path: string, before: string, after: string) => boolean;
    possibleWriters?: string[];
    now?: () => number;
    clock?: { elapsedMs(): number };
  }) {
    this.cellId = options.cellId;
    this.relevantPaths = [...options.relevantPaths];
    this.#readFile = options.readFile;
    this.#satisfiesTarget = options.satisfiesTarget ?? ((_path, before, after) => before !== after);
    this.#isRelevantChange = options.isRelevantChange ?? (() => true);
    this.#possibleWriters = new Set(options.possibleWriters ?? ["edit", "write", "bash"]);
    this.#now = options.now ?? (options.clock ? () => options.clock!.elapsedMs() : () => performance.now());
  }

  #snapshot(files?: Record<string, string>): { contents: Record<string, string | undefined>; digests: Record<string, string> } {
    const contents: Record<string, string | undefined> = {};
    const digests: Record<string, string> = {};
    for (const path of this.relevantPaths) {
      let value: string | undefined;
      if (files && Object.hasOwn(files, path)) value = files[path];
      else if (this.#readFile) {
        try { value = this.#readFile(path); } catch { value = undefined; }
      }
      contents[path] = value;
      digests[path] = contentDigest(value);
    }
    return { contents, digests };
  }

  recordRequest(event: Omit<StudyRequestEvent, "cellId" | "monotonicMs"> & { monotonicMs?: number }): StudyRequestEvent {
    const record: StudyRequestEvent = {
      ...event, cellId: this.cellId, monotonicMs: event.monotonicMs ?? this.#now(),
    };
    this.#requests.push(record);
    this.#events.push({ type: "request", ...record });
    return { ...record };
  }

  recordResponse(event: Omit<StudyAssistantResponseEvent, "cellId" | "monotonicMs" | "attemptId"> & {
    monotonicMs?: number; attemptId?: number;
  }): StudyAssistantResponseEvent {
    const monotonicMs = event.monotonicMs ?? this.#now();
    let attemptId = event.attemptId;
    if (attemptId === undefined) {
      const candidates = this.#requests.filter(r => r.logicalRequestId === event.logicalRequestId && r.monotonicMs <= monotonicMs);
      attemptId = (candidates.at(-1) ?? this.#requests.filter(r => r.logicalRequestId === event.logicalRequestId).at(-1))?.attemptId;
    }
    const record: StudyAssistantResponseEvent = {
      ...event, cellId: this.cellId, monotonicMs, ...(attemptId === undefined ? {} : { attemptId }),
    };
    this.#responses.push(record);
    for (const toolCallId of record.toolCallIds) {
      this.#responseByToolCall.set(toolCallId, {
        logicalRequestId: record.logicalRequestId,
        ...(attemptId === undefined ? {} : { attemptId }),
        assistantMessageId: record.assistantMessageId,
      });
      const tool = this.#tools.get(toolCallId);
      if (tool) {
        tool.logicalRequestId = record.logicalRequestId;
        if (attemptId !== undefined) tool.attemptId = attemptId;
        tool.assistantMessageId = record.assistantMessageId;
      }
    }
    this.#events.push({ type: "assistant_response", ...record });
    return { ...record };
  }

  recordToolStart(event: Omit<StudyToolStartEvent, "cellId">): void {
    const monotonicMs = event.monotonicMs ?? this.#now();
    const snap = this.#snapshot(event.files);
    const linked = this.#responseByToolCall.get(event.toolCallId);
    const internal: ToolRecordInternal = {
      ...event, cellId: this.cellId, monotonicMs, beforeContents: snap.contents, beforeDigests: snap.digests,
      ...(linked ? { logicalRequestId: linked.logicalRequestId, ...(linked.attemptId === undefined ? {} : { attemptId: linked.attemptId }),
        assistantMessageId: linked.assistantMessageId } : {}),
    };
    this.#tools.set(event.toolCallId, internal);
    this.#events.push({ type: "tool_start", cellId: this.cellId, toolCallId: event.toolCallId, toolName: event.toolName,
      monotonicMs, beforeDigests: snap.digests });
  }

  recordToolEnd(event: Omit<StudyToolEndEvent, "cellId">): void {
    const tool = this.#tools.get(event.toolCallId);
    if (!tool) return;
    const endMs = event.monotonicMs ?? this.#now();
    tool.endMs = endMs;
    tool.error = event.error === true;
    const snap = this.#snapshot(event.files);
    tool.afterDigests = snap.digests;
    this.#events.push({ type: "tool_end", cellId: this.cellId, toolCallId: event.toolCallId, toolName: tool.toolName,
      monotonicMs: endMs, afterDigests: snap.digests, error: tool.error });
    if (!this.#possibleWriters.has(tool.toolName)) return;
    // Overlapping possible writers make this file change ambiguous. Sequential
    // tools never overlap (previous.endMs <= next.monotonicMs).
    const overlapping = [...this.#tools.values()].filter((other) => {
      if (!this.#possibleWriters.has(other.toolName)) return false;
      if (other.toolCallId === tool.toolCallId) return true;
      if (other.monotonicMs > endMs) return false;
      const otherEnd = other.endMs;
      return otherEnd === undefined || otherEnd > tool.monotonicMs;
    });
    const ambiguous = overlapping.length > 1;
    const linked = this.#responseByToolCall.get(tool.toolCallId) ?? (tool.logicalRequestId ? {
      logicalRequestId: tool.logicalRequestId, ...(tool.attemptId === undefined ? {} : { attemptId: tool.attemptId }),
      assistantMessageId: tool.assistantMessageId ?? "",
    } : undefined);
    const attributionStatus: StudyAttributionStatus = !ambiguous && linked?.logicalRequestId ? "linked" : "unknown";
    const confidence: StudyAttributionConfidence = ambiguous ? "ambiguous" : attributionStatus === "linked" ? "unique" : "none";
    for (const path of this.relevantPaths) {
      const beforeDigest = tool.beforeDigests[path] ?? "absent";
      const afterDigest = snap.digests[path] ?? "absent";
      if (beforeDigest === afterDigest) continue;
      const before = tool.beforeContents[path] ?? "";
      const after = snap.contents[path] ?? "";
      let satisfies = false;
      try { satisfies = this.#satisfiesTarget(path, before, after); } catch { satisfies = false; }
      let relevant = true;
      try { relevant = this.#isRelevantChange(path, before, after); } catch { relevant = false; }
      const change: StudyRelevantChange = {
        cellId: this.cellId, path, beforeDigest, afterDigest, observedAtMs: endMs,
        ...(ambiguous || !linked ? {} : { toolCallId: tool.toolCallId, logicalRequestId: linked.logicalRequestId,
          ...(linked.attemptId === undefined ? {} : { attemptId: linked.attemptId }),
          assistantMessageId: linked.assistantMessageId }),
        attributionStatus, confidence, relevant, satisfiesTarget: satisfies, source: "tool",
      };
      // Keep toolCallId even on unknown rows for audit; request ID stays absent.
      if (attributionStatus === "unknown") change.toolCallId = tool.toolCallId;
      this.#toolChanges.push(change);
      this.#events.push({ type: "file_change", ...change, toolName: tool.toolName, error: tool.error });
    }
  }

  /** Auxiliary polling observation. First call primes baseline; later changes are
   * recorded as polling-only and can never be linked to a request/tool. */
  observeFileSnapshot(path: string, content: string | undefined, monotonicMs?: number): void {
    if (!this.relevantPaths.includes(path)) return;
    const digest = contentDigest(content);
    const baseline = this.#pollingBaselines.get(path);
    if (!baseline) {
      this.#pollingBaselines.set(path, { content, digest });
      return;
    }
    if (baseline.digest === digest) return;
    let satisfies = false;
    try { satisfies = this.#satisfiesTarget(path, baseline.content ?? "", content ?? ""); } catch { satisfies = false; }
    let relevant = true;
    try { relevant = this.#isRelevantChange(path, baseline.content ?? "", content ?? ""); } catch { relevant = false; }
    const observedAtMs = monotonicMs ?? this.#now();
    const change: StudyRelevantChange = {
      cellId: this.cellId, path, beforeDigest: baseline.digest, afterDigest: digest, observedAtMs,
      attributionStatus: "unknown", confidence: "none", relevant, satisfiesTarget: satisfies, source: "polling",
    };
    this.#pollingChanges.push(change);
    this.#events.push({ type: "file_change", ...change });
    this.#pollingBaselines.set(path, { content, digest });
  }

  firstRelevantChange(): StudyRelevantChange | undefined {
    const explicit = this.#toolChanges.filter(change => change.relevant)
      .sort((a, b) => a.observedAtMs - b.observedAtMs || a.path.localeCompare(b.path))[0];
    if (explicit) return { ...explicit };
    const polling = this.#pollingChanges.filter(change => change.relevant)
      .sort((a, b) => a.observedAtMs - b.observedAtMs || a.path.localeCompare(b.path))[0];
    return polling ? { ...polling } : undefined;
  }

  /** First relevant change that satisfies the frozen target convention assertion. */
  firstAdoption(): StudyRelevantChange | undefined {
    const candidates = [...this.#toolChanges, ...this.#pollingChanges]
      .filter(change => change.relevant && change.satisfiesTarget)
      .sort((a, b) => a.observedAtMs - b.observedAtMs || a.path.localeCompare(b.path));
    return candidates[0] ? { ...candidates[0] } : undefined;
  }

  allFileChanges(): StudyRelevantChange[] {
    return [...this.#toolChanges, ...this.#pollingChanges]
      .map(change => ({ ...change }))
      .sort((a, b) => a.observedAtMs - b.observedAtMs || a.path.localeCompare(b.path));
  }

  snapshot() {
    return {
      cellId: this.cellId,
      requests: this.#requests.map(r => ({ ...r })),
      responses: this.#responses.map(r => ({ ...r, toolCallIds: [...r.toolCallIds] })),
      tools: [...this.#tools.values()].map(t => ({
        cellId: this.cellId, toolCallId: t.toolCallId, toolName: t.toolName,
        ...(t.logicalRequestId === undefined ? {} : { logicalRequestId: t.logicalRequestId }),
        ...(t.attemptId === undefined ? {} : { attemptId: t.attemptId }),
        ...(t.assistantMessageId === undefined ? {} : { assistantMessageId: t.assistantMessageId }),
        startMs: t.monotonicMs, ...(t.endMs === undefined ? {} : { endMs: t.endMs }),
        beforeDigests: { ...t.beforeDigests },
        ...(t.afterDigests === undefined ? {} : { afterDigests: { ...t.afterDigests } }),
        ...(t.error === undefined ? {} : { error: t.error }),
      })),
      fileChanges: this.allFileChanges(),
      firstRelevantChange: this.firstRelevantChange() ?? null,
      pollingAuxiliaryCount: this.#pollingChanges.length,
      events: this.#events.map(e => ({ ...e })),
    };
  }
}
