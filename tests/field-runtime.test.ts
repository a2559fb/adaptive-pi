import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { FieldRuntime, type FieldRuntimeContext } from "../src/field/runtime.ts";
import { parseFieldTemplate } from "../src/field/store.ts";
import { ArtifactStore } from "../src/context/context-pack.ts";

const REPO = resolve(import.meta.dirname, "..");

it("v1.5.1 runtime: prepare -> start -> task -> terminal -> report, feedback and safe seal", () => {
  const base = mkdtempSync(join(tmpdir(), "field-runtime-"));
  const project = join(base, "project");
  mkdirSync(project);
  const studiesRoot = join(base, "studies");
  const ctx: FieldRuntimeContext = { studiesRoot, projectBinding: "proj", projectRoot: project };
  const templatePath = join(base, "template.json");
  const raw = readFileSync(join(REPO, "experiments/manifests/adaptive-pi-v1.5-field.yaml"), "utf8");
  const tpl = parseFieldTemplate(raw);
  tpl.scope.project_allowlist = ["proj"];
  tpl.feedback.enabled = true;
  writeFileSync(templatePath, JSON.stringify(tpl));
  const runtime = new FieldRuntime({ now: () => new Date("2026-12-21T00:00:00Z") });
  try {
    assert.equal(runtime.start(ctx).started, false);
    assert.equal(runtime.prepare(ctx, templatePath).prepared, true);
    const started = runtime.start(ctx);
    assert.equal(started.started, true, JSON.stringify(started));
    const cycleId = started.cycle_id as string;
    const cycleDir = started.cycle_dir as string;
    // 21 natural intakes: only first 20 get runs; 21st returns allowed false without files.
    for (let i = 1; i <= 20; i += 1) {
      const intake = runtime.beginTask(ctx, { sessionId: "s1", model: "USTC/deepseek-flash", effort: "low" });
      assert.equal(intake.allowed, true, JSON.stringify(intake));
      const taskId = intake.taskId!;
      const runId = runtime.activeRunId!;
      assert.ok(runtime.sink.runId === runId);
      const now = String(1_000 + i);
      runtime.sink.record({ taskId, runId, branchId: "root", seq: 1, clockDomain: "mock", monotonicMs: 1,
        eventKind: "task_open", source: "field_observation", project: "proj",
        model: "USTC/deepseek-flash", effort: "low", declaredChecks: [], authorized: true });
      runtime.sink.record({ taskId, runId, branchId: "root", seq: 2, clockDomain: "mock", monotonicMs: 2,
        eventKind: "task_terminal", status: i === 4 ? "cancelled" : "pass" });
      runtime.onTerminal(ctx, taskId, i === 4 ? "cancelled" : "pass");
      void now;
    }
    const extra = runtime.beginTask(ctx, { sessionId: "s1", model: "USTC/deepseek-flash", effort: "low" });
    assert.equal(extra.allowed, false);
    assert.equal(extra.reason, "quota_reached");
    assert.equal(existsSync(join(cycleDir, "runs", "nonexistent")), false);
    // Feedback command default target in a session with 20 terminal tasks is ambiguous.
    process.env.ADAPTIVE_PI_FEEDBACK_ENABLED = "1";
    const ambiguous = runtime.feedback(ctx, ["good"], "s1");
    assert.equal(ambiguous.ok, false);
    assert.ok((ambiguous.reasons as string[]).includes("target_ambiguous_or_missing"));
    const status = runtime.status(ctx);
    assert.equal(status.enrolled, 20);
    assert.equal(status.state, "draining");
    assert.equal(status.this_process_collector, true);
    // Stop -> seal -> independent report: 20 enrolled = 19 verified + 1 partial (cancelled).
    assert.equal(runtime.stop(ctx, "user_stop").stopped, true);
    const sealed = runtime.seal(ctx);
    assert.equal(sealed.sealed, true, JSON.stringify(sealed));
    const outJson = join(base, "summary.json");
    const outMd = join(base, "report.md");
    const reportResult = runtime.report(cycleDir, outJson, outMd);
    assert.equal(reportResult.available, true, JSON.stringify(reportResult));
    const report = reportResult.report as Record<string, any>;
    assert.equal(report.counts.enrolled, 20);
    assert.equal(report.counts.verified, 19);
    assert.equal(report.counts.partial, 1);
    assert.equal(report.formula_check.ok, true);
    assert.equal(report.resources.pure_flash_cycle, true);
    assert.equal(report.resources.astra_savings_ratio, "N/A");
    assert.equal(report.provisional, false);
  } finally { delete process.env.ADAPTIVE_PI_FEEDBACK_ENABLED; runtime.close(); rmSync(base, { recursive: true, force: true }); }
});

it("v1.5.1: disabled artifacts never create files in an unsafe workspace", () => {
  const base = mkdtempSync(join(tmpdir(), "field-safe-"));
  try {
    const artifacts = new ArtifactStore(join(base, "would-be-inside"), { disabled: true });
    const ref = artifacts.writeTextArtifact({ kind: "report", filename: "x.json", content: "secret" });
    assert.equal(existsSync(join(base, "would-be-inside")), false);
    assert.equal(ref.kind, "report");
  } finally { rmSync(base, { recursive: true, force: true }); }
});
