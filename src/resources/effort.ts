import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import type { Model } from "@earendil-works/pi-ai";

export interface EffortResolutionAudit {
  requestedEffort: string;
  piResolvedEffort: string;
  supportedEfforts: string[];
  effortClamped: boolean;
  providerPayloadEffort: string;
  providerObservedEffort: string;
}

/**
 * Resolves how Pi maps a requested effort/thinking level for a specific model,
 * explicitly detecting silent clamping (e.g., `medium -> high` on models whose
 * thinkingLevelMap omits `medium`, Round 020A / Round 024 §5).
 */
export function resolveEffortAudit(options: {
  model?: Pick<Model<any>, "reasoning" | "thinkingLevelMap">;
  requestedEffort?: string;
  piResolvedEffort?: string;
  providerPayloadEffort?: string;
  providerObservedEffort?: string;
}): EffortResolutionAudit {
  const supportedEfforts = options.model
    ? (getSupportedThinkingLevels(options.model as Model<any>) as string[])
    : [];
  const requested = options.requestedEffort ?? options.piResolvedEffort ?? "unknown";
  let resolved = options.piResolvedEffort;
  if (!resolved && options.model && options.requestedEffort) {
    resolved = clampThinkingLevel(options.model as Model<any>, options.requestedEffort as any);
  }
  const effectiveResolved = resolved ?? "unknown";
  const effortClamped =
    requested !== "unknown" && effectiveResolved !== "unknown" && requested !== effectiveResolved;

  return {
    requestedEffort: requested,
    piResolvedEffort: effectiveResolved,
    supportedEfforts,
    effortClamped,
    providerPayloadEffort: options.providerPayloadEffort ?? "unknown",
    // Only record a non-"unknown" observed effort if the provider explicitly attested it in a receipt.
    providerObservedEffort: options.providerObservedEffort ?? "unknown",
  };
}

/**
 * Inspects an outbound provider payload (read-only) to extract the exact reasoning/effort
 * setting sent over the wire, without assuming the provider executed it unless a receipt confirms it.
 */
export function extractProviderPayloadEffort(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const obj = payload as Record<string, unknown>;

  // OpenAI Responses API: { reasoning: { effort: "low" | "medium" | "high" } }
  if (obj.reasoning && typeof obj.reasoning === "object") {
    const effort = (obj.reasoning as Record<string, unknown>).effort;
    if (typeof effort === "string" && effort.trim().length > 0) return effort.trim();
  }
  // OpenAI Completions / compatible: { reasoning_effort: "low" | ... }
  if (typeof obj.reasoning_effort === "string" && obj.reasoning_effort.trim().length > 0) {
    return obj.reasoning_effort.trim();
  }
  // Anthropic output_config.effort or thinking.budget_tokens
  if (obj.output_config && typeof obj.output_config === "object") {
    const effort = (obj.output_config as Record<string, unknown>).effort;
    if (typeof effort === "string" && effort.trim().length > 0) return effort.trim();
  }
  if (obj.thinking && typeof obj.thinking === "object") {
    const t = obj.thinking as Record<string, unknown>;
    if (typeof t.type === "string" && t.type === "disabled") return "off";
    if (typeof t.budget_tokens === "number") return `budget:${t.budget_tokens}`;
  }
  // Google Gemini generationConfig.thinkingConfig
  const genCfg = obj.generationConfig as Record<string, unknown> | undefined;
  const thinkingCfg =
    (genCfg?.thinkingConfig as Record<string, unknown> | undefined) ??
    (obj.thinkingConfig as Record<string, unknown> | undefined);
  if (thinkingCfg && typeof thinkingCfg === "object") {
    if (typeof thinkingCfg.thinkingLevel === "string" && thinkingCfg.thinkingLevel.trim().length > 0) {
      return thinkingCfg.thinkingLevel.trim().toLowerCase();
    }
    if (typeof thinkingCfg.thinkingBudget === "number") {
      return thinkingCfg.thinkingBudget === 0 ? "off" : `budget:${thinkingCfg.thinkingBudget}`;
    }
  }
  return undefined;
}

/**
 * Extracts a provider-attested observed effort receipt if present; otherwise returns "unknown".
 */
export function extractProviderReceiptEffort(message: unknown): string {
  if (!message || typeof message !== "object") return "unknown";
  const m = message as Record<string, unknown>;
  const receipt = m.providerObservedEffort ?? m.observedEffort;
  if (typeof receipt === "string" && receipt.trim().length > 0) {
    return receipt.trim();
  }
  return "unknown";
}
