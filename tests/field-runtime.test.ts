import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

it("v1.5.1 regression: YAML template starts cleanly, resume enforces scope/state/liveness, and feedback works after restart", () => {
  const base = mkdtempSync(join(tmpdir(), "field-regress-"));
  const project = join(base, "project");
  const otherProject = join(base, "other-project");
  mkdirSync(project);
  mkdirSync(otherProject);
  const studiesRoot = join(base, "studies");
  const ctx: FieldRuntimeContext = { studiesRoot, projectBinding: "proj", projectRoot: project };
  const wrongProjectCtx: FieldRuntimeContext = { studiesRoot, projectBinding: "other", projectRoot: project };
  const wrongRootCtx: FieldRuntimeContext = { studiesRoot, projectBinding: "proj", projectRoot: otherProject };

  // Keep native YAML syntax (do not JSON.stringify) to verify YAML templates survive prepare -> start.
  const yamlRaw = readFileSync(join(REPO, "experiments/manifests/adaptive-pi-v1.5-field.yaml"), "utf8")
    .replace("project_allowlist: []", "project_allowlist:\n    - proj")
    .replace("feedback:\n  enabled: false", "feedback:\n  enabled: true");
  const yamlPath = join(base, "template.yaml");
  writeFileSync(yamlPath, yamlRaw, "utf8");

  let clock = new Date("2026-12-21T00:00:00Z");
  const rt1 = new FieldRuntime({ now: () => clock });
  const rt2 = new FieldRuntime({ now: () => clock });
  const rt3 = new FieldRuntime({ now: () => clock });
  try {
    const prep = rt1.prepare(ctx, yamlPath);
    assert.equal(prep.prepared, true, JSON.stringify(prep));
    const started = rt1.start(ctx);
    assert.equal(started.started, true, JSON.stringify(started));
    const cycleId = started.cycle_id as string;

    const intake = rt1.beginTask(ctx, { sessionId: "s1", model: "USTC/deepseek-flash", effort: "low" });
    assert.equal(intake.allowed, true, JSON.stringify(intake));
    const taskId = intake.taskId!;
    rt1.onTerminal(ctx, taskId, "pass");
    rt1.close();

    // Cross-restart /feedback lookup from control.sqlite without in-memory active/lastCycleId.
    process.env.ADAPTIVE_PI_FEEDBACK_ENABLED = "1";
    const fb = rt2.feedback(ctx, ["good", "task", taskId], "s2");
    assert.equal(fb.ok, true, JSON.stringify(fb));
    assert.equal(fb.verdict, "good");

    // Resume rejects project mismatch, root mismatch, and legacy observer config.
    const badProj = rt2.resume(wrongProjectCtx, cycleId, { confirmPreviousEnded: true });
    assert.equal(badProj.resumed, false);
    assert.ok((badProj.reasons as string[]).includes("project_switch_rejected"));

    const badRoot = rt2.resume(wrongRootCtx, cycleId, { confirmPreviousEnded: true });
    assert.equal(badRoot.resumed, false);
    assert.ok((badRoot.reasons as string[]).includes("root_mismatch"));

    process.env.ADAPTIVE_PI_V143_OBSERVER_FILE = "/tmp/legacy.jsonl";
    const legacyRefused = rt2.resume(ctx, cycleId, { confirmPreviousEnded: true });
    assert.equal(legacyRefused.resumed, false);
    assert.ok((legacyRefused.reasons as string[]).includes("legacy_observer_config_present"));
    delete process.env.ADAPTIVE_PI_V143_OBSERVER_FILE;

    // Resume refuses automatic takeover if previous owner PID is alive (use parent PID, guaranteed live & != process.pid).
    const db = new DatabaseSync(join(studiesRoot, "control.sqlite"));
    db.prepare("UPDATE cycles SET owner = ? WHERE cycle_id = ?").run(`owner:${process.ppid}:live-peer`, cycleId);
    const liveRefused = rt2.resume(ctx, cycleId);
    assert.equal(liveRefused.resumed, false);
    assert.ok((liveRefused.reasons as string[]).includes("previous_owner_still_alive"));

    // Auto-resume succeeds when previous owner PID is no longer alive.
    db.prepare("UPDATE cycles SET owner = ? WHERE cycle_id = ?").run("owner:999999:dead-peer", cycleId);
    db.close();
    const autoResumed = rt2.resume(ctx, cycleId);
    assert.equal(autoResumed.resumed, true, JSON.stringify(autoResumed));
    assert.equal(autoResumed.generation, 2);

    // Stopped cycle cannot be resumed.
    assert.equal(rt2.stop(ctx, "manual_stop").stopped, true);
    const stoppedResume = rt2.resume(ctx, cycleId, { confirmPreviousEnded: true });
    assert.equal(stoppedResume.resumed, false);
    assert.ok((stoppedResume.reasons as string[]).includes("cannot_resume:stopped"));

    // Seal and confirm a fresh runtime after seal does not get stuck on cycle_sealed.
    assert.equal(rt2.seal(ctx).sealed, true);
    const afterSeal = rt3.feedback(ctx, ["good"], "s3");
    assert.equal(afterSeal.ok, false);
    assert.ok((afterSeal.reasons as string[]).includes("no_research_cycle"));
  } finally {
    delete process.env.ADAPTIVE_PI_FEEDBACK_ENABLED;
    delete process.env.ADAPTIVE_PI_V143_OBSERVER_FILE;
    rt1.close();
    rt2.close();
    rt3.close();
    rmSync(base, { recursive: true, force: true });
  }
});

it("v1.5.1 hotfix: cross-restart seal after stop/expire, recoverable sealing, manifest guard, and close_receipt_digest check", () => {
  const base = mkdtempSync(join(tmpdir(), "field-hotfix-"));
  const project = join(base, "project");
  mkdirSync(project);
  const studiesRoot = join(base, "studies");
  const ctx: FieldRuntimeContext = { studiesRoot, projectBinding: "proj", projectRoot: project };
  const yamlRaw = readFileSync(join(REPO, "experiments/manifests/adaptive-pi-v1.5-field.yaml"), "utf8")
    .replace("project_allowlist: []", "project_allowlist:\n    - proj");
  const yamlPath = join(base, "template.yaml");
  writeFileSync(yamlPath, yamlRaw, "utf8");
  let now = new Date("2026-12-21T00:00:00Z");
  const rt1 = new FieldRuntime({ now: () => now });
  const rt2 = new FieldRuntime({ now: () => now });
  const rt3 = new FieldRuntime({ now: () => now });
  const rt4 = new FieldRuntime({ now: () => now });
  try {
    // Scenario A: stop -> restart -> independent seal + repeated seal returns directory.
    assert.equal(rt1.prepare(ctx, yamlPath).prepared, true);
    const s1 = rt1.start(ctx);
    assert.equal(s1.started, true);
    const c1 = s1.cycle_id as string;
    const c1Dir = s1.cycle_dir as string;
    const t1 = rt1.beginTask(ctx, { sessionId: "s1", model: "USTC/deepseek-flash", effort: "low" });
    assert.equal(t1.allowed, true);
    const runId1 = rt1.activeRunId!;
    rt1.sink.record({ taskId: t1.taskId!, runId: runId1, branchId: "root", seq: 1, clockDomain: "mock", monotonicMs: 1,
      eventKind: "task_open", source: "field_observation", project: "proj", model: "USTC/deepseek-flash", effort: "low",
      declaredChecks: [], authorized: true });
    rt1.sink.record({ taskId: t1.taskId!, runId: runId1, branchId: "root", seq: 2, clockDomain: "mock", monotonicMs: 2,
      eventKind: "task_terminal", status: "pass" });
    rt1.onTerminal(ctx, t1.taskId!, "pass");

    // P0-3: deleting manifest.json blocks new intake and resume.
    const manifestPath = join(c1Dir, "manifest.json");
    const manifestBackup = readFileSync(manifestPath, "utf8");
    unlinkSync(manifestPath);
    const blockedIntake = rt1.beginTask(ctx, { sessionId: "s1", model: "USTC/deepseek-flash", effort: "low" });
    assert.equal(blockedIntake.allowed, false);
    assert.equal(blockedIntake.reason, "manifest_missing");
    writeFileSync(manifestPath, manifestBackup, "utf8");

    assert.equal(rt1.stop(ctx, "manual_stop").stopped, true);
    rt1.close();

    // P0-2: inject snapshot write failure (EISDIR) -> stays in sealing, does NOT falsely mark sealed.
    const snapPath = join(c1Dir, "snapshot.json");
    mkdirSync(snapPath);
    const failedSeal = rt2.seal(ctx);
    assert.equal(failedSeal.sealed, false);
    assert.equal(failedSeal.state, "sealing");
    assert.equal(rt2.status(ctx).state, "sealing");
    rmSync(snapPath, { recursive: true, force: true });

    // P0-1 + P0-2: retry seal from fresh runtime recovers sealing -> sealed; repeated seal returns directory.
    const recoveredSeal = rt2.seal(ctx);
    assert.equal(recoveredSeal.sealed, true, JSON.stringify(recoveredSeal));
    assert.equal(recoveredSeal.directory, c1Dir);
    assert.equal(existsSync(snapPath), true);
    const repeatSeal = rt2.seal(ctx);
    assert.equal(repeatSeal.sealed, true);
    assert.equal(repeatSeal.already, true);
    assert.equal(repeatSeal.directory, c1Dir);
    assert.ok(typeof repeatSeal.snapshot_digest === "string" && repeatSeal.snapshot_digest.length > 0);

    // P1-1: tampering close.json bytes (even whitespace) is caught by v151_cycle.py via close_receipt_digest.
    const repOk = rt2.report(c1Dir, join(c1Dir, "summary-ok.json"), join(c1Dir, "report-ok.md"));
    assert.equal(repOk.available, true);
    assert.equal((repOk.report as any).counts.verified, 1);
    appendFileSync(join(c1Dir, "runs", runId1, "close.json"), " ");
    const repTamper = rt2.report(c1Dir, join(c1Dir, "summary-tamper.json"), join(c1Dir, "report-tamper.md"));
    assert.equal(repTamper.available, true);
    assert.equal((repTamper.report as any).counts.verified, 0);
    assert.equal((repTamper.report as any).counts.quarantined_enrolled, 1);

    // Scenario B: expired cycle after restart can be sealed without resume, unblocking next cycle.
    assert.equal(rt3.prepare(ctx, yamlPath).prepared, true);
    const s2 = rt3.start(ctx);
    assert.equal(s2.started, true);
    rt3.close();
    now = new Date("2026-12-29T00:00:00Z");
    assert.equal(rt4.status(ctx).state, "expired");
    const sealedExpired = rt4.seal(ctx);
    assert.equal(sealedExpired.sealed, true, JSON.stringify(sealedExpired));
    assert.equal(rt4.prepare(ctx, yamlPath).prepared, true);
  } finally {
    rt1.close(); rt2.close(); rt3.close(); rt4.close();
    rmSync(base, { recursive: true, force: true });
  }
});
