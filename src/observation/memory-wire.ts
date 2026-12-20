import { createHash } from "node:crypto";
import type { MemoryReadResponse } from "../memory/retrieval.ts";
import { viewerIdentity, type Viewer } from "../memory/revisions.ts";

/** Host-local correlation data only. Do not persist or expose these tokens. */
export interface ReadToken {
  readonly owner: string;
  readonly callId: string;
  readonly recordId: string;
  readonly digest: string;
}

function owner(v: Viewer): string {
  return `${viewerIdentity(v)}:${v.contextEpoch}:${v.aclEpoch}:${v.controlVersion}`;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface ParsedMemoryReadOutput {
  recordId: string;
  content: string;
  raw: unknown;
}

/** Shape check only. Callers must separately verify origin and authorization. */
export function parseMemoryReadOutput(text: string): ParsedMemoryReadOutput | undefined {
  const raw = parse(text);
  const record = object(raw?.record);
  if (!raw || typeof record?.id !== "string" || typeof record.content !== "string" ||
      !Array.isArray(raw.links) || !Array.isArray(raw.revisions)) return;
  return { recordId: record.id, content: record.content, raw };
}

/** Capture only at the trusted tool-result boundary, never from wire history. */
export function captureMemoryRead(v: Viewer, event: {
  toolName: string; toolCallId: string; isError: boolean; input: { id?: unknown };
  content: readonly { type: string; text?: string }[];
}): ReadToken | undefined {
  const block = event.content[0];
  if (event.toolName !== "memory_read" || event.isError !== false || !event.toolCallId ||
      typeof event.input.id !== "string" || event.content.length !== 1 || block?.type !== "text" || !block.text) return;
  return { owner: owner(v), callId: event.toolCallId, recordId: event.input.id, digest: digest(block.text) };
}

type Item = Record<string, unknown>;
function object(raw: unknown): Item | undefined {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Item : undefined;
}

function parse(text: unknown): Item | undefined {
  if (typeof text !== "string") return;
  try { return object(JSON.parse(text)); } catch { return; }
}

/** Extract ephemeral inputs to the shadow comparison. A matched string alone is
 * insufficient: require one earlier call and one output, and the host token for
 * the exact tool result. No fallback to text in user, search or summary messages. */
export function inspectMemoryWire(payload: unknown, v: Viewer, tokens: readonly ReadToken[]) {
  const p = object(payload);
  const responses = Array.isArray(p?.input);
  if (!p || responses === Array.isArray(p.messages) || (p.model !== undefined && p.model !== v.model)) return;
  const items = (responses ? p.input : p.messages) as unknown[];
  const role = responses ? "developer" : "system";
  const updates: Array<{ text: string; atEnd: boolean }> = [];
  const calls = new Map<string, { index: number; name: unknown; args: unknown }>();
  const outputs = new Map<string, { index: number; text: unknown }>();
  const ambiguous = new Set<string>();
  function call(id: unknown, index: number, fn: Item | undefined) {
    if (typeof id !== "string") return;
    if (calls.has(id)) ambiguous.add(id);
    calls.set(id, { index, name: fn?.name, args: fn?.arguments });
  }
  for (const [index, raw] of items.entries()) {
    const item = object(raw);
    if (!item) return;
    if (item.role === role && typeof item.content === "string") {
      updates.push({ text: item.content, atEnd: index === items.length - 1 });
    }
    if (responses && item.type === "function_call") call(item.call_id, index, item);
    if (!responses && item.role === "assistant" && Array.isArray(item.tool_calls)) {
      for (const entry of item.tool_calls) {
        const c = object(entry);
        call(c?.id, index, object(c?.function));
      }
    }
    if (responses ? item.type !== "function_call_output" : item.role !== "tool") continue;
    const id = responses ? item.call_id : item.tool_call_id;
    if (typeof id !== "string") continue;
    if (outputs.has(id)) ambiguous.add(id);
    outputs.set(id, { index, text: responses ? item.output : item.content });
  }

  const identity = owner(v);
  const pairedReads: MemoryReadResponse[] = [];
  const byCall = new Map<string, ReadToken>();
  for (const token of tokens) {
    if (token.owner !== identity) continue;
    // Pi stores Responses ids as call_id|item_id. Completions ids are opaque.
    const id = responses ? token.callId.split("|")[0]! : token.callId;
    const prior = byCall.get(id);
    if (prior && (prior.callId !== token.callId || prior.recordId !== token.recordId || prior.digest !== token.digest)) {
      ambiguous.add(id);
    }
    byCall.set(id, token);
  }
  for (const [id, token] of byCall) {
    const c = calls.get(id);
    const out = outputs.get(id);
    if (!id || ambiguous.has(id) || !c || c.name !== "memory_read" || !out || c.index >= out.index ||
        parse(c.args)?.id !== token.recordId || typeof out.text !== "string" || digest(out.text) !== token.digest) continue;
    const result = parseMemoryReadOutput(out.text);
    if (result?.recordId === token.recordId) pairedReads.push(result.raw as MemoryReadResponse);
  }
  return { pairedReads, updates };
}
