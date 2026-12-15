import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import {
  BudgetExceededError,
  CancelledError,
  PermissionError,
  ProviderError,
  UnknownResourceError,
} from "../errors.ts";
import { resourceId, type ComputeResource } from "../resources/registry.ts";
import type { ComputeExecutor, ConsultInput, ConsultOutput, SpawnInput, SpawnOutput } from "../runtime/executor.ts";
import { mergeUsage, normalizeUsage, type UsageRecord } from "../telemetry/usage.ts";

const READONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
const SHARED_TOOLS = ["read", "grep", "find", "ls", "bash", "edit", "write"] as const;

export function modelsToResources(models: readonly Model<any>[]): ComputeResource[] {
  return models.map((model) => ({
    id: resourceId(model.provider, model.id),
    provider: model.provider,
    model: model.id,
    harness: "pi",
    capabilities: {
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxTokens,
      modalities: [...model.input],
      toolCalling: true,
    },
    availability: { state: "available" },
    quota: { type: "subscription", confidence: "unknown" },
  }));
}

export class PiExecutor implements ComputeExecutor {
  readonly #registry: ModelRegistry;
  readonly #models = new Map<string, Model<any>>();
  readonly #cwd: string;
  readonly #agentDir: string;

  constructor(options: { modelRegistry: ModelRegistry; models: readonly Model<any>[]; cwd: string; agentDir?: string }) {
    this.#registry = options.modelRegistry;
    this.#cwd = options.cwd;
    this.#agentDir = options.agentDir ?? getAgentDir();
    for (const model of options.models) this.#models.set(resourceId(model.provider, model.id), model);
  }

  async consult(input: ConsultInput): Promise<ConsultOutput> {
    const model = this.#models.get(input.resource.id);
    if (!model) throw new UnknownResourceError(input.resource.id);
    const stream = this.#registry.streamSimple(
      model,
      {
        systemPrompt:
          input.systemPrompt ??
          "You are an independent model consulted for one bounded reasoning task. No tools are available. Return only the requested answer.",
        messages: [{ role: "user", content: input.prompt, timestamp: Date.now() }],
      },
      {
        signal: input.signal,
        ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
        ...(input.effort === undefined || input.effort === "off" ? {} : { reasoning: input.effort }),
      },
    );
    const assistant = await stream.result();
    if (input.signal.aborted) throw new CancelledError();
    if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
      throw new ProviderError(assistant.errorMessage ?? `Model request ended with ${assistant.stopReason}`);
    }
    const summary = assistant.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("");
    return { summary, usage: normalizeUsage(assistant.usage, assistant.durationMs) };
  }

  async spawn(input: SpawnInput): Promise<SpawnOutput> {
    const model = this.#models.get(input.resource.id);
    if (!model) throw new UnknownResourceError(input.resource.id);
    if (input.workspace === "isolated") {
      throw new PermissionError("Workspace mode 'isolated' requires Git worktree isolation, which is not implemented yet");
    }
    if (input.tools !== undefined && input.workspace === "readonly") {
      const allowed = new Set<string>(READONLY_TOOLS);
      for (const tool of input.tools) {
        if (!allowed.has(tool)) throw new PermissionError(`Tool '${tool}' is not allowed in readonly workspace`);
      }
    }
    const allowedTools = input.workspace === "readonly" ? READONLY_TOOLS : SHARED_TOOLS;
    const allowed = new Set<string>(allowedTools);
    const requestedTools = input.tools ?? ["read", "grep", "find", "ls"];
    for (const tool of requestedTools) {
      if (!allowed.has(tool)) throw new PermissionError(`Tool '${tool}' is not allowed in ${input.workspace} workspace`);
    }
    if (input.allowNetwork === true) {
      throw new PermissionError("Network permission enforcement is not implemented yet");
    }
    // allowNetwork defaults to false and true was rejected above, so bash is never permitted yet.
    if (requestedTools.includes("bash")) {
      throw new PermissionError("bash cannot be used when allowNetwork is false because network isolation is unavailable");
    }

    const maxRequests = input.limits?.maxRequests;
    const maxTokens = input.limits?.maxTokens;
    let requests = 0;
    let pendingReservations = 0;
    let usage: UsageRecord | undefined;
    let budgetError: Error | undefined;
    let session: AgentSession | undefined;

    const failBudget = (error: Error): never => {
      budgetError = error;
      void session?.abort();
      throw error;
    };

    const reserveNext = () => {
      if (budgetError) throw budgetError;
      if (maxRequests !== undefined && requests >= maxRequests) {
        failBudget(new BudgetExceededError("agent.maxRequests"));
      }
      if (
        maxTokens !== undefined &&
        usage !== undefined &&
        (usage.totalTokens === undefined || usage.totalTokens >= maxTokens)
      ) {
        failBudget(new BudgetExceededError("agent.maxTokens"));
      }
      try {
        input.claimRequest();
      } catch (error) {
        failBudget(error instanceof Error ? error : new BudgetExceededError("runtime"));
      }
      requests += 1;
      pendingReservations += 1;
    };

    const consumeReservation = () => {
      if (pendingReservations > 0) {
        pendingReservations -= 1;
        return;
      }
      // Covers retries or unexpected extra dispatches not reserved at message_end.
      reserveNext();
      pendingReservations -= 1;
    };

    const resourceLoader = new DefaultResourceLoader({
      cwd: this.#cwd,
      agentDir: this.#agentDir,
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        (pi: ExtensionAPI) => {
          // This hook runs after request headers are assembled but before the provider call.
          // Tool-loop requests are pre-reserved at message_end; this also catches retries.
          pi.on("before_provider_headers", async () => {
            consumeReservation();
          });
        },
      ],
    });
    await resourceLoader.reload();
    if (input.signal.aborted) throw new CancelledError();

    const created = await createAgentSession({
      cwd: this.#cwd,
      agentDir: this.#agentDir,
      model,
      ...(input.effort === undefined ? {} : { thinkingLevel: input.effort }),
      tools: [...requestedTools],
      resourceLoader,
      sessionManager: SessionManager.inMemory(),
      settingsManager: SettingsManager.inMemory(),
    });
    session = created.session;
    input.onSession?.(created.session.sessionManager.getSessionId());

    const unsubscribe = created.session.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") {
        const raw = event.message.usage;
        usage = mergeUsage(usage, normalizeUsage(raw, event.message.durationMs));
        const requestsMore =
          event.message.stopReason === "toolUse" ||
          event.message.content.some((block) => block.type === "toolCall");
        if (requestsMore && !budgetError) {
          try {
            reserveNext();
          } catch {
            // budgetError and session abort are already recorded by reserveNext/failBudget.
          }
        }
      }
    });
    const onAbort = () => void created.session.abort();
    input.signal.addEventListener("abort", onAbort, { once: true });

    try {
      reserveNext();
      await created.session.prompt(input.objective);
      if (budgetError) throw budgetError;
      if (input.signal.aborted) throw new CancelledError();
      const summary = created.session.getLastAssistantText() ?? "";
      return {
        sessionId: created.session.sessionManager.getSessionId(),
        summary,
        usage: usage ?? {},
        artifacts: [],
        evidence: [],
        unresolvedIssues: [],
      };
    } catch (error) {
      if (budgetError) throw budgetError;
      if (input.signal.aborted) throw new CancelledError();
      throw error;
    } finally {
      unsubscribe();
      input.signal.removeEventListener("abort", onAbort);
      created.session.dispose();
    }
  }
}

export function runtimeExecutorFromContext(ctx: ExtensionContext): {
  executor: PiExecutor;
  models: Model<any>[];
  resources: ComputeResource[];
} {
  const models = ctx.modelRegistry.getAvailable();
  return {
    executor: new PiExecutor({ modelRegistry: ctx.modelRegistry, models, cwd: ctx.cwd }),
    models,
    resources: modelsToResources(models),
  };
}
