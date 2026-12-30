import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { alignRead, intersection, measure, pairTools, price, readExposure, receiptInputs, type MatchedCost } from "./c2-cost.ts";

const span = (start: number, end: number, path = "file") => ({ path, start, end });
const capture = (text: string) => ({ text_head: text.slice(0, 4000), text_len: text.length });

it("counts the union at source positions, not repeated paths or pairwise sums", () => {
  const ranges = [span(4, 8), span(0, 4), span(1, 9), span(2, 6), span(4, 8, "other")];
  assert.deepEqual(measure(ranges), {
    total: 24, unique: 13, repeated: 11, distinct_paths: 2, disjoint: 1, partial: 1, full: 1,
  });
  assert.equal(intersection(ranges, [span(6, 10), span(6, 8), span(0, 4, "other")]), 3);
});

it("keeps only source units, excluding continuation notices, with an explicit UTF-16 head bound", () => {
  const text = "abc\n🙃中\nnext";
  const result = capture("🙃中\n\n[1 more lines in file. Use offset=3 to continue.]");
  const range = { path: "file", offset: 2, limit: 1 };
  assert.deepEqual(alignRead(text, range, result)?.observed, span(4, 7));
  assert.equal(alignRead(text.replace("中", "文"), range, result), null);
  assert.equal(alignRead(text, { ...range, offset: 5 }, result), null);
  assert.equal(alignRead(text, range, { ...result, text_len: 2 }), null);
  const long = "z".repeat(3999) + "🙃";
  assert.deepEqual(alignRead(long, { path: "file" }, capture(long)), {
    observed: span(0, 4000), snapshot: span(0, 4001),
  });
  assert.equal(alignRead("z".repeat(52000), { path: "file" }, capture("z".repeat(52000))), null);
});

const turns = [
  { start: 0, end: 10, input: 7, output: 3, cache: 0 },
  { start: 20, end: 30, input: 12, output: 2, cache: 6 },
];
function fixture(names: string[]) {
  const calls = names.map((name, i) => ({ type: "tool_call" as const, id: String(i), name, ts_ms: 11 + 2 * i,
    args: { path: "file" }, blocked_by_protocol: false }));
  const results = calls.map(({ name, id, ts_ms }) => ({ type: "tool_result" as const, id, name, ts_ms: ts_ms + 1,
    is_error: false, ...capture("text") }));
  const actions = calls.map(({ name, id }) => ({ toolCallId: id, toolName: name, status: "completed", executed: true,
    reads: name === "read" ? [{ kind: "file", id: "file" }] : [] }));
  return { records: calls.flatMap((c, i) => [c, results[i]!]), actions };
}

it("does not recover post-edit reads from the initial snapshot", () => {
  const { records, actions } = fixture(["read", "edit", "read"]);
  let opens = 0;
  const { metrics } = readExposure(pairTools(turns, records, actions), () => { opens++; return "text"; });
  assert.equal(opens, 1);
  assert.equal(metrics.after_first_edit, 1);
  assert.equal(metrics.after_same_path_edit, 1);
  assert.equal(metrics.observed.repeated, 0);
});

it("rejects missing, misbound, or unconsumed receipts", () => {
  const { records, actions } = fixture(["read"]);
  assert.throws(() => pairTools(turns, records.slice(1), actions), /cardinality/);
  assert.throws(() => pairTools(turns, records, [{ ...actions[0]!, reads: [] }]), /receipt mismatch/);
  assert.throws(() => pairTools(turns.slice(0, 1), records, actions), /ambiguous consumer/);
  records[1]!.id = "wrong";
  assert.throws(() => pairTools(turns, records, actions), /action mismatch/);
});

it("credits a mixed receipt turn only once and accounts for a non-integral 10% threshold", () => {
  const { records, actions } = fixture(["spawn_agent", "wait_agents", "read"]);
  const receipts = receiptInputs(turns, pairTools(turns, records, actions));
  assert.deepEqual(receipts, [{ request: 2, input: 12, spawn: true, wait: true, other_tools: 1 }]);
  const pair = { delegated: 102, solo: 101, receipts };
  assert.equal(price([pair], "both").credit, 12);
  assert.equal(price([pair], "wait").gap_to_10pct, 0);
  assert.equal(price([{ ...pair, delegated: 103 }], "both").gap_to_10pct, 1);
  const tie = price([pair, { ...pair, solo: 90 }], "both");
  assert.equal(tie.cheaper_tasks, 1);
  assert.deepEqual(tie.leave_one_out_gaps, [0, -11]);
});

it("reconciles all published task and cost denominators without private input", () => {
  const load = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const old = load("../data/v1.6/c2-results.json"), payload = load("../data/v1.7/c2-payload-audit.json");
  const audit = load("../data/v1.9/c2-read-cost.json");
  const plan = readFileSync(new URL("../../docs/v1.9-c2-read-cost-plan.md", import.meta.url));
  assert.equal(audit.plan_sha256, createHash("sha256").update(plan).digest("hex"));
  assert.equal(audit.archived_verdict, old.screening_gate.verdict);
  assert.equal(audit.runs.length, 12);
  const costs: MatchedCost[] = [];
  for (const task of ["U1", "U2", "U3", "U4"]) {
    for (const arm of ["C2-V1", "C2-V2", "C2-V3"]) {
      const rows = audit.runs.filter((r: { task: string; arm: string }) => r.task === task && r.arm === arm);
      assert.equal(rows.length, 1);
      const row = rows[0], legacy = payload.by_task[task][arm], ref = old.per_task[task].by_arm[arm];
      assert.equal(row.input + row.output, ref.strong_io);
      assert.equal(row.usage_complete, ref.usage_complete);
      assert.equal(row.root_cache_read, ref.root_cache_read);
      assert.equal(row.root_cache_read + row.reported_flash_cache_read, row.reported_team_cache_read);
      assert.equal(row.returned_units, legacy.read_result_total_chars);
      assert.equal(row.aligned + row.unaligned + row.after_first_edit, legacy.read_calls);
      for (const mode of ["observed", "snapshot"]) {
        const m = row[mode];
        assert.equal(m.unique + m.repeated, m.total);
        assert.equal(m.disjoint + m.full + m.partial + m.distinct_paths, row.aligned);
      }
      if (arm === "C2-V2") costs.push({ delegated: ref.strong_io, solo: old.per_task[task].S_V3, receipts: row.receipts });
    }
  }
  for (const arm of ["C2-V1", "C2-V2", "C2-V3"]) {
    const rows = audit.runs.filter((row: { arm: string }) => row.arm === arm);
    for (const mode of ["observed", "snapshot"]) {
      for (const [key, total] of Object.entries(audit.by_arm[arm][mode])) {
        assert.equal(rows.reduce((n: number, r: Record<string, Record<string, number>>) => n + r[mode]![key]!, 0), total);
      }
    }
  }
  for (const scope of ["none", "wait", "both"] as const) {
    assert.deepEqual(price(costs, scope), audit.next_input_credits[scope]);
    assert.deepEqual(price(costs.filter((_, i) => i !== 2), scope), audit.excluding_u3[scope]);
  }
});
