import { createHash } from "node:crypto";
import type { SearchHit } from "./history/search.ts";
import { extractSearchTokens } from "../../src/memory/tokenize.ts";
import { toCodePoints } from "./history/segments.ts";

export const RENDER_VERSION = "v1.9.0-fixed-code-point-window";

export interface RenderedExcerpt {
  excerpt: string;
  range_cp: [number, number];
  clipped_left: boolean;
  clipped_right: boolean;
}

/** Code-point window. Returned range is exactly the visible body (excluding ellipses); total output <= maxBodyCp. */
export function centerExcerpt(text: string, tokens: string[], maxBodyCp: number): RenderedExcerpt {
  if (!Number.isInteger(maxBodyCp) || maxBodyCp < 4) throw new Error("excerpt budget must be an integer >= 4 code points");
  const cps = toCodePoints(text);
  if (cps.length <= maxBodyCp) {
    return { excerpt: text, range_cp: [0, cps.length], clipped_left: false, clipped_right: false };
  }
  const lower = text.toLowerCase();
  let matchIdx = -1;
  for (const tok of tokens) {
    const i = lower.indexOf(tok.toLowerCase());
    if (i !== -1 && (matchIdx === -1 || i < matchIdx)) matchIdx = i;
  }
  const matchCp = matchIdx === -1 ? 0 : toCodePoints(text.slice(0, matchIdx)).length;
  let inner = maxBodyCp;
  let start = 0;
  let end = cps.length;
  let left = false;
  let right = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    start = Math.max(0, Math.min(cps.length - inner, matchCp - Math.floor(inner / 2)));
    end = start + inner;
    left = start > 0;
    right = end < cps.length;
    const nextInner = maxBodyCp - (left ? 1 : 0) - (right ? 1 : 0);
    if (nextInner === inner) break;
    inner = nextInner;
  }
  // Final slice is authoritative; re-evaluate markers so the output and range cannot disagree.
  const body = cps.slice(start, end).join("");
  const excerpt = `${left ? "…" : ""}${body}${right ? "…" : ""}`;
  return { excerpt, range_cp: [start, end], clipped_left: left, clipped_right: right };
}

export interface VisibleCandidateRow {
  segment_id: string;
  event_id: string;
  source: string;
  source_group?: string;
  actor: string;
  occurred_at: string;
  text: string;
  field?: string;
}

export interface RenderedPageHit extends SearchHit {
  render_version: string;
}

export function renderPage(
  rows: VisibleCandidateRow[],
  queryText: string,
  opts: { topK: number; itemCp: number; totalCp: number; pageIndex?: number },
): { hits: RenderedPageHit[]; shownChars: number; truncatedByBudget: boolean; contentHash: string } {
  if (opts.topK < 1 || opts.totalCp < 1 || opts.itemCp < 16) throw new Error("invalid page budget");
  const tokens = extractSearchTokens(queryText);
  const hits: RenderedPageHit[] = [];
  let shownChars = 0;
  let truncatedByBudget = false;
  for (const row of rows.slice(0, opts.topK)) {
    const prefix = `[${row.source}|${row.actor}|${row.occurred_at}|${row.segment_id}] `;
    const prefixCp = toCodePoints(prefix).length;
    const remaining = opts.totalCp - shownChars;
    if (remaining <= prefixCp + 4) {
      truncatedByBudget = true;
      break;
    }
    const maxBody = Math.min(opts.itemCp, remaining) - prefixCp;
    const rendered = centerExcerpt(row.text, tokens, maxBody);
    const formatted = `${prefix}${rendered.excerpt}`;
    const formattedCp = toCodePoints(formatted).length;
    if (shownChars + formattedCp > opts.totalCp) {
      truncatedByBudget = true;
      break;
    }
    shownChars += formattedCp;
    hits.push({
      id: row.segment_id,
      source: row.source,
      actor: row.actor,
      at: row.occurred_at,
      event_id: row.event_id,
      range_cp: rendered.range_cp,
      excerpt: rendered.excerpt,
      formatted,
      readable: true,
      render_version: RENDER_VERSION,
    });
  }
  const contentHash = createHash("sha256").update(JSON.stringify(hits.map((h) => h.formatted))).digest("hex");
  return { hits, shownChars, truncatedByBudget, contentHash };
}

export interface ReviewPacket {
  packet_id: string;
  public_task_prompt: string;
  project_alias: string;
  blinding_level: "partial_blind_source_metadata_visible";
  pages: Array<{ page: number; items: string[] }>;
}

/** Only actual visible text, public question, project alias and an independent random packet id are emitted. */
export function buildReviewPacket(input: {
  randomPacketId: string;
  publicPrompt: string;
  projectAlias: string;
  pagesHits: RenderedPageHit[][];
}): ReviewPacket {
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(input.randomPacketId)) throw new Error("packet id must be independently randomized, 12-64 chars");
  return {
    packet_id: input.randomPacketId,
    public_task_prompt: input.publicPrompt,
    project_alias: input.projectAlias,
    blinding_level: "partial_blind_source_metadata_visible",
    pages: input.pagesHits.map((hits, i) => ({ page: i + 1, items: hits.map((h) => h.formatted) })),
  };
}

/** Complete lines only when both ends are known not clipped; used for visible-only diagnostics, not active ranking. */
export function completeVisibleLines(excerpt: string): string[] {
  if (excerpt.startsWith("…") || excerpt.endsWith("…")) {
    const lines = excerpt.replace(/\r/g, "").split("\n");
    if (excerpt.startsWith("…")) lines.shift();
    if (excerpt.endsWith("…")) lines.pop();
    return lines;
  }
  return excerpt.replace(/\r/g, "").split("\n");
}

export interface DiffChangeSegment {
  path: string | null;
  oldLines: string[];
  newLines: string[];
  contiguous: boolean;
}

/** Future-R regression helper: only visible text can qualify; separated removal/addition is not a line replacement. */
export function visibleDirectReplacement(excerpt: string, queryText: string): DiffChangeSegment {
  const lines = completeVisibleLines(excerpt);
  const pathLine = lines.find((l) => l.startsWith("file: "));
  const path = pathLine ? pathLine.slice("file: ".length).trim() : null;
  const tokens = extractSearchTokens(queryText).map((t) => t.toLowerCase()).filter((t) => t.length >= 2);
  const relevant = (v: string) => toCodePoints(v).length >= 12 && tokens.some((t) => v.toLowerCase().includes(t));
  const oldLines: string[] = [];
  const newLines: string[] = [];
  let contiguous = false;
  let seenRemoved = false;
  let seenAddedAfterRemoved = false;
  let separated = false;
  for (const line of lines) {
    if (line.startsWith("--- ") || line.startsWith("+++ ")) continue;
    if (line.startsWith("-")) {
      if (seenAddedAfterRemoved) separated = true;
      seenRemoved = true;
      const value = line.slice(1).trim();
      if (relevant(value)) oldLines.push(value);
    } else if (line.startsWith("+")) {
      if (seenRemoved) {
        seenAddedAfterRemoved = true;
        contiguous = !separated;
      }
      const value = line.slice(1).trim();
      if (value) newLines.push(value);
    } else if (line.startsWith(" ") && seenRemoved && !seenAddedAfterRemoved) {
      // Unchanged context between removal and addition breaks a direct contiguous replacement.
    } else if (seenRemoved && !line.startsWith("@@") && !line.startsWith("diff ")) {
      separated = true;
    }
  }
  // Detect context between removal and addition explicitly.
  const idxRemove = lines.findIndex((l) => l.startsWith("-") && !l.startsWith("--- "));
  const idxAdd = lines.findIndex((l, i) => i > idxRemove && l.startsWith("+") && !l.startsWith("+++ "));
  if (idxRemove >= 0 && idxAdd > idxRemove + 1) contiguous = false;
  return { path: path ?? (pathLine ? null : null), oldLines, newLines, contiguous: contiguous && !separated };
}

export function projectSameScreenSignature(packet: ReviewPacket, publicPrompt: string): string {
  // Full review projection, original public task, and ordered visible page text. No rank/arm/query fields.
  return createHash("sha256").update(JSON.stringify({
    public_task_prompt: publicPrompt,
    project_alias: packet.project_alias,
    pages: packet.pages.map((p) => ({ page: p.page, items: p.items })),
  })).digest("hex");
}
