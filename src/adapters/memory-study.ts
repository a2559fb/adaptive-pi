import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChangeMode, MemoryViews, Presentation, StudyMessage, Viewer } from "../memory/views.ts";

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

export interface ParsedMemoryReadOutput {
  recordId: string;
  content: string;
  raw: unknown;
}

/** Parse a trusted memory_read tool result payload (never arbitrary conversation text). */
export function parseMemoryReadOutput(text: string): ParsedMemoryReadOutput | undefined {
  try {
    const parsed = JSON.parse(text) as { record?: { id?: unknown; content?: unknown } } | undefined;
    const id = parsed?.record?.id;
    const content = parsed?.record?.content;
    if (typeof id !== "string" || typeof content !== "string" || !Array.isArray((parsed as { links?: unknown }).links) ||
        !Array.isArray((parsed as { revisions?: unknown }).revisions)) {
      return undefined;
    }
    return { recordId: id, content, raw: parsed };
  } catch {
    return undefined;
  }
}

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
