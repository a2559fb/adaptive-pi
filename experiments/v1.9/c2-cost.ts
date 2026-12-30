// Retrospective, local-only accounting. JS string offsets match the C2 logger's
// text.length / slice(0, 4000); they are not tokens, code points or bytes.
export class CostAuditFailure extends Error {}
export function requireMatch(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new CostAuditFailure(reason);
}

interface Call {
  type: "tool_call"; id: string; name: string; ts_ms: number; blocked_by_protocol: boolean;
  args: { path?: string; offset?: number; limit?: number };
}
interface Result {
  type: "tool_result"; id: string; name: string; ts_ms: number; is_error: boolean;
  text_head: string; text_len: number;
}
interface Turn { start: number; end: number; input: number; output: number; cache: number }
interface Action {
  toolCallId: string; toolName: string; status: string; executed: boolean; reads: { kind: string; id: string }[];
}

// Attribute to the next request only when the whole call/result fits a single
// inter-turn interval. Calls can finish out of order, and share a consumer.
export function pairTools(turns: Turn[], records: (Call | Result)[], actions: Action[]) {
  const trace = new Map(actions.map((a) => [a.toolCallId, a]));
  requireMatch(trace.size === actions.length && records.length === 2 * trace.size, "action cardinality");
  const pending = new Map<string, Call>();
  const paired = [];
  let last = -Infinity;
  for (const r of records) {
    requireMatch(r.id && Number.isSafeInteger(r.ts_ms) && r.ts_ms >= last, "invalid tool timeline");
    last = r.ts_ms;
    const a = trace.get(r.id);
    requireMatch(a?.executed && a.toolName === r.name, "tool/action mismatch");
    if (r.type === "tool_call") {
      requireMatch(!pending.has(r.id) && r.blocked_by_protocol === false, "duplicate or blocked call");
      pending.set(r.id, r);
      continue;
    }
    const call = pending.get(r.id);
    requireMatch(call && r.type === "tool_result" && typeof r.is_error === "boolean" &&
      a.status === (r.is_error ? "failed" : "completed") && Number.isSafeInteger(r.text_len) && r.text_len >= 0 &&
      typeof r.text_head === "string" && r.text_head.length === Math.min(4000, r.text_len), "invalid tool result");
    if (r.name === "read") {
      requireMatch(!r.is_error && a.reads.length === 1 && a.reads[0]!.kind === "file" &&
        a.reads[0]!.id === call.args.path, "read receipt mismatch");
    }
    const matches = turns.flatMap((turn, i) => i > 0 && turns[i - 1]!.end <= call.ts_ms &&
      r.ts_ms <= turn.start ? [i] : []);
    requireMatch(matches.length === 1, "ambiguous consumer");
    paired.push({ call, result: r, consumer: matches[0]! });
    pending.delete(r.id);
    trace.delete(r.id);
  }
  requireMatch(!pending.size && !trace.size, "unmatched tool call");
  return paired;
}

type Pair = ReturnType<typeof pairTools>[number];
interface Span { path: string; start: number; end: number }

export function alignRead(text: string, args: Call["args"], result: Pick<Result, "text_head" | "text_len">) {
  const { path, offset = 1, limit } = args;
  if (!path || !Number.isSafeInteger(offset) || offset < 1 ||
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0))) return null;
  const lines = text.split("\n"), first = offset - 1;
  if (first >= lines.length) return null;
  const until = limit === undefined ? lines.length : Math.min(first + limit, lines.length);
  const body = lines.slice(first, until).join("\n");
  // Only accept the unambiguous non-truncated Pi text format. A second layer
  // of truncation (the 4,000-unit logger cap) is handled separately below.
  if (!body || until - first > 2000 || Buffer.byteLength(body) > 50 * 1024) return null;
  const displayed = until === lines.length ? body :
    `${body}\n\n[${lines.length - until} more lines in file. Use offset=${until + 1} to continue.]`;
  if (displayed.length !== result.text_len || displayed.slice(0, 4000) !== result.text_head) return null;
  const start = lines.slice(0, first).reduce((n, line) => n + line.length + 1, 0);
  return {
    observed: { path, start, end: start + Math.min(body.length, result.text_head.length) },
    snapshot: { path, start, end: start + body.length },
  };
}

// Union of half-open source intervals. Gaps and the separators between two
// disjoint reads are not counted as exposure.
function unionLength(spans: Span[]) {
  const endByFile = new Map<string, number>();
  let units = 0;
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const end = endByFile.get(s.path) ?? 0;
    units += Math.max(0, s.end - Math.max(s.start, end));
    endByFile.set(s.path, Math.max(end, s.end));
  }
  return units;
}

export function measure(spans: Span[]) {
  const seen = new Set<string>();
  let total = 0, unique = 0, disjoint = 0, partial = 0, full = 0;
  for (const [i, s] of spans.entries()) {
    const width = s.end - s.start, next = unionLength(spans.slice(0, i + 1));
    const added = next - unique;
    if (seen.has(s.path)) {
      if (added === width) disjoint++;
      else if (added === 0) full++;
      else partial++;
    }
    total += width;
    unique = next;
    seen.add(s.path);
  }
  return { total, unique, repeated: total - unique, distinct_paths: seen.size, disjoint, partial, full };
}

export function intersection(a: Span[], b: Span[]) {
  return unionLength(a) + unionLength(b) - unionLength([...a, ...b]);
}

export function readExposure(pairs: Pair[], load: (path: string) => string) {
  const reads = pairs.filter((p) => p.call.name === "read");
  const edits = pairs.filter((p) => ["edit", "write"].includes(p.call.name));
  const cutoff = Math.min(...edits.map((p) => p.call.ts_ms));
  const observed: Span[] = [], snapshot: Span[] = [];
  let afterEdit = 0, editedPath = 0, unknown = 0, headClipped = 0;
  for (const { call, result } of reads) {
    if (result.ts_ms >= cutoff) {
      afterEdit++;
      if (edits.some((e) => e.result.ts_ms < call.ts_ms && !e.result.is_error && e.call.args.path === call.args.path)) editedPath++;
      continue;
    }
    const aligned = call.args.path && alignRead(load(call.args.path), call.args, result);
    if (!aligned) { unknown++; continue; }
    if (aligned.observed.end !== aligned.snapshot.end) headClipped++;
    observed.push(aligned.observed);
    snapshot.push(aligned.snapshot);
  }
  return {
    // These two arrays contain local paths. Only publish the metrics object.
    observed, snapshot,
    metrics: {
      reads: reads.length, returned_units: reads.reduce((n, p) => n + p.result.text_len, 0),
      after_first_edit: afterEdit, after_same_path_edit: editedPath, unaligned: unknown,
      aligned: observed.length, clipped_bodies: headClipped,
      observed: measure(observed), snapshot: measure(snapshot),
    },
  };
}

export function receiptInputs(turns: Turn[], pairs: Pair[]) {
  const receipts = pairs.filter((p) => ["spawn_agent", "wait_agents"].includes(p.call.name));
  const consumers = new Set(receipts.map((p) => p.consumer));
  return [...consumers].sort((a, b) => a - b).map((i) => ({
    request: i + 1, input: turns[i]!.input,
    spawn: receipts.some((p) => p.consumer === i && p.call.name === "spawn_agent"),
    wait: receipts.some((p) => p.consumer === i && p.call.name === "wait_agents"),
    other_tools: pairs.filter((p) => p.consumer === i && !receipts.includes(p)).length,
  }));
}

export interface MatchedCost {
  delegated: number; solo: number; receipts: ReturnType<typeof receiptInputs>;
}

/** A deliberately generous ledger credit, not a simulation of a shorter prompt. */
export function price(pairs: MatchedCost[], scope: "none" | "wait" | "both") {
  const credit = pairs.map((p) => p.receipts.reduce((n, r) =>
    n + (scope === "both" || (scope === "wait" && r.wait) ? r.input : 0), 0));
  const delta = pairs.map((p, i) => p.delegated - credit[i]! - p.solo);
  const solo = pairs.reduce((n, p) => n + p.solo, 0);
  const gap = delta.reduce((n, d) => n + d, 0);
  return {
    pairs: pairs.length, credit: credit.reduce((n, v) => n + v, 0), solo, adjusted: solo + gap,
    gap_to_parity: gap, gap_to_10pct: solo + gap - Math.floor(9 * solo / 10),
    cheaper_tasks: delta.filter((d) => d < 0).length,
    leave_one_out_gaps: delta.map((d) => gap - d),
  };
}
