import { randomUUID } from "node:crypto";
import { ControlConflictError } from "../errors.ts";
import type { BudgetSnapshot } from "../resources/budget.ts";

export type HandoffReturnPolicy = "on_completion" | "on_failure" | "explicit";

export interface HandoffCheckpoint {
  checkpointId: string;
  taskId: string;
  controlVersion: number;
  createdAt: number;
  fromResourceId?: string;
  originalObjective: string;
  constraints: string[];
  repositoryRevision?: string;
  workspace?: string;
  completedActions: string[];
  verifiedFacts: string[];
  unresolvedIssues: string[];
  remainingBudget: BudgetSnapshot;
  artifactRefs: string[];
  contextPackId?: string;
}

export interface HandoffRequest {
  taskId: string;
  targetResourceId: string;
  objective: string;
  expectedControlVersion?: number;
  constraints?: string[];
  repositoryRevision?: string;
  workspace?: string;
  completedActions?: string[];
  verifiedFacts?: string[];
  unresolvedIssues?: string[];
  artifactRefs?: string[];
  contextPackId?: string;
  returnPolicy?: HandoffReturnPolicy;
  returnToResourceId?: string;
  targetEffort?: string;
}

export interface TaskControlState {
  taskId: string;
  activeControllerId?: string;
  controlVersion: number;
  inTransition: boolean;
  returnPolicy?: HandoffReturnPolicy;
  returnToResourceId?: string;
  lastCheckpointId?: string;
  updatedAt: number;
}

export interface HandoffResult {
  handoffId: string;
  taskId: string;
  checkpointId: string;
  fromResourceId?: string;
  toResourceId: string;
  controlVersion: number;
  returnPolicy: HandoffReturnPolicy;
  returnToResourceId?: string;
  checkpoint: HandoffCheckpoint;
}

/**
 * Manages single-active-controller consistency and transactional Handoff leases (DESIGN §8.3, §8.4).
 * Ensures at most one controller owns a top-level task at a time, rejects stale writers,
 * and rolls back state cleanly if a controller switch fails.
 */
export class TaskControlManager {
  readonly #tasks = new Map<string, TaskControlState>();
  readonly #checkpoints = new Map<string, HandoffCheckpoint>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  getState(taskId: string): TaskControlState {
    const existing = this.#tasks.get(taskId);
    if (existing) return structuredClone(existing);
    return {
      taskId,
      controlVersion: 0,
      inTransition: false,
      updatedAt: this.#now(),
    };
  }

  initializeController(taskId: string, resourceId: string): TaskControlState {
    const existing = this.#tasks.get(taskId);
    if (existing?.activeControllerId) return structuredClone(existing);
    const state: TaskControlState = {
      taskId,
      activeControllerId: resourceId,
      controlVersion: existing ? existing.controlVersion : 1,
      inTransition: false,
      updatedAt: this.#now(),
    };
    this.#tasks.set(taskId, state);
    return structuredClone(state);
  }

  assertActiveController(taskId: string, expectedVersion: number): void {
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
   * 1. Locks the task (prevents concurrent transitions or stale commits).
   * 2. Saves an immutable checkpoint.
   * 3. Invokes `applyTransfer` (e.g., switching Pi session model / launching controller).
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
      originalObjective: request.objective,
      constraints: [...(request.constraints ?? [])],
      ...(request.repositoryRevision === undefined ? {} : { repositoryRevision: request.repositoryRevision }),
      ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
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
      // Transactional rollback: restore prior controller & version cleanly.
      this.#tasks.set(request.taskId, previousSnapshot);
      throw error;
    }

    const returnPolicy = request.returnPolicy ?? "explicit";
    const returnToResourceId = request.returnToResourceId ?? previousSnapshot.activeControllerId;
    const committed: TaskControlState = {
      taskId: request.taskId,
      activeControllerId: request.targetResourceId,
      controlVersion: nextVersion,
      inTransition: false,
      returnPolicy,
      ...(returnToResourceId === undefined ? {} : { returnToResourceId }),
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
      toResourceId: request.targetResourceId,
      controlVersion: nextVersion,
      returnPolicy,
      ...(returnToResourceId === undefined ? {} : { returnToResourceId }),
      checkpoint: structuredClone(checkpoint),
    };
  }
}
