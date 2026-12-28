import { createHash } from "node:crypto";
import type { SegmentRecord, SourceEvent } from "./manifest.ts";

export const MAX_SEGMENT_CP = 1200;
export const OVERLAP_CP = 160;
const SNAP_WINDOW_CP = 200;

export function toCodePoints(text: string): string[] {
  return Array.from(text);
}

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function sliceCodePoints(text: string, start: number, endExclusive: number): string {
  return Array.from(text).slice(start, endExclusive).join("");
}

function findNaturalBreak(cps: string[], start: number, targetEnd: number): number {
  const minEnd = Math.max(start + 1, targetEnd - SNAP_WINDOW_CP);
  for (let i = targetEnd; i > minEnd; i--) {
    const ch = cps[i - 1];
    const prev = i >= 2 ? cps[i - 2] : "";
    if (ch === "\n" && prev === "\n") return i;
  }
  for (let i = targetEnd; i > minEnd; i--) {
    if (cps[i - 1] === "\n") return i;
  }
  for (let i = targetEnd; i > minEnd; i--) {
    const ch = cps[i - 1];
    if (ch === "。" || ch === "；" || ch === "！" || ch === "？") return i;
  }
  for (let i = targetEnd; i > minEnd; i--) {
    const ch = cps[i - 1];
    const prev = i >= 2 ? cps[i - 2] : "";
    if (ch === " " && (prev === "." || prev === ";")) return i;
  }
  for (let i = targetEnd; i > minEnd; i--) {
    if (cps[i - 1] === " ") return i;
  }
  return targetEnd;
}

/**
 * Segment a single SourceEvent independently (never merges across events/actors/permissions).
 * v1.7 P0-A: refuses non-finite timestamps and binds `source_revision` + `policy_revision` into segment_id
 * so stale segment IDs can never alias to a different version after rebuild.
 */
export function segmentEvent(
  event: SourceEvent,
  options?: { maxSegmentCp?: number; overlapCp?: number },
): SegmentRecord[] {
  if (event.state !== "available") return [];
  if (!Number.isFinite(event.occurred_at_ms)) return [];
  const maxCp = options?.maxSegmentCp ?? MAX_SEGMENT_CP;
  const overlapCp = options?.overlapCp ?? OVERLAP_CP;
  const cps = toCodePoints(event.raw_text);
  if (cps.length === 0) return [];

  const ranges: Array<[number, number]> = [];
  if (cps.length <= maxCp) {
    ranges.push([0, cps.length]);
  } else {
    let start = 0;
    while (start < cps.length) {
      let end = Math.min(start + maxCp, cps.length);
      if (end < cps.length) {
        end = findNaturalBreak(cps, start, end);
      }
      ranges.push([start, end]);
      if (end >= cps.length) break;
      const nextStart = end - overlapCp;
      start = nextStart > start ? nextStart : end;
    }
  }

  return ranges.map(([start_cp, end_cp]) => {
    const text = cps.slice(start_cp, end_cp).join("");
    const idSeed = [
      event.snapshot_id,
      event.project_alias,
      event.source,
      event.event_id,
      event.source_revision,
      String(start_cp),
      String(end_cp),
      event.policy_revision,
    ].join("|");
    const segment_id = `history:${createHash("sha256").update(idSeed).digest("hex").slice(0, 16)}`;
    const content_hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
    return {
      segment_id,
      snapshot_id: event.snapshot_id,
      project_alias: event.project_alias,
      branch_id: event.branch_id,
      session_alias: event.session_alias ?? null,
      event_id: event.event_id,
      parent_event_id: event.parent_event_id,
      sequence: event.sequence,
      occurred_at: event.occurred_at,
      occurred_at_ms: event.occurred_at_ms,
      source: event.source,
      source_group: event.source_group,
      actor: event.actor,
      field: event.field,
      source_revision: event.source_revision,
      policy_revision: event.policy_revision,
      start_cp,
      end_cp,
      content_hash,
      allowed_providers: event.allowed_providers ?? null,
      retention_until_ms: event.retention_until_ms ?? null,
      state: "available" as const,
      locator: event.locator,
      text,
    };
  });
}

export function segmentEvents(events: SourceEvent[]): SegmentRecord[] {
  const out: SegmentRecord[] = [];
  for (const ev of events) {
    for (const seg of segmentEvent(ev)) {
      out.push(seg);
    }
  }
  return out;
}
