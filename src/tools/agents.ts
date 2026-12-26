import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ComputeExposure, PeerCommunicationConfigMode, ResourceDescriptionMode } from "../config.ts";
import { PermissionError, RuntimeError } from "../errors.ts";
import { stripToMinimalResource } from "../resources/registry.ts";
import type { ComputeRuntime } from "../runtime/agent-manager.ts";
import type { Effort } from "../runtime/executor.ts";
import { DEFAULT_FRAME_MAX_TOKENS, DEFAULT_FRAME_TIMEOUT_MS, InferenceFrameRunner, MAX_FRAME_CONCURRENCY, MAX_FRAME_FILES, MAX_FRAME_TIMEOUT_MS, type InferenceFrameRequest } from "../runtime/inference-frame.ts";
import { CancelledError } from "../errors.ts";
import { formatPeerMessagesForModel } from "../runtime/peer-mailbox.ts";
import { getGitRepoInfo } from "../runtime/worktree.ts";
import { stringEnum } from "./schema.ts";

const EffortSchema = stringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const WorkspaceSchema = stringEnum(["readonly", "isolated", "shared"]);
const DeliveryModeSchema = stringEnum(["steer", "followUp"]);
const ReturnPolicySchema = stringEnum(["on_completion", "on_failure", "explicit"]);
const FrameContractSchema = stringEnum(["invariants", "call_graph", "interface_constraints", "custom_schema"]);
const FrameFileSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
  startLine: Type.Optional(Type.Integer({ minimum: 1 })),
  endLine: Type.Optional(Type.Integer({ minimum: 1 })),
  summary: Type.Optional(Type.String()),
});
const FrameSpecSchema = Type.Object({
  resourceId: Type.String({ minLength: 1 }),
  effort: Type.Optional(EffortSchema),
  files: Type.Array(FrameFileSchema, { minItems: 1, maxItems: MAX_FRAME_FILES }),
  objective: Type.String({ minLength: 1 }),
  contract: FrameContractSchema,
  customSchema: Type.Optional(Type.Any()),
  maxCalls: Type.Optional(Type.Integer({ minimum: 1 })),
  maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
  timeoutMs: Type.Optional(Type.Number({ minimum: 1, maximum: MAX_FRAME_TIMEOUT_MS })),
});

function result(value: unknown): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
  const details = value as Record<string, unknown>;
  return { content: [{ type: "text", text: JSON.stringify(value) }], details };
}

interface StudyUpgrade { target: string; effort: Effort }

export function registerAgentTools(
  pi: ExtensionAPI,
  getRuntime: (ctx: ExtensionContext) => ComputeRuntime,
  exposure: ComputeExposure = "full",
  resourceDescriptions: ResourceDescriptionMode = "full",
  peerCommunication: PeerCommunicationConfigMode = "off",
  upgrade?: StudyUpgrade,
  fixedTeam = false,
  inferenceFrames = false,
): void {
  const compact = exposure === "compact";
  const minimalDesc = resourceDescriptions === "minimal";
  const desc = (fullText: string, compactText: string): string => (compact ? compactText : fullText);
  const peerMailboxEnabled = peerCommunication !== "off";
  const peerMidRunEnabled =
    peerCommunication === "bidirectional" ||
    peerCommunication === "root_star" ||
    peerCommunication === "all_directed";

  pi.registerTool({
    name: "list_models",
    label: "List Models",
    description: desc(
      "List authorized resource IDs. Set verbose=true for provider, model, and capabilities.",
      "List authorized models.",
    ),
    promptSnippet: "List authorized model IDs",
    parameters: Type.Object({ verbose: Type.Optional(Type.Boolean()) }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const resources = getRuntime(ctx).listResources();
      if (!params.verbose) return result(resources.map(({ id }) => ({ id })));
      return result(
        resources.map((raw) => {
          const resource = minimalDesc ? stripToMinimalResource(raw) : raw;
          return {
            id: resource.id,
            provider: resource.provider,
            model: resource.model,
            ...(resource.revision === undefined ? {} : { revision: resource.revision }),
            capabilities: resource.capabilities,
            ...(resource.supportedEfforts === undefined ? {} : { supportedEfforts: resource.supportedEfforts }),
            ...(resource.toolCapabilities === undefined ? {} : { toolCapabilities: resource.toolCapabilities }),
            ...(minimalDesc ? {} : { quota: resource.quota }),
            ...(resource.cost === undefined ? {} : { cost: resource.cost }),
            ...(resource.latency === undefined ? {} : { latency: resource.latency }),
          };
        }),
      );
    },
  });

  pi.registerTool({
    name: "get_resources",
    label: "Get Resources",
    description: desc(
      "Read resource availability, health, quota, cost, latency, budget snapshot, and control state.",
      "Read resource health, quota, budget, control.",
    ),
    promptSnippet: "Inspect resource availability, health, and budget",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const taskId = ctx.sessionManager.getSessionId();
      const resources = runtime
        .listResources()
        .map((resource) => (minimalDesc ? stripToMinimalResource(resource) : resource));
      const envelope = !minimalDesc && runtime.envelope ? runtime.envelope.snapshot() : undefined;
      return result({
        resources,
        budget: runtime.stats(),
        ...(envelope === undefined ? {} : { envelope }),
        control: runtime.getControlState(taskId),
      });
    },
  });

  if (upgrade) return registerHandoff(pi, getRuntime, upgrade);

  if (!fixedTeam) pi.registerTool({
    name: "consult_model",
    label: "Consult Model",
    description: desc(
      "Single independent model inference with no tools or workspace access.",
      "Single model inference (no tools).",
    ),
    promptSnippet: "Consult an authorized model without tools",
    parameters: Type.Object({
      resourceId: Type.String(),
      prompt: Type.String({ minLength: 1 }),
      systemPrompt: Type.Optional(Type.String()),
      effort: Type.Optional(EffortSchema),
      maxTokens: Type.Optional(Type.Number({ minimum: 1 })),
      timeoutMs: Type.Optional(Type.Number({ minimum: 1 })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const output = await runtime.consult({
        resourceId: params.resourceId,
        prompt: params.prompt,
        ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
        ...(params.effort === undefined ? {} : { effort: params.effort }),
        ...(params.maxTokens === undefined ? {} : { maxTokens: params.maxTokens }),
        ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
        taskId: ctx.sessionManager.getSessionId(),
        sessionId: ctx.sessionManager.getSessionId(),
        ...(signal === undefined ? {} : { signal }),
      });
      return result(output);
    },
  });

  if (!fixedTeam) pi.registerTool({
    name: "spawn_agent",
    label: "Spawn Agent",
    description: desc(
      "Start an async Pi session on resourceId; use wait_agents for results. Default: readonly (read, grep, find, ls). For edits use isolated (Git worktree) or shared with explicit edit/write tools. No bash or allowNetwork:true.",
      "Async child agent (readonly|isolated|shared; edit/write explicit; no bash/net).",
    ),
    promptSnippet: "Spawn async child agent session",
    parameters: Type.Object({
      resourceId: Type.String(),
      objective: Type.String({ minLength: 1 }),
      workspace: Type.Optional(WorkspaceSchema),
      tools: Type.Optional(Type.Array(Type.String())),
      allowNetwork: Type.Optional(Type.Boolean()),
      effort: Type.Optional(EffortSchema),
      context: Type.Optional(
        Type.Object({
          files: Type.Optional(Type.Array(Type.String())),
          artifactRefs: Type.Optional(Type.Array(Type.String())),
          memoryRefs: Type.Optional(Type.Array(Type.String())),
          contextPackId: Type.Optional(Type.String()),
        }),
      ),
        limits: Type.Optional(
        Type.Object({
          maxRequests: Type.Optional(Type.Number({ minimum: 1 })),
          maxTokens: Type.Optional(
            compact
              ? Type.Number({ minimum: 1 })
              : Type.Number({ minimum: 1, description: "Non-cached I+O token cap (excludes cacheRead)" }),
          ),
          timeoutMs: Type.Optional(Type.Number({ minimum: 1 })),
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const agent = runtime.spawn({
        resourceId: params.resourceId,
        objective: params.objective,
        ...(params.workspace === undefined ? {} : { workspace: params.workspace }),
        ...(params.tools === undefined ? {} : { tools: params.tools }),
        ...(params.allowNetwork === undefined ? {} : { allowNetwork: params.allowNetwork }),
        ...(params.effort === undefined ? {} : { effort: params.effort }),
        ...(params.context === undefined ? {} : { context: params.context }),
        ...(params.limits === undefined ? {} : { limits: params.limits }),
        taskId: ctx.sessionManager.getSessionId(),
        sessionId: ctx.sessionManager.getSessionId(),
        ...(signal === undefined ? {} : { signal }),
      });
      return result(agent);
    },
  });

  pi.registerTool({
    name: "wait_agents",
    label: "Wait Agents",
    description: "Wait for spawned agents to settle (timeoutMs does not cancel).",
    promptSnippet: "Wait for spawned agents",
    parameters: Type.Object({
      agentIds: Type.Optional(Type.Array(Type.String())),
      timeoutMs: Type.Optional(Type.Number({ minimum: 0 })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const agents = await runtime.wait(params.agentIds, {
        ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
        ...(signal === undefined ? {} : { signal }),
      });
      const output =
        params.timeoutMs !== undefined && params.timeoutMs < 15_000
          ? agents.map((agent) =>
              agent.status === "running"
                ? {
                    ...agent,
                    waitHint: `Still running after wait_agents timeoutMs=${params.timeoutMs}ms; omit timeoutMs (or pass >= 30000) to wait for completion without cancelling.`,
                  }
                : agent,
            )
          : agents;
      return result(output);
    },
  });

  pi.registerTool({
    name: "inspect_agent",
    label: "Inspect Agent",
    description: "Inspect agent status, usage, artifacts, and unresolved issues.",
    promptSnippet: "Inspect spawned agent state",
    parameters: Type.Object({ agentId: Type.String() }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return result(getRuntime(ctx).inspect(params.agentId));
    },
  });

  pi.registerTool({
    name: "cancel_agent",
    label: "Cancel Agent",
    description: "Cancel a running agent and wait for cleanup.",
    promptSnippet: "Cancel running agent",
    parameters: Type.Object({ agentId: Type.String() }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return result(await getRuntime(ctx).cancel(params.agentId));
    },
  });

  if (!peerMailboxEnabled) {
    pi.registerTool({
      name: "send_message",
      label: "Send Message",
      description: "Send a followUp or steer message to a running agent.",
      promptSnippet: "Message a running agent",
      parameters: Type.Object({
        agentId: Type.String(),
        message: Type.String({ minLength: 1 }),
        mode: Type.Optional(DeliveryModeSchema),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const runtime = getRuntime(ctx);
        const sessionId = ctx.sessionManager.getSessionId();
        const res = await runtime.sendMessage(params.agentId, params.message, {
          ...(params.mode === undefined ? {} : { mode: params.mode }),
          taskId: sessionId,
          sessionId,
        });
        return result(res);
      },
    });
  } else {
    pi.registerTool({
      name: "list_peers",
      label: "List Peers",
      description: "List task-scoped peers and their allowed communication channels.",
      promptSnippet: "List task-scoped peers",
      parameters: Type.Object({}),
      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        const runtime = getRuntime(ctx);
        const sessionId = ctx.sessionManager.getSessionId();
        if (!runtime.peerMailbox) {
          throw new PermissionError("Peer mailbox is not enabled for this session");
        }
        return result({ peers: runtime.peerMailbox.listPeers(sessionId, "root") });
      },
    });

    if (peerMidRunEnabled) pi.registerTool({
      name: "send_message",
      label: "Send Message",
      description: "Send a bounded peer message to an authorized task peer.",
      promptSnippet: "Message an authorized peer",
      parameters: Type.Object({
        to: Type.Optional(Type.String({ minLength: 1 })),
        agentId: Type.Optional(Type.String({ minLength: 1 })),
        text: Type.Optional(Type.String()),
        message: Type.Optional(Type.String()),
        refs: Type.Optional(Type.Array(Type.String())),
        clientMessageId: Type.Optional(Type.String()),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const runtime = getRuntime(ctx);
        const sessionId = ctx.sessionManager.getSessionId();
        if (!runtime.peerMailbox) {
          throw new PermissionError("Peer mailbox is not enabled for this session");
        }
        const toPeerId = params.to ?? params.agentId;
        if (!toPeerId) {
          throw new RuntimeError("invalid_argument", "send_message requires 'to' (or 'agentId')");
        }
        const text = params.text ?? params.message ?? "";
        const res = runtime.peerMailbox.sendMessage({
          taskId: sessionId,
          fromPeerId: "root",
          toPeerId,
          text,
          ...(params.refs === undefined ? {} : { refs: params.refs }),
          ...(params.clientMessageId === undefined ? {} : { clientMessageId: params.clientMessageId }),
        });
        return result(res);
      },
    });

    if (peerMidRunEnabled) {
      pi.registerTool({
        name: "wait_messages",
        label: "Wait Messages",
        description: "Wait for incoming peer messages (clamped by shared task deadline).",
        promptSnippet: "Wait for incoming peer messages",
        parameters: Type.Object({
          cursor: Type.Optional(Type.Number({ minimum: 0 })),
          timeoutMs: Type.Optional(Type.Number({ minimum: 0 })),
        }),
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
          const runtime = getRuntime(ctx);
          const sessionId = ctx.sessionManager.getSessionId();
          if (!runtime.peerMailbox) {
            throw new PermissionError("Peer mailbox is not enabled for this session");
          }
          const res = await runtime.peerMailbox.waitMessages(
            sessionId,
            "root",
            params.cursor ?? 0,
            params.timeoutMs ?? 15_000,
            ...(signal ? [{ signal }] : []),
          );
          const formatted = formatPeerMessagesForModel(res.messages);
          const payloadText = formatted
            ? `${JSON.stringify({ cursor: res.cursor, reason: res.reason, waitMs: res.waitMs, count: res.messages.length })}\n\n${formatted}`
            : JSON.stringify(res);
          return {
            content: [{ type: "text", text: payloadText }],
            details: res as unknown as Record<string, unknown>,
          };
        },
      });
    }
  }

  if (inferenceFrames && !fixedTeam) {
    registerInferenceFrameTool(pi, getRuntime, { compact, minimalDesc });
  }

  if (fixedTeam) return;
  pi.registerTool({
    name: "set_next_effort",
    label: "Set Next Effort",
    description: "Set reasoning effort for subsequent turns.",
    promptSnippet: "Adjust next-turn reasoning effort",
    parameters: Type.Object({
      effort: EffortSchema,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const sessionId = ctx.sessionManager.getSessionId();
      const resourceId = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const res = await runtime.setNextEffort(params.effort, {
        taskId: sessionId,
        sessionId,
        ...(resourceId === undefined ? {} : { resourceId }),
      });
      return result(res);
    },
  });

  registerHandoff(pi, getRuntime);
}

function registerHandoff(pi: ExtensionAPI, getRuntime: (ctx: ExtensionContext) => ComputeRuntime, upgrade?: StudyUpgrade): void {
  pi.registerTool({
    name: "handoff",
    label: "Handoff",
    description: upgrade
      ? `Transfer task control once to ${upgrade.target} (${upgrade.effort}, on_failure) with a checkpoint.`
      : "Transfer task control to targetResourceId with a checkpoint.",
    promptSnippet: "Transfer task control with checkpoint",
    parameters: Type.Object({
      targetResourceId: Type.String(),
      objective: Type.String({ minLength: 1 }),
      constraints: Type.Optional(Type.Array(Type.String())),
      completedActions: Type.Optional(Type.Array(Type.String())),
      verifiedFacts: Type.Optional(Type.Array(Type.String())),
      unresolvedIssues: Type.Optional(Type.Array(Type.String())),
      artifactRefs: Type.Optional(Type.Array(Type.String())),
      contextPackId: Type.Optional(Type.String()),
      returnPolicy: Type.Optional(ReturnPolicySchema),
      returnToResourceId: Type.Optional(Type.String()),
      targetEffort: Type.Optional(EffortSchema),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const taskId = ctx.sessionManager.getSessionId();
      const git = getGitRepoInfo(ctx.cwd);
      const currentControl = runtime.getControlState(taskId);
      let fromEffort: string | undefined = ctx.thinkingLevel;
      if (!fromEffort) {
        try {
          fromEffort = pi.getThinkingLevel();
        } catch {
          // Ignore when runner actions are unbound in isolated unit tests.
        }
      }
      const outcome = await runtime.handoff(
        {
          taskId,
          targetResourceId: params.targetResourceId,
          objective: params.objective,
          expectedControlVersion: currentControl.controlVersion,
          ...(fromEffort === undefined ? {} : { fromEffort }),
          ...(params.constraints === undefined ? {} : { constraints: params.constraints }),
          ...(git?.revision === undefined ? {} : { repositoryRevision: git.revision }),
          workspace: ctx.cwd,
          ...(params.completedActions === undefined ? {} : { completedActions: params.completedActions }),
          ...(params.verifiedFacts === undefined ? {} : { verifiedFacts: params.verifiedFacts }),
          ...(params.unresolvedIssues === undefined ? {} : { unresolvedIssues: params.unresolvedIssues }),
          ...(params.artifactRefs === undefined ? {} : { artifactRefs: params.artifactRefs }),
          ...(params.contextPackId === undefined ? {} : { contextPackId: params.contextPackId }),
          ...(upgrade ? { returnPolicy: "on_failure", targetEffort: upgrade.effort } as const : {}),
          ...(params.returnPolicy === undefined ? {} : { returnPolicy: params.returnPolicy }),
          ...(params.returnToResourceId === undefined ? {} : { returnToResourceId: params.returnToResourceId }),
          ...(params.targetEffort === undefined ? {} : { targetEffort: params.targetEffort }),
        },
        { sessionId: taskId },
      );
      return result({
        ...outcome,
        activeController: outcome.toResourceId,
        controlNote: `Session control has transferred directly to ${outcome.toResourceId}. Proceed immediately with the objective as the active controller; do not call wait_agents or inspect_agent on handoffId.`,
      });
    },
  });
}

export function registerInferenceFrameTool(
  pi: ExtensionAPI,
  getRuntime: (ctx: ExtensionContext) => ComputeRuntime,
  options: { compact?: boolean; minimalDesc?: boolean } = {},
): void {
  const compact = options.compact === true;
  const description = compact
    ? "Bounded read-only file-slice inference frame (<=4 concurrent)."
    : "Run one bounded read-only inference frame (or up to 4 concurrent frames[]) over explicit workspace file slices; returns TypeBox-validated ContextPack evidence.";
  pi.registerTool({
    name: "run_frame",
    label: "Run Bounded Inference Frame",
    description,
    promptSnippet: "Run bounded read-only local inference frame(s)",
    parameters: Type.Object({
      resourceId: Type.Optional(Type.String({ minLength: 1 })),
      effort: Type.Optional(EffortSchema),
      files: Type.Optional(Type.Array(FrameFileSchema, { minItems: 1, maxItems: MAX_FRAME_FILES })),
      objective: Type.Optional(Type.String({ minLength: 1 })),
      contract: Type.Optional(FrameContractSchema),
      customSchema: Type.Optional(Type.Any()),
      maxCalls: Type.Optional(Type.Integer({ minimum: 1 })),
      maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
      timeoutMs: Type.Optional(Type.Number({ minimum: 1, maximum: MAX_FRAME_TIMEOUT_MS })),
      frames: Type.Optional(Type.Array(FrameSpecSchema, { minItems: 1, maxItems: MAX_FRAME_CONCURRENCY })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const taskId = ctx.sessionManager.getSessionId();
      if (params.frames && params.frames.length > MAX_FRAME_CONCURRENCY) {
        throw new RuntimeError("invalid_argument", `frames supports at most ${MAX_FRAME_CONCURRENCY} concurrent frames`);
      }
      if (params.frames && params.frames.length === 0) {
        throw new RuntimeError("invalid_argument", "frames must contain at least one frame");
      }
      if (signal?.aborted) throw new CancelledError();
      const rawFrames: InferenceFrameRequest[] = params.frames
        ? params.frames.map((frame) => ({
            resourceId: frame.resourceId,
            ...(frame.effort === undefined ? {} : { effort: frame.effort }),
            files: frame.files,
            objective: frame.objective,
            contract: frame.contract,
            ...(frame.customSchema === undefined ? {} : { customSchema: frame.customSchema }),
            ...(frame.maxCalls === undefined ? {} : { maxCalls: frame.maxCalls }),
            maxTokens: frame.maxTokens ?? DEFAULT_FRAME_MAX_TOKENS,
            timeoutMs: frame.timeoutMs ?? DEFAULT_FRAME_TIMEOUT_MS,
            taskId,
            sessionId: taskId,
            ...(signal === undefined ? {} : { signal }),
          }))
        : [{
            resourceId: params.resourceId ?? "",
            ...(params.effort === undefined ? {} : { effort: params.effort }),
            files: params.files ?? [],
            objective: params.objective ?? "",
            contract: params.contract ?? "invariants",
            ...(params.customSchema === undefined ? {} : { customSchema: params.customSchema }),
            ...(params.maxCalls === undefined ? {} : { maxCalls: params.maxCalls }),
            maxTokens: params.maxTokens ?? DEFAULT_FRAME_MAX_TOKENS,
            timeoutMs: params.timeoutMs ?? DEFAULT_FRAME_TIMEOUT_MS,
            taskId,
            sessionId: taskId,
            ...(signal === undefined ? {} : { signal }),
          }];
      const runner = new InferenceFrameRunner({ cwd: ctx.cwd, runtime });
      const settled = await Promise.allSettled(
        rawFrames.map((frame) => runner.run(frame, { taskId, sessionId: taskId, ...(signal === undefined ? {} : { signal }) })),
      );
      if (signal?.aborted) throw new CancelledError();
      const frames = settled.map((entry, index) => {
        if (entry.status === "fulfilled") return entry.value;
        const error = entry.reason as { code?: string; message?: string } | undefined;
        return {
          status: "failed",
          resourceId: rawFrames[index]?.resourceId,
          error: error?.message ?? String(entry.reason),
          ...(error?.code === undefined ? {} : { code: error.code }),
        };
      });
      return result({ count: frames.length, ordered: true, frames });
    },
  });
}
