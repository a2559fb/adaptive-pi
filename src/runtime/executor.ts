import type { ComputeResource } from "../resources/registry.ts";
import type { UsageRecord } from "../telemetry/usage.ts";
import type { PeerMailboxCoordinator } from "./peer-mailbox.ts";

export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type WorkspaceMode = "readonly" | "isolated" | "shared";
export type MessageDeliveryMode = "steer" | "followUp";

export interface SpawnContextSpec {
  files?: string[];
  artifactRefs?: string[];
  memoryRefs?: string[];
  contextPackId?: string;
}

export interface AgentMessageChannel {
  send(message: string, mode?: MessageDeliveryMode): Promise<void> | void;
}

export interface ConsultInput {
  resource: ComputeResource;
  prompt: string;
  systemPrompt?: string;
  effort?: Effort;
  maxTokens?: number;
  signal: AbortSignal;
}

export interface ConsultOutput {
  summary: string;
  usage: UsageRecord;
}

export interface SpawnValidationInput {
  resource: ComputeResource;
  workspace: WorkspaceMode;
  tools?: string[];
  allowNetwork?: boolean;
  context?: SpawnContextSpec;
}

export interface SpawnPeerContext {
  taskId: string;
  peerId: string;
  controlVersion: number;
  mailbox: PeerMailboxCoordinator;
  disableSideChannels?: boolean;
}

export type TurnUsageSource = "message_end" | "terminal_receipt" | "unknown";

export interface SpawnInput {
  agentId: string;
  resource: ComputeResource;
  objective: string;
  workspace: WorkspaceMode;
  tools?: string[];
  allowNetwork?: boolean;
  effort?: Effort;
  context?: SpawnContextSpec;
  /** Pre-formatted context section resolved and authorized by the runtime. */
  resolvedContextText?: string;
  limits?: {
    maxRequests?: number;
    maxTokens?: number;
    timeoutMs?: number;
  };
  signal: AbortSignal;
  /** Optional early admission for ordinary tool loops. Unclaimed holds expire on exit. */
  reserveNextRequest?: () => void;
  /** Claims one provider request against runtime hard budget before dispatch. */
  claimRequest: () => void;
  onSession?: (sessionId: string) => void;
  /** Report once per serial claim, before claiming the next turn; never replay the final aggregate here. */
  onUsage?: (usage: UsageRecord, source?: TurnUsageSource) => void;
  /** Reports latest non-empty assistant text so partial findings survive timeout/budget aborts (Round 009 finding). */
  onPartialSummary?: (summary: string) => void;
  /** Reports partial artifacts/evidence (e.g. isolated worktree patch) captured before abort cleanup (Round 009b finding). */
  onPartialArtifacts?: (artifacts: string[], evidence: string[]) => void;
  /** Registers a live communication channel for `send_message` while the child session is running. */
  onMessageChannel?: (channel: AgentMessageChannel) => void;
  /** Optional v1.1 bounded peer mailbox context (only set when peer communication is enabled). */
  peerContext?: SpawnPeerContext;
}

export interface SpawnOutput {
  sessionId: string;
  summary: string;
  usage: UsageRecord;
  artifacts: string[];
  evidence: string[];
  unresolvedIssues: string[];
}

export interface ComputeExecutor {
  /** Optional synchronous pre-flight validation called BEFORE charging slots/agents. */
  validateSpawn?(input: SpawnValidationInput): void;
  consult(input: ConsultInput): Promise<ConsultOutput>;
  spawn(input: SpawnInput): Promise<SpawnOutput>;
}
