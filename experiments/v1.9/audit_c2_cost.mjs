// node experiments/v1.9/audit_c2_cost.mjs ../adaptive-pi-experiments/rounds/v1.6/c2
// Never execute archived scripts, commands or tool calls, nor load the final worktree as source.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CostAuditFailure, requireMatch as check, pairTools, readExposure, intersection, receiptInputs, price } from "./c2-cost.ts";

const read = (p) => readFileSync(p, "utf8");
const json = (p) => JSON.parse(read(p));
const jsonl = (p) => read(p).trimEnd().split("\n").map((s) => JSON.parse(s));
const sum = (rows, field) => rows.reduce((n, r) => n + r[field], 0);
const tasks = ["U1", "U2", "U3", "U4"], arms = ["C2-V1", "C2-V2", "C2-V3"];
const projectDirs = { P: "P_taskgraph", Q: "Q_pc" };
const levels = ["observed", "snapshot"];

function git(dir, ...args) {
  return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "-C", dir, ...args], {
    env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
}
const tree = (dir) => git(dir, "rev-parse", "--verify", "HEAD^{tree}").trim();

function frozenTree(dir) {
  const id = tree(dir), files = new Map();
  function load(path) {
    check(/^[A-Za-z0-9_./-]+$/.test(path) && path.split("/").every((s) => s && s !== "." && s !== ".."), "invalid read path");
    if (!files.has(path)) {
      const entry = git(dir, "ls-tree", "-z", id, "--", path);
      const match = /^100(?:644|755) blob ([0-9a-f]+)\t([^\0]+)\0$/.exec(entry);
      check(match && match[2] === path, "not a regular file in frozen snapshot");
      files.set(path, git(dir, "cat-file", "blob", match[1]));
    }
    return files.get(path);
  }
  return { id, load };
}

function meter(events, trace, reference, model) {
  const requests = trace.filter((t) => t.type === "root_request");
  const billed = trace.filter((t) => t.type === "root_inference");
  check(requests.length === reference.root_requests && events.length === 2 * requests.length && billed.length === requests.length &&
    new Set(billed.map((b) => b.spanId)).size === billed.length, "request count");
  const turns = billed.map((b, i) => {
    const start = events[2 * i], end = events[2 * i + 1];
    check(start.type === "provider_request" && start.req_num === i + 1 && start.model === model &&
      end.type === "assistant_end" && end.model === model && !end.errorMessage &&
      b.status === "completed" && b.resourceId === model && b.spanId === requests[i].metadata.inferenceSpanId,
      "request identity");
    for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
      check(Number.isSafeInteger(end[key]) && end[key] >= 0 && b.usage[`${key}Tokens`] === end[key], "trace usage mismatch");
    }
    check(end.cacheWrite === 0, "unaccounted cache write");
    return { start: Date.parse(start.at), end: Date.parse(end.at), input: end.input, output: end.output, cache: end.cacheRead };
  });
  check(turns.every((t, i) => t.start <= t.end && (!i || t.start >= turns[i - 1].end)), "request order");
  check(sum(turns, "input") === reference.root_in && sum(turns, "output") === reference.root_out &&
    sum(turns, "cache") === reference.root_cache_read && sum(turns, "input") + sum(turns, "output") === reference.strong_io,
    "root ledger mismatch");
  return turns;
}

function analyzeRun(root, manifest, snapshot, plan, reference, legacy) {
  const { task_id, arm, project, order_in_block } = plan;
  const name = `${String(order_in_block).padStart(2, "0")}_${task_id}_${arm}`;
  check(name === legacy.run_dir && order_in_block === reference.order_in_block, "schedule mismatch");
  const run = join(root, "runs", name), summary = json(join(run, "summary.json"));
  check(Object.entries(plan).every(([k, v]) => summary[k] === v) && summary.snapshot_ref === manifest.projects[project].snapshot_ref &&
    summary.strong_io === reference.strong_io && summary.flash_io === reference.flash_io && summary.usage_complete === reference.usage_complete &&
    summary.root_requests === reference.root_requests && summary.blocked_side_channels === 0 && !summary.timed_out, "run metadata");
  check(tree(join(run, "work")) === snapshot.id, "snapshot tree mismatch");
  const trace = jsonl(join(run, "trace.jsonl"));
  const turns = meter(jsonl(join(run, "events.jsonl")), trace, reference, manifest.root_model);
  // The old CSV's cache_read is a team total, unlike the per-arm JSON's root_cache_read.
  const children = trace.filter((t) => t.type === "agent" && t.status === "completed").map((t) => t.usage);
  check(children.length === Number(arm === "C2-V2") &&
    sum(children, "inputTokens") + sum(children, "outputTokens") === summary.flash_io &&
    sum(children, "cacheReadTokens") + sum(turns, "cache") === summary.cache_read, "child or team ledger mismatch");
  const actions = trace.filter((r) => r.type === "action").map((r) => r.metadata);
  const pairs = pairTools(turns, jsonl(join(run, "tool-calls.jsonl")), actions);
  check(pairs.length === reference.tool_calls, "tool count");
  const waits = pairs.filter((p) => p.call.name === "wait_agents");
  const spawns = pairs.filter((p) => p.call.name === "spawn_agent");
  check(waits.length === Number(arm === "C2-V2") && spawns.length === waits.length &&
    [...waits, ...spawns].every((p) => !p.result.is_error), "coordination calls");
  const reads = pairs.filter((p) => p.call.name === "read");
  const exposure = readExposure(pairs, snapshot.load), m = exposure.metrics;
  check(reads.length === reference.root_reads && reads.length === legacy.read_calls &&
    m.returned_units === legacy.read_result_total_chars && new Set(reads.map((p) => p.call.args.path)).size === legacy.unique_read_paths,
    "legacy read totals");
  let waitTiming = null;
  if (waits.length) {
    const w = waits[0];
    check(w.result.text_len === legacy.wait_results[0].total_return_chars &&
      reads.filter((p) => p.call.ts_ms < w.call.ts_ms).length === legacy.pre_wait_reads &&
      reads.filter((p) => p.call.ts_ms >= w.call.ts_ms).length === legacy.post_wait_reads, "legacy wait timeline");
    waitTiming = {
      earlier_batch: reads.filter((p) => p.consumer < w.consumer).length,
      same_batch: reads.filter((p) => p.consumer === w.consumer).length,
      later_batch: reads.filter((p) => p.consumer > w.consumer).length,
    };
  }
  const row = {
    task: task_id, arm, requests: turns.length, tools: pairs.length, input: sum(turns, "input"), output: sum(turns, "output"),
    root_cache_read: sum(turns, "cache"), reported_flash_cache_read: sum(children, "cacheReadTokens"),
    reported_team_cache_read: summary.cache_read, reported_flash_io: summary.flash_io, usage_complete: summary.usage_complete,
    receipts: receiptInputs(turns, pairs), read_batches_vs_wait: waitTiming, ...m,
  };
  return { exposure, row };
}

function totals(rows) {
  const fields = ["requests", "tools", "input", "output", "root_cache_read", "reported_flash_cache_read",
    "reported_team_cache_read", "reported_flash_io", "reads", "returned_units", "after_first_edit",
    "after_same_path_edit", "unaligned", "aligned", "clipped_bodies"];
  const out = Object.fromEntries(fields.map((f) => [f, sum(rows, f)]));
  for (const level of levels) {
    out[level] = Object.fromEntries(Object.keys(rows[0][level]).map((k) => [k, sum(rows.map((r) => r[level]), k)]));
  }
  return out;
}

function main(root) {
  check(root, "expected C2 archive directory");
  const plan = read(new URL("../../docs/v1.9-c2-read-cost-plan.md", import.meta.url));
  const archive = json(new URL("../data/v1.6/c2-results.json", import.meta.url));
  const legacy = json(new URL("../data/v1.7/c2-payload-audit.json", import.meta.url));
  const manifest = json(join(root, "c2_manifest.json"));
  check(manifest.schedule.length === 12 && manifest.adaptive_pi_commit.startsWith("8bd1334") &&
    `${manifest.root_model}@${manifest.thinking_level}` === archive.root_model, "manifest mismatch");
  const trees = Object.fromEntries(Object.entries(projectDirs).map(([id, dir]) => [id, frozenTree(join(root, "snapshots", dir))]));
  const rows = [], comparisons = [], costs = [];
  for (const task of tasks) {
    const info = archive.per_task[task];
    const result = {};
    for (const arm of arms) {
      const scheduled = manifest.schedule.filter((r) => r.arm === arm && r.task_id === task);
      check(scheduled.length === 1 && scheduled[0].project === info.project && scheduled[0].kind === info.kind, "missing scheduled cell");
      const cell = analyzeRun(root, manifest, trees[info.project], scheduled[0], info.by_arm[arm], legacy.by_task[task][arm]);
      rows.push(cell.row);
      result[arm] = cell;
    }
    const v2 = result["C2-V2"], v3 = result["C2-V3"];
    const comparison = { task, extra_input: v2.row.input - v3.row.input, extra_output: v2.row.output - v3.row.output };
    for (const level of levels) {
      comparison[`${level}_shared`] = intersection(v2.exposure[level], v3.exposure[level]);
    }
    comparisons.push(comparison);
    costs.push({ delegated: v2.row.input + v2.row.output, solo: v3.row.input + v3.row.output, receipts: v2.row.receipts });
  }
  const byArm = Object.fromEntries(arms.map((arm) => [arm, totals(rows.filter((r) => r.arm === arm))]));
  for (const arm of arms) check(byArm[arm].input + byArm[arm].output === archive.totals_strong_io[arm], "arm totals");
  const scenarios = (pairs) => Object.fromEntries(["none", "wait", "both"].map((s) => [s, price(pairs, s)]));
  return {
    schema: "v1.9-c2-read-cost-1", plan_sha256: createHash("sha256").update(plan).digest("hex"),
    model_requests: 0, units: "UTF-16 for read spans; provider-reported root I+O for ledger",
    by_arm: byArm, paired_v2_minus_v3: comparisons, next_input_credits: scenarios(costs),
    excluding_u3: scenarios(costs.filter((_, i) => tasks[i] !== "U3")), runs: rows,
    archived_verdict: archive.screening_gate.verdict, production_default_change: false,
  };
}
try {
  console.log(JSON.stringify(main(process.argv[2]), null, 2));
} catch (error) {
  console.error("C2 audit blocked:", error instanceof CostAuditFailure ? error.message : "local input or runtime error");
  process.exitCode = 1;
}
