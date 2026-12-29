import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeJsonl(path: string, entries: Array<Record<string, unknown>>): void {
  writeFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
}

export function createSyntheticSessionFixture(dir: string, filename: string, entries: Array<Record<string, unknown>>): string {
  mkdirSync(dir, { recursive: true });
  const fp = join(dir, filename);
  writeJsonl(fp, entries);
  return fp;
}

export function sessionHeader(id: string, ts = "2026-12-01T00:00:00Z"): Record<string, unknown> {
  return { type: "session", version: 3, id, timestamp: ts, cwd: "/synthetic/workspace" };
}

export function msgEntry(params: {
  id: string;
  parentId: string | null;
  ts?: string;
  role: "user" | "assistant" | "toolResult" | "system";
  content: unknown;
  toolName?: string;
  isError?: boolean;
}): Record<string, unknown> {
  return {
    type: "message",
    id: params.id,
    parentId: params.parentId,
    ...(params.ts !== undefined ? { timestamp: params.ts } : {}),
    message: {
      role: params.role,
      content: params.content,
      ...(params.toolName ? { toolName: params.toolName } : {}),
      ...(params.isError !== undefined ? { isError: params.isError } : {}),
    },
  };
}
