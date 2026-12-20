import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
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
  verificationLedger: { listAll(): VerificationRecord[] };
}

export function studyStateFileFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.ADAPTIVE_PI_STUDY_STATE_FILE?.trim() || undefined;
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

/** Publish committed state only. A diagnostic snapshot with outstanding work
 * still has to pass the runtime's stricter quiescent-restore checks. */
export function publishStudyState(current: StudyHookState): void {
  const file = current.studyStateFile;
  if (!file) return;
  const control = current.runtime.getControlState(current.sessionId);
  if (control.inTransition) return;
  const payload: StudyStateFile = {
    schema: "adaptive-pi-study-state-v1",
    sessionId: current.sessionId,
    taskId: current.sessionId,
    publishedAt: Date.now(),
    ...(current.originalObjective === undefined ? {} : { originalObjective: current.originalObjective }),
    control,
    ...(current.runtime.envelope === undefined ? {} : { envelope: current.runtime.envelope.snapshot() }),
    verification: { records: current.verificationLedger.listAll() },
  };
  const temp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Install after the runtime's boundary handlers. A snapshot write failure is
 * an observer error, never an exception inside the model-switch transaction. */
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
  const afterReturn = (event: { entries: readonly SessionBoundaryDraft[] }, ctx: ExtensionContext) => {
    if (event.entries.some(e => e.type === "custom_message" && e.customType === "adaptive-pi-handoff-return")) publish(ctx);
  };
  pi.on("message_end", (_event, ctx) => publish(ctx)); // includes committed handoff tool results
  pi.on("turn_end", afterReturn);
  pi.on("agent_before_settle", afterReturn);
  pi.on("agent_settled", (_event, ctx) => publish(ctx));
}

/** Runner-only one-shot forced upgrade. Requires both the diagnostic switch and a target. */
export function registerForcedStudyHandoff(
  pi: ExtensionAPI,
  options: {
    upgradeTarget: string | undefined;
    upgradeEffort: Effort;
    getState: (ctx: ExtensionContext) => StudyHookState;
    getFromEffort: (ctx: ExtensionContext) => string | undefined;
  },
): void {
  const target = options.upgradeTarget;
  if (!target || process.env.ADAPTIVE_PI_STUDY_FORCE_HANDOFF !== "1") return;
  pi.registerCommand("__adaptive-pi-study-force-handoff", {
    description: "Runner-only one-shot forced upgrade handoff (study diagnostics)",
    handler: async (_args, ctx) => {
      const current = options.getState(ctx);
      const control = current.runtime.getControlState(current.sessionId);
      if (current.forcedStudyHandoff || control.controlVersion !== 1 || !current.originalObjective) {
        throw new RuntimeError("control_conflict", "Runner forced handoff is not available in this state");
      }
      const fromEffort = options.getFromEffort(ctx);
      const git = getGitRepoInfo(ctx.cwd);
      current.forcedStudyHandoff = true;
      try {
        await current.runtime.handoff(
          {
            taskId: current.sessionId,
            targetResourceId: target,
            objective: current.originalObjective,
            expectedControlVersion: control.controlVersion,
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
