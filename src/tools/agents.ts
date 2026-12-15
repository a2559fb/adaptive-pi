import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ComputeRuntime } from "../runtime/agent-manager.ts";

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
      return result(resources.map((resource) => ({
        id: resource.id,
        provider: resource.provider,
        model: resource.model,
        capabilities: resource.capabilities,
      })));
    },
  });

  pi.registerTool({
    name: "get_resources",
    label: "Get Resources",
    description: "Read current availability and runtime budget information for authorized compute resources.",
    promptSnippet: "Inspect current resource availability and runtime budget state",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      return result({ resources: runtime.listResources(), budget: runtime.stats() });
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
      "Start an independent Pi session asynchronously on an explicit authorized resource. Use wait_agents for its result. Default: readonly (read, grep, find, ls). For edits use shared with explicit tools including edit or write. No bash, isolated workspace or allowNetwork:true.",
    promptSnippet: "Spawn an independent agent session on an explicit resource; returns immediately with an agentId",
    parameters: Type.Object({
      resourceId: Type.String({ description: "Authorized resource id from list_models" }),
      objective: Type.String({ minLength: 1, description: "Task objective and relevant context" }),
      workspace: Type.Optional(WorkspaceSchema),
      tools: Type.Optional(Type.Array(Type.String(), { description: "Explicit tool allowlist" })),
      allowNetwork: Type.Optional(Type.Boolean()),
      effort: Type.Optional(EffortSchema),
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
}
