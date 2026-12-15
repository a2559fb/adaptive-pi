import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ComputeRuntime } from "../runtime/agent-manager.ts";
import { getGitRepoInfo } from "../runtime/worktree.ts";

const EffortSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);
const WorkspaceSchema = Type.Union([
  Type.Literal("readonly"),
  Type.Literal("isolated"),
  Type.Literal("shared"),
]);
const DeliveryModeSchema = Type.Union([
  Type.Literal("steer"),
  Type.Literal("followUp"),
]);
const ReturnPolicySchema = Type.Union([
  Type.Literal("on_completion"),
  Type.Literal("on_failure"),
  Type.Literal("explicit"),
]);

function result(value: unknown): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
  const details = value as Record<string, unknown>;
  return { content: [{ type: "text", text: JSON.stringify(value) }], details };
}

export function registerAgentTools(pi: ExtensionAPI, getRuntime: (ctx: ExtensionContext) => ComputeRuntime): void {
  pi.registerTool({
    name: "list_models",
    label: "List Models",
    description: "List authorized resource IDs. Set verbose for provider, model and capabilities.",
    promptSnippet: "List authorized model IDs and optional capabilities",
    parameters: Type.Object({ verbose: Type.Optional(Type.Boolean()) }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const resources = getRuntime(ctx).listResources();
      if (!params.verbose) return result(resources.map(({ id }) => ({ id })));
      return result(
        resources.map((resource) => ({
          id: resource.id,
          provider: resource.provider,
          model: resource.model,
          capabilities: resource.capabilities,
        })),
      );
    },
  });

  pi.registerTool({
    name: "get_resources",
    label: "Get Resources",
    description: "Read current resource availability, provider health, runtime budget, and task control state.",
    promptSnippet: "Inspect current resource availability, health, budget, and control state",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const taskId = ctx.sessionManager.getSessionId();
      return result({
        resources: runtime.listResources(),
        budget: runtime.stats(),
        control: runtime.getControlState(taskId),
      });
    },
  });

  pi.registerTool({
    name: "consult_model",
    label: "Consult Model",
    description:
      "Perform a single independent model inference with no tools or workspace access. Returns only the answer and normalized usage.",
    promptSnippet: "Ask one explicit authorized model a bounded reasoning question without workspace access",
    parameters: Type.Object({
      resourceId: Type.String({ description: "Authorized resource id from list_models" }),
      prompt: Type.String({ minLength: 1, description: "Bounded question or task; include necessary context" }),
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

  pi.registerTool({
    name: "spawn_agent",
    label: "Spawn Agent",
    description:
      "Start an independent Pi session asynchronously on an explicit authorized resource. Use wait_agents for its result. Default: readonly (read, grep, find, ls). For edits use isolated (Git worktree) or shared with explicit tools including edit or write. No bash or allowNetwork:true.",
    promptSnippet: "Spawn an independent agent session on an explicit resource; returns immediately with an agentId",
    parameters: Type.Object({
      resourceId: Type.String({ description: "Authorized resource id from list_models" }),
      objective: Type.String({ minLength: 1, description: "Task objective and relevant context" }),
      workspace: Type.Optional(WorkspaceSchema),
      tools: Type.Optional(Type.Array(Type.String(), { description: "Explicit tool allowlist" })),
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
          maxTokens: Type.Optional(Type.Number({ minimum: 1 })),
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
    description: "Wait for one or more spawned agents to settle, optionally bounded by timeoutMs. Does not cancel on timeout.",
    promptSnippet: "Wait for spawned agent results by agentId",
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
      return result(agents);
    },
  });

  pi.registerTool({
    name: "inspect_agent",
    label: "Inspect Agent",
    description: "Inspect an agent's current status, trace identifiers, usage, artifacts and unresolved issues.",
    promptSnippet: "Inspect a spawned agent's state and usage",
    parameters: Type.Object({ agentId: Type.String() }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return result(getRuntime(ctx).inspect(params.agentId));
    },
  });

  pi.registerTool({
    name: "cancel_agent",
    label: "Cancel Agent",
    description: "Cancel a running agent and wait for its session to settle. Already-finished agents are returned unchanged.",
    promptSnippet: "Cancel a running agent by agentId",
    parameters: Type.Object({ agentId: Type.String() }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return result(await getRuntime(ctx).cancel(params.agentId));
    },
  });

  pi.registerTool({
    name: "send_message",
    label: "Send Message",
    description: "Send a followUp or steer message to a currently running spawned agent.",
    promptSnippet: "Message a running spawned agent",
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

  pi.registerTool({
    name: "set_next_effort",
    label: "Set Next Effort",
    description: "Adjust reasoning/thinking effort for subsequent turns in this session.",
    promptSnippet: "Adjust reasoning effort for subsequent requests",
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

  pi.registerTool({
    name: "handoff",
    label: "Handoff",
    description:
      "Transfer main task control transactionally to another authorized resource with a checkpoint of objective, verified facts, and unresolved issues.",
    promptSnippet: "Transfer main task control to another model with a structured checkpoint",
    parameters: Type.Object({
      targetResourceId: Type.String({ description: "Authorized resource id from list_models" }),
      objective: Type.String({ minLength: 1, description: "Remaining objective and acceptance constraints" }),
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
      const outcome = await runtime.handoff(
        {
          taskId,
          targetResourceId: params.targetResourceId,
          objective: params.objective,
          ...(params.constraints === undefined ? {} : { constraints: params.constraints }),
          ...(git?.revision === undefined ? {} : { repositoryRevision: git.revision }),
          workspace: ctx.cwd,
          ...(params.completedActions === undefined ? {} : { completedActions: params.completedActions }),
          ...(params.verifiedFacts === undefined ? {} : { verifiedFacts: params.verifiedFacts }),
          ...(params.unresolvedIssues === undefined ? {} : { unresolvedIssues: params.unresolvedIssues }),
          ...(params.artifactRefs === undefined ? {} : { artifactRefs: params.artifactRefs }),
          ...(params.contextPackId === undefined ? {} : { contextPackId: params.contextPackId }),
          ...(params.returnPolicy === undefined ? {} : { returnPolicy: params.returnPolicy }),
          ...(params.returnToResourceId === undefined ? {} : { returnToResourceId: params.returnToResourceId }),
          ...(params.targetEffort === undefined ? {} : { targetEffort: params.targetEffort }),
        },
        { sessionId: taskId },
      );
      return result(outcome);
    },
  });
}
