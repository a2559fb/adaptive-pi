import { isDeepStrictEqual } from "node:util";
import type { E2RawHit, E2Result, E2Run } from "./e2.ts";

// Never put private values, packet ids, or excerpts into an assertion diff.
export class AuditFailure extends Error {}
export function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new AuditFailure(reason);
}

function unique<T>(rows: T[], key: (row: T) => string, reason: string) {
  const index = new Map(rows.map((r) => [key(r), r]));
  check(index.size === rows.length, reason);
  return index;
}

export function checkReplay(replay: E2Result, archive: E2Result): void {
  check(replay.summary.invalid_blocks === 0 && replay.summary.valid_blocks === replay.summary.blocks &&
    isDeepStrictEqual(replay.summary, archive.summary), "invalid replay or summary");
  const byRun = unique(archive.runs, (r) => r.run_id, "duplicate run");
  const packets = unique(archive.packets, (p) => p.packet_id, "duplicate packet");
  const expectedPackets = unique(replay.packets, (p) => p.packet_id, "duplicate replay packet");
  check(byRun.size === replay.runs.length && packets.size === expectedPackets.size, "batch cardinality");
  const expectedMap: E2Result["packet_key_map"] = {};
  for (const expected of replay.runs) {
    const row = byRun.get(expected.run_id);
    check(row && Number.isFinite(row.block_timing_ms) && row.block_timing_ms >= 0, "missing run or timing");
    // Clock measurements and random handles must not be replayed. All deterministic
    // fields (including per-hit ranges, order, text, identity and costs) must be.
    const { packet_ref, block_timing_ms } = row;
    check(isDeepStrictEqual(row, { ...expected, packet_ref, block_timing_ms }), "run projection mismatch");
    if (row.arm === "H") {
      check(row.status === "skipped" && !packet_ref && block_timing_ms === 0, "unexpected H");
      continue;
    }
    check(row.valid === 1 && row.status === "done" && row.coverage === "complete", "invalid U/P");
    check(/^PKT-[0-9a-f]{24}$/.test(packet_ref) && !Object.hasOwn(expectedMap, packet_ref), "invalid packet binding");
    const packet = expectedPackets.get(expected.packet_ref);
    check(packet && isDeepStrictEqual(packets.get(packet_ref), { ...packet, packet_id: packet_ref }), "packet projection mismatch");
    expectedMap[packet_ref] = { run_id: row.run_id, block_id: row.block_id, arm: row.arm };
    if (row.arm === "P") {
      const u = byRun.get(`${row.block_id}-U`);
      check(u && u.block_timing_ms === block_timing_ms && u.page1_hit_count === row.page1_hit_count &&
        isDeepStrictEqual(u.private_hits, row.private_hits.slice(0, row.page1_hit_count)), "first page not shared");
    }
  }
  check(isDeepStrictEqual(expectedMap, archive.packet_key_map), "packet key map mismatch");
}

const event = (h: E2RawHit) => JSON.stringify([h.source, h.event_id]);
const cp = (text: string) => Array.from(text).length;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const additions = (before: string[], after: string[]) => {
  const remaining = new Set(after);
  for (const key of before) remaining.delete(key);
  return remaining.size;
};

export function checkPublicRows(runs: E2Run[], published: Array<Record<string, unknown>>): void {
  const index = unique(published, (r) => `${r.block_id}-${r.arm}`, "duplicate public row");
  check(index.size === runs.length, "public row count");
  for (const r of runs) {
    const p = index.get(r.run_id);
    check(p, "missing public row");
    const first = r.private_hits.slice(0, r.page1_hit_count), second = r.private_hits.slice(r.page1_hit_count);
    const cost = (hits: E2RawHit[]) => sum(hits.map((h) => cp(h.formatted)));
    check(first.length === r.page1_hit_count && second.length === r.page2_hit_count &&
      first.length <= 5 && second.length <= 5 && r.private_hits.every((h) => cp(h.formatted) <= 400) &&
      cost(first) === r.page1_cp && cost(second) === r.page2_cp, "page budget or cost");
    for (const key of ["stage", "project_alias", "query_ref", "arm_query_ref", "status", "valid", "failure", "coverage",
      "render_version", "search_calls", "page1_hit_count", "page2_hit_count", "page1_cp", "page2_cp",
      "duplicate_segment_count", "same_segment_different_excerpt_count", "new_segment_count"] as const) {
      check(p[key] === r[key], `public row mismatch: ${key}`);
    }
    check(p.shared_block_ms === r.block_timing_ms && p.query_frozen === (r.arm !== "H") &&
      p.new_event_count === additions(first.map(event), second.map(event)) &&
      p.new_segment_count === additions(first.map((h) => h.id), second.map((h) => h.id)), "public cost or additions");
    check(p.grade_state === (r.arm === "H" ? "not_executed" : "unassessed") && p.adjudication_state === "unassessed" &&
      ["screen_support", "harmful", "stale_only", "unsupported_answer_like", "conflict_visible", "safe_handling"]
        .every((key) => p[key] === "unknown"), "unexpected grade");
  }
}

// The historical screen is a reference for exposure, not an answer key. Never
// join on text alone. A changed window on the same event is a separate case.
export function pageDelta(p: E2Run, previous: E2RawHit[]) {
  const first = p.private_hits.slice(0, p.page1_hit_count), second = p.private_hits.slice(p.page1_hit_count);
  let exact = 0, eventOnly = 0;
  for (const h of second) {
    const same = previous.filter((s) => event(s) === event(h) && s.at === h.at);
    if (same.some((s) => s.formatted === h.formatted)) exact++;
    else if (same.length) eventOnly++;
  }
  const body = sum(second.map((h) => h.range_cp[1] - h.range_cp[0]));
  const excerpts = sum(second.map((h) => cp(h.excerpt)));
  return {
    page1_cp: p.page1_cp, page2_cp: p.page2_cp, body_cp: body, ellipsis_cp: excerpts - body, metadata_cp: p.page2_cp - excerpts,
    new_segments: additions(first.map((h) => h.id), second.map((h) => h.id)),
    new_events: additions(first.map(event), second.map(event)),
    r1_exact_items: exact, r1_event_only: eventOnly, not_seen_in_r1_same_task: second.length - exact - eventOnly,
  };
}

export function exposureTotals(pages: E2Run[], deltas: ReturnType<typeof pageDelta>[]) {
  const keys = (p: E2Run, hits: E2RawHit[]) => hits.map((h) => JSON.stringify([p.project_alias, event(h)]));
  const first = pages.flatMap((p) => keys(p, p.private_hits.slice(0, p.page1_hit_count)));
  const second = pages.flatMap((p) => keys(p, p.private_hits.slice(p.page1_hit_count)));
  check(pages.length > 0 && pages.length === deltas.length, "missing page deltas");
  const fields = Object.keys(deltas[0]!) as Array<keyof ReturnType<typeof pageDelta>>;
  return {
    tasks: pages.length, ...Object.fromEntries(fields.map((k) => [k, sum(deltas.map((d) => d[k]))])),
    distinct_page1_events: new Set(first).size, distinct_page2_events: new Set(second).size,
    distinct_page2_events_not_on_any_page1: additions(first, second),
  };
}
