import { randomUUID } from "node:crypto";
import { ControlConflictError } from "../errors.ts";
import type { BudgetSnapshot } from "../resources/budget.ts";

export type HandoffReturnPolicy = "on_completion" | "on_failure" | "explicit";
export type HandoffReturnTrigger = "on_failure" | "on_completion";

export type HandoffReturnBlockedReason =
  | "no_pending_return"
  | "policy_not_triggered"
  | "in_transition"
  | "stale_version"
  | "stale_controller"
  | "duplicate_terminal_event"
  | "cancelled"
  | "deadline_exceeded"
  | "budget_exceeded"
  | "permission_denied"
  | "recovery_limit_reached"
  | "host_rejected"
  | "recovery_inference_failed";

export interface HandoffCheckpoint {
  checkpointId: string;
  taskId: string;
  controlVersion: number;
  createdAt: number;
  fromResourceId?: string;
  fromEffort?: string;
  toResourceId?: string;
  targetEffort?: string;
  originalObjective: string;
  constraints: string[];
  repositoryRevision?: string;
  workspace?: string;
  workspaceDigest?: string;
  completedActions: string[];
  verifiedFacts: string[];
  unresolvedIssues: string[];
  remainingBudget: BudgetSnapshot;
  artifactRefs: string[];
  contextPackId?: string;
}

export interface PendingHandoffReturn {
  handoffId: string;
  checkpointId: string;
  controlVersion: number;
  fromResourceId?: string;
  fromEffort?: string;
  toResourceId: string;
  targetEffort?: string;
  returnPolicy: Exclude<HandoffReturnPolicy, "explicit">;
  returnToResourceId: string;
  returnToEffort?: string;
  originalObjective: string;
  createdAt: number;
}

export interface HandoffRequest {
  taskId: string;
  targetResourceId: string;
  objective: string;
  expectedControlVersion?: number;
  fromEffort?: string;
  constraints?: string[];
  repositoryRevision?: string;
  workspace?: string;
  workspaceDigest?: string;
  completedActions?: string[];
  verifiedFacts?: string[];
  unresolvedIssues?: string[];
  artifactRefs?: string[];
  contextPackId?: string;
  returnPolicy?: HandoffReturnPolicy;
  returnToResourceId?: string;
  returnToEffort?: string;
  targetEffort?: string;
}

export interface HandoffReturnRequest {
  taskId: string;
  trigger: HandoffReturnTrigger;
  terminalEventKey: string;
  expectedControlVersion?: number;
  failureReason?: string;
  failureCategory?: string;
  cancelled?: boolean;
  repositoryRevision?: string;
  workspace?: string;
  workspaceDigest?: string;
  completedActions?: string[];
  verifiedFacts?: string[];
  unresolvedIssues?: string[];
  artifactRefs?: string[];
  contextPackId?: string;
}

export interface TaskControlState {
  taskId: string;
  activeControllerId?: string;
  activeHandoffId?: string;
  controlVersion: number;
  inTransition: boolean;
  returnPolicy?: HandoffReturnPolicy;
  returnToResourceId?: string;
  pendingReturn?: PendingHandoffReturn;
  recoveryCount: number;
  recoveryLimit: number;
  lastCheckpointId?: string;
  lastReturnReason?: string;
  lastReturnBlockedReason?: HandoffReturnBlockedReason;
  updatedAt: number;
}

export interface HandoffResult {
  handoffId: string;
  taskId: string;
  checkpointId: string;
  fromResourceId?: string;
  fromEffort?: string;
  toResourceId: string;
  targetEffort?: string;
  controlVersion: number;
  returnPolicy: HandoffReturnPolicy;
  returnToResourceId?: string;
  returnToEffort?: string;
  checkpoint: HandoffCheckpoint;
}

export interface HandoffReturnSuccess {
  returned: true;
  returnHandoffId: string;
  parentHandoffId: string;
  taskId: string;
  checkpointId: string;
  fromResourceId: string;
  toResourceId: string;
  restoredEffort?: string;
  fromControlVersion: number;
  controlVersion: number;
  trigger: HandoffReturnTrigger;
  returnPolicy: Exclude<HandoffReturnPolicy, "explicit">;
  recoveryCount: number;
  checkpoint: HandoffCheckpoint;
}

export interface HandoffReturnBlocked {
  returned: false;
  reason: HandoffReturnBlockedReason;
  detail: string;
  taskId: string;
  parentHandoffId?: string;
  controlVersion: number;
  activeControllerId?: string;
  returnToResourceId?: string;
  checkpointId?: string;
}

export type HandoffReturnOutcome = HandoffReturnSuccess | HandoffReturnBlocked;

export interface TaskControlManagerOptions {
  now?: () => number;
  /** Maximum automatic on_failure recoveries per task (Round 023 §4.2 default: 1). */
  recoveryLimit?: number;
}

/**
 * Manages single-active-controller consistency, transactional Handoff leases, and
 * versioned at-most-once automatic return transactions (DESIGN §8.3-8.4, v1.0 §4).
 *
 * Key invariants:
 * - At most one active controller owns a top-level task at a time.
 * - Pre-commit switch failure keeps the prior controlVersion and rolls back state.
 * - At most one pending automatic return lease (`on_failure` / `on_completion`) is active
 *   per task; nested auto-returns are rejected before execution rather than overwriting it.
 * - Terminal return triggers are deduplicated by (taskId, handoffId, controlVersion, terminalEventKey).
 * - Automatic return NEVER recursively creates another pending automatic return.
 */
export class TaskControlManager {
  readonly #tasks = new Map<string, TaskControlState>();
  readonly #checkpoints = new Map<string, HandoffCheckpoint>();
  readonly #processedTerminalKeys = new Set<string>();
  readonly #now: () => number;
  readonly #defaultRecoveryLimit: number;

  constructor(nowOrOptions: (() => number) | TaskControlManagerOptions = Date.now) {
    if (typeof nowOrOptions === "function") {
      this.#now = nowOrOptions;
      this.#defaultRecoveryLimit = 1;
    } else {
      this.#now = nowOrOptions.now ?? Date.now;
      this.#defaultRecoveryLimit = Math.max(0, Math.floor(nowOrOptions.recoveryLimit ?? 1));
    }
  }

  getState(taskId: string): TaskControlState {
    const existing = this.#tasks.get(taskId);
    if (existing) return structuredClone(existing);
    return {
      taskId,
      controlVersion: 0,
      inTransition: false,
      recoveryCount: 0,
      recoveryLimit: this.#defaultRecoveryLimit,
      updatedAt: this.#now(),
    };
  }

  /**
   * Restores a quiescent study snapshot's control state (e.g. controlVersion=1 at an early
   * prefix boundary). Rejects an in-transition or pending-return state; this is not a general
   * recovery bypass.
   */
  restoreState(state: TaskControlState): TaskControlState {
    if (!state.taskId || !Number.isSafeInteger(state.controlVersion) || state.controlVersion < 1 ||
        state.inTransition || state.pendingReturn ||
        !Number.isSafeInteger(state.recoveryCount) || state.recoveryCount < 0 ||
        !Number.isSafeInteger(state.recoveryLimit) || state.recoveryLimit < 0 ||
        state.recoveryCount > state.recoveryLimit) {
      throw new ControlConflictError("Unsafe control-state snapshot");
    }
    const restored: TaskControlState = {
      taskId: state.taskId,
      controlVersion: state.controlVersion,
      inTransition: false,
      recoveryCount: state.recoveryCount,
      recoveryLimit: state.recoveryLimit,
      updatedAt: state.updatedAt,
      ...(state.activeControllerId === undefined ? {} : { activeControllerId: state.activeControllerId }),
      ...(state.activeHandoffId === undefined ? {} : { activeHandoffId: state.activeHandoffId }),
      ...(state.returnPolicy === undefined ? {} : { returnPolicy: state.returnPolicy }),
      ...(state.returnToResourceId === undefined ? {} : { returnToResourceId: state.returnToResourceId }),
      ...(state.lastCheckpointId === undefined ? {} : { lastCheckpointId: state.lastCheckpointId }),
      ...(state.lastReturnReason === undefined ? {} : { lastReturnReason: state.lastReturnReason }),
      ...(state.lastReturnBlockedReason === undefined
        ? {}
        : { lastReturnBlockedReason: state.lastReturnBlockedReason }),
    };
    this.#tasks.set(state.taskId, restored);
    return structuredClone(restored);
  }

  initializeController(taskId: string, resourceId: string): TaskControlState {
    const existing = this.#tasks.get(taskId);
    if (existing?.activeControllerId) return structuredClone(existing);
    const state: TaskControlState = {
      taskId,
      activeControllerId: resourceId,
      controlVersion: existing ? existing.controlVersion : 1,
      inTransition: false,
      recoveryCount: existing?.recoveryCount ?? 0,
      recoveryLimit: existing?.recoveryLimit ?? this.#defaultRecoveryLimit,
      updatedAt: this.#now(),
    };
    this.#tasks.set(taskId, state);
    return structuredClone(state);
  }

  /**
   * Synchronizes controller state after an external (user-initiated) host model
   * selection outside a transactional handoff. Never interferes with an active
   * handoff transition; clears stale pending automatic returns and bumps controlVersion.
   */
  syncExternalController(
    taskId: string,
    resourceId: string,
  ): { changed: boolean; previousControllerId?: string; state: TaskControlState } {
    const existing = this.#tasks.get(taskId);
    if (existing?.inTransition) {
      return { changed: false, state: structuredClone(existing) };
    }
    if (existing && existing.activeControllerId === resourceId && !existing.pendingReturn) {
      return { changed: false, state: structuredClone(existing) };
    }
    const next: TaskControlState = {
      taskId,
      activeControllerId: resourceId,
      controlVersion: existing ? existing.controlVersion + 1 : 1,
      inTransition: false,
      returnPolicy: "explicit",
      recoveryCount: existing?.recoveryCount ?? 0,
      recoveryLimit: existing?.recoveryLimit ?? this.#defaultRecoveryLimit,
      ...(existing?.lastCheckpointId === undefined ? {} : { lastCheckpointId: existing.lastCheckpointId }),
      updatedAt: this.#now(),
    };
    this.#tasks.set(taskId, next);
    return {
      changed: true,
      ...(existing?.activeControllerId === undefined ? {} : { previousControllerId: existing.activeControllerId }),
      state: structuredClone(next),
    };
  }

  assertActiveController(taskId: string, expectedVersion: number, expectedResourceId?: string): void {
    const state = this.#tasks.get(taskId);
    if (!state) return;
    if (state.inTransition) {
      throw new ControlConflictError(`Task '${taskId}' is currently in a handoff transition`);
    }
    if (state.controlVersion !== expectedVersion) {
      throw new ControlConflictError(
        `Stale control version for task '${taskId}': expected ${expectedVersion}, active is ${state.controlVersion}`,
      );
    }
    if (
      expectedResourceId !== undefined &&
      state.activeControllerId !== undefined &&
      state.activeControllerId !== expectedResourceId
    ) {
      throw new ControlConflictError(
        `Stale controller '${expectedResourceId}' for task '${taskId}': active controller is '${state.activeControllerId}'`,
      );
    }
  }

  getCheckpoint(checkpointId: string): HandoffCheckpoint | undefined {
    const cp = this.#checkpoints.get(checkpointId);
    return cp ? structuredClone(cp) : undefined;
  }

  listCheckpoints(taskId?: string): HandoffCheckpoint[] {
    const all = [...this.#checkpoints.values()];
    const filtered = taskId === undefined ? all : all.filter((c) => c.taskId === taskId);
    return filtered.map((c) => structuredClone(c));
  }

  /**
   * Executes a transactional handoff:
   * 1. Validates version, single-pending-auto-return invariant, and lock state.
   * 2. Saves an immutable checkpoint.
   * 3. Invokes `applyTransfer` (e.g., switching Pi session model / effort).
   * 4. Commits the new controller & increments controlVersion, or rolls back on failure.
   */
  async transfer(
    request: HandoffRequest,
    remainingBudget: BudgetSnapshot,
    applyTransfer: (checkpoint: HandoffCheckpoint) => Promise<void>,
  ): Promise<HandoffResult> {
    const current: TaskControlState = this.#tasks.get(request.taskId) ?? {
      taskId: request.taskId,
      controlVersion: 0,
      inTransition: false,
      recoveryCount: 0,
      recoveryLimit: this.#defaultRecoveryLimit,
      updatedAt: this.#now(),
    };

    if (current.inTransition) {
      throw new ControlConflictError(`Task '${request.taskId}' already has an active handoff in progress`);
    }
    if (
      request.expectedControlVersion !== undefined &&
      request.expectedControlVersion !== current.controlVersion
    ) {
      throw new ControlConflictError(
        `Handoff conflict on task '${request.taskId}': expected controlVersion ${request.expectedControlVersion}, actual ${current.controlVersion}`,
      );
    }

    const returnPolicy = request.returnPolicy ?? "explicit";
    const returnToResourceId = request.returnToResourceId ?? current.activeControllerId;
    const returnToEffort = request.returnToEffort ?? request.fromEffort;

    // Single pending automatic return point invariant (v1.0 §4.1):
    // Reject nested auto-return or redirecting away while a pending auto-return lease is active,
    // without overwriting the existing pending return target.
    if (current.pendingReturn) {
      const isExplicitReturnToPendingTarget =
        returnPolicy === "explicit" && request.targetResourceId === current.pendingReturn.returnToResourceId;
      if (!isExplicitReturnToPendingTarget) {
        throw new ControlConflictError(
          `Task '${request.taskId}' already has a pending '${current.pendingReturn.returnPolicy}' return to '${current.pendingReturn.returnToResourceId}'; nested handoff cannot overwrite the pending return point`,
        );
      }
    }

    if ((returnPolicy === "on_failure" || returnPolicy === "on_completion") && !returnToResourceId) {
      throw new ControlConflictError(
        `Handoff with returnPolicy '${returnPolicy}' requires a known returnToResourceId or initialized source controller`,
      );
    }

    const previousSnapshot = structuredClone(current);
    const nextVersion = current.controlVersion + 1;
    const checkpointId = randomUUID();
    const handoffId = randomUUID();
    const now = this.#now();

    const checkpoint: HandoffCheckpoint = {
      checkpointId,
      taskId: request.taskId,
      controlVersion: nextVersion,
      createdAt: now,
      ...(current.activeControllerId === undefined ? {} : { fromResourceId: current.activeControllerId }),
      ...(request.fromEffort === undefined ? {} : { fromEffort: request.fromEffort }),
      toResourceId: request.targetResourceId,
      ...(request.targetEffort === undefined ? {} : { targetEffort: request.targetEffort }),
      originalObjective: request.objective,
      constraints: [...(request.constraints ?? [])],
      ...(request.repositoryRevision === undefined ? {} : { repositoryRevision: request.repositoryRevision }),
      ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
      ...(request.workspaceDigest === undefined ? {} : { workspaceDigest: request.workspaceDigest }),
      completedActions: [...(request.completedActions ?? [])],
      verifiedFacts: [...(request.verifiedFacts ?? [])],
      unresolvedIssues: [...(request.unresolvedIssues ?? [])],
      remainingBudget: structuredClone(remainingBudget),
      artifactRefs: [...(request.artifactRefs ?? [])],
      ...(request.contextPackId === undefined ? {} : { contextPackId: request.contextPackId }),
    };

    current.inTransition = true;
    this.#tasks.set(request.taskId, current);
    this.#checkpoints.set(checkpointId, checkpoint);

    try {
      await applyTransfer(structuredClone(checkpoint));
    } catch (error) {
      // Transactional rollback: restore prior controller, pendingReturn & version cleanly.
      this.#tasks.set(request.taskId, previousSnapshot);
      throw error;
    }

    const pendingReturn: PendingHandoffReturn | undefined =
      returnPolicy === "on_failure" || returnPolicy === "on_completion"
        ? {
            handoffId,
            checkpointId,
            controlVersion: nextVersion,
            ...(previousSnapshot.activeControllerId === undefined
              ? {}
              : { fromResourceId: previousSnapshot.activeControllerId }),
            ...(request.fromEffort === undefined ? {} : { fromEffort: request.fromEffort }),
            toResourceId: request.targetResourceId,
            ...(request.targetEffort === undefined ? {} : { targetEffort: request.targetEffort }),
            returnPolicy,
            returnToResourceId: returnToResourceId!,
            ...(returnToEffort === undefined ? {} : { returnToEffort }),
            originalObjective: request.objective,
            createdAt: now,
          }
        : undefined;

    const committed: TaskControlState = {
      taskId: request.taskId,
      activeControllerId: request.targetResourceId,
      activeHandoffId: handoffId,
      controlVersion: nextVersion,
      inTransition: false,
      returnPolicy,
      ...(returnToResourceId === undefined ? {} : { returnToResourceId }),
      ...(pendingReturn === undefined ? {} : { pendingReturn }),
      recoveryCount: previousSnapshot.recoveryCount,
      recoveryLimit: previousSnapshot.recoveryLimit,
      lastCheckpointId: checkpointId,
      updatedAt: this.#now(),
    };
    this.#tasks.set(request.taskId, committed);

    return {
      handoffId,
      taskId: request.taskId,
      checkpointId,
      ...(previousSnapshot.activeControllerId === undefined
        ? {}
        : { fromResourceId: previousSnapshot.activeControllerId }),
      ...(request.fromEffort === undefined ? {} : { fromEffort: request.fromEffort }),
      toResourceId: request.targetResourceId,
      ...(request.targetEffort === undefined ? {} : { targetEffort: request.targetEffort }),
      controlVersion: nextVersion,
      returnPolicy,
      ...(returnToResourceId === undefined ? {} : { returnToResourceId }),
      ...(returnToEffort === undefined ? {} : { returnToEffort }),
      checkpoint: structuredClone(checkpoint),
    };
  }

  /**
   * Executes a versioned, at-most-once automatic return transaction for a pending
   * `on_failure` or `on_completion` lease.
   *
   * Unlike a failed pre-commit handoff, an automatic return always commits a NEW
   * controlVersion, clears `pendingReturn` (no recursive auto-return), deduplicates
   * repeated terminal events, and returns a structured blocked reason if preconditions fail.
   */
  async executeAutomaticReturn(
    request: HandoffReturnRequest,
    remainingBudget: BudgetSnapshot,
    validateBeforeCommit: (pending: PendingHandoffReturn) =>
      | { ok: true }
      | { ok: false; reason: HandoffReturnBlockedReason; detail: string },
    applyReturn: (pending: PendingHandoffReturn, checkpoint: HandoffCheckpoint) => Promise<void>,
  ): Promise<HandoffReturnOutcome> {
    const current = this.#tasks.get(request.taskId);
    if (!current) {
      return {
        returned: false,
        reason: "no_pending_return",
        detail: `No control state initialized for task '${request.taskId}'`,
        taskId: request.taskId,
        controlVersion: 0,
      };
    }

    if (current.inTransition) {
      return this.#recordBlocked(current, "in_transition", `Task '${request.taskId}' is currently in a handoff transition`);
    }

    if (
      request.expectedControlVersion !== undefined &&
      request.expectedControlVersion !== current.controlVersion
    ) {
      return this.#recordBlocked(
        current,
        "stale_version",
        `Expected controlVersion ${request.expectedControlVersion}, active is ${current.controlVersion}`,
      );
    }

    const pending = current.pendingReturn;
    if (!pending) {
      return this.#recordBlocked(current, "no_pending_return", `No pending automatic return for task '${request.taskId}'`);
    }

    const dedupKey = `${request.taskId}:${pending.handoffId}:${current.controlVersion}:${request.terminalEventKey}`;
    if (this.#processedTerminalKeys.has(dedupKey)) {
      return this.#recordBlocked(
        current,
        "duplicate_terminal_event",
        `Terminal event '${request.terminalEventKey}' already processed for handoff '${pending.handoffId}' at v${current.controlVersion}`,
      );
    }

    if (request.cancelled) {
      this.#processedTerminalKeys.add(dedupKey);
      return this.#recordBlocked(current, "cancelled", "Task execution was explicitly cancelled; automatic return suppressed");
    }

    if (pending.returnPolicy !== request.trigger) {
      return this.#recordBlocked(
        current,
        "policy_not_triggered",
        `Pending return policy is '${pending.returnPolicy}', not '${request.trigger}'`,
      );
    }

    if (current.activeControllerId !== pending.toResourceId) {
      return this.#recordBlocked(
        current,
        "stale_controller",
        `Active controller '${current.activeControllerId ?? "none"}' does not match handoff target '${pending.toResourceId}'`,
      );
    }

    if (request.trigger === "on_failure" && current.recoveryCount >= current.recoveryLimit) {
      this.#processedTerminalKeys.add(dedupKey);
      return this.#recordBlocked(
        current,
        "recovery_limit_reached",
        `Automatic failure recovery limit reached (${current.recoveryCount}/${current.recoveryLimit})`,
      );
    }

    const validation = validateBeforeCommit(structuredClone(pending));
    if (!validation.ok) {
      this.#processedTerminalKeys.add(dedupKey);
      return this.#recordBlocked(current, validation.reason, validation.detail);
    }

    const previousSnapshot = structuredClone(current);
    const nextVersion = current.controlVersion + 1;
    const returnHandoffId = randomUUID();
    const checkpointId = randomUUID();
    const now = this.#now();

    const unresolved = [...(request.unresolvedIssues ?? [])];
    if (request.failureReason && !unresolved.includes(request.failureReason)) {
      unresolved.push(request.failureReason);
    }

    const checkpoint: HandoffCheckpoint = {
      checkpointId,
      taskId: request.taskId,
      controlVersion: nextVersion,
      createdAt: now,
      fromResourceId: pending.toResourceId,
      ...(pending.targetEffort === undefined ? {} : { fromEffort: pending.targetEffort }),
      toResourceId: pending.returnToResourceId,
      ...(pending.returnToEffort === undefined ? {} : { targetEffort: pending.returnToEffort }),
      originalObjective: pending.originalObjective,
      constraints: [],
      ...(request.repositoryRevision === undefined ? {} : { repositoryRevision: request.repositoryRevision }),
      ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
      ...(request.workspaceDigest === undefined ? {} : { workspaceDigest: request.workspaceDigest }),
      completedActions: [...(request.completedActions ?? [])],
      verifiedFacts: [...(request.verifiedFacts ?? [])],
      unresolvedIssues: unresolved,
      remainingBudget: structuredClone(remainingBudget),
      artifactRefs: [...(request.artifactRefs ?? [])],
      ...(request.contextPackId === undefined ? {} : { contextPackId: request.contextPackId }),
    };

    current.inTransition = true;
    this.#tasks.set(request.taskId, current);
    this.#checkpoints.set(checkpointId, checkpoint);

    try {
      await applyReturn(structuredClone(pending), structuredClone(checkpoint));
    } catch (error) {
      this.#processedTerminalKeys.add(dedupKey);
      this.#tasks.set(request.taskId, {
        ...previousSnapshot,
        lastCheckpointId: checkpointId,
        lastReturnBlockedReason: "host_rejected",
        updatedAt: this.#now(),
      });
      return {
        returned: false,
        reason: "host_rejected",
        detail: error instanceof Error ? error.message : String(error),
        taskId: request.taskId,
        parentHandoffId: pending.handoffId,
        controlVersion: previousSnapshot.controlVersion,
        ...(previousSnapshot.activeControllerId === undefined
          ? {}
          : { activeControllerId: previousSnapshot.activeControllerId }),
        returnToResourceId: pending.returnToResourceId,
        checkpointId,
      };
    }

    this.#processedTerminalKeys.add(dedupKey);
    const nextRecoveryCount = request.trigger === "on_failure" ? previousSnapshot.recoveryCount + 1 : previousSnapshot.recoveryCount;

    // Auto-return commits a new controlVersion and clears pendingReturn so it NEVER recursively creates another auto-return.
    const committed: TaskControlState = {
      taskId: request.taskId,
      activeControllerId: pending.returnToResourceId,
      activeHandoffId: returnHandoffId,
      controlVersion: nextVersion,
      inTransition: false,
      returnPolicy: "explicit",
      recoveryCount: nextRecoveryCount,
      recoveryLimit: previousSnapshot.recoveryLimit,
      lastCheckpointId: checkpointId,
      lastReturnReason: request.failureReason ?? request.trigger,
      updatedAt: this.#now(),
    };
    this.#tasks.set(request.taskId, committed);

    return {
      returned: true,
      returnHandoffId,
      parentHandoffId: pending.handoffId,
      taskId: request.taskId,
      checkpointId,
      fromResourceId: pending.toResourceId,
      toResourceId: pending.returnToResourceId,
      ...(pending.returnToEffort === undefined ? {} : { restoredEffort: pending.returnToEffort }),
      fromControlVersion: previousSnapshot.controlVersion,
      controlVersion: nextVersion,
      trigger: request.trigger,
      returnPolicy: pending.returnPolicy,
      recoveryCount: nextRecoveryCount,
      checkpoint: structuredClone(checkpoint),
    };
  }

  #recordBlocked(
    state: TaskControlState,
    reason: HandoffReturnBlockedReason,
    detail: string,
  ): HandoffReturnBlocked {
    state.lastReturnBlockedReason = reason;
    state.updatedAt = this.#now();
    this.#tasks.set(state.taskId, state);
    return {
      returned: false,
      reason,
      detail,
      taskId: state.taskId,
      ...(state.pendingReturn?.handoffId === undefined ? {} : { parentHandoffId: state.pendingReturn.handoffId }),
      controlVersion: state.controlVersion,
      ...(state.activeControllerId === undefined ? {} : { activeControllerId: state.activeControllerId }),
      ...(state.pendingReturn?.returnToResourceId === undefined
        ? {}
        : { returnToResourceId: state.pendingReturn.returnToResourceId }),
      ...(state.lastCheckpointId === undefined ? {} : { checkpointId: state.lastCheckpointId }),
    };
  }
}
