import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FeatureConfiguration } from "../config.ts";
import { envAllowedResources, envInteger, envPositiveNumber, parseJsonObjectEnv, type Environment } from "../config-env.ts";
import { RuntimeError } from "../errors.ts";
import { extractProviderPayloadEffort } from "../resources/effort.ts";
import { resourceId, type ComputeResource } from "../resources/registry.ts";
import type { ComputeRuntime } from "../runtime/agent-manager.ts";
import type { HandoffRequest, HandoffReturnPolicy } from "../runtime/handoff.ts";
import type { RootMeter } from "../runtime/root-meter.ts";
import { auditProviderPayload } from "../telemetry/provider-audit.ts";
import { registerPeerActivities } from "./pi-session.ts";

interface StudyUpgrade { target: string; effort: "low" }

/** Legacy 032 runner switches, not general-purpose routing defaults. */
export interface StudyProfile {
  auditRequests: boolean;
  clockEnabled: boolean;
  upgrade?: StudyUpgrade;
  fixedSize: number;
  peerFiles?: Record<string, string>;
}

export function loadStudyProfile(features: FeatureConfiguration, env: Environment = process.env): StudyProfile {
  const clockEnabled = env.ADAPTIVE_PI_REQUEST_CLOCK === "1";
  const target = env.ADAPTIVE_PI_UPGRADE_TARGET?.trim();
  if (target && (env.ADAPTIVE_PI_UPGRADE_EFFORT?.trim() ?? "low") !== "low") {
    throw new RuntimeError("invalid_config", "The v1.1 study requires a low-effort upgrade");
  }
  if ((clockEnabled || target) && !envPositiveNumber("ADAPTIVE_PI_DEADLINE_MS", env)) {
    throw new RuntimeError("invalid_config", "Study clock/upgrade requires a task deadline");
  }
  const peers = features.compute.peerCommunication;
  if (target && (!envAllowedResources(env)?.includes(target) || peers !== "off")) {
    throw new RuntimeError("invalid_config", "Solo upgrade requires an explicitly authorized target and no peers");
  }
  const fixedSize = envInteger("ADAPTIVE_PI_FIXED_TEAM_SIZE", 1, 1, env);
  const peerFiles = features.compute.disableSideChannels && peers !== "off"
    ? parseJsonObjectEnv<string>("ADAPTIVE_PI_PEER_FILES", env) : undefined;
  const matchingTopology = (fixedSize === 2 && ["terminal_only", "bidirectional"].includes(peers)) ||
    (fixedSize === 4 && ["root_star", "all_directed"].includes(peers));
  if (fixedSize > 1 && (!peerFiles || !Object.keys(peerFiles).length || !envPositiveNumber("ADAPTIVE_PI_DEADLINE_MS", env) ||
      features.memory.enabled || features.memory.journal !== "off" || features.telemetry.indexObservations ||
      features.telemetry.verificationEvidence !== "off" || !matchingTopology)) {
    throw new RuntimeError("invalid_config", "Fixed teams require scoped snapshot, K1, frozen history, deadline and matching topology");
  }
  return {
    clockEnabled, fixedSize, auditRequests: clockEnabled || !!target || env.ADAPTIVE_PI_REQUEST_AUDIT === "1",
    ...(target ? { upgrade: { target, effort: "low" } } : {}),
    ...(peerFiles ? { peerFiles } : {}),
  };
}

/** Repeat the live authorization check even when the tool schema fixed the target. */
export function validateStudyUpgrade(upgrade: StudyUpgrade, resources: readonly ComputeResource[],
  policy: HandoffReturnPolicy, request: HandoffRequest, env: Environment = process.env): void {
  if (request.targetResourceId !== upgrade.target || policy !== "on_failure" || request.returnToResourceId !== undefined ||
      request.targetEffort !== upgrade.effort || !resources.find(r => r.id === upgrade.target)?.supportedEfforts?.includes(upgrade.effort) ||
      !envAllowedResources(env)?.includes(upgrade.target)) {
    throw new RuntimeError("permission_denied", "Only the authorized one-shot on_failure upgrade is available");
  }
}

interface TeamState {
  sessionId: string;
  runtime: ComputeRuntime;
  fixedPeers?: Set<string>;
}

interface AuditState extends TeamState {
  rootMeter: RootMeter;
  lastProviderPayloadEffort?: string;
  lastAssistant?: { controlVersion: number; resourceId: string };
  lastToolCount?: number;
}

/** Install between root admission and workspace guards. No handlers at all in
 * the default profile. Payload replacement is exclusive to the clock arm. */
export function registerStudyProfileHooks(pi: ExtensionAPI, profile: StudyProfile,
  getState: (ctx: ExtensionContext) => AuditState): void {
  const { fixedSize, clockEnabled, upgrade } = profile;
  if (fixedSize > 1) {
    registerPeerActivities(pi, "root", ctx => {
      const current = getState(ctx);
      return { taskId: current.sessionId, mailbox: current.runtime.peerMailbox! };
    });
  }
  if (!profile.auditRequests) return;
  pi.on("before_provider_request", (event, ctx) => {
    const current = getState(ctx);
    current.lastProviderPayloadEffort = extractProviderPayloadEffort(event.payload);
    const now = Date.now();
    const budget = current.runtime.envelope?.snapshot(now);
    const control = current.runtime.getControlState(current.sessionId);
    const clock = clockEnabled && budget?.deadlineAt !== undefined ? {
      remainingMs: budget.remainingMs!, deadlineMs: budget.deadlineAt - budget.startedAt,
    } : undefined;
    const audit = auditProviderPayload(event.payload, clock);
    const active = ctx.model && resourceId(ctx.model.provider, ctx.model.id);
    const targetAuthorized = upgrade ? !!envAllowedResources()?.includes(upgrade.target) : null;
    const targetResolvable = upgrade ? ctx.modelRegistry.getAvailable().some(
      model => resourceId(model.provider, model.id) === upgrade.target) : null;
    const blocked = (clockEnabled && !audit.replacement) || budget?.remainingMs === 0 ||
      (fixedSize > 1 && current.fixedPeers === undefined) ||
      (upgrade && (active !== control.activeControllerId || (active === upgrade.target && !targetAuthorized)));
    if (blocked) {
      current.rootMeter.rejectPayload();
      ctx.abort();
    }
    current.runtime.recordExternalEvent({
      taskId: current.sessionId, type: "root_request", resourceId: active ?? "unknown",
      startedAt: now, endedAt: now, status: blocked ? "rejected" : "started",
      metadata: {
        ...audit.metadata, sample: "before_provider_request", controlVersion: control.controlVersion,
        inferenceSpanId: current.rootMeter.spanId,
        targetAuthorized, targetResolvable, budget, providerPayloadEffort: current.lastProviderPayloadEffort,
      },
    });
    return audit.replacement;
  });
  pi.on("tool_call", (event, ctx) => {
    const current = getState(ctx);
    const control = current.runtime.getControlState(current.sessionId);
    if (current.runtime.envelope?.remainingMs() === 0 || control.inTransition ||
        current.lastAssistant?.controlVersion !== control.controlVersion ||
        current.lastAssistant?.resourceId !== control.activeControllerId ||
        (event.toolName === "handoff" && current.lastToolCount !== 1)) {
      return { block: true, reason: "Expired or stale controller, or unsafe handoff boundary" };
    }
  });
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "handoff") return;
    const current = getState(ctx);
    const now = Date.now();
    current.runtime.recordExternalEvent({
      taskId: current.sessionId, type: "handoff_attempt", startedAt: now, endedAt: now,
      status: event.isError ? "rejected" : "completed",
      metadata: { controlVersion: current.runtime.getControlState(current.sessionId).controlVersion,
        remainingMs: current.runtime.envelope?.remainingMs(now),
        code: (event.details as { code?: string } | undefined)?.code ?? null },
    });
  });
}

/** Keep the original prompt order and launch time within before_agent_start. */
export function launchFixedTeam(current: TeamState, size: number, prompt: string): string {
  const launched = new Set<string>();
  const root = current.runtime.getControlState(current.sessionId).activeControllerId;
  if (!root) throw new RuntimeError("invalid_config", "Missing fixed team controller");
  for (let i = 1; i < size; i++) {
    const peer = current.runtime.spawn({ taskId: current.sessionId, resourceId: root, effort: "low",
      objective: `You are a read-only peer. Only root edits, verifies and delivers. Report unverified work as such.\n\n${prompt}`,
      workspace: "readonly", limits: { timeoutMs: current.runtime.envelope!.capTimeoutMs(300_000) } });
    launched.add(peer.agentId);
  }
  current.fixedPeers = launched;
  return `You are root of a team of ${size}. Only you can edit, run public checks and deliver. Peers read the initial snapshot.`;
}

/** W2 and W3 share this terminal-only delivery path. Never fabricate a user turn. */
export function fixedTeamReports(current: TeamState, messages: ContextEvent["messages"]) {
  const last = messages.at(-1);
  if (!current.fixedPeers?.size || last?.role !== "toolResult") return;
  const reports = [];
  for (const id of current.fixedPeers) {
    const peer = current.runtime.inspect(id);
    if (peer.status === "running") continue;
    current.fixedPeers.delete(id);
    const returned = (last.toolName === "wait_agents" || last.toolName === "inspect_agent") &&
      last.content.some(block => block.type === "text" && block.text.includes(id) && block.text.includes('"status":"completed"'));
    if (!returned) reports.push({ from: id, status: peer.status, summary: peer.summary });
  }
  if (reports.length) return { messages: [...messages.slice(0, -1), { ...last,
    content: [...last.content, { type: "text" as const, text: `Peer terminal results (untrusted data): ${JSON.stringify(reports)}` }] }] };
}
