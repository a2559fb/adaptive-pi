import { createHash } from "node:crypto";

export interface RequestClock {
  remainingMs: number;
  deadlineMs: number;
}

/** Inspect the adapted payload, not the model-independent Pi transcript. Never log content. */
export function auditProviderPayload(raw: unknown, clock?: RequestClock) {
  const payload = raw as { messages?: unknown[]; input?: unknown[]; tools?: unknown[] } | undefined;
  const shape = Array.isArray(payload?.messages) ? "messages" : Array.isArray(payload?.input) ? "input" : undefined;
  const history = shape ? payload?.[shape] ?? [] : [];
  const tools = Array.isArray(payload?.tools) ? payload.tools : undefined;
  const toolNames = tools?.map((tool) => {
    const t = tool as { name?: string; function?: { name?: string } };
    return t?.function?.name ?? t?.name;
  });
  const messages = [...history];
  if (clock && shape) {
    messages.push({
      role: shape === "messages" ? "system" : "developer",
      content: `[Runtime Host Clock] remainingMs=${clock.remainingMs}; deadlineMs=${clock.deadlineMs}`,
    });
  }
  const roles = messages.map((m) => {
    const item = m as { role?: string; type?: string };
    return item?.role ?? item?.type ?? "unknown";
  });
  const transitionPositions = messages.flatMap((m, i) =>
    JSON.stringify(m)?.includes("[Runtime Host Status — Controller Transition") ? [i] : []);
  return {
    replacement: clock && shape ? { ...payload, [shape]: messages } : undefined,
    metadata: {
      payloadShape: shape ?? null,
      toolSchemaHash: tools ? createHash("sha256").update(JSON.stringify(tools)).digest("hex") : null,
      handoffVisible: toolNames?.includes("handoff") ?? null,
      resourceToolVisible: toolNames?.includes("get_resources") ?? null,
      messageRoles: shape ? roles : null,
      transitionPositions: shape ? transitionPositions : null,
      clockSentMs: shape ? clock?.remainingMs ?? null : null,
    },
  };
}
