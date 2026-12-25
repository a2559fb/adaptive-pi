import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OpportunityEventSink } from "../telemetry/opportunity.ts";
import { resourceId } from "../resources/registry.ts";
import { classifyVerificationFailure, loadDeclaredProjectChecks, matchDeclaredProjectCheck, type DeclaredProjectCheck } from "../telemetry/verification.ts";
import { isVerificationCommand } from "../runtime/workspace-guard.ts";
import { normalizeUsage, type UsageRecord } from "../telemetry/usage.ts";

type ObserverState = {
  sessionId: string;
  projectId: string;
  runtime: {
    getControlState(taskId: string): { controlVersion: number; activeControllerId?: string; inTransition: boolean };
    envelope?: { snapshot(): { reservedRequests?: number } };
    budget?: { active?: number };
  };
  rootMeter?: { spanId?: string };
  lastAssistant?: { stopReason?: string };
};

export interface FieldGate {
  projectAllowed(ctx: ExtensionContext, current: ObserverState): boolean;
  beginTask(ctx: ExtensionContext, current: ObserverState, info: {
    sessionId: string; projectId: string; root: string; model?: string; effort?: string;
  }): { allowed: boolean; taskId?: string; reason?: string };
  allowEvent?(ctx: ExtensionContext, taskId: string): boolean;
  onTerminal?(ctx: ExtensionContext, taskId: string, status: "pass" | "failed" | "cancelled"): void;
}

export interface VerificationProjection {
  artifactDigest?: string;
  checkerDigest?: string;
  complete?: boolean;
  failureKind?: string;
  outcome?: "pass" | "fail";
}

export interface OpportunityHostOptions {
  observer: OpportunityEventSink;
  fieldGate?: FieldGate;
  getVerificationReceipt?: (ctx: ExtensionContext, toolCallId: string) => VerificationProjection | undefined;
  getState: (ctx: ExtensionContext) => ObserverState;
  getEffort: (ctx: ExtensionContext) => string | undefined;
  source?: "archive" | "mock" | "replay" | "prospective" | "field_observation";
  closeReceiptPath?: string;
  allowedProjects?: string[];
  configRoot?: string;
  runId?: string;
}

interface AttemptBinding {
  attemptId: string;
  inferenceSpanId: string;
  requestId: string;
  batchId: string;
  controlVersion?: number;
  outcome?: "pending" | "failed" | "completed";
}

interface SafeDigest {
  digest?: string;
  state: "ok" | "absent" | "denied" | "unknown";
}

interface TaskState {
  taskId: string;
  seq: number;
  opened: boolean;
  terminated: boolean;
  quarantined: boolean;
  sessionId: string;
  projectKey: string;
  projectAlias: string;
  root: string;
  declaredChecks: DeclaredProjectCheck[];
  openTools: Set<string>;
  pendingBatchCalls: Set<string>;
  toolState: Map<string, { path?: string; before?: SafeDigest; command?: string; parent?: boolean; denied?: boolean }>;
  currentAttempt?: AttemptBinding;
  attemptCounter: number;
  lastStopReason?: string;
  childActive: number;
  lastBatchId?: string;
}

interface SessionRuntime {
  activeTask?: TaskState;
  toolBindings: Map<string, AttemptBinding>;
}

const MAX_READ_BYTES = 1_000_000;

function canonicalRoot(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function withinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel));
}

function safeDigest(root: string, rawPath: string): SafeDigest {
  const abs = resolve(root, rawPath);
  // Authorized-root containment is checked before any filesystem access.
  if (!withinRoot(root, abs)) return { state: "denied" };
  let stat;
  try {
    stat = lstatSync(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "absent" };
    return { state: "unknown" };
  }
  if (stat.isSymbolicLink()) return { state: "denied" };
  if (!stat.isFile()) return { state: "unknown" };
  if (stat.size > MAX_READ_BYTES) return { state: "unknown" };
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return { state: "unknown" };
  }
  if (!withinRoot(root, real)) return { state: "denied" };
  try {
    return { digest: createHash("sha256").update(readFileSync(real)).digest("hex"), state: "ok" };
  } catch {
    return { state: "unknown" };
  }
}

function sha12(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export interface OpportunityHostHandle {
  recordChildUsage(
    ctx: ExtensionContext,
    resource: { id: string; provider: string },
    usage: UsageRecord,
    kind: "consult" | "spawn",
  ): void;
}

/** Default-off host adapter. It only records allow-listed metadata through the
 * bounded observer; failures never affect model requests, tools or budgets. */
export function registerOpportunityHost(pi: ExtensionAPI, options: OpportunityHostOptions): OpportunityHostHandle {
  const { observer, getState, getEffort } = options;
  const source = options.source ?? "field_observation";
  const fixedRunId = options.runId;
  const mono = () => Math.round(performance.now() * 1000) / 1000;
  const sessions = new Map<string, SessionRuntime>();
  const sessionKey = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
  const sessionFor = (ctx: ExtensionContext): SessionRuntime => {
    const key = sessionKey(ctx);
    let state = sessions.get(key);
    if (!state) {
      state = { toolBindings: new Map() };
      sessions.set(key, state);
    }
    return state;
  };
  const record = (task: TaskState, eventKind: string, extra: Record<string, unknown> = {}) => {
    if (task.quarantined) return;
    task.seq += 1;
    try {
      observer.record({
        schemaVersion: "adaptive-pi-v1.4.3.1-events-1", runId: fixedRunId ?? observer.runId, taskId: task.taskId,
        parentTaskId: undefined, branchId: "root", seq: task.seq,
        clockDomain: "host-monotonic", monotonicMs: mono(), eventKind,
        sourceRef: `host:${eventKind}`, completeness: "complete", ...extra,
      });
    } catch {
      // Observation is passive; never throw into the host loop.
    }
  };
  const projectAllowed = (ctx: ExtensionContext, current: ObserverState): boolean => {
    if (options.fieldGate) return options.fieldGate.projectAllowed(ctx, current);
    if (!options.allowedProjects) return source === "mock" || source === "replay";
    return options.allowedProjects.includes(current.projectId);
  };
  const quarantine = (sess: SessionRuntime, task: TaskState, reason: string): void => {
    if (task.quarantined) return;
    record(task, "gap", { gapReason: reason });
    task.quarantined = true;
    task.terminated = true;
    task.openTools.clear();
    task.pendingBatchCalls.clear();
    task.toolState.clear();
    delete task.currentAttempt;
    if (sess.activeTask?.taskId === task.taskId) sess.activeTask = undefined;
    sess.toolBindings.clear();
  };
  /** The single read-only authorization check used by every normal hook. It
   * verifies the active task, current project, workspace root and allowlist
   * before any tool argument, file digest, declaration or usage is inspected. */
  const activeForObservation = (ctx: ExtensionContext, current: ObserverState): TaskState | undefined => {
    const sess = sessionFor(ctx);
    const task = sess.activeTask;
    if (!task || task.terminated || task.quarantined) return undefined;
    const currentProject = current.projectId;
    const currentRoot = canonicalRoot(ctx.cwd);
    const allowed = projectAllowed(ctx, current);
    if (currentProject !== task.projectKey || currentRoot !== task.root || !allowed) {
      quarantine(sess, task, "authorization_scope_changed");
      return undefined;
    }
    if (options.fieldGate?.allowEvent && !options.fieldGate.allowEvent(ctx, task.taskId)) {
      // A stopped/expired field cycle truncates future research content but
      // must not emit a new gap event after the stop boundary.
      task.quarantined = true;
      task.terminated = true;
      task.openTools.clear();
      task.pendingBatchCalls.clear();
      task.toolState.clear();
      delete task.currentAttempt;
      if (sess.activeTask?.taskId === task.taskId) sess.activeTask = undefined;
      sess.toolBindings.clear();
      return undefined;
    }
    return task;
  };
  const createTask = (ctx: ExtensionContext, current: ObserverState, sess: SessionRuntime,
                      taskIdOverride?: string): TaskState => {
    const projectKey = current.projectId || ctx.cwd;
    const root = canonicalRoot(ctx.cwd);
    const declaredChecks = loadDeclaredProjectChecks(ctx.cwd, {
      projectId: current.projectId,
      ...(options.configRoot ? { configRoot: options.configRoot } : {}),
    }).map(check => ({ ...check }));
    const task: TaskState = {
      taskId: taskIdOverride ?? `task:${randomUUID()}`,
      seq: 0, opened: false, terminated: false, quarantined: false,
      sessionId: current.sessionId, projectKey, root,
      projectAlias: `project:${sha12(projectKey)}`,
      declaredChecks,
      openTools: new Set(), pendingBatchCalls: new Set(), toolState: new Map(),
      attemptCounter: 0, childActive: 0,
    };
    const declared = declaredChecks.map(check => check.id);
    const model = ctx.model ? resourceId(ctx.model.provider, ctx.model.id) : undefined;
    record(task, "task_open", {
      sessionId: current.sessionId,
      project: task.projectAlias,
      family: "unknown", risk: "unknown",
      model, effort: getEffort(ctx), declaredChecks: declared,
      authorized: true, source,
    });
    task.opened = true;
    sess.activeTask = task;
    sess.toolBindings.clear();
    return task;
  };

  pi.on("before_agent_start", (event, ctx) => {
    try {
      if (event.messageType !== "user") return;
      const current = getState(ctx);
      const sess = sessionFor(ctx);
      if (sess.activeTask && !sess.activeTask.terminated) {
        const active = activeForObservation(ctx, current);
        if (active) {
          // A user message during an active task cannot be proven to be a new
          // independent intake; preserve the active task and record ambiguity.
          record(active, "gap", { gapReason: "ambiguous_intake" });
          return;
        }
      }
      if (!projectAllowed(ctx, current)) return;
      let taskIdOverride: string | undefined;
      if (options.fieldGate) {
        const model = ctx.model ? resourceId(ctx.model.provider, ctx.model.id) : undefined;
        const intake = options.fieldGate.beginTask(ctx, current, {
          sessionId: current.sessionId, projectId: current.projectId,
          root: canonicalRoot(ctx.cwd), model, effort: getEffort(ctx),
        });
        if (!intake.allowed) return;
        taskIdOverride = intake.taskId;
      }
      createTask(ctx, current, sess, taskIdOverride);
    } catch {
      // Passive observer failures never affect user work.
    }
  });

  pi.on("before_provider_headers", (_event, ctx) => {
    try {
      const current = getState(ctx);
      const task = activeForObservation(ctx, current);
      if (!task) return;
      // Runtime control state keeps using the original session/runtime key;
      // the research taskId is observer-only and never replaces it.
      const sess = sessionFor(ctx);
      const control = current.runtime.getControlState(current.sessionId);
      const model = ctx.model ? resourceId(ctx.model.provider, ctx.model.id) : undefined;
      if (task.currentAttempt) {
        // Close a superseded in-flight attempt when Pi auto-retries without message_end.
        record(task, "settle", {
          attemptId: task.currentAttempt.attemptId,
          inferenceSpanId: task.currentAttempt.inferenceSpanId,
          requestId: task.currentAttempt.requestId,
          batchId: task.currentAttempt.batchId,
          usage: {},
          usageSource: "unknown",
          missingReason: "superseded_by_retry",
          status: "retry_interrupted",
        });
        delete task.currentAttempt;
      }
      task.attemptCounter += 1;
      const span = current.rootMeter?.spanId ?? `span:${task.attemptCounter}`;
      const attemptId = `attempt:${span}:${task.attemptCounter}`;
      const binding: AttemptBinding = {
        attemptId, inferenceSpanId: span, requestId: attemptId,
        batchId: `batch:${attemptId}`, controlVersion: control.controlVersion, outcome: "pending",
      };
      task.currentAttempt = binding;
      void sess;
      record(task, "dispatch", {
        attemptId, inferenceSpanId: span, requestId: binding.requestId, batchId: binding.batchId,
        model, provider: ctx.model?.provider, effort: getEffort(ctx),
        controlVersion: control.controlVersion,
      });
    } catch {
      // ignore
    }
  });

  pi.on("message_end", (event, ctx) => {
    try {
      const current = getState(ctx);
      const task = activeForObservation(ctx, current);
      if (!task) return;
      const msg = event.message as {
        role?: string; usage?: Parameters<typeof normalizeUsage>[0]; stopReason?: string;
        durationMs?: number; content?: unknown[];
      };
      if (msg.role !== "assistant") return;
      const sess = sessionFor(ctx);
      const attempt = task.currentAttempt;
      if (!attempt) return;
      task.lastStopReason = msg.stopReason;
      // Bind every tool call in this assistant message to the producing
      // request before the in-flight attempt is cleared.
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as { type?: unknown; id?: unknown; toolCallId?: unknown };
        if (block.type !== "toolCall" && block.type !== "tool_use") continue;
        const callId = typeof block.id === "string" ? block.id : typeof block.toolCallId === "string" ? block.toolCallId : undefined;
        if (!callId) continue;
        const bound = { ...attempt, outcome: "pending" as const };
        sess.toolBindings.set(callId, bound);
        task.pendingBatchCalls.add(callId);
      }
      const raw = normalizeUsage(msg.usage, msg.durationMs);
      const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
      const measured = raw.inputTokens !== undefined && raw.outputTokens !== undefined &&
        (raw.totalTokens === undefined || raw.totalTokens > 0);
      record(task, "settle", {
        attemptId: attempt.attemptId, inferenceSpanId: attempt.inferenceSpanId,
        requestId: attempt.requestId, batchId: attempt.batchId,
        usage: failed && !measured ? {} : raw,
        usageSource: failed && !measured ? "unknown" : "message_end",
        ...(failed && !measured ? { missingReason: "aborted_or_error_without_receipt" } : {}),
        status: msg.stopReason,
      });
      attempt.outcome = failed ? "failed" : "completed";
      delete task.currentAttempt;
    } catch {
      // ignore
    }
  });

  pi.on("tool_execution_start", (event, ctx) => {
    try {
      const current = getState(ctx);
      const task = activeForObservation(ctx, current);
      if (!task) return;
      const sess = sessionFor(ctx);
      const tool = event.toolName;
      task.openTools.add(event.toolCallId);
      const bound = sess.toolBindings.get(event.toolCallId);
      if (bound) task.lastBatchId = bound.batchId;
      const toolArgs = (event as { args?: { path?: unknown; command?: unknown } }).args;
      const isChild = Boolean((event as { parentToolCallId?: unknown }).parentToolCallId);
      if (isChild) task.childActive += 1;
      if (tool === "write" || tool === "edit") {
        const rawPath = toolArgs?.path;
        if (typeof rawPath === "string") {
          const before = safeDigest(task.root, rawPath);
          task.toolState.set(event.toolCallId, {
            path: rawPath, before, parent: isChild, denied: before.state === "denied",
          });
        }
      } else if (tool === "bash" || tool === "powershell") {
        const command = toolArgs?.command;
        if (typeof command === "string") task.toolState.set(event.toolCallId, { command, parent: isChild });
      }
      record(task, "action_start", {
        toolCallId: event.toolCallId, tool,
        ...(bound ? { requestId: bound.requestId, batchId: bound.batchId, attemptId: bound.attemptId } : {}),
        ...(isChild ? { child: true } : {}),
      });
    } catch {
      // ignore
    }
  });

  pi.on("tool_execution_end", (event, ctx) => {
    try {
      const current = getState(ctx);
      const task = activeForObservation(ctx, current);
      if (!task) return;
      const sess = sessionFor(ctx);
      const tool = event.toolName;
      const bound = sess.toolBindings.get(event.toolCallId);
      task.openTools.delete(event.toolCallId);
      task.pendingBatchCalls.delete(event.toolCallId);
      const meta = task.toolState.get(event.toolCallId);
      task.toolState.delete(event.toolCallId);
      if (meta?.parent) task.childActive = Math.max(0, task.childActive - 1);
      let after: SafeDigest | undefined;
      let material: boolean | undefined;
      let materialUnknown = false;
      let pathDenied = Boolean(meta?.denied);
      if (meta?.path && !pathDenied) {
        after = safeDigest(task.root, meta.path);
        if (after.state === "denied") pathDenied = true;
        else if (meta.before && (meta.before.state === "unknown" || after.state === "unknown")) {
          materialUnknown = true;
        } else if (meta.before && (meta.before.state === "ok" || meta.before.state === "absent")
          && (after.state === "ok" || after.state === "absent")) {
          material = meta.before.digest !== after.digest;
        } else {
          materialUnknown = true;
        }
      }
      const common = {
        toolCallId: event.toolCallId, tool,
        ...(bound ? { requestId: bound.requestId, batchId: bound.batchId, attemptId: bound.attemptId } : {}),
        status: event.isError ? "failed" : "completed",
        executed: typeof event.durationMs === "number",
      };
      if (tool === "bash" || tool === "powershell") {
        record(task, "action_end", {
          ...common,
          untracked: !isVerificationCommand(meta?.command ?? ""),
          ...(meta?.parent ? { child: true } : {}),
        });
      } else if (pathDenied) {
        // Never export an unauthorized path or use two undefined digests as "no change".
        record(task, "action_end", {
          ...common, untracked: true, materialUnknown: true,
          ...(meta?.parent ? { child: true } : {}),
        });
      } else {
        record(task, "action_end", {
          ...common,
          ...(meta?.path ? {
            path: meta.path,
            ...(meta.before?.digest ? { beforeDigest: meta.before.digest } : {}),
            ...(after?.digest ? { afterDigest: after.digest } : {}),
            ...(material === undefined ? {} : { material }),
            ...(materialUnknown ? { materialUnknown: true, untracked: true } : {}),
          } : {}),
          ...(meta?.parent ? { child: true } : {}),
        });
      }
      // A qualified host boundary is emitted only after the whole tool batch
      // has closed and all tools are settled. Missing snapshot fields are not
      // defaulted to zero/true: the boundary is simply not claimed here.
      if (task.openTools.size === 0 && task.pendingBatchCalls.size === 0
          && task.currentAttempt === undefined && task.childActive === 0) {
        const control = current.runtime.getControlState(current.sessionId);
        const rootMeterKnown = current.rootMeter !== undefined && current.rootMeter.spanId === undefined;
        const envelope = current.runtime.envelope;
        let reserved: number | undefined;
        if (envelope === undefined) reserved = 0;
        else {
          try {
            const snapshot = envelope.snapshot();
            if (typeof snapshot.reservedRequests === "number" && Number.isFinite(snapshot.reservedRequests)
                && snapshot.reservedRequests >= 0) reserved = snapshot.reservedRequests;
          } catch {
            reserved = undefined;
          }
        }
        const budgetActive = current.runtime.budget?.active;
        const childrenKnown = typeof budgetActive === "number" && Number.isFinite(budgetActive) && budgetActive >= 0;
        if (rootMeterKnown && reserved !== undefined && childrenKnown) {
          record(task, "quiet_boundary", {
            ...(task.lastBatchId ? { batchId: task.lastBatchId } : {}),
            reserved,
            controlStable: !control.inTransition,
            pendingWrites: 0,
            childrenActive: budgetActive + task.childActive,
            restoreKnown: false,
            canFork: false,
            budgetTailKnown: true,
          });
        }
      }
    } catch {
      // ignore
    }
  });

  pi.on("tool_result", (event, ctx) => {
    try {
      const current = getState(ctx);
      const task = activeForObservation(ctx, current);
      if (!task) return;
      const input = event.input as { command?: unknown } | undefined;
      const toolArgs = (event as { args?: { command?: unknown } }).args;
      const command = typeof input?.command === "string" ? input.command
        : typeof toolArgs?.command === "string" ? toolArgs.command : "";
      const tool = event.toolName;
      const isTool = tool === "bash" || tool === "powershell" || tool === "public_ci";
      if (!isTool) return;
      const match = matchDeclaredProjectCheck(command, task.declaredChecks);
      const matches = match ? [match] : task.declaredChecks.filter(check => {
        if (!check.commandPattern) return command.includes(check.id);
        try { return new RegExp(check.commandPattern, "i").test(command); }
        catch { return false; }
      });
      const classified = isVerificationCommand(command);
      if (!classified && !match) return;
      const sess = sessionFor(ctx);
      const receipt = options.getVerificationReceipt?.(ctx, event.toolCallId);
      const artifactDigest = receipt?.artifactDigest;
      const checkerDigest = receipt?.checkerDigest;
      const complete = receipt?.complete === true;
      const bound = sess.toolBindings.get(event.toolCallId);
      const rawContent = (event as { content?: unknown }).content;
      const outputText = Array.isArray(rawContent)
        ? rawContent
          .filter((b): b is { type?: string; text?: string } => Boolean(b && typeof b === "object"))
          .filter(b => b.type === "text" && typeof b.text === "string").map(b => b.text as string).join("\n")
        : typeof rawContent === "string" ? rawContent : "";
      const failureKind = receipt?.failureKind
        ?? (event.isError && outputText.length > 0 && options.getVerificationReceipt === undefined
          ? classifyVerificationFailure(outputText, command) : undefined);
      record(task, "check", {
        ...(bound ? { requestId: bound.requestId, batchId: bound.batchId, attemptId: bound.attemptId } : {}),
        criterion: match?.id ?? (matches.length > 1
          ? `ambiguous:${createHash("sha256").update(command).digest("hex").slice(0, 8)}`
          : `shell:${createHash("sha256").update(command).digest("hex").slice(0, 8)}`),
        declaredRequired: Boolean(match), executed: true, complete,
        outcome: receipt?.outcome ?? (event.isError ? "fail" : "pass"),
        ...(failureKind ? { failureKind } : {}),
        ...(artifactDigest ? { artifactDigest } : {}),
        ...(checkerDigest ? { checkerDigest } : {}),
      });
    } catch {
      // ignore
    }
  });

  pi.on("agent_settled", (event, ctx) => {
    try {
      const current = getState(ctx);
      const sess = sessionFor(ctx);
      const task = activeForObservation(ctx, current);
      if (task && task.opened && !task.terminated) {
        if (task.openTools.size > 0 || task.pendingBatchCalls.size > 0 || task.currentAttempt) {
          record(task, "gap", { gapReason: "settled_with_pending_work" });
        }
        const stop = task.lastStopReason;
        const terminalStatus = event.aborted || stop === "aborted" ? "cancelled" : stop === "error" ? "failed" : "pass";
        record(task, "task_terminal", { status: terminalStatus });
        options.fieldGate?.onTerminal?.(ctx, task.taskId, terminalStatus);
        task.terminated = true;
        if (sess.activeTask?.taskId === task.taskId) sess.activeTask = undefined;
        sess.toolBindings.clear();
      }
      observer.flush();
    } catch {
      // ignore
    }
  });

  pi.on("session_shutdown", () => {
    try {
      for (const sess of sessions.values()) {
        const task = sess.activeTask;
        if (task && !task.terminated) {
          record(task, "gap", { gapReason: "observer_shutdown_open_task" });
          task.terminated = true;
        }
      }
      observer.close(options.closeReceiptPath ?? observer.closePath);
    } catch {
      // ignore
    }
  });

  return {
    recordChildUsage(
      ctx: ExtensionContext,
      resource: { id: string; provider: string },
      usage: UsageRecord,
      kind: "consult" | "spawn",
    ): void {
      try {
        const current = getState(ctx);
        const task = activeForObservation(ctx, current);
        if (!task) return;
        const childAttemptId = `child:${kind}:${randomUUID()}`;
        const branchId = `child:${kind}`;
        record(task, "dispatch", {
          attemptId: childAttemptId,
          inferenceSpanId: childAttemptId,
          requestId: childAttemptId,
          branchId,
          model: resource.id,
          provider: resource.provider,
          child: true,
          reason: kind,
        });
        record(task, "settle", {
          attemptId: childAttemptId,
          inferenceSpanId: childAttemptId,
          requestId: childAttemptId,
          branchId,
          child: true,
          usage,
          usageSource: "child_usage",
          status: "completed",
        });
      } catch {
        // Passive observer failures never affect user work.
      }
    },
  };
}
