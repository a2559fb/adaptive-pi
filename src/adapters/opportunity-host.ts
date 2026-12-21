import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OpportunityObserver } from "../telemetry/opportunity.ts";
import { resourceId } from "../resources/registry.ts";
import { computeWorkspaceIdentity, loadDeclaredProjectChecks } from "../telemetry/verification.ts";
import { isVerificationCommand } from "../runtime/workspace-guard.ts";
import { normalizeUsage } from "../telemetry/usage.ts";

type ObserverState = {
  sessionId: string;
  projectId: string;
  runtime: {
    getControlState(taskId: string): { controlVersion: number; activeControllerId?: string; inTransition: boolean };
    envelope?: { snapshot(): { reservedRequests: number } };
  };
  rootMeter?: { spanId?: string };
  lastAssistant?: { stopReason?: string };
};

export interface OpportunityHostOptions {
  observer: OpportunityObserver;
  getState: (ctx: ExtensionContext) => ObserverState;
  getEffort: (ctx: ExtensionContext) => string | undefined;
  source?: "archive" | "mock" | "replay" | "prospective" | "field_observation";
}

interface PerTask {
  seq: number;
  opened: boolean;
  openTools: Set<string>;
  currentAttempt?: {
    attemptId: string;
    inferenceSpanId: string;
    requestId: string;
  };
  toolState: Map<string, { path?: string; before?: string; command?: string }>;
}

function digest(path: string): string | undefined {
  try {
    return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined;
  } catch {
    return undefined;
  }
}

/** Default-off host adapter. It only records allow-listed metadata through the
 * bounded observer; failures never affect model requests, tools or budgets. */
export function registerOpportunityHost(pi: ExtensionAPI, options: OpportunityHostOptions): void {
  const { observer, getState, getEffort } = options;
  const source = options.source ?? "field_observation";
  const tasks = new Map<string, PerTask>();
  const mono = () => Math.round(performance.now() * 1000) / 1000;
  const sessionId = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
  const taskFor = (ctx: ExtensionContext): PerTask => {
    const id = sessionId(ctx);
    let state = tasks.get(id);
    if (!state) {
      state = { seq: 0, opened: false, openTools: new Set(), toolState: new Map() };
      tasks.set(id, state);
    }
    return state;
  };
  const record = (state: PerTask, taskId: string, eventKind: string, extra: Record<string, unknown> = {}) => {
    state.seq += 1;
    try {
      observer.record({
        schemaVersion: "adaptive-pi-v1.4.2-events-1", runId: "host-run", taskId,
        branchId: "root", seq: state.seq, clockDomain: "host-monotonic", monotonicMs: mono(),
        eventKind, sourceRef: `host:${eventKind}`, completeness: "complete", ...extra,
      });
    } catch {
      // Observation is passive; never throw into the host loop.
    }
  };

  pi.on("before_agent_start", (event, ctx) => {
    const current = getState(ctx);
    const state = taskFor(ctx);
    if (state.opened || event.messageType !== "user") return;
    state.opened = true;
    const declared = loadDeclaredProjectChecks(ctx.cwd).map(check => check.id);
    const model = ctx.model ? resourceId(ctx.model.provider, ctx.model.id) : undefined;
    record(state, current.sessionId, "task_open", {
      sessionId: current.sessionId,
      project: "project:" + createHash("sha256").update(current.projectId).digest("hex").slice(0, 12),
      family: "unknown", risk: "unknown",
      model, effort: getEffort(ctx), declaredChecks: declared,
      authorized: true, source,
    });
  });

  pi.on("before_provider_headers", (_event, ctx) => {
    const current = getState(ctx);
    const state = taskFor(ctx);
    const control = current.runtime.getControlState(current.sessionId);
    const model = ctx.model ? resourceId(ctx.model.provider, ctx.model.id) : undefined;
    const span = current.rootMeter?.spanId ?? `span:${state.seq + 1}`;
    const attemptId = `attempt:${span}`;
    state.currentAttempt = { attemptId, inferenceSpanId: span, requestId: attemptId };
    record(state, current.sessionId, "dispatch", {
      attemptId, inferenceSpanId: span, model,
      provider: ctx.model?.provider, effort: getEffort(ctx), controlVersion: control.controlVersion,
    });
  });

  pi.on("message_end", (event, ctx) => {
    const msg = event.message as { role?: string; usage?: Parameters<typeof normalizeUsage>[0]; stopReason?: string; durationMs?: number };
    if (msg.role !== "assistant") return;
    const current = getState(ctx);
    const state = taskFor(ctx);
    const attempt = state.currentAttempt;
    if (!attempt) return;
    const raw = normalizeUsage(msg.usage, msg.durationMs);
    const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
    const measured = raw.inputTokens !== undefined && raw.outputTokens !== undefined &&
      (raw.totalTokens === undefined || raw.totalTokens > 0);
    record(state, current.sessionId, "settle", {
      attemptId: attempt.attemptId, inferenceSpanId: attempt.inferenceSpanId,
      usage: failed && !measured ? {} : raw,
      usageSource: failed && !measured ? "unknown" : "message_end",
      ...(failed && !measured ? { missingReason: "aborted_or_error_without_receipt" } : {}),
      status: msg.stopReason,
    });
    delete state.currentAttempt;
  });

  pi.on("tool_execution_start", (event, ctx) => {
    const current = getState(ctx);
    const state = taskFor(ctx);
    const tool = event.toolName;
    state.openTools.add(event.toolCallId);
    if (tool === "write" || tool === "edit") {
      const rawPath = (event.args as { path?: unknown } | undefined)?.path;
      if (typeof rawPath === "string") {
        const absolute = resolve(ctx.cwd, rawPath);
        state.toolState.set(event.toolCallId, { path: rawPath, before: digest(absolute) });
      }
    } else if (tool === "bash" || tool === "powershell") {
      const command = (event.args as { command?: unknown } | undefined)?.command;
      if (typeof command === "string") state.toolState.set(event.toolCallId, { command });
    }
    record(state, current.sessionId, "action_start", {
      toolCallId: event.toolCallId, tool, requestId: state.currentAttempt?.requestId,
      batchId: state.currentAttempt?.requestId, ...(event.parentToolCallId ? { child: true } : {}),
    });
  });

  pi.on("tool_execution_end", (event, ctx) => {
    const current = getState(ctx);
    const state = taskFor(ctx);
    const tool = event.toolName;
    state.openTools.delete(event.toolCallId);
    const meta = state.toolState.get(event.toolCallId);
    state.toolState.delete(event.toolCallId);
    let material: boolean | undefined;
    let after: string | undefined;
    if (meta?.path) {
      after = digest(resolve(ctx.cwd, meta.path));
      material = meta.before !== after;
    }
    if (tool === "bash" || tool === "powershell") {
      record(state, current.sessionId, "action_end", {
        toolCallId: event.toolCallId, tool, requestId: state.currentAttempt?.requestId,
        batchId: state.currentAttempt?.requestId, status: event.isError ? "failed" : "completed",
        executed: typeof event.durationMs === "number",
        untracked: !isVerificationCommand(meta?.command ?? ""),
      });
    } else {
      record(state, current.sessionId, "action_end", {
        toolCallId: event.toolCallId, tool, requestId: state.currentAttempt?.requestId,
        batchId: state.currentAttempt?.requestId, status: event.isError ? "failed" : "completed",
        executed: typeof event.durationMs === "number",
        ...(meta?.path ? { path: meta.path, beforeDigest: meta.before, afterDigest: after, material: material === true } : {}),
        ...(event.parentToolCallId ? { child: true } : {}),
      });
    }
    if (state.openTools.size === 0) {
      const control = current.runtime.getControlState(current.sessionId);
      const snapshot = current.runtime.envelope?.snapshot();
      record(state, current.sessionId, "quiet_boundary", {
        reserved: snapshot?.reservedRequests ?? 0,
        controlStable: !control.inTransition,
        pendingWrites: 0,
        childrenActive: 0,
        restoreKnown: false,
        canFork: false,
        budgetTailKnown: true,
      });
    }
  });

  pi.on("tool_result", (event, ctx) => {
    const input = event.input as { command?: unknown } | undefined;
    const command = typeof input?.command === "string" ? input.command : "";
    const isTool = event.toolName === "bash" || event.toolName === "powershell" || event.toolName === "public_ci";
    if (!isTool || !isVerificationCommand(command)) return;
    const current = getState(ctx);
    const state = taskFor(ctx);
    const declared = loadDeclaredProjectChecks(ctx.cwd);
    const match = declared.find(check =>
      check.commandPattern ? new RegExp(check.commandPattern, "i").test(command) : command.includes(check.id));
    const identity = computeWorkspaceIdentity(ctx.cwd);
    const artifactDigest = identity.digestComplete ? identity.worktreeDigest : undefined;
    const checkerDigest = `tests:${identity.testDigest}|cfg:${identity.configDigest}|lock:${identity.lockfileDigest}`;
    record(state, current.sessionId, "check", {
      criterion: match?.id ?? `shell:${createHash("sha256").update(command).digest("hex").slice(0, 8)}`,
      declaredRequired: Boolean(match), executed: true, complete: identity.digestComplete,
      outcome: event.isError ? "fail" : "pass",
      artifactDigest, checkerDigest,
    });
  });

  pi.on("agent_settled", (event, ctx) => {
    const current = getState(ctx);
    const state = taskFor(ctx);
    if (state.opened) {
      const stop = current.lastAssistant?.stopReason;
      record(state, current.sessionId, "task_terminal", {
        status: event.aborted || stop === "aborted" ? "cancelled" : stop === "error" ? "failed" : "pass",
      });
    }
    observer.flush();
  });

  pi.on("session_shutdown", () => {
    observer.flush();
  });
}
