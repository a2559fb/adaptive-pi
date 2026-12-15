import type { ComputeResource } from "../resources/registry.ts";
import type { UsageRecord } from "../telemetry/usage.ts";

export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type WorkspaceMode = "readonly" | "isolated" | "shared";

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

export interface SpawnInput {
  resource: ComputeResource;
  objective: string;
  workspace: WorkspaceMode;
  tools?: string[];
  allowNetwork?: boolean;
  effort?: Effort;
  limits?: {
    maxRequests?: number;
    maxTokens?: number;
    timeoutMs?: number;
  };
  signal: AbortSignal;
  /** Claims one provider request against runtime hard budget before dispatch. */
  claimRequest: () => void;
  onSession?: (sessionId: string) => void;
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
  consult(input: ConsultInput): Promise<ConsultOutput>;
  spawn(input: SpawnInput): Promise<SpawnOutput>;
}
