import { RuntimeError } from "./errors.ts";
import type { MemoryMode } from "./tools/memory.ts";
import type { PreDeliveryReviewMode } from "./runtime/review-gate.ts";

export type ComputeExposure = "full" | "compact";
export type ResourceDescriptionMode = "minimal" | "full";
export type JournalMode = "off" | "refs" | "indexed";
export type RecallDelivery = "system" | "message";
export type DisclosureMode = "off" | "counts" | "directory" | "recall" | "entity_counts";
export type VerificationEvidenceMode = "off" | "summary";
export type PeerCommunicationConfigMode =
  | "off"
  | "terminal_only"
  | "bidirectional"
  | "root_star"
  | "all_directed";

/**
 * Decoupled internal feature configuration (v0.5.x–v1.0).
 * Preserves full backward compatibility with all existing ADAPTIVE_PI_* env vars while
 * allowing telemetry, compute exposure, resource descriptions, memory modes, recall,
 * journal, verification evidence, and prompts to be toggled independently for clean ablations.
 */
export interface FeatureConfiguration {
  telemetry: {
    enabled: boolean;
    indexObservations: boolean;
    verificationEvidence: VerificationEvidenceMode;
  };
  compute: {
    enabled: boolean;
    exposure: ComputeExposure;
    resourceDescriptions: ResourceDescriptionMode;
    peerCommunication: PeerCommunicationConfigMode;
    handoffSealChildren: boolean;
    disableSideChannels: boolean;
    postUpgradeLock: boolean;
    inferenceFrames: boolean;
  };
  memory: {
    enabled: boolean;
    mode: MemoryMode;
    recall: boolean;
    recallDelivery: RecallDelivery;
    disclosure: DisclosureMode;
    disclosureMaxChars: number;
    snippetMaxChars: number;
    journal: JournalMode;
    /** v1.2 direction A: rewrite stale memory_read outputs in the outbound projection only (default off). */
    inplaceSupersession: boolean;
    /** IS0 vs IS1 arm for the same mechanism (default replace_value). */
    inplaceSupersessionMode: "mark_only" | "replace_value";
  };
  prompt: {
    capabilityDescription: boolean;
    archivalHint: boolean;
  };
  review: {
    preDelivery: PreDeliveryReviewMode;
  };
}

const VALID_MEMORY_MODES = new Set<MemoryMode>(["off", "knowledge", "observations", "full", "auto_recall"]);
const VALID_COMPUTE_MODES = new Set(["off", "full", "compact"]);
const VALID_JOURNAL_MODES = new Set<JournalMode>(["off", "refs", "indexed"]);
const VALID_DISCLOSURE_MODES = new Set<DisclosureMode>(["off", "counts", "directory", "recall", "entity_counts"]);
const VALID_PEER_COMM_MODES = new Set<PeerCommunicationConfigMode>([
  "off",
  "terminal_only",
  "bidirectional",
  "root_star",
  "all_directed",
]);

export function loadFeatureConfiguration(env: Record<string, string | undefined> = process.env): FeatureConfiguration {
  const telemetryRaw = (env.ADAPTIVE_PI_TELEMETRY_MODE ?? "on").trim();
  if (telemetryRaw !== "on" && telemetryRaw !== "off") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_TELEMETRY_MODE must be 'on' or 'off'");
  }
  const indexRaw = (env.ADAPTIVE_PI_TELEMETRY_INDEX ?? "1").trim();
  if (indexRaw !== "1" && indexRaw !== "0") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_TELEMETRY_INDEX must be '1' or '0'");
  }
  const verificationRaw = (env.ADAPTIVE_PI_VERIFICATION_EVIDENCE ?? "off").trim() as VerificationEvidenceMode;
  if (verificationRaw !== "off" && verificationRaw !== "summary") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_VERIFICATION_EVIDENCE must be 'off' or 'summary'");
  }

  const computeRaw = (env.ADAPTIVE_PI_COMPUTE_MODE ?? "full").trim();
  if (!VALID_COMPUTE_MODES.has(computeRaw)) {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_COMPUTE_MODE must be 'off', 'full', or 'compact'");
  }

  const memoryRaw = (env.ADAPTIVE_PI_MEMORY_MODE ?? "full").trim() as MemoryMode;
  if (!VALID_MEMORY_MODES.has(memoryRaw)) {
    throw new RuntimeError(
      "invalid_config",
      `ADAPTIVE_PI_MEMORY_MODE must be one of: ${[...VALID_MEMORY_MODES].join(", ")}`,
    );
  }

  const journalRaw = (env.ADAPTIVE_PI_JOURNAL_MODE ?? "off").trim() as JournalMode;
  if (!VALID_JOURNAL_MODES.has(journalRaw)) {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_JOURNAL_MODE must be 'off', 'refs', or 'indexed'");
  }

  const promptRaw = (env.ADAPTIVE_PI_PROMPT_MODE ?? "default").trim();
  if (promptRaw !== "default" && promptRaw !== "off") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_PROMPT_MODE must be 'default' or 'off'");
  }

  const archivalRaw = (env.ADAPTIVE_PI_MEMORY_ARCHIVAL ?? "off").trim();
  if (archivalRaw !== "off" && archivalRaw !== "hint") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_MEMORY_ARCHIVAL must be 'off' or 'hint'");
  }

  const recallDeliveryRaw = (env.ADAPTIVE_PI_RECALL_DELIVERY ?? "system").trim() as RecallDelivery;
  if (recallDeliveryRaw !== "system" && recallDeliveryRaw !== "message") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_RECALL_DELIVERY must be 'system' or 'message'");
  }

  const resDescRaw = (env.ADAPTIVE_PI_RESOURCE_DESCRIPTIONS ?? "full").trim() as ResourceDescriptionMode;
  if (resDescRaw !== "minimal" && resDescRaw !== "full") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_RESOURCE_DESCRIPTIONS must be 'minimal' or 'full'");
  }

  const disclosureRaw = (env.ADAPTIVE_PI_MEMORY_DISCLOSURE ?? "off").trim() as DisclosureMode;
  if (!VALID_DISCLOSURE_MODES.has(disclosureRaw)) {
    throw new RuntimeError(
      "invalid_config",
      "ADAPTIVE_PI_MEMORY_DISCLOSURE must be 'off', 'counts', 'directory', 'recall', or 'entity_counts'",
    );
  }
  const disclosureMaxRaw = (env.ADAPTIVE_PI_DISCLOSURE_MAX_CHARS ?? "480").trim();
  if (!/^\d+$/.test(disclosureMaxRaw)) {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_DISCLOSURE_MAX_CHARS must be an integer");
  }
  const disclosureMaxChars = Math.max(128, Math.min(Number(disclosureMaxRaw), 4000));
  const snippetMaxRaw = (env.ADAPTIVE_PI_SNIPPET_MAX_CHARS ?? "520").trim();
  if (!/^\d+$/.test(snippetMaxRaw)) {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_SNIPPET_MAX_CHARS must be an integer");
  }
  const snippetMaxChars = Math.max(64, Math.min(Number(snippetMaxRaw), 4000));

  const peerCommRaw = (env.ADAPTIVE_PI_PEER_COMMUNICATION ?? "off").trim() as PeerCommunicationConfigMode;
  if (!VALID_PEER_COMM_MODES.has(peerCommRaw)) {
    throw new RuntimeError(
      "invalid_config",
      "ADAPTIVE_PI_PEER_COMMUNICATION must be 'off', 'terminal_only', 'bidirectional', 'root_star', or 'all_directed'",
    );
  }
  const sealChildrenRaw = (env.ADAPTIVE_PI_HANDOFF_SEAL_CHILDREN ?? "0").trim();
  if (sealChildrenRaw !== "0" && sealChildrenRaw !== "1") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_HANDOFF_SEAL_CHILDREN must be '0' or '1'");
  }
  const disableSideChannelsRaw = (env.ADAPTIVE_PI_DISABLE_SIDE_CHANNELS ?? "0").trim();
  if (disableSideChannelsRaw !== "0" && disableSideChannelsRaw !== "1") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_DISABLE_SIDE_CHANNELS must be '0' or '1'");
  }
  const postUpgradeLockRaw = (env.ADAPTIVE_PI_POST_UPGRADE_LOCK ?? "0").trim();
  if (postUpgradeLockRaw !== "0" && postUpgradeLockRaw !== "1") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_POST_UPGRADE_LOCK must be '0' or '1'");
  }

  const reviewRaw = (env.ADAPTIVE_PI_PREDELIVERY_REVIEW ?? "off").trim() as PreDeliveryReviewMode;
  if (reviewRaw !== "off" && reviewRaw !== "tool_only" && reviewRaw !== "gate") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_PREDELIVERY_REVIEW must be 'off', 'tool_only', or 'gate'");
  }
  const inplaceRaw = (env.ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION ?? "0").trim();
  if (inplaceRaw !== "0" && inplaceRaw !== "1") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION must be '0' or '1'");
  }
  const inplaceModeRaw = (env.ADAPTIVE_PI_MEMORY_INPLACE_MODE ?? "replace_value").trim();
  if (inplaceModeRaw !== "mark_only" && inplaceModeRaw !== "replace_value") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_MEMORY_INPLACE_MODE must be 'mark_only' or 'replace_value'");
  }

  const framesRaw = (env.ADAPTIVE_PI_INFERENCE_FRAMES ?? "0").trim();
  if (framesRaw !== "0" && framesRaw !== "1") {
    throw new RuntimeError("invalid_config", "ADAPTIVE_PI_INFERENCE_FRAMES must be '0' or '1'");
  }
  const memoryEnabled = memoryRaw !== "off";
  return {
    telemetry: {
      enabled: telemetryRaw === "on",
      indexObservations: telemetryRaw === "on" && indexRaw === "1",
      verificationEvidence: verificationRaw,
    },
    compute: {
      enabled: computeRaw !== "off",
      exposure: computeRaw === "compact" ? "compact" : "full",
      resourceDescriptions: resDescRaw,
      peerCommunication: computeRaw !== "off" ? peerCommRaw : "off",
      handoffSealChildren: sealChildrenRaw === "1",
      disableSideChannels: disableSideChannelsRaw === "1",
      postUpgradeLock: postUpgradeLockRaw === "1",
      inferenceFrames: framesRaw === "1",
    },
    memory: {
      enabled: memoryEnabled,
      mode: memoryRaw,
      recall: memoryRaw === "auto_recall",
      recallDelivery: recallDeliveryRaw,
      disclosure: memoryEnabled ? disclosureRaw : "off",
      disclosureMaxChars,
      snippetMaxChars,
      journal: journalRaw,
      inplaceSupersession: inplaceRaw === "1",
      inplaceSupersessionMode: inplaceModeRaw,
    },
    prompt: {
      capabilityDescription: promptRaw === "default",
      archivalHint: promptRaw === "default" && memoryEnabled && archivalRaw === "hint",
    },
    review: {
      preDelivery: reviewRaw,
    },
  };
}
