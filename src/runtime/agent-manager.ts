import { randomUUID } from "node:crypto";
import {
  AgentNotFoundError,
  CancelledError,
  ResourceUnavailableError,
  RuntimeError,
  TimeoutError,
} from "../errors.ts";
import { RuntimeBudget, type RuntimeConstraints } from "../resources/budget.ts";
import type { ComputeResource, ResourceRegistry } from "../resources/registry.ts";
import type { TraceEvent, TraceRecorder } from "../telemetry/trace.ts";
import type { UsageRecord } from "../telemetry/usage.ts";
import type { ComputeExecutor, Effort, WorkspaceMode } from "./executor.ts";

export type AgentStatus = "running" | "completed" | "failed" | "blocked" | "cancelled" | "timeout";

export interface ConsultRequest {
  resourceId: string;
  prompt: string;
  systemPrompt?: string;
  effort?: Effort;
  maxTokens?: number;
  timeoutMs?: number;
  taskId?: string;
  sessionId?: string;
  parentSpanId?: string;
  agentId?: string;
  signal?: AbortSignal;
}

export interface ConsultResult {
  traceId: string;
  spanId: string;
  resourceId: string;
  summary: string;
  usage: UsageRecord;
}

export interface SpawnRequest {
  resourceId: string;
  objective: string;
  workspace?: WorkspaceMode;
  tools?: string[];
  allowNetwork?: boolean;
  effort?: Effort;
  limits?: { maxRequests?: number; maxTokens?: number; timeoutMs?: number };
  taskId?: string;
  sessionId?: string;
  parentSpanId?: string;
  signal?: AbortSignal;
}

export interface AgentView {
  agentId: string;
  traceId: string;
  spanId: string;
  resourceId: string;
  status: AgentStatus;
  sessionId?: string;
  startedAt: number;
  endedAt?: number;
  summary?: string;
  artifacts?: string[];
  evidence?: string[];
  unresolvedIssues?: string[];
  usage?: UsageRecord;
  errorCode?: string;
}

export interface ComputeRuntimeOptions {
  registry: ResourceRegistry;
  executor: ComputeExecutor;
  trace: TraceRecorder;
  constraints?: RuntimeConstraints;
  now?: () => number;
}

interface ManagedAgent {
  view: AgentView;
  controller: AbortController;
  done: Promise<void>;
  timedOut: boolean;
}

export class ComputeRuntime {
  readonly budget: RuntimeBudget;
  readonly #registry: ResourceRegistry;
  readonly #executor: ComputeExecutor;
  readonly #trace: TraceRecorder;
  readonly #now: () => number;
  readonly #agents = new Map<string, ManagedAgent>();

  constructor(options: ComputeRuntimeOptions) {
    this.#registry = options.registry;
    this.#executor = options.executor;
    this.#trace = options.trace;
    this.#now = options.now ?? Date.now;
    this.budget = new RuntimeBudget(
      options.constraints ?? {
        maxConcurrency: 4,
        maxRequests: 64,
        maxAgents: 16,
        maxRecursion: 0,
        defaultTimeoutMs: 120_000,
      },
    );
  }

  listResources(): ComputeResource[] {
    return this.#registry.list().map((resource) => ({
      ...resource,
      availability: {
        ...resource.availability,
        concurrencyLimit: this.budget.constraints.maxConcurrency,
        availableSlots: Math.max(0, this.budget.constraints.maxConcurrency - this.budget.active),
      },
    }));
  }

  stats(): Record<string, number | undefined> {
    return this.budget.snapshot();
  }

  async consult(request: ConsultRequest): Promise<ConsultResult> {
    assertNonEmpty(request.prompt, "prompt");
    const resource = this.#resolveResource(request.resourceId);
    if (request.signal?.aborted) throw new CancelledError();

    const timeoutMs = this.#timeout(request.timeoutMs);
    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    const onExternalAbort = () => {
      externallyAborted = true;
      controller.abort();
    };
    request.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    this.budget.startOperation("consult");
    const traceId = randomUUID();
    const spanId = randomUUID();
    const taskId = request.taskId ?? "local";
    const startedAt = this.#now();
    const configMetadata = {
      provider: resource.provider,
      model: resource.model,
      harness: resource.harness,
      effort: request.effort ?? "default",
      timeoutMs,
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
    };
    const baseEvent = {
      traceId,
      spanId,
      ...(request.parentSpanId === undefined ? {} : { parentSpanId: request.parentSpanId }),
      taskId,
      ...(request.agentId === undefined ? {} : { agentId: request.agentId }),
      resourceId: resource.id,
      type: "inference",
      startedAt,
    } satisfies Partial<TraceEvent>;

    try {
      this.#trace.append({ ...baseEvent, status: "running", metadata: configMetadata });
    } catch (error) {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
      this.budget.abortStart("consult");
      throw error;
    }

    let result: { summary: string; usage: UsageRecord } | undefined;
    let failure: unknown;
    try {
      result = await this.#executor.consult({
        resource,
        prompt: request.prompt,
        ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
        ...(request.effort === undefined ? {} : { effort: request.effort }),
        ...(request.maxTokens === undefined
          ? {}
          : { maxTokens: Math.min(request.maxTokens, resource.capabilities.maxOutputTokens ?? request.maxTokens) }),
        signal: controller.signal,
      });
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
    }

    this.budget.settle(result?.usage);
    this.budget.release();

    if (failure) {
      const status = timedOut ? "timeout" : externallyAborted ? "cancelled" : "failed";
      this.#trace.append({
        ...baseEvent,
        status,
        endedAt: this.#now(),
        metadata: { ...configMetadata, ...(errorMetadata(failure) ?? {}) },
      });
      if (timedOut) throw new TimeoutError(timeoutMs);
      if (externallyAborted) throw new CancelledError();
      throw failure;
    }

    const completed = result!;
    this.#trace.append({
      ...baseEvent,
      status: "completed",
      endedAt: this.#now(),
      usage: completed.usage,
      metadata: configMetadata,
    });
    return { traceId, spanId, resourceId: resource.id, summary: completed.summary, usage: completed.usage };
  }

  spawn(request: SpawnRequest): AgentView {
    assertNonEmpty(request.objective, "objective");
    const resource = this.#resolveResource(request.resourceId);
    if (request.signal?.aborted) throw new CancelledError();
    if (request.limits?.maxRequests !== undefined && (!Number.isInteger(request.limits.maxRequests) || request.limits.maxRequests <= 0)) {
      throw new RuntimeError("invalid_argument", "limits.maxRequests must be a positive integer");
    }
    if (request.limits?.maxTokens !== undefined && request.limits.maxTokens <= 0) {
      throw new RuntimeError("invalid_argument", "limits.maxTokens must be positive");
    }

    const timeoutMs = this.#timeout(request.limits?.timeoutMs);
    this.budget.startOperation("spawn");

    const agentId = randomUUID();
    const traceId = randomUUID();
    const spanId = randomUUID();
    const taskId = request.taskId ?? "local";
    const startedAt = this.#now();
    const configMetadata = {
      provider: resource.provider,
      model: resource.model,
      harness: resource.harness,
      effort: request.effort ?? "default",
      timeoutMs,
      workspace: request.workspace ?? "readonly",
      allowNetwork: request.allowNetwork ?? false,
      ...(request.sessionId === undefined ? {} : { parentSessionId: request.sessionId }),
      ...(request.tools === undefined ? {} : { tools: request.tools }),
      ...(request.limits === undefined ? {} : { limits: request.limits }),
    };
    const view: AgentView = {
      agentId,
      traceId,
      spanId,
      resourceId: resource.id,
      status: "running",
      startedAt,
    };
    const baseEvent = {
      traceId,
      spanId,
      ...(request.parentSpanId === undefined ? {} : { parentSpanId: request.parentSpanId }),
      taskId,
      agentId,
      resourceId: resource.id,
      type: "agent",
      startedAt,
    } satisfies Partial<TraceEvent>;

    try {
      this.#trace.append({ ...baseEvent, status: "running", metadata: configMetadata });
    } catch (error) {
      this.budget.abortStart("spawn");
      throw error;
    }

    const controller = new AbortController();
    const managed: ManagedAgent = { view, controller, timedOut: false, done: Promise.resolve() };
    this.#agents.set(agentId, managed);

    let externallyAborted = false;
    const onExternalAbort = () => {
      externallyAborted = true;
      controller.abort();
    };
    request.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      managed.timedOut = true;
      controller.abort();
    }, timeoutMs);

    managed.done = (async () => {
      let usage: UsageRecord | undefined;
      let summary = "";
      let sessionId = "";
      let artifacts: string[] = [];
      let evidence: string[] = [];
      let unresolvedIssues: string[] = [];
      let failure: unknown;

      try {
        const output = await this.#executor.spawn({
          resource,
          objective: request.objective,
          workspace: request.workspace ?? "readonly",
          ...(request.tools === undefined ? {} : { tools: request.tools }),
          ...(request.allowNetwork === undefined ? {} : { allowNetwork: request.allowNetwork }),
          ...(request.effort === undefined ? {} : { effort: request.effort }),
          ...(request.limits === undefined ? {} : { limits: request.limits }),
          signal: controller.signal,
          claimRequest: () => this.budget.chargeRequest(),
          onSession: (id) => {
            sessionId = id;
            view.sessionId = id;
          },
        });
        usage = output.usage;
        summary = output.summary;
        sessionId = output.sessionId || sessionId;
        artifacts = output.artifacts;
        evidence = output.evidence;
        unresolvedIssues = output.unresolvedIssues;
      } catch (error) {
        failure = error;
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onExternalAbort);
        this.budget.settle(failure ? undefined : usage);
        this.budget.release();
      }

      const endedAt = this.#now();
      let status: AgentStatus;
      if (!failure) status = "completed";
      else if (managed.timedOut) status = "timeout";
      else if (externallyAborted || controller.signal.aborted) status = "cancelled";
      else status = "failed";

      if (failure) unresolvedIssues = [...unresolvedIssues, safeErrorMessage(failure)];

      view.status = status;
      view.endedAt = endedAt;
      view.sessionId = sessionId || undefined;
      view.summary = summary;
      view.artifacts = artifacts;
      view.evidence = evidence;
      view.unresolvedIssues = unresolvedIssues;
      view.usage = usage;
      if (failure && status === "failed") {
        view.errorCode = failure instanceof RuntimeError ? failure.code : "executor_error";
      }

      try {
        this.#trace.append({
          ...baseEvent,
          status,
          endedAt,
          ...(usage === undefined ? {} : { usage }),
          artifactRefs: artifacts,
          metadata: {
            ...configMetadata,
            ...(sessionId === "" ? {} : { sessionId }),
            ...(errorMetadata(failure) ?? {}),
          },
        });
      } catch (error) {
        view.unresolvedIssues = [...(view.unresolvedIssues ?? []), `telemetry_error: ${safeErrorMessage(error)}`];
        view.errorCode ??= "telemetry_error";
      }
    })();

    return structuredClone(view);
  }

  inspect(agentId: string): AgentView {
    return structuredClone(this.#getAgent(agentId).view);
  }

  async cancel(agentId: string): Promise<AgentView> {
    const agent = this.#getAgent(agentId);
    if (agent.view.status === "running") {
      agent.controller.abort();
      await agent.done;
    }
    return structuredClone(agent.view);
  }

  async wait(
    agentIds?: readonly string[],
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<AgentView[]> {
    const selected = agentIds === undefined
      ? [...this.#agents.values()]
      : agentIds.map((id) => this.#getAgent(id));
    if (options.signal?.aborted) throw new CancelledError();

    const pending = selected.filter((agent) => agent.view.status === "running").map((agent) => agent.done);
    if (pending.length > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          cleanup();
          resolve();
        }, Math.max(0, options.timeoutMs));
      }
      Promise.allSettled(pending).then(() => {
        cleanup();
        resolve();
      });
      await promise;
      if (options.signal?.aborted) throw new CancelledError();
    }
    return selected.map((agent) => structuredClone(agent.view));
  }

  async dispose(): Promise<void> {
    const running = [...this.#agents.values()].filter((agent) => agent.view.status === "running");
    for (const agent of running) agent.controller.abort();
    await Promise.allSettled(running.map((agent) => agent.done));
  }

  #getAgent(agentId: string): ManagedAgent {
    const agent = this.#agents.get(agentId);
    if (!agent) throw new AgentNotFoundError(agentId);
    return agent;
  }

  #resolveResource(id: string): ComputeResource {
    const resource = this.#registry.get(id);
    if (resource.availability.state === "offline") throw new ResourceUnavailableError(id);
    return resource;
  }

  #timeout(requested: number | undefined): number {
    if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
      throw new RuntimeError("invalid_argument", "timeoutMs must be positive");
    }
    return Math.min(requested ?? this.budget.constraints.defaultTimeoutMs, this.budget.constraints.defaultTimeoutMs);
  }
}

function assertNonEmpty(value: string, name: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RuntimeError("invalid_argument", `${name} must be non-empty`);
  }
}

function errorMetadata(error: unknown): Record<string, unknown> | undefined {
  if (error === undefined) return undefined;
  if (!(error instanceof Error)) return { errorName: typeof error };
  return {
    errorName: error.name,
    ...("code" in error && typeof error.code === "string" ? { errorCode: error.code } : {}),
  };
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof RuntimeError) return `${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}
