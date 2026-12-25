import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpportunityObserver, type OpportunityEventSink, type OpportunityEvent, type OpportunityStats } from "../telemetry/opportunity.ts";
import { readUserFeedbackEnabled } from "../runtime/paths.ts";
import { FieldController, type FieldTaskListResult } from "./controller.ts";
import { canonicalRoot, ensurePrivateDirectory } from "./store.ts";

export interface FieldRuntimeContext {
  studiesRoot: string;
  projectBinding: string;
  projectRoot: string;
}

class DelegatingSink implements OpportunityEventSink {
  current?: OpportunityObserver;

  get runId(): string { return this.current?.runId ?? "run:none"; }
  get closePath(): string | undefined { return this.current?.closePath; }
  get eventsPath(): string | undefined { return this.current?.eventsPath; }
  get configError(): boolean { return this.current?.configError ?? false; }
  get pathConflict(): boolean { return this.current?.pathConflict ?? false; }
  record(raw: unknown): void { this.current?.record(raw); }
  drain(): OpportunityEvent[] { return this.current?.drain() ?? []; }
  flush(): boolean { return this.current ? this.current.flush() : true; }
  close(receiptPath?: string): boolean { return this.current ? this.current.close(receiptPath) : true; }
  revoke(taskId: string): void { this.current?.revoke(taskId); }
  stats(): OpportunityStats {
    return this.current?.stats() ?? {
      buffered: 0, pending: 0, attempted: 0, accepted: 0, rejected: 0, dropped: 0,
      errors: 0, unknownFields: 0, revoked: 0, written: 0, maxEvents: 4096,
      maxBytes: 8 * 1024 * 1024, bufferedBytes: 0, highWaterEvents: 0, highWaterBytes: 0,
      droppedByTask: {},
    };
  }
}

interface ActiveField {
  studiesRoot: string;
  controller: FieldController;
  cycleId: string;
  owner: string;
  generation: number;
  cycleDir: string;
  projectBinding: string;
  projectRoot: string;
  currentTaskId?: string;
  currentRunId?: string;
  currentObserver?: OpportunityObserver;
}

export interface FieldPrepared {
  studiesRoot: string;
  cycleId: string;
  templatePath: string;
  projectBinding: string;
  projectRoot: string;
}

function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function nowText(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export class FieldRuntime {
  readonly sink = new DelegatingSink();
  readonly #now: () => Date;
  #controllers = new Map<string, FieldController>();
  #prepared?: FieldPrepared;
  #active?: ActiveField;
  #lastCycleId?: string;
  #lastStudiesRoot?: string;
  #lastTerminal = new Map<string, string>();

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  #controller(studiesRoot: string): FieldController {
    const key = studiesRoot;
    let controller = this.#controllers.get(key);
    if (!controller) {
      controller = new FieldController({ studiesRoot, now: this.#now });
      this.#controllers.set(key, controller);
    }
    return controller;
  }

  get active(): boolean { return Boolean(this.#active); }
  get activeCycleId(): string | undefined { return this.#active?.cycleId; }
  get activeRunId(): string | undefined { return this.#active?.currentRunId; }

  projectAllowed(ctxInfo: { studiesRoot: string; projectBinding: string; projectRoot: string }): boolean {
    const active = this.#active;
    if (!active) return false;
    return active.studiesRoot === ctxInfo.studiesRoot
      && active.projectBinding === ctxInfo.projectBinding
      && active.projectRoot === canonicalRoot(ctxInfo.projectRoot);
  }

  prepare(ctx: FieldRuntimeContext, templatePath: string): Record<string, unknown> {
    if (process.env.ADAPTIVE_PI_V143_OBSERVER_FILE || process.env.ADAPTIVE_PI_V1432_OBSERVER_DIR) {
      return { prepared: false, reasons: ["legacy_observer_config_present"] };
    }
    const controller = this.#controller(ctx.studiesRoot);
    const result = controller.prepareCycle(templatePath, {
      projectBinding: ctx.projectBinding, projectRoot: ctx.projectRoot, now: this.#now(),
    });
    if (result.prepared === true) {
      this.#prepared = {
        studiesRoot: ctx.studiesRoot, cycleId: result.cycle_id as string,
        templatePath, projectBinding: ctx.projectBinding, projectRoot: canonicalRoot(ctx.projectRoot),
      };
    }
    return result;
  }

  start(ctx: FieldRuntimeContext): Record<string, unknown> {
    if (this.#active) return { started: false, reasons: ["collector_already_active_in_process"] };
    const prepared = this.#prepared;
    if (!prepared) return { started: false, reasons: ["no_prepared_template"] };
    if (prepared.studiesRoot !== ctx.studiesRoot || prepared.projectBinding !== ctx.projectBinding
        || prepared.projectRoot !== canonicalRoot(ctx.projectRoot)) {
      return { started: false, reasons: ["project_or_root_switch_after_prepare"] };
    }
    if (process.env.ADAPTIVE_PI_V143_OBSERVER_FILE || process.env.ADAPTIVE_PI_V1432_OBSERVER_DIR) {
      return { started: false, reasons: ["legacy_observer_config_present"] };
    }
    const controller = this.#controller(ctx.studiesRoot);
    const started = controller.startCycle(prepared.cycleId, {
      projectBinding: ctx.projectBinding, projectRoot: ctx.projectRoot, now: this.#now(),
    });
    if (started.started !== true) return started;
    this.#active = {
      studiesRoot: ctx.studiesRoot, controller, cycleId: prepared.cycleId,
      owner: started.owner as string, generation: started.generation as number,
      cycleDir: started.cycle_dir as string, projectBinding: ctx.projectBinding,
      projectRoot: canonicalRoot(ctx.projectRoot),
    };
    this.#lastCycleId = prepared.cycleId;
    this.#lastStudiesRoot = ctx.studiesRoot;
    return started;
  }

  resume(ctx: FieldRuntimeContext, cycleId: string, options: { confirmPreviousEnded?: boolean } = {}): Record<string, unknown> {
    if (this.#active) return { resumed: false, reasons: ["collector_already_active_in_process"] };
    if (process.env.ADAPTIVE_PI_V143_OBSERVER_FILE || process.env.ADAPTIVE_PI_V1432_OBSERVER_DIR) {
      return { resumed: false, reasons: ["legacy_observer_config_present"] };
    }
    const controller = this.#controller(ctx.studiesRoot);
    let confirmPreviousEnded = options.confirmPreviousEnded === true;
    if (!confirmPreviousEnded) {
      const ownerCheck = controller.checkPreviousOwnerEnded(cycleId);
      if (!ownerCheck.ended) {
        return { resumed: false, reasons: [ownerCheck.reason ?? "confirm_previous_owner_ended_required"] };
      }
      confirmPreviousEnded = true;
    }
    const resumed = controller.resumeCycle(cycleId, {
      confirmPreviousEnded,
      projectBinding: ctx.projectBinding,
      projectRoot: ctx.projectRoot,
      now: this.#now(),
    });
    if (resumed.resumed !== true) return resumed;
    this.#active = {
      studiesRoot: ctx.studiesRoot, controller, cycleId,
      owner: resumed.owner as string, generation: resumed.generation as number,
      cycleDir: resumed.cycle_dir as string, projectBinding: ctx.projectBinding,
      projectRoot: canonicalRoot(ctx.projectRoot),
    };
    this.#lastCycleId = cycleId;
    this.#lastStudiesRoot = ctx.studiesRoot;
    return resumed;
  }

  beginTask(ctxInfo: FieldRuntimeContext, info: { sessionId: string; model?: string; effort?: string }): { allowed: boolean; taskId?: string; reason?: string } {
    const active = this.#active;
    if (!active) return { allowed: false, reason: "no_active_cycle" };
    if (!this.projectAllowed(ctxInfo)) return { allowed: false, reason: "project_or_root_mismatch" };
    if (active.currentTaskId) return { allowed: false, reason: "active_task_exists" };
    const runId = `run:${randomUUID()}`;
    const intakeKey = `host:${info.sessionId}:${runId}`;
    const enrolled = active.controller.beginIntake(active.cycleId, {
      intakeKey, owner: active.owner, generation: active.generation,
      projectBinding: ctxInfo.projectBinding, projectRoot: ctxInfo.projectRoot,
      initialResource: info.model ?? "unknown", initialEffort: info.effort ?? "unknown",
      runId, sessionKey: info.sessionId, source: "field_observation", now: this.#now(),
    });
    if (enrolled.enrolled !== true) return { allowed: false, reason: (enrolled.reasons as string[] | undefined)?.join(",") ?? "enroll_rejected" };
    const taskId = enrolled.study_task_id as string;
    active.currentTaskId = taskId;
    active.currentRunId = runId;
    try {
      ensurePrivateDirectory(join(active.cycleDir, "runs"));
      const observer = new OpportunityObserver({
        cycleDir: active.cycleDir, cycleId: active.cycleId, runId,
      });
      active.currentObserver = observer;
      this.sink.current = observer;
      return { allowed: true, taskId };
    } catch {
      // Enrollment remains committed; run will be classified missing/partial.
      return { allowed: false, reason: "observer_create_failed" };
    }
  }

  allowEvent(ctxInfo: FieldRuntimeContext, taskId: string): boolean {
    const active = this.#active;
    if (!active) return false;
    if (active.currentTaskId !== taskId) return false;
    const gate = active.controller.gateEvent(active.cycleId, active.owner, active.generation, {
      projectBinding: ctxInfo.projectBinding, projectRoot: ctxInfo.projectRoot, now: this.#now(),
    });
    if (gate.allowed !== true) {
      const now = this.#now();
      this.#closeCurrentObserver(active, now);
      active.controller.markEnrollmentTerminal(active.cycleId, taskId,
        gate.reason === "clock_regression" ? "quarantined" : "partial",
        String(gate.reason ?? "research_stopped"), now);
      delete active.currentTaskId;
      return false;
    }
    return true;
  }

  #closeCurrentObserver(active: ActiveField, now: Date): void {
    const observer = active.currentObserver;
    const runId = active.currentRunId;
    if (!observer || !runId) return;
    const path = join(active.cycleDir, "runs", runId, "close.json");
    try {
      observer.close(path);
      if (existsSync(path)) {
        active.controller.recordRunClose(active.cycleId, runId, sha(path), now);
      }
    } catch { /* leave missing/partial evidence */ }
    active.currentObserver = undefined;
    delete active.currentRunId;
    if (this.sink.current === observer) this.sink.current = undefined;
  }

  onTerminal(_ctxInfo: FieldRuntimeContext | undefined, taskId: string, status: "pass" | "failed" | "cancelled"): void {
    const active = this.#active;
    if (!active || active.currentTaskId !== taskId) return;
    const now = this.#now();
    this.#closeCurrentObserver(active, now);
    const state = status === "cancelled" ? "cancelled" : status === "failed" ? "failed" : "completed";
    active.controller.markEnrollmentTerminal(active.cycleId, taskId, state, status, now);
    delete active.currentTaskId;
    this.#lastTerminal.set(taskId, status);
  }

  #resolveCycleForLifecycle(ctxInfo: FieldRuntimeContext, explicitCycleId?: string): { controller: FieldController; cycleId: string } | undefined {
    const active = this.#active;
    const controller = active?.controller ?? (this.#lastStudiesRoot ? this.#controller(this.#lastStudiesRoot) : this.#controller(ctxInfo.studiesRoot));
    const direct = explicitCycleId ?? active?.cycleId ?? this.#lastCycleId;
    if (direct) return { controller, cycleId: direct };
    const status = controller.status({
      projectBinding: ctxInfo.projectBinding,
      projectRoot: ctxInfo.projectRoot,
      now: this.#now(),
    });
    if (status.cycle_id) return { controller, cycleId: status.cycle_id as string };
    return undefined;
  }

  stop(ctxInfo: FieldRuntimeContext, reason = "manual_stop", explicitCycleId?: string): Record<string, unknown> {
    const active = this.#active;
    const target = this.#resolveCycleForLifecycle(ctxInfo, explicitCycleId);
    if (!target) return { stopped: false, reasons: ["no_cycle"] };
    const { controller, cycleId } = target;
    const matchesActive = active?.cycleId === cycleId;
    const now = this.#now();
    const result = controller.stopCycle(cycleId, {
      ...(matchesActive && active ? { owner: active.owner, generation: active.generation } : {}),
      projectBinding: ctxInfo.projectBinding, projectRoot: ctxInfo.projectRoot,
      reason, now,
    });
    if (matchesActive && active) {
      this.#closeCurrentObserver(active, now);
      delete active.currentTaskId;
      this.#active = undefined;
    }
    if (result.stopped === true) {
      this.#lastCycleId = cycleId;
      this.#lastStudiesRoot = ctxInfo.studiesRoot;
    }
    return result;
  }

  seal(ctxInfo: FieldRuntimeContext, explicitCycleId?: string): Record<string, unknown> {
    const active = this.#active;
    const target = this.#resolveCycleForLifecycle(ctxInfo, explicitCycleId);
    if (!target) return { sealed: false, reasons: ["no_cycle"] };
    const { controller, cycleId } = target;
    const matchesActive = active?.cycleId === cycleId;
    // If there is an open active task, do not silently close/declare it complete.
    if (matchesActive && active?.currentTaskId) return { sealed: false, reasons: ["open_tasks"], open_tasks: 1 };
    const now = this.#now();
    if (matchesActive && active) this.#closeCurrentObserver(active, now);
    const result = controller.sealCycle(cycleId, {
      ...(matchesActive && active ? { owner: active.owner, generation: active.generation } : {}),
      projectBinding: ctxInfo.projectBinding, projectRoot: ctxInfo.projectRoot,
      now,
    });
    if (result.sealed === true) {
      if (matchesActive) this.#active = undefined;
      this.#lastCycleId = cycleId;
      this.#lastStudiesRoot = ctxInfo.studiesRoot;
    } else if (result.state === "quarantined" && matchesActive && active) {
      this.#closeCurrentObserver(active, now);
      this.#active = undefined;
    }
    return result;
  }

  exportSnapshot(ctxInfo: FieldRuntimeContext, cycleId?: string, provisional = true): Record<string, unknown> {
    const active = this.#active;
    const controller = active?.controller ?? (this.#lastStudiesRoot ? this.#controller(this.#lastStudiesRoot) : this.#controller(ctxInfo.studiesRoot));
    const id = cycleId ?? active?.cycleId ?? this.#lastCycleId;
    if (!id) return { exported: false, reasons: ["no_cycle"] };
    return controller.exportSnapshot(id, { provisional, now: this.#now() });
  }

  status(ctxInfo: FieldRuntimeContext): Record<string, unknown> {
    const studiesRoot = this.#active?.studiesRoot ?? this.#lastStudiesRoot ?? ctxInfo.studiesRoot;
    const controller = this.#controller(studiesRoot);
    const status = controller.status({
      cycleId: this.#active?.cycleId ?? this.#lastCycleId,
      projectBinding: ctxInfo.projectBinding, projectRoot: ctxInfo.projectRoot,
      owner: this.#active?.owner, generation: this.#active?.generation, now: this.#now(),
    });
    return {
      ...status,
      this_process_collector: Boolean(this.#active),
      queue: this.#active?.currentObserver ? this.#active.currentObserver.stats() : null,
    };
  }

  listTasks(ctxInfo: FieldRuntimeContext, options?: { cycleId?: string; limit?: number }): FieldTaskListResult {
    const studiesRoot = this.#active?.studiesRoot ?? this.#lastStudiesRoot ?? ctxInfo.studiesRoot;
    const controller = this.#controller(studiesRoot);
    return controller.listTasks({
      cycleId: options?.cycleId ?? this.#active?.cycleId ?? this.#lastCycleId,
      projectBinding: ctxInfo.projectBinding,
      projectRoot: ctxInfo.projectRoot,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
  }

  latestCycleDir(ctxInfo: FieldRuntimeContext): { cycleId: string; cycleDir: string } | undefined {
    const studiesRoot = this.#active?.studiesRoot ?? this.#lastStudiesRoot ?? ctxInfo.studiesRoot;
    const controller = this.#controller(studiesRoot);
    const status = controller.status({ projectBinding: ctxInfo.projectBinding, projectRoot: ctxInfo.projectRoot, now: this.#now() });
    if (status.cycle_id) return { cycleId: status.cycle_id as string, cycleDir: join(studiesRoot, "cycles", status.cycle_id as string) };
    if (this.#lastCycleId) return { cycleId: this.#lastCycleId, cycleDir: join(studiesRoot, "cycles", this.#lastCycleId) };
    return undefined;
  }

  staleCycleHint(ctxInfo: FieldRuntimeContext): { cycleId: string; state: string; enrolled: number; maxTasks: number } | undefined {
    if (this.#active) return undefined;
    const controller = this.#controller(ctxInfo.studiesRoot);
    const status = controller.status({
      projectBinding: ctxInfo.projectBinding,
      projectRoot: ctxInfo.projectRoot,
      now: this.#now(),
    });
    const state = String(status.state ?? "");
    if (!status.cycle_id || (state !== "active" && state !== "draining")) return undefined;
    const cycleId = String(status.cycle_id);
    if (!controller.checkPreviousOwnerEnded(cycleId).ended) return undefined;
    return {
      cycleId,
      state,
      enrolled: Number(status.enrolled ?? 0),
      maxTasks: Number(status.max_tasks ?? 20),
    };
  }

  // ---- feedback / episodes (scoped to a cycle; daily scope separate) ----
  #cycleForFeedback(ctxInfo: FieldRuntimeContext): { controller: FieldController; cycleId: string; scope: string } | undefined {
    const active = this.#active;
    const controller = active?.controller ?? (this.#lastStudiesRoot ? this.#controller(this.#lastStudiesRoot) : this.#controller(ctxInfo.studiesRoot));
    const inMemoryId = active?.cycleId ?? this.#lastCycleId;
    if (inMemoryId) return { controller, cycleId: inMemoryId, scope: `research:${inMemoryId}` };
    const status = controller.status({
      projectBinding: ctxInfo.projectBinding,
      projectRoot: ctxInfo.projectRoot,
      now: this.#now(),
    });
    const state = String(status.state ?? "");
    if (status.cycle_id && (state === "active" || state === "draining" || state === "stopped" || state === "expired")) {
      const cycleId = status.cycle_id as string;
      return { controller, cycleId, scope: `research:${cycleId}` };
    }
    return undefined;
  }

  feedback(ctxInfo: FieldRuntimeContext, args: string[], sessionKey: string): Record<string, unknown> {
    if (!readUserFeedbackEnabled(process.env)) return { ok: false, reasons: ["feedback_local_disabled"] };
    const target = this.#cycleForFeedback(ctxInfo);
    if (!target) return { ok: false, reasons: ["no_research_cycle"] };
    const { controller, cycleId, scope } = target;
    const command = args[0] ?? "";
    if (command === "undo") {
      const id = args[1];
      const result = controller.undoFeedback(cycleId, {
        scope, feedbackId: id, sessionKey, now: this.#now(),
      });
      return { ok: result.undone === true, command: "undo", ...result };
    }
    if (command === "episode") {
      const action = args[1];
      if (action === "new") {
        const created = controller.createEpisode(cycleId, scope, this.#now());
        return { ok: created.created === true, command: "episode", ...created };
      }
      if (action === "add" && args[2] && args[3]) {
        const added = controller.addEpisodeTask(cycleId, args[2], args[3], this.#now());
        return { ok: added.added === true, command: "episode", ...added };
      }
      return { ok: false, reasons: ["invalid_episode_command"] };
    }
    const verdicts = new Set(["good", "partial", "failed"]);
    let verdict: string | undefined;
    const tags: string[] = [];
    let explicitTask: string | undefined;
    let cursor = 0;
    if (verdicts.has(args[0] ?? "")) { verdict = args[0]; cursor = 1; }
    for (let i = cursor; i < args.length; i += 1) {
      const token = args[i]!;
      if (token === "tag") {
        const tag = args[++i];
        if (!tag) return { ok: false, reasons: ["missing_tag"] };
        tags.push(tag);
      } else if (token === "task") {
        explicitTask = args[++i];
        if (!explicitTask) return { ok: false, reasons: ["missing_task_id"] };
      } else if (token) {
        tags.push(token);
      }
    }
    const result = controller.addFeedback(cycleId, {
      scope, sessionKey, ...(explicitTask ? { targetTaskId: explicitTask } : {}),
      ...(verdict ? { verdict } : {}), tags, now: this.#now(),
    });
    return { ok: result.added === true, command: verdict ?? "tags", ...result };
  }

  close(): void {
    const active = this.#active;
    if (active) {
      const now = this.#now();
      this.#closeCurrentObserver(active, now);
      if (active.currentTaskId) {
        active.controller.markEnrollmentTerminal(active.cycleId, active.currentTaskId, "partial", "runtime_closed", now);
      }
      this.#active = undefined;
    }
    for (const controller of this.#controllers.values()) controller.close();
    this.#controllers.clear();
  }

  report(cycleDir: string, outJson: string, outMarkdown: string): Record<string, unknown> {
    const script = fileURLToPath(new URL("../../tools/v151_cycle.py", import.meta.url));
    if (!existsSync(script)) return { available: false, reason: "report_reducer_missing" };
    const proc = spawnSync("python3", ["-B", script, "--cycle-dir", cycleDir,
      "--out-json", outJson, "--out-markdown", outMarkdown], { encoding: "utf8", timeout: 30_000 });
    if (proc.error) return { available: false, reason: proc.error.name };
    if (proc.status !== 0) {
      return { available: false, reason: "reconciliation_failed", exit_code: proc.status,
               stderr: proc.stderr.split("\n").slice(0, 6).join("\n") };
    }
    try {
      const report = JSON.parse(readFileSync(outJson, "utf8")) as Record<string, unknown>;
      return { available: true, report, json_path: outJson, markdown_path: outMarkdown };
    } catch {
      return { available: false, reason: "report_parse_failed" };
    }
  }
}
