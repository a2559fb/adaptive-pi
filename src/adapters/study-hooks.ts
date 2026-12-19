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
