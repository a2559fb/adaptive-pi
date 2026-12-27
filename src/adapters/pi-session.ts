import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { PeerSnapshot, peerPathAllowed } from "../runtime/peer-snapshot.ts";
import type { ArtifactStore } from "../context/context-pack.ts";
import {
  BudgetExceededError,
  CancelledError,
  PermissionError,
  ProviderError,
  UnknownResourceError,
} from "../errors.ts";
import { extractHttpStatus } from "../resources/provider-status.ts";
import { extractProviderPayloadEffort } from "../resources/effort.ts";
import { auditProviderPayload } from "../telemetry/provider-audit.ts";
import { filterResourcesByAllowlist, resourceId, type ComputeResource } from "../resources/registry.ts";
import type {
  ComputeExecutor,
  ConsultInput,
  ConsultOutput,
  MessageDeliveryMode,
  SpawnInput,
  SpawnOutput,
  SpawnValidationInput,
} from "../runtime/executor.ts";
import { formatPeerMessagesForModel, type PeerMailboxCoordinator } from "../runtime/peer-mailbox.ts";
import { createIsolatedWorktree, getGitRepoInfo, type IsolatedWorktree } from "../runtime/worktree.ts";
import { hasMeteredTokens, mergeUsage, nonCachedTokens, normalizeUsage, terminalCompletionsUsage, terminalResponsesUsage, type UsageRecord } from "../telemetry/usage.ts";

const READONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
const WRITABLE_TOOLS = ["read", "grep", "find", "ls", "bash", "edit", "write"] as const;
const CHILD_TOOL_CAPABILITIES = ["read", "grep", "find", "ls", "edit", "write"] as const;
const ALL_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function inferSupportedEfforts(model: Pick<Model<any>, "reasoning" | "thinkingLevelMap">): string[] {
  if (!model.reasoning) return ["off"];
  const map = model.thinkingLevelMap;
  if (!map) return [...ALL_EFFORTS];
  return ALL_EFFORTS.filter((level) => map[level] !== null);
}

export function modelsToResources(models: readonly Model<any>[]): ComputeResource[] {
  return models.map((model) => {
    const cost = model.cost;
    const hasPricing =
      cost !== undefined &&
      (cost.input > 0 || cost.output > 0 || cost.cacheRead > 0 || cost.cacheWrite > 0);
    return {
      id: resourceId(model.provider, model.id),
      provider: model.provider,
      model: model.id,
      supportedEfforts: inferSupportedEfforts(model),
      harness: "pi",
      capabilities: {
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxTokens,
        modalities: [...model.input],
        toolCalling: true,
      },
      toolCapabilities: [...CHILD_TOOL_CAPABILITIES],
      availability: { state: "available" },
      quota: { type: "subscription", status: "unknown", confidence: "unknown" },
      cost: hasPricing
        ? {
            basis: "usd_per_1m_tokens",
            estimated: false,
            inputPer1MUsd: cost.input,
            outputPer1MUsd: cost.output,
            cacheReadPer1MUsd: cost.cacheRead,
            cacheWritePer1MUsd: cost.cacheWrite,
          }
        : {
            basis: "unknown",
            estimated: true,
          },
    };
  });
}

export function registerPeerActivities(
  pi: ExtensionAPI, peerId: string,
  scope: (ctx: ExtensionContext) => { mailbox: PeerMailboxCoordinator; taskId: string },
): void {
  const tools = new Map<string, () => void>();
  let request: (() => void) | undefined;
  pi.on("before_provider_headers", (_, ctx) => {
    request?.();
    const { mailbox, taskId } = scope(ctx);
    request = mailbox.startActivity(taskId, peerId, "request");
  });
  pi.on("message_end", event => {
    if (event.message.role !== "assistant") return;
    request?.();
    request = undefined;
  });
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "wait_messages" || event.toolName === "wait_agents") return;
    const { mailbox, taskId } = scope(ctx);
    tools.set(event.toolCallId, mailbox.startActivity(taskId, peerId, "tool"));
  });
  pi.on("tool_result", event => {
    tools.get(event.toolCallId)?.();
    tools.delete(event.toolCallId);
  });
  pi.on("agent_settled", () => {
    request?.();
    request = undefined;
    tools.clear();
  });
}

export class PiExecutor implements ComputeExecutor {
  readonly #registry: ModelRegistry;
  readonly #models = new Map<string, Model<any>>();
  readonly #cwd: string;
  readonly #agentDir: string;
  readonly #artifacts?: ArtifactStore;
  readonly #modelRuntime?: unknown;
  readonly #peerSnapshot?: PeerSnapshot;
  readonly #worktreesBaseDir?: string;
  readonly #disableIsolated: boolean;

  constructor(options: {
    modelRegistry: ModelRegistry;
    models: readonly Model<any>[];
    cwd: string;
    agentDir?: string;
    artifacts?: ArtifactStore;
    modelRuntime?: unknown;
    peerSnapshot?: PeerSnapshot;
    worktreesBaseDir?: string;
    disableIsolated?: boolean;
  }) {
    this.#peerSnapshot = options.peerSnapshot;
    if (options.worktreesBaseDir) this.#worktreesBaseDir = options.worktreesBaseDir;
    this.#disableIsolated = options.disableIsolated === true;
    this.#registry = options.modelRegistry;
    this.#cwd = options.cwd;
    this.#agentDir = options.agentDir ?? getAgentDir();
    if (options.artifacts) this.#artifacts = options.artifacts;
    if (options.modelRuntime) this.#modelRuntime = options.modelRuntime;
    for (const model of options.models) this.#models.set(resourceId(model.provider, model.id), model);
  }

  getModel(id: string): Model<any> | undefined {
    return this.#models.get(id);
  }

  validateSpawn(input: SpawnValidationInput): void {
    if (!this.#models.has(input.resource.id)) {
      throw new UnknownResourceError(input.resource.id);
    }
    const allowedTools = input.workspace === "readonly" ? READONLY_TOOLS : WRITABLE_TOOLS;
    const allowed = new Set<string>(allowedTools);
    const requestedTools = input.tools ?? ["read", "grep", "find", "ls"];
    for (const tool of requestedTools) {
      if (!allowed.has(tool)) {
        throw new PermissionError(`Tool '${tool}' is not allowed in ${input.workspace} workspace`);
      }
    }
    if (input.allowNetwork === true) {
      throw new PermissionError("Network permission enforcement is not implemented yet");
    }
    // allowNetwork defaults to false and true was rejected above, so bash is never permitted yet.
    if (requestedTools.includes("bash")) {
      throw new PermissionError("bash cannot be used when allowNetwork is false because network isolation is unavailable");
    }
    if (input.workspace === "isolated" && this.#disableIsolated) {
      throw new PermissionError("isolated workspace unavailable: runtime data paths are not verified safe");
    }
    if (input.workspace === "isolated" && !getGitRepoInfo(this.#cwd)) {
      throw new PermissionError(
        "Workspace mode 'isolated' requires a Git repository with at least one commit",
      );
    }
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
      const msg = assistant.errorMessage ?? `Model request ended with ${assistant.stopReason}`;
      const statusCode = extractHttpStatus(msg);
      throw new ProviderError(msg, statusCode === undefined ? undefined : { statusCode });
    }
    const summary = assistant.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("");
    return { summary, usage: normalizeUsage(assistant.usage, assistant.durationMs) };
  }

  async spawn(input: SpawnInput): Promise<SpawnOutput> {
    this.validateSpawn(input);
    const model = this.#models.get(input.resource.id)!;
    const requestedTools = input.tools ?? ["read", "grep", "find", "ls"];
    const peerCtx = input.peerContext;
    const peerMode = peerCtx?.mailbox.communicationMode ?? "none";
    const enablePeerList = Boolean(peerCtx && peerMode !== "none");
    const enablePeerMessaging = Boolean(
      peerCtx && (peerMode === "bidirectional" || peerMode === "root_star" || peerMode === "all_directed"),
    );
    const peerToolNames: string[] = [];
    if (enablePeerList) peerToolNames.push("list_peers");
    if (enablePeerMessaging) peerToolNames.push("send_message", "wait_messages");

    let worktree: IsolatedWorktree | undefined;
    let effectiveCwd = this.#cwd;
    let snapshotDir: string | undefined;
    if (peerCtx?.disableSideChannels) {
      if (!this.#peerSnapshot || input.workspace !== "readonly" || input.resolvedContextText || input.context) {
        throw new PermissionError("Restricted peers require a frozen public snapshot and no additional context");
      }
      snapshotDir = this.#peerSnapshot.materialize();
      effectiveCwd = snapshotDir;
    }
    if (input.workspace === "isolated") {
      worktree = createIsolatedWorktree(this.#cwd, input.agentId, this.#worktreesBaseDir);
      effectiveCwd = worktree.worktreePath;
    }

    const maxRequests = input.limits?.maxRequests;
    const maxTokens = input.limits?.maxTokens;
    let requests = 0;
    let pendingReservations = 0;
    let usage: UsageRecord | undefined;
    const restricted = !!peerCtx?.disableSideChannels;
    let awaitingUsage = false;
    let unknownTokens = false;
    let receipt: UsageRecord | undefined;
    // A retry, cancellation and normal message_end all close the same dispatch, once.
    const finishDispatch = (turn?: UsageRecord) => {
      if (!awaitingUsage) return;
      const valid = turn && hasMeteredTokens(turn);
      const settled = valid ? turn : receipt;
      awaitingUsage = false;
      receipt = undefined;
      if (settled) usage = mergeUsage(usage, settled);
      else unknownTokens = true;
      input.onUsage?.(settled ?? {}, valid ? "message_end" : settled ? "terminal_receipt" : "unknown");
    };
    let budgetError: Error | undefined;
    let session: AgentSession | undefined;

    const failBudget = (error: Error): never => {
      budgetError = error;
      void session?.abort();
      throw error;
    };

    const settledAgentTokens = (): number | undefined => nonCachedTokens(usage);

    const reserveNext = () => {
      if (budgetError) throw budgetError;
      if (maxRequests !== undefined && requests >= maxRequests) {
        failBudget(
          new BudgetExceededError(
            `agent.maxRequests (requests=${requests} >= limit=${maxRequests}; raise or omit limits.maxRequests if more turns are needed)`,
          ),
        );
      }
      if (maxTokens !== undefined && (usage !== undefined || unknownTokens)) {
        // Child limits.maxTokens counts non-cached I+O tokens (input + output + cacheWrite,
        // excluding cacheRead) so repeated prefix cache hits do not prematurely kill multi-turn
        // exploration (Round 009b finding). Unknown input/output still blocks conservatively.
        const consumed = settledAgentTokens();
        if (unknownTokens || consumed === undefined || consumed >= maxTokens) {
          const detail = unknownTokens
            ? `agent.maxTokens (unknown token usage from a prior child request against limit=${maxTokens}${consumed !== undefined ? `, settled consumed=${consumed}` : ""}; omit limits.maxTokens or retry when inspecting files)`
            : consumed !== undefined
              ? `agent.maxTokens (consumed=${consumed} >= limit=${maxTokens}; limits.maxTokens caps cumulative non-cached input+output tokens across all child turns, not per-turn output—omit limits.maxTokens or raise it, e.g. >= 100000, when inspecting files)`
              : `agent.maxTokens (unknown token usage against limit=${maxTokens}; omit limits.maxTokens or raise it when inspecting files)`;
          failBudget(new BudgetExceededError(detail));
        }
      }
      try {
        if (!restricted) input.reserveNextRequest?.();
      } catch (error) {
        failBudget(error instanceof Error ? error : new BudgetExceededError("runtime"));
      }
      requests += 1;
      pendingReservations += 1;
    };

    const consumeReservation = () => {
      // Covers retries or unexpected extra dispatches not reserved at message_end.
      if (!pendingReservations) reserveNext();
      try {
        input.claimRequest();
      } catch (error) {
        failBudget(error instanceof Error ? error : new BudgetExceededError("runtime"));
      }
      pendingReservations -= 1;
      awaitingUsage = true;
    };

    try {
      const resourceLoader = new DefaultResourceLoader({
        cwd: effectiveCwd,
        agentDir: this.#agentDir,
        settingsManager: SettingsManager.inMemory(),
        noExtensions: true,
        noContextFiles: !!peerCtx?.disableSideChannels,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [
          (pi: ExtensionAPI) => {
            if (peerCtx?.disableSideChannels) {
              registerPeerActivities(pi, peerCtx.peerId, () => peerCtx);
              pi.on("before_provider_request", (event, ctx) => {
                const effort = extractProviderPayloadEffort(event.payload);
                const accepted = !input.signal.aborted && (input.effort === undefined || effort === input.effort) &&
                  ctx.model !== undefined && resourceId(ctx.model.provider, ctx.model.id) === input.resource.id;
                peerCtx.mailbox.recordPeerRequest(peerCtx.taskId, peerCtx.peerId, accepted, {
                  ...auditProviderPayload(event.payload).metadata,
                  requestedEffort: input.effort, providerPayloadEffort: effort ?? null,
                });
                if (!accepted) ctx.abort();
              });
              pi.on("tool_call", (event) => {
                if (input.signal.aborted || !peerPathAllowed("path" in event.input ? event.input.path : undefined)) {
                  return { block: true, reason: "Only relative paths inside the public snapshot are allowed" };
                }
              });
            }
            pi.on("provider_stream_event", event => {
              if (awaitingUsage && event.provider === input.resource.provider) {
                if (event.api === "openai-responses") receipt = terminalResponsesUsage(event.data) ?? receipt;
                else if (event.api === "openai-completions") receipt = terminalCompletionsUsage(event.data) ?? receipt;
              }
            });
            // This hook runs after request headers are assembled but before the provider call.
            // Tool-loop requests are pre-reserved at message_end; this also catches retries.
            pi.on("before_provider_headers", async (_, ctx) => {
              finishDispatch();
              if (input.signal.aborted) { ctx.abort(); return; }
              consumeReservation();
            });
            // Graceful wrap-up notice (Rounds 009/009b findings): when the child approaches
            // maxRequests (final turn) OR maxTokens (>=60% settled), instruct it to return a
            // concise summary instead of starting another tool cycle that aborts mid-flight.
            if ((maxRequests !== undefined && maxRequests >= 2) || maxTokens !== undefined) {
              pi.on("context", (event) => {
                // Restricted peers claim at dispatch rather than pre-charging a speculative turn.
                const nearReqLimit = maxRequests !== undefined && maxRequests >= 2 &&
                  (restricted ? requests >= maxRequests - 1 : requests >= maxRequests);
                const consumed = settledAgentTokens();
                const nearTokLimit =
                  maxTokens !== undefined &&
                  consumed !== undefined &&
                  consumed >= Math.floor(maxTokens * 0.6);
                if (!nearReqLimit && !nearTokLimit) return;
                const reason = nearReqLimit ? "maxRequests reached" : "approaching maxTokens limit";
                return {
                  messages: [
                    ...event.messages,
                    {
                      role: "user",
                      content:
                        `[Runtime budget notice] Budget warning (${reason}). Do NOT call any more tools; immediately return a concise summary of your verified findings, exact file/line references, modified files, and any unresolved issues.`,
                      timestamp: Date.now(),
                    },
                  ],
                };
              });
            }
            if (peerCtx && enablePeerList) {
              pi.registerTool({
                name: "list_peers",
                label: "List Peers",
                description: "List visible task-scoped peers and their allowed communication channels.",
                promptSnippet: "List visible peers in current task",
                parameters: Type.Object({}),
                async execute() {
                  const peers = peerCtx.mailbox.listPeers(peerCtx.taskId, peerCtx.peerId);
                  return {
                    content: [{ type: "text", text: JSON.stringify({ peers }) }],
                    details: { peers },
                  };
                },
              });
            }
            if (peerCtx && enablePeerMessaging) {
              pi.registerTool({
                name: "send_message",
                label: "Send Peer Message",
                description: "Send a bounded peer message to an authorized peer in the same task.",
                promptSnippet: "Send message to an authorized peer",
                parameters: Type.Object({
                  to: Type.String({ minLength: 1 }),
                  text: Type.String(),
                  refs: Type.Optional(Type.Array(Type.String())),
                  clientMessageId: Type.Optional(Type.String()),
                }),
                async execute(_toolCallId, params) {
                  const res = peerCtx.mailbox.sendMessage({
                    taskId: peerCtx.taskId,
                    fromPeerId: peerCtx.peerId,
                    toPeerId: params.to,
                    text: params.text,
                    controlVersion: peerCtx.controlVersion,
                    ...(params.refs === undefined ? {} : { refs: params.refs }),
                    ...(params.clientMessageId === undefined ? {} : { clientMessageId: params.clientMessageId }),
                  });
                  return {
                    content: [{ type: "text", text: JSON.stringify(res) }],
                    details: res as unknown as Record<string, unknown>,
                  };
                },
              });
              pi.registerTool({
                name: "wait_messages",
                label: "Wait Peer Messages",
                description: "Wait for incoming peer messages (clamped by shared task deadline).",
                promptSnippet: "Wait for incoming peer messages",
                parameters: Type.Object({
                  cursor: Type.Optional(Type.Number({ minimum: 0 })),
                  timeoutMs: Type.Optional(Type.Number({ minimum: 0 })),
                }),
                async execute(_toolCallId, params, signal) {
                  const res = await peerCtx.mailbox.waitMessages(
                    peerCtx.taskId,
                    peerCtx.peerId,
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
              // Auto-deliver unread peer messages at tool_result boundaries sharing the same cursor as wait_messages,
              // wrapped strictly as peer data (never impersonating a user message).
              pi.on("tool_result", (event) => {
                if (event.toolName === "wait_messages") return;
                const drained = peerCtx.mailbox.drainUnreadForModel(peerCtx.taskId, peerCtx.peerId);
                if (drained.messages.length === 0) return;
                const formatted = formatPeerMessagesForModel(drained.messages);
                return {
                  content: [...(event.content ?? []), { type: "text", text: `\n${formatted}` }],
                };
              });
            }
          },
        ],
      });
      await resourceLoader.reload();
      if (input.signal.aborted) throw new CancelledError();

      let childModelRuntime = this.#modelRuntime as ModelRuntime | undefined;
      if (!childModelRuntime) {
        const nativeProvider = this.#registry.getRegisteredNativeProvider?.(model.provider);
        const providerConfig = !nativeProvider
          ? this.#registry.getRegisteredProviderConfig?.(model.provider)
          : undefined;
        if (nativeProvider || providerConfig) {
          childModelRuntime = await ModelRuntime.create({
            authPath: join(this.#agentDir, "auth.json"),
            modelsPath: join(this.#agentDir, "models.json"),
            refreshOnCreate: false,
            allowModelNetwork: false,
          });
          if (nativeProvider) childModelRuntime.registerNativeProvider(nativeProvider);
          else if (providerConfig) childModelRuntime.registerProvider(model.provider, providerConfig);
        }
      }

      const created = await createAgentSession({
        cwd: effectiveCwd,
        agentDir: this.#agentDir,
        model,
        ...(input.effort === undefined ? {} : { thinkingLevel: input.effort }),
        tools: [...requestedTools, ...peerToolNames],
        resourceLoader,
        ...(childModelRuntime ? { modelRuntime: childModelRuntime as any } : {}),
        sessionManager: SessionManager.inMemory(),
        settingsManager: SettingsManager.inMemory(),
      });
      session = created.session;
      input.onSession?.(created.session.sessionManager.getSessionId());
      if (!peerCtx?.disableSideChannels) {
        input.onMessageChannel?.({
          send: async (message: string, mode: MessageDeliveryMode = "followUp") => {
            if (mode === "steer") await created.session.steer(message);
            else await created.session.followUp(message);
          },
        });
      }

      const unsubscribe = created.session.subscribe((event) => {
        if (event.type === "message_end" && event.message.role === "assistant") {
          const interrupted = event.message.stopReason === "aborted" || event.message.stopReason === "error";
          finishDispatch(interrupted ? undefined : normalizeUsage(event.message.usage, event.message.durationMs));
          const turnText = event.message.content
            .filter((block): block is { type: "text"; text: string } => block.type === "text")
            .map((block) => block.text)
            .join("")
            .trim();
          if (turnText.length > 0 && !peerCtx?.disableSideChannels) {
            input.onPartialSummary?.(turnText);
          }
          const requestsMore =
            event.message.stopReason === "toolUse" ||
            event.message.content.some((block) => block.type === "toolCall");
          if (!restricted && requestsMore && !budgetError) {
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

      const promptBody = input.resolvedContextText
        ? `${input.resolvedContextText}\n\n---\nObjective:\n${input.objective}`
        : input.objective;

      const captureWorktreeArtifacts = (): { artifacts: string[]; evidence: string[] } => {
        const artifacts: string[] = [];
        const evidence: string[] = [];
        if (!worktree) return { artifacts, evidence };
        const changes = worktree.captureChanges();
        if (!changes.hasChanges) return { artifacts, evidence };
        for (const file of [...changes.modifiedFiles, ...changes.untrackedFiles]) {
          artifacts.push(file);
        }
        if (this.#artifacts && changes.patch.length > 0) {
          const patchRef = this.#artifacts.writeTextArtifact({
            id: `patch:${input.agentId}`,
            kind: "patch",
            filename: `agent-${input.agentId}.patch`,
            content: changes.patch,
            revision: changes.baseRevision,
            metadata: {
              agentId: input.agentId,
              modifiedFiles: changes.modifiedFiles,
              untrackedFiles: changes.untrackedFiles,
            },
          });
          artifacts.push(patchRef.path);
          evidence.push(`artifact:${patchRef.id}`);
        } else {
          evidence.push(`git_revision:${changes.baseRevision}`);
        }
        return { artifacts, evidence };
      };

      try {
        // Restricted peers already hold their initial envelope slot. Charge only at dispatch,
        // not speculatively for the next turn while a tool is executing.
        if (!restricted) reserveNext();
        await created.session.prompt(promptBody);
        if (budgetError) throw budgetError;
        if (input.signal.aborted) throw new CancelledError();

        const { artifacts, evidence } = captureWorktreeArtifacts();
        const summary = created.session.getLastAssistantText() ?? "";
        return {
          sessionId: created.session.sessionManager.getSessionId(),
          summary,
          usage: usage ?? {},
          artifacts,
          evidence,
          unresolvedIssues: [],
        };
      } catch (error) {
        // Preserve any partial worktree edits as a patch artifact before finally cleans up the worktree (Round 009b finding).
        try {
          const partial = captureWorktreeArtifacts();
          if (partial.artifacts.length > 0 || partial.evidence.length > 0) {
            input.onPartialArtifacts?.(partial.artifacts, partial.evidence);
          }
        } catch {
          // Best-effort capture during error unwinding.
        }
        if (budgetError) throw budgetError;
        if (input.signal.aborted) throw new CancelledError();
        throw error;
      } finally {
        unsubscribe();
        finishDispatch();
        input.signal.removeEventListener("abort", onAbort);
        created.session.dispose();
      }
    } finally {
      worktree?.cleanup();
      if (snapshotDir) rmSync(snapshotDir, { recursive: true, force: true });
    }
  }
}

export function runtimeExecutorFromContext(
  ctx: ExtensionContext,
  options?: { allowedResources?: readonly string[]; artifacts?: ArtifactStore; peerSnapshot?: PeerSnapshot; worktreesBaseDir?: string; disableIsolated?: boolean },
): {
  executor: PiExecutor;
  models: Model<any>[];
  resources: ComputeResource[];
} {
  const available = ctx.modelRegistry.getAvailable();
  const scopedSet =
    ctx.scopedModels && ctx.scopedModels.length > 0
      ? new Set(ctx.scopedModels.map((entry) => resourceId(entry.model.provider, entry.model.id)))
      : undefined;
  const scopedModels = scopedSet
    ? available.filter((model) => scopedSet.has(resourceId(model.provider, model.id)))
    : available;
  const allResources = modelsToResources(scopedModels);
  const filteredResources = filterResourcesByAllowlist(allResources, options?.allowedResources);
  const allowedIds = new Set(filteredResources.map((r) => r.id));
  const filteredModels = scopedModels.filter((model) => allowedIds.has(resourceId(model.provider, model.id)));

  return {
    executor: new PiExecutor({
      modelRegistry: ctx.modelRegistry,
      models: filteredModels,
      cwd: ctx.cwd,
      peerSnapshot: options?.peerSnapshot,
      ...(options?.worktreesBaseDir === undefined ? {} : { worktreesBaseDir: options.worktreesBaseDir }),
      ...(options?.disableIsolated ? { disableIsolated: true } : {}),
      ...(options?.artifacts === undefined ? {} : { artifacts: options.artifacts }),
    }),
    models: filteredModels,
    resources: filteredResources,
  };
}
