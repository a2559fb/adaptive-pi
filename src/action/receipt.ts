import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { classifyFailure } from "../resources/provider-status.ts";
import type { TraceEvent } from "../telemetry/trace.ts";
import { mergeUsage, nonCachedTokens, type UsageRecord } from "../telemetry/usage.ts";

export type ActionStatus = "completed" | "failed" | "rejected" | "cancelled" | "unknown";
export type ActionRefKind = "file" | "memory" | "agent" | "control";

export interface ActionRef {
  kind: ActionRefKind;
  id: string;
  revision?: string;
}

export interface ActionActor {
  resourceId?: string;
  provider?: string;
}

export interface ActionReceipt {
  spanId: string;
  actionId: string;
  toolCallId: string;
  parentToolCallId?: string;
  toolName: string;
  startedAt: number;
  endedAt: number;
  status: ActionStatus;
  executed: boolean;
  actor: ActionActor;
  controllerId?: string;
  controlVersion: number;
  finalControlVersion: number;
  finalControllerId?: string;
  controlChanged: boolean;
  reads: ActionRef[];
  writes: ActionRef[];
  evidenceRefs: string[];
  usage?: UsageRecord;
  properties?: { tracked: boolean; complete: boolean };
  missing: string[];
  errorCategory?: string;
  durationMs?: number;
}

interface PendingAction {
  spanId: string;
  actionId: string;
  toolCallId: string;
  parentToolCallId?: string;
  toolName: string;
  startedAt: number;
  actor: ActionActor;
  controllerId?: string;
  controlVersion: number;
  reads: ActionRef[];
  writes: ActionRef[];
  evidenceRefs: Set<string>;
  missing: Set<string>;
  usage?: UsageRecord;
  controlTarget?: string;
}

export interface ActionCallEvent {
  toolCallId: string;
  parentToolCallId?: string;
  toolName: string;
  input?: unknown;
}

export interface ActionResultEvent {
  toolCallId: string;
  toolName: string;
  details?: unknown;
  usage?: unknown;
}

export interface ActionEndEvent {
  toolCallId: string;
  toolName: string;
  isError: boolean;
  durationMs?: number;
  result?: unknown;
}

export interface ActionContext {
  cwd: string;
  actor: ActionActor;
  controllerId?: string;
  controlVersion: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

const FILE_TOOLS = new Set(["read", "grep", "find", "ls", "write", "edit"]);
const READ_ONLY_FILE_TOOLS = new Set(["read", "grep", "find", "ls"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const COMPUTE_TOOLS = new Set(["consult_model", "spawn_agent", "run_frame"]);

function fileRef(cwd: string, path: string): ActionRef {
  const root = resolve(cwd);
  const target = resolve(root, path);
  const rel = relative(root, target).replace(/\\/g, "/");
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return { kind: "file", id: rel || "." };
  }
  // Trace keeps a stable reference, not a host absolute path.
  return { kind: "file", id: `external:${createHash("sha256").update(path).digest("hex").slice(0, 12)}` };
}

function pushUnique(refs: ActionRef[], ref: ActionRef): void {
  if (!refs.some(item => item.kind === ref.kind && item.id === ref.id && item.revision === ref.revision)) refs.push(ref);
}

function usableUsage(value: unknown): UsageRecord | undefined {
  const u = record(value);
  if (!u || u.rawUsage !== undefined && !Object.keys(u).some(key => key !== "rawUsage" && typeof u[key] === "number")) return;
  const pick = (key: string): number | undefined => typeof u[key] === "number" && Number.isFinite(u[key]) ? u[key] as number : undefined;
  const usage: UsageRecord = {
    ...(pick("inputTokens") === undefined ? {} : { inputTokens: pick("inputTokens") }),
    ...(pick("outputTokens") === undefined ? {} : { outputTokens: pick("outputTokens") }),
    ...(pick("cacheReadTokens") === undefined ? {} : { cacheReadTokens: pick("cacheReadTokens") }),
    ...(pick("cacheWriteTokens") === undefined ? {} : { cacheWriteTokens: pick("cacheWriteTokens") }),
    ...(pick("reasoningTokens") === undefined ? {} : { reasoningTokens: pick("reasoningTokens") }),
    ...(pick("totalTokens") === undefined ? {} : { totalTokens: pick("totalTokens") }),
    ...(pick("costUsd") === undefined ? {} : { costUsd: pick("costUsd") }),
    ...(pick("durationMs") === undefined ? {} : { durationMs: pick("durationMs") }),
  };
  if (nonCachedTokens(usage) === undefined && usage.totalTokens === undefined && usage.costUsd === undefined) return;
  return usage;
}

function providerUsage(value: unknown): UsageRecord | undefined {
  const u = record(value);
  if (!u || typeof u.input !== "number" || typeof u.output !== "number") return usableUsage(value);
  const cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : 0;
  const cacheWrite = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
  const totalTokens = typeof u.totalTokens === "number" ? u.totalTokens : u.input + u.output + cacheRead + cacheWrite;
  const cost = record(u.cost);
  return {
    inputTokens: u.input, outputTokens: u.output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
    totalTokens, ...(typeof cost?.total === "number" ? { costUsd: cost.total } : {}),
    ...(typeof u.reasoning === "number" ? { reasoningTokens: u.reasoning } : {}),
  };
}

function resultText(result: unknown): string {
  const content = record(result)?.content;
  if (!Array.isArray(content)) return "";
  return content.filter((block): block is { type: "text"; text: string } =>
    record(block)?.type === "text" && typeof record(block)?.text === "string")
    .map(block => block.text).join("\n");
}

function errorCategoryFor(text: string, executed: boolean, aborted: boolean): string {
  if (aborted) return "cancelled";
  if (!executed) return "rejected";
  const category = classifyFailure(new Error(text)).category;
  return ["cancelled", "timeout", "budget_exceeded", "permission_denied", "control_conflict", "rate_limit", "network_error"]
    .includes(category) ? category : "tool_error";
}

/** Host-side action account. It keeps only bounded references and normalized
 * counters, never raw tool arguments, content, command output or exception text. */
export class ActionObserver {
  readonly #pending = new Map<string, PendingAction>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) { this.#now = now; }

  observeCall(event: ActionCallEvent, context: ActionContext): void {
    const input = record(event.input) ?? {};
    const reads: ActionRef[] = [];
    const writes: ActionRef[] = [];
    const missing = new Set<string>();
    const evidenceRefs = new Set<string>();
    const path = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : undefined;
    if (FILE_TOOLS.has(event.toolName)) {
      if (READ_ONLY_FILE_TOOLS.has(event.toolName)) pushUnique(reads, fileRef(context.cwd, path ?? "."));
      else if (path) pushUnique(writes, fileRef(context.cwd, path));
    }
    const textId = (key: string) => typeof input[key] === "string" && input[key] ? input[key] as string : undefined;
    if (event.toolName === "memory_read") {
      const id = textId("id");
      if (id) pushUnique(reads, { kind: "memory", id });
    } else if (event.toolName === "memory_revise") {
      const id = textId("targetId");
      if (id) pushUnique(writes, { kind: "memory", id });
    } else if (event.toolName === "inspect_agent" || event.toolName === "wait_agents") {
      const id = textId("agentId");
      if (id) pushUnique(reads, { kind: "agent", id });
      if (Array.isArray(input.agentIds)) {
        for (const item of input.agentIds) if (typeof item === "string" && item) pushUnique(reads, { kind: "agent", id: item });
      }
    } else if (event.toolName === "cancel_agent") {
      const id = textId("agentId");
      if (id) pushUnique(writes, { kind: "agent", id });
    } else if (event.toolName === "send_message") {
      const id = textId("agentId") ?? textId("to");
      if (id) pushUnique(writes, { kind: "agent", id });
    }
    if (SHELL_TOOLS.has(event.toolName)) missing.add("untracked_side_effects");
    this.#pending.set(event.toolCallId, {
      spanId: randomUUID(), actionId: randomUUID(), toolCallId: event.toolCallId,
      ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
      toolName: event.toolName, startedAt: this.#now(), actor: { ...context.actor },
      ...(context.controllerId === undefined ? {} : { controllerId: context.controllerId }),
      controlVersion: context.controlVersion, reads, writes, evidenceRefs, missing,
      ...(event.toolName === "handoff" && textId("targetResourceId") ? { controlTarget: textId("targetResourceId") } : {}),
    });
  }

  noteResult(event: ActionResultEvent): void {
    const pending = this.#pending.get(event.toolCallId);
    if (!pending) return;
    const details = record(event.details);
    const usage = providerUsage(event.usage) ?? usableUsage(details?.usage);
    if (usage) pending.usage = mergeUsage(pending.usage, usage);
    if (!details) return;
    if (event.toolName === "memory_write") {
      const id = typeof details.id === "string" && details.id ? details.id : undefined;
      if (id) pushUnique(pending.writes, { kind: "memory", id });
      else pending.missing.add("result_ref_missing");
    } else if (event.toolName === "memory_revise") {
      const replacement = record(details.replacement);
      const id = typeof replacement?.id === "string" ? replacement.id : undefined;
      if (id) pushUnique(pending.writes, { kind: "memory", id });
      else if (!pending.writes.some(ref => ref.kind === "memory")) pending.missing.add("result_ref_missing");
    } else if (event.toolName === "spawn_agent") {
      const id = typeof details.agentId === "string" ? details.agentId : undefined;
      if (id) pushUnique(pending.writes, { kind: "agent", id });
      else pending.missing.add("result_ref_missing");
    }
    if (typeof details.spanId === "string" && details.spanId) pending.evidenceRefs.add(`span:${details.spanId}`);
    if (typeof details.handoffId === "string" && details.handoffId) pending.evidenceRefs.add(`handoff:${details.handoffId}`);
  }

  addEvidence(toolCallId: string, reference: string): void {
    if (reference) this.#pending.get(toolCallId)?.evidenceRefs.add(reference);
  }

  observeEnd(event: ActionEndEvent, context: ActionContext, unobserved = false): ActionReceipt {
    const now = this.#now();
    const pending = this.#pending.get(event.toolCallId);
    this.#pending.delete(event.toolCallId);
    const executed = !unobserved && typeof event.durationMs === "number" && Number.isFinite(event.durationMs);
    const aborted = /operation aborted|aborted|cancelled/i.test(resultText(event.result));
    const status: ActionStatus = unobserved ? "unknown" : aborted && event.isError ? "cancelled"
      : !executed ? "rejected" : event.isError ? "failed" : "completed";
    const controlChanged = pending !== undefined && pending.controlVersion !== context.controlVersion;
    const missing = new Set(pending?.missing ?? []);
    if (!executed) missing.add("not_executed");
    if (!pending) missing.add("invocation_context_missing");
    if (unobserved) missing.add("result_unobserved");
    if (controlChanged && event.toolName !== "handoff") missing.add("control_changed_during_action");
    if (COMPUTE_TOOLS.has(event.toolName) && !pending?.usage) missing.add("usage_not_reported");
    const writes = [...(pending?.writes ?? [])];
    if (event.toolName === "handoff" && status === "completed" && context.controllerId) {
      pushUnique(writes, { kind: "control", id: pending?.controlTarget ?? context.controllerId,
        revision: `v${context.controlVersion}` });
    }
    const errorCategory = event.isError && !unobserved
      ? errorCategoryFor(resultText(event.result), executed, aborted) : undefined;
    return {
      spanId: pending?.spanId ?? randomUUID(),
      actionId: pending?.actionId ?? event.toolCallId,
      toolCallId: event.toolCallId,
      ...(pending?.parentToolCallId === undefined ? {} : { parentToolCallId: pending.parentToolCallId }),
      toolName: event.toolName,
      startedAt: pending?.startedAt ?? now,
      endedAt: now,
      status,
      executed,
      actor: pending ? { ...pending.actor } : { ...context.actor },
      ...(pending?.controllerId === undefined ? {} : { controllerId: pending.controllerId }),
      controlVersion: pending?.controlVersion ?? context.controlVersion,
      finalControlVersion: context.controlVersion,
      ...(context.controllerId === undefined ? {} : { finalControllerId: context.controllerId }),
      controlChanged,
      reads: pending?.reads ?? [],
      writes,
      evidenceRefs: [...(pending?.evidenceRefs ?? [])],
      ...(pending?.usage === undefined ? {} : { usage: pending.usage }),
      properties: {
        tracked: FILE_TOOLS.has(event.toolName) || event.toolName.startsWith("memory_"),
        complete: missing.size === 0,
      },
      missing: [...missing],
      ...(errorCategory === undefined ? {} : { errorCategory }),
      ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
    };
  }

  /** Close any call whose terminal boundary was never reported. */
  flush(context: ActionContext): ActionReceipt[] {
    const receipts: ActionReceipt[] = [];
    for (const [toolCallId] of [...this.#pending]) {
      receipts.push(this.observeEnd({ toolCallId, toolName: this.#pending.get(toolCallId)!.toolName,
        isError: true, result: { content: [{ type: "text", text: "result unobserved" }] } }, context, true));
    }
    return receipts;
  }
}

/** Persist only bounded action facts. Action events are not added to invoke or
 * latency aggregations and are not sent to the model. */
export function actionTraceEvent(receipt: ActionReceipt, taskId: string, sessionId: string): TraceEvent {
  const { actor, ...rest } = receipt;
  return {
    traceId: sessionId,
    spanId: receipt.spanId,
    taskId,
    ...(actor.resourceId === undefined ? {} : { resourceId: actor.resourceId }),
    type: "action",
    startedAt: receipt.startedAt,
    endedAt: receipt.endedAt,
    status: receipt.status,
    ...(receipt.usage === undefined ? {} : { usage: receipt.usage }),
    metadata: {
      ...rest,
      ...(actor.resourceId === undefined ? {} : { actorResourceId: actor.resourceId }),
      ...(actor.provider === undefined ? {} : { actorProvider: actor.provider }),
      sessionId,
    },
  };
}
