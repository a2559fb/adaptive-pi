import { createHash } from "node:crypto";
import { inspectMemoryWire, parseMemoryReadOutput, type ReadToken } from "../observation/memory-wire.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatInplaceProjection, type ChangeMode, type InplaceProjection, type InplaceSupersession, type MemoryViews,
  type Presentation, type StudyMessage, type Viewer } from "../memory/views.ts";

interface Payload { messages?: StudyMessage[]; input?: StudyMessage[] }

function history(payload: Payload): StudyMessage[] | undefined {
  if (Array.isArray(payload.messages)) return payload.messages;
  if (!Array.isArray(payload.input)) return;
  return payload.input.map(item => {
    const raw = item as unknown as { type?: string; call_id?: string; output?: unknown };
    if (raw.type === "function_call_output" && raw.call_id) {
      return { role: "tool", tool_call_id: raw.call_id, content: raw.output };
    }
    return item.role === "developer" ? { ...item, role: "system" } : item;
  });
}

function fingerprint(messages: StudyMessage[]): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

// Compatibility for existing study runners. Production imports the parser directly.
export { parseMemoryReadOutput, type ParsedMemoryReadOutput } from "../observation/memory-wire.ts";

/** 036 offline Pi fixture only. The loopback receiver independently checks the wire
 * history. Neither a local hook alone nor HTTP headers constitute acceptance.
 * Install last in a single-flight test session, never in the default extension. */
export function memoryStudyProbe(views: MemoryViews, viewer: (ctx: ExtensionContext) => Viewer, mode: ChangeMode) {
  const reads: Presentation[] = [];
  let eligible = false;
  let flight: { request: string; owner: Viewer; digest: string; matched: boolean } | undefined;
  const outcomes: Array<{ matched: boolean; confirmed: number }> = [];

  function finish(accepted: boolean, current?: Viewer) {
    if (!flight) return;
    const { request, owner, matched } = flight;
    flight = undefined;
    const count = views.confirmPresentation(current ?? owner, request, accepted && matched ? "confirmed" : "unknown");
    // A changed viewer cannot use the old receipt. Discard its now-abandoned staging rows.
    if (current && !count) views.confirmPresentation(owner, request, "unknown");
    outcomes.push({ matched, confirmed: count });
  }

  return {
    outcomes,
    observeWire(payload: Payload) {
      const messages = history(payload);
      if (flight && messages) flight.matched = fingerprint(messages) === flight.digest;
    },
    extension(pi: ExtensionAPI) {
      pi.on("before_agent_start", event => {
        eligible = event.messageType === "user";
        reads.length = 0;
      });
      pi.on("context", (event, ctx) => {
        const owner = viewer(ctx);
        const allowed = new Set<string>();
        for (const msg of event.messages) {
          if (msg.role !== "toolResult" || msg.toolName !== "memory_read" || msg.isError) continue;
          const block = msg.content[0];
          if (msg.content.length === 1 && block?.type === "text" && views.canReplayRead(owner, block.text)) {
            allowed.add(msg.toolCallId);
          }
        }
        const messages: typeof event.messages = [];
        for (const msg of event.messages) {
          if (msg.role === "toolResult" && msg.toolName === "memory_read" && !allowed.has(msg.toolCallId)) continue;
          if (msg.role === "assistant") {
            const content = msg.content.filter(b => b.type !== "toolCall" || b.name !== "memory_read" || allowed.has(b.id));
            if (content.length !== msg.content.length) {
              if (content.length) messages.push({ ...msg, content });
              continue;
            }
          }
          messages.push(msg);
        }
        return { messages };
      });
      pi.on("tool_result", event => {
        if (event.toolName !== "memory_read" || event.isError || typeof event.input.id !== "string") return;
        const first = event.content[0];
        if (event.content.length === 1 && first?.type === "text") {
          reads.push({ record: event.input.id, field: "content", callId: event.toolCallId, toolResult: first.text });
        }
      });
      pi.on("before_provider_request", (event, ctx) => {
        finish(false);
        const candidates = reads.splice(0);
        const boundary = eligible;
        eligible = false;
        const payload = event.payload as Payload;
        if (!ctx.model || new URL(ctx.model.baseUrl).hostname !== "127.0.0.1" || !history(payload)) {
          ctx.abort();
          return;
        }
        const owner = viewer(ctx);
        const delta = boundary ? views.recheck(owner, views.prepareDelta(owner, mode)) : undefined;
        let outbound = payload;
        if (delta?.text) {
          const key = payload.messages ? "messages" : "input";
          const role = key === "messages" ? "system" : "developer";
          const other = payload[key]!.filter(m => !(m.role === role && m.content === delta.text));
          outbound = { ...payload, [key]: [...other, { role, content: delta.text }] };
        }
        const messages = history(outbound)!;
        // Pi stores Responses tool IDs as call_id|item_id but only serializes call_id.
        const wireReads = outbound.input ? candidates.map(c => ({ ...c, callId: c.callId.split("|")[0]! })) : candidates;
        const request = views.matchPresentation(owner, messages, wireReads, delta);
        flight = { request, owner, digest: fingerprint(messages), matched: false };
        return outbound === payload ? undefined : outbound;
      });
      pi.on("message_end", (event, ctx) => {
        const msg = event.message;
        if (msg.role !== "assistant" || !flight) return;
        finish(msg.provider === flight.owner.provider && msg.model === flight.owner.model &&
          (msg.stopReason === "stop" || msg.stopReason === "toolUse") && msg.content.length > 0, viewer(ctx));
      });
      pi.on("agent_end", () => { finish(false); reads.length = 0; });
    },
  };
}

/** v1.3 044 research adapter: presentation placement and persistence of the *outbound* projection only.
 * M0 original; M1 append first logical request; M2 append every request; M3 in-place first request
 * (diagnostic); M4 in-place every request. Rebuilds from the original payload each request, never
 * mutates the input or persisted history, and applies authorization cleanup before any treatment. */
export type MemoryProjectionArm = "M0" | "M1" | "M2" | "M3" | "M4" | "M5" | "M6" | "M7";
export type MemoryProjectionPlacement = "none" | "append" | "inplace";
export type MemoryProjectionPersistence = "none" | "first_request" | "every_request";
export type MemoryProjectionContent = "none" | "IS1_replace_value" | "revision_only";

export interface RevisionOnlyProjection {
  recordId: string;
  status: "superseded_in_projection";
  previouslyRead: { revisionId: string };
  current: { revisionId: string; change: InplaceSupersession["changeKind"] };
}

/** 045-B revision-only content: same structure/field order as IS1, deleting values only. */
export function formatRevisionOnlyProjection(change: InplaceSupersession): RevisionOnlyProjection {
  return {
    recordId: change.recordId,
    status: "superseded_in_projection",
    previouslyRead: { revisionId: change.previousRevisionId },
    current: { revisionId: change.currentRevisionId, change: change.changeKind },
  };
}

function stableStudyJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableStudyJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = stableStudyJson(item);
    }
    return out;
  }
  return value;
}

/** 045 semantic hash: normalized lineage + old/new value + change kind + source + scope.
 * Revision IDs are carried separately as frozenRevisionId so the semantic descriptor
 * stays comparable across identical copied revisions. */
export function semanticUpdateHash(
  change: Pick<InplaceSupersession, "recordId" | "previousValue" | "currentValue" | "changeKind">,
  metadata: { source?: unknown; scope?: unknown } = {},
): string {
  const descriptor = stableStudyJson({
    lineage: change.recordId,
    previousValue: change.previousValue ?? null,
    currentValue: change.currentValue === undefined ? null : change.currentValue,
    changeKind: change.changeKind,
    source: metadata.source ?? null,
    scope: metadata.scope ?? null,
  });
  return createHash("sha256").update(JSON.stringify(descriptor)).digest("hex");
}

/** 045 actual wire-update hash: exact UTF-8 bytes of the final update sent on wire. */
export function wireUpdateHash(update: string | InplaceProjection | RevisionOnlyProjection): string {
  const text = typeof update === "string" ? update : JSON.stringify(update);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface MemoryProjectionPlan {
  arm: MemoryProjectionArm;
  turnIndex: number;
  placement: MemoryProjectionPlacement;
  persistence: MemoryProjectionPersistence;
  eligible: boolean;
  update: InplaceProjection | RevisionOnlyProjection | null;
  content: MemoryProjectionContent;
  pauseWhileCurrentBodyVisible: boolean;
  paused: boolean;
  currentBodyVisible: boolean;
  qualifyingReadToolCallIds: string[];
  semanticUpdateHash: string | null;
  frozenRevisionId: string | null;
  wireUpdateHash: string | null;
  targetedToolCallIds: string[];
  cleanupToolCallIds: string[];
  unlocatableRecordIds: string[];
  oldReadPresent: boolean;
  baselineSource: "none" | "confirmed_presentation" | "read_only";
  multipleEligibleLineages: string[];
  outOfScope: boolean;
  appendAdded: boolean;
  authorizationCleanup: boolean;
}

export interface MemoryProjectionResult {
  payload: Payload;
  changed: boolean;
  originalDigest: string;
  outboundDigest: string;
  plan: MemoryProjectionPlan;
}

const ARM_CONFIG: Record<MemoryProjectionArm, {
  placement: MemoryProjectionPlacement; persistence: MemoryProjectionPersistence;
  content: MemoryProjectionContent; pauseWhileCurrentBodyVisible: boolean;
}> = {
  M0: { placement: "none", persistence: "none", content: "none", pauseWhileCurrentBodyVisible: false },
  M1: { placement: "append", persistence: "first_request", content: "IS1_replace_value", pauseWhileCurrentBodyVisible: false },
  M2: { placement: "append", persistence: "every_request", content: "IS1_replace_value", pauseWhileCurrentBodyVisible: false },
  M3: { placement: "inplace", persistence: "first_request", content: "IS1_replace_value", pauseWhileCurrentBodyVisible: false },
  M4: { placement: "inplace", persistence: "every_request", content: "IS1_replace_value", pauseWhileCurrentBodyVisible: false },
  M5: { placement: "append", persistence: "every_request", content: "IS1_replace_value", pauseWhileCurrentBodyVisible: true },
  M6: { placement: "append", persistence: "every_request", content: "revision_only", pauseWhileCurrentBodyVisible: false },
  M7: { placement: "append", persistence: "every_request", content: "revision_only", pauseWhileCurrentBodyVisible: true },
};

/** Read-only, per physical request, for the append-only 045-B arms. Pass the
 * final receiver payload, not a pre-transport plan. Never register as a hook or
 * return a replacement payload. Only the aggregate result is safe to record. */
export function auditMemoryObservation(options: {
  views: MemoryViews; viewer: Viewer; lineage: string; reads: readonly ReadToken[];
  arm: "M2" | "M5" | "M6" | "M7"; wire: unknown;
}) {
  const { views, viewer, lineage, arm } = options;
  const wire = inspectMemoryWire(options.wire, viewer, options.reads);
  if (!wire) return;
  const snapshot = views.inspectConfirmedContent(viewer, lineage, wire.pairedReads);
  if (!snapshot) return;
  const { change, baselineBodyVisible, currentBodyVisible } = snapshot;
  const config = ARM_CONFIG[arm];
  const paused = Boolean(change && currentBodyVisible && config.pauseWhileCurrentBodyVisible);
  const full = change && JSON.stringify(formatInplaceProjection(change));
  const hint = change && JSON.stringify(formatRevisionOnlyProjection(change));
  const expected = !change || paused ? undefined : config.content === "revision_only" ? hint : full;
  let sent = 0, withCurrentValue = 0, revisionOnly = 0, unmatched = 0;
  let exact = false, appended = false;
  for (const { text, atEnd } of wire.updates) {
    let update;
    try { update = JSON.parse(text); } catch { continue; }
    if (update?.status !== "superseded_in_projection" || update.recordId !== lineage) continue;
    sent++;
    exact = text === expected;
    appended = atEnd;
    if (text === hint) revisionOnly++;
    else if (text === full) {
      // A withdrawal or invalidation has no new value, even in a full arm.
      if (Object.hasOwn(update.current, "value")) withCurrentValue++;
    } else unmatched++;
  }
  function compare() {
    if (sent > 1) return "duplicate";
    if (sent === 0) return expected ? "missing" : "match";
    if (!expected) return "unexpected";
    if (!exact) return "content_mismatch";
    return appended ? "match" : "misplaced";
  }
  return { baselineBodyVisible, currentBodyVisible, paused, expectedUpdate: Boolean(expected),
    sent, withCurrentValue, revisionOnly, unmatched, difference: compare() } as const;
}

function displayPayload(messages: StudyMessage[]): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

function payloadDigest(payload: Payload): string {
  const messages = history(payload);
  return displayPayload(messages ?? []);
}

function armEligible(arm: MemoryProjectionArm, turnIndex: number): boolean {
  const { persistence } = ARM_CONFIG[arm];
  if (persistence === "none") return false;
  return persistence === "every_request" || turnIndex === 0;
}

/** Pure payload projection. Callers pass a logical turn index; retries reuse the same turn. */
export function projectMemoryPayload(
  input: Payload,
  options: {
    views: MemoryViews; viewer: Viewer; arm: MemoryProjectionArm; turnIndex: number;
    updateMode?: "mark_only" | "replace_value";
    updateMetadata?: { source?: unknown; scope?: unknown };
  },
): MemoryProjectionResult {
  const { views, viewer, arm, turnIndex } = options;
  const updateMode = options.updateMode ?? "replace_value";
  const config = ARM_CONFIG[arm];
  const eligible = armEligible(arm, turnIndex);
  const originalDigest = payloadDigest(input);
  const plan: MemoryProjectionPlan = {
    arm, turnIndex, placement: config.placement, persistence: config.persistence, eligible,
    update: null, content: config.content, pauseWhileCurrentBodyVisible: config.pauseWhileCurrentBodyVisible,
    paused: false, currentBodyVisible: false, qualifyingReadToolCallIds: [],
    semanticUpdateHash: null, frozenRevisionId: null, wireUpdateHash: null,
    targetedToolCallIds: [], cleanupToolCallIds: [], unlocatableRecordIds: [],
    oldReadPresent: false, baselineSource: "none", multipleEligibleLineages: [], outOfScope: false,
    appendAdded: false, authorizationCleanup: false,
  };
  const key: "messages" | "input" | undefined = Array.isArray(input.messages) ? "messages"
    : Array.isArray(input.input) ? "input" : undefined;
  if (!key) {
    return { payload: input, changed: false, originalDigest, outboundDigest: originalDigest, plan };
  }
  const rawList = (key === "messages" ? input.messages! : input.input!) as unknown[];
  let list = rawList.slice();

  // Map function call ids to tool names for trusted memory_read outputs only.
  const callNames = new Map<string, string>();
  if (key === "input") {
    for (const raw of list) {
      const item = raw as { type?: string; call_id?: unknown; name?: unknown };
      if (item?.type === "function_call" && typeof item.call_id === "string" && typeof item.name === "string") {
        callNames.set(item.call_id, item.name);
      }
    }
  } else {
    for (const raw of list) {
      const msg = raw as { role?: string; tool_calls?: unknown };
      if (msg?.role !== "assistant" || !Array.isArray(msg.tool_calls)) continue;
      for (const call of msg.tool_calls) {
        const c = call as { id?: unknown; function?: { name?: unknown } };
        if (typeof c?.id === "string" && typeof c.function?.name === "string") callNames.set(c.id, c.function.name);
      }
    }
  }

  const readText = (raw: unknown): { callId: string; text: string } | undefined => {
    if (key === "input") {
      const item = raw as { type?: string; call_id?: unknown; output?: unknown };
      if (item?.type === "function_call_output" && typeof item.call_id === "string" && typeof item.output === "string") {
        return { callId: item.call_id, text: item.output };
      }
      return;
    }
    const msg = raw as { role?: string; tool_call_id?: unknown; content?: unknown };
    if (msg?.role === "tool" && typeof msg.tool_call_id === "string" && typeof msg.content === "string") {
      return { callId: msg.tool_call_id, text: msg.content };
    }
  };

  const cleanup = new Set<string>();
  const changedByCall = new Map<string, InplaceSupersession>();
  const hits: Array<{ callId: string; recordId: string; change?: InplaceSupersession }> = [];
  for (const raw of list) {
    const read = readText(raw);
    if (!read || callNames.get(read.callId) !== "memory_read") continue;
    const parsed = parseMemoryReadOutput(read.text);
    if (!parsed) continue; // Already-projected or non-memory payloads are left idempotent.
    if (!views.canReplayRead(viewer, read.text)) {
      cleanup.add(read.callId);
      continue;
    }
    const outcome = views.computeInplaceSupersessionForRead(viewer, parsed.recordId, "content");
    if (outcome.status === "deleted") {
      cleanup.add(read.callId);
    } else if (outcome.status === "superseded") {
      changedByCall.set(read.callId, outcome.change);
      hits.push({ callId: read.callId, recordId: parsed.recordId, change: outcome.change });
    } else {
      hits.push({ callId: read.callId, recordId: parsed.recordId });
    }
  }

  // Records whose presented old revision is no longer anywhere in the context window are
  // reported as unlocatable; in-place arms never recreate an old memory_read message.
  const registeredChanges = views.computeInplaceSupersessions(viewer);
  for (const change of registeredChanges) {
    const located = hits.some(hit => hit.change?.recordId === change.recordId &&
      hit.change.currentRevisionId === change.currentRevisionId);
    if (!located && !plan.unlocatableRecordIds.includes(change.recordId)) plan.unlocatableRecordIds.push(change.recordId);
  }
  const candidateChanges = new Map<string, InplaceSupersession>();
  for (const change of changedByCall.values()) candidateChanges.set(change.recordId, change);
  for (const change of registeredChanges) if (!candidateChanges.has(change.recordId)) candidateChanges.set(change.recordId, change);
  const lineages = [...candidateChanges.keys()].sort();
  const outOfScope = lineages.length > 1;
  plan.multipleEligibleLineages = outOfScope ? lineages : [];
  plan.outOfScope = outOfScope;
  plan.oldReadPresent = hits.length > 0;
  const primaryChange = outOfScope ? undefined
    : (changedByCall.values().next().value as InplaceSupersession | undefined ?? registeredChanges[0]);
  const primaryPresented = primaryChange !== undefined && registeredChanges.some(change =>
    change.recordId === primaryChange.recordId && change.currentRevisionId === primaryChange.currentRevisionId);
  plan.baselineSource = primaryPresented ? "confirmed_presentation"
    : primaryChange !== undefined || hits.length > 0 ? "read_only" : "none";
  const updateProjection: InplaceProjection | RevisionOnlyProjection | null = primaryChange
    ? (config.content === "revision_only" ? formatRevisionOnlyProjection(primaryChange)
      : formatInplaceProjection(primaryChange, updateMode)) : null;
  let updateText = updateProjection ? JSON.stringify(updateProjection) : undefined;
  plan.semanticUpdateHash = primaryChange ? semanticUpdateHash(primaryChange, options.updateMetadata) : null;
  plan.frozenRevisionId = primaryChange?.currentRevisionId ?? null;
  plan.update = eligible && config.placement !== "none" && !outOfScope &&
    (config.placement !== "inplace" || changedByCall.size > 0) ? updateProjection : null;
  plan.unlocatableRecordIds.sort();
  plan.cleanupToolCallIds = [...cleanup].sort();
  plan.authorizationCleanup = cleanup.size > 0;

  // 1. Authorization cleanup happens before treatment, independent of first-turn persistence.
  if (cleanup.size > 0) {
    if (key === "input") {
      list = list.filter(raw => {
        const item = raw as { type?: string; call_id?: unknown };
        if ((item?.type === "function_call_output" || item?.type === "function_call") &&
            typeof item.call_id === "string" && cleanup.has(item.call_id)) return false;
        return true;
      });
    } else {
      const cleaned: unknown[] = [];
      for (const raw of list) {
        const msg = raw as { role?: string; tool_call_id?: unknown; content?: unknown; tool_calls?: unknown };
        if (msg?.role === "tool" && typeof msg.tool_call_id === "string" && cleanup.has(msg.tool_call_id)) continue;
        if (msg?.role === "assistant" && Array.isArray(msg.tool_calls)) {
          const kept = msg.tool_calls.filter(call => {
            const id = (call as { id?: unknown }).id;
            return typeof id !== "string" || !cleanup.has(id);
          });
          if (kept.length !== msg.tool_calls.length) {
            if (kept.length > 0) cleaned.push({ ...msg, tool_calls: kept });
            else if (typeof msg.content === "string" && msg.content.length > 0) cleaned.push({ ...msg, tool_calls: [] });
            continue;
          }
        }
        cleaned.push(raw);
      }
      list = cleaned;
    }
  }

  // 045-B pause condition: only a paired, model-initiated, successful current-revision
  // memory_read body present in the adapted outbound history can pause M5/M7.
  if (config.pauseWhileCurrentBodyVisible && primaryChange && !outOfScope) {
    const qualifying: string[] = [];
    for (const raw of list) {
      const read = readText(raw);
      if (!read || callNames.get(read.callId) !== "memory_read") continue;
      const parsed = parseMemoryReadOutput(read.text);
      if (!parsed || parsed.recordId !== primaryChange.currentRevisionId) continue;
      if (views.canReplayRead(viewer, read.text)) qualifying.push(read.callId);
    }
    plan.qualifyingReadToolCallIds = [...new Set(qualifying)].sort();
    plan.currentBodyVisible = plan.qualifyingReadToolCallIds.length > 0;
    plan.paused = eligible && plan.currentBodyVisible;
    if (plan.paused) plan.update = null;
  }

  // 2. In-place replacement of existing tool results (M3 first request, M4 every request).
  if (eligible && config.placement === "inplace" && updateText !== undefined) {
    const targets = new Set(changedByCall.keys());
    const changedText = new Map<string, string>();
    for (const [callId, change] of changedByCall) changedText.set(callId, JSON.stringify(formatInplaceProjection(change, updateMode)));
    list = list.map(raw => {
      const read = readText(raw);
      if (!read || !targets.has(read.callId) || cleanup.has(read.callId)) return raw;
      const replacement = changedText.get(read.callId)!;
      plan.targetedToolCallIds.push(read.callId);
      if (read.text === replacement) return raw;
      if (key === "input") return { ...(raw as object), output: replacement };
      return { ...(raw as object), content: replacement };
    });
    plan.targetedToolCallIds.sort();
  }

  // 3. Append the same update JSON on the 037-aligned channel (system for messages/developer for input).
  if (eligible && config.placement === "append" && updateText !== undefined && !plan.paused) {
    const role = key === "messages" ? "system" : "developer";
    const matching = list.flatMap((raw, index) => {
      const item = raw as { role?: unknown; content?: unknown };
      return item?.role === role && item?.content === updateText ? [index] : [];
    });
    const alreadySingleAtEnd = matching.length === 1 && matching[0] === list.length - 1;
    if (!alreadySingleAtEnd) {
      list = list.filter(raw => {
        const item = raw as { role?: unknown; content?: unknown };
        return !(item?.role === role && item?.content === updateText);
      });
      list.push({ role, content: updateText });
      plan.appendAdded = true;
    }
  }

  if (eligible && !outOfScope && updateText !== undefined && plan.update !== null) {
    const bytesPresent = list.some((raw) => {
      const read = readText(raw);
      if (read) return read.text === updateText;
      const item = raw as { role?: unknown; content?: unknown };
      return item?.role === (key === "messages" ? "system" : "developer") && item?.content === updateText;
    });
    if (bytesPresent) plan.wireUpdateHash = wireUpdateHash(updateText);
  }
  const changed = list.length !== rawList.length || list.some((item, index) => item !== rawList[index]);
  const outbound = changed ? { ...input, [key]: list } : input;
  return {
    payload: outbound,
    changed,
    originalDigest,
    outboundDigest: changed ? payloadDigest(outbound) : originalDigest,
    plan,
  };
}

/** Pi host adapter for offline loopback and online 044 cells. Installed only by study runners. */
export function memoryProjectionStudy(
  views: MemoryViews,
  viewer: (ctx: ExtensionContext) => Viewer,
  arm: MemoryProjectionArm,
  options: { requireLocal?: boolean; updateMetadata?: { source?: unknown; scope?: unknown } } = {},
) {
  let turnIndex = 0;
  let flight: { originalDigest: string; outboundDigest: string; paused?: boolean; matched?: boolean } | undefined;
  const events: Array<{ plan: MemoryProjectionPlan; originalDigest: string; outboundDigest: string; wireMatched?: boolean; finalPayloadMismatch?: boolean }> = [];
  return {
    events,
    observeWire(payload: Payload) {
      if (!flight) return;
      const digest = payloadDigest(payload);
      flight.matched = digest === flight.outboundDigest;
      const last = events.at(-1);
      if (last) {
        last.wireMatched = flight.matched;
        last.finalPayloadMismatch = Boolean(flight.paused && !flight.matched);
      }
    },
    extension(pi: ExtensionAPI) {
      pi.on("before_agent_start", event => {
        if (event.messageType === "user") turnIndex = 0;
      });
      pi.on("before_provider_request", (event, ctx) => {
        const owner = viewer(ctx);
        let outbound: Payload;
        try {
          outbound = event.payload as Payload;
        } catch {
          return;
        }
        if (!history(outbound)) return;
        if (options.requireLocal && (!ctx.model || new URL(ctx.model.baseUrl).hostname !== "127.0.0.1")) {
          ctx.abort();
          return;
        }
        const result = projectMemoryPayload(outbound, { views, viewer: owner, arm, turnIndex,
          ...(options.updateMetadata === undefined ? {} : { updateMetadata: options.updateMetadata }) });
        events.push({ plan: result.plan, originalDigest: result.originalDigest, outboundDigest: result.outboundDigest });
        flight = { originalDigest: result.originalDigest, outboundDigest: result.outboundDigest, paused: result.plan.paused };
        return result.changed ? result.payload : undefined;
      });
      pi.on("message_end", event => {
        const msg = event.message;
        if (msg.role === "assistant" && (msg.stopReason === "stop" || msg.stopReason === "toolUse") && msg.content.length > 0) {
          turnIndex += 1;
        }
      });
      pi.on("agent_end", () => { flight = undefined; });
    },
  };
}
