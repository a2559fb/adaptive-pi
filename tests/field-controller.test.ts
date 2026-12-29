import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { FieldController } from "../src/field/controller.ts";
import { parseFieldTemplate } from "../src/field/store.ts";

const REPO = resolve(import.meta.dirname, "..");

function baseTemplate(allow: string[], feedback = false): string {
  const raw = readFileSync(join(REPO, "experiments/manifests/adaptive-pi-v1.5-field.yaml"), "utf8");
  const tpl = parseFieldTemplate(raw);
  tpl.scope.project_allowlist = allow;
  tpl.feedback.enabled = feedback;
  return JSON.stringify(tpl);
}

function setup(allow = ["proj"], feedback = false) {
  const base = mkdtempSync(join(tmpdir(), "field151-"));
  const project = join(base, "project");
  mkdirSync(project);
  const studies = join(base, "studies");
  const templatePath = join(base, "template.json");
  writeFileSync(templatePath, baseTemplate(allow, feedback));
  const clock = { now: new Date("2026-12-21T00:00:00Z") };
  const controller = new FieldController({ studiesRoot: studies, now: () => clock.now, ownerId: "owner:test" });
  return { base, project, studies, templatePath, clock, controller };
}

function writeRun(cycleDir: string, runId: string, taskId: string, events: Record<string, unknown>[],
  close = true) {
  const dir = join(cycleDir, "runs", runId);
  mkdirSync(dir, { recursive: true });
  const raw = events.map(e => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(join(dir, "events.jsonl"), raw, "utf8");
  if (close) {
    writeFileSync(join(dir, "close.json"), JSON.stringify({
      schema: "adaptive-pi-v1.4.3.2-close-1", closed: true, complete: true, runId,
      event_count: events.length, events_sha256: createHash("sha256").update(raw).digest("hex"),
      attempted: events.length, accepted: events.length, written: events.length,
      pending: 0, dropped: 0, errors: 0,
    }), "utf8");
  }
  void taskId;
}

function completionEvents(runId: string, taskId: string, project: string, outcome = "pass"): Record<string, unknown>[] {
  return [
    { schemaVersion: "adaptive-pi-v1.4.3.1-events-1", runId, taskId, branchId: "root", seq: 1,
      clockDomain: "mock", monotonicMs: 1, eventKind: "task_open", source: "field_observation",
      project, model: "USTC/deepseek-flash", effort: "low", declaredChecks: [], authorized: true },
    { schemaVersion: "adaptive-pi-v1.4.3.1-events-1", runId, taskId, branchId: "root", seq: 2,
      clockDomain: "mock", monotonicMs: 2, eventKind: "task_terminal", status: outcome },
  ];
}

it("v1.5.1: prepare/start lifecycle, manifest recheck, intake and deadline gates", () => {
  const { base, project, controller, templatePath, clock } = setup();
  try {
    // No explicit cycle: no control DB is created and gate refuses.
    assert.equal(controller.gateEvent("missing", "owner:test", 1).allowed, false);
    assert.equal(controller.status().state, "not_started");
    const prep = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: project });
    assert.equal(prep.prepared, true, JSON.stringify(prep));
    const cycleId = prep.cycle_id as string;
    assert.equal(controller.beginIntake(cycleId, {
      intakeKey: "before-start", owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project,
      initialResource: "USTC/deepseek-flash", initialEffort: "low",
    }).enrolled, false);
    // Template modification after prepare is refused at start.
    writeFileSync(templatePath, baseTemplate(["other"]));
    const modified = controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    assert.equal(modified.started, false);
    assert.ok((modified.reasons as string[]).includes("template_modified"));
    // Restore and start.
    writeFileSync(templatePath, baseTemplate(["proj"]));
    const started = controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    assert.equal(started.started, true, JSON.stringify(started));
    assert.equal(started.generation, 1);
    assert.ok(readFileSync(join(started.cycle_dir as string, "manifest.json"), "utf8").includes(cycleId));
    const first = controller.beginIntake(cycleId, {
      intakeKey: "intake-1", owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project,
      initialResource: "USTC/deepseek-flash", initialEffort: "low", sessionKey: "s1",
    });
    assert.equal(first.enrolled, true, JSON.stringify(first));
    assert.equal(first.ordinal, 1);
    // Duplicate callback returns existing result without new ordinal.
    const duplicate = controller.beginIntake(cycleId, {
      intakeKey: "intake-1", owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project,
      initialResource: "USTC/deepseek-flash", initialEffort: "low",
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.ordinal, 1);
    // Deadline boundary: exactly at deadline is rejected, before is accepted.
    clock.now = new Date("2026-12-21T01:00:00Z");
    assert.equal(controller.gateEvent(cycleId, "owner:test", 1).allowed, true);
    clock.now = new Date("2026-12-28T00:00:00Z");
    assert.equal(controller.gateEvent(cycleId, "owner:test", 1).allowed, false);
    assert.equal(controller.beginIntake(cycleId, {
      intakeKey: "intake-deadline", owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project,
      initialResource: "USTC/deepseek-flash", initialEffort: "low",
    }).enrolled, false);
    clock.now = new Date("2025-12-20T00:00:00Z");
    assert.equal(controller.gateEvent(cycleId, "owner:test", 1).reason, "clock_regression");
  } finally { controller.close(); rmSync(base, { recursive: true, force: true }); }
});

it("v1.5.1: 20th intake drains; 21st business continues without enrollment; resume/stop/seal semantics", () => {
  const { base, project, controller, templatePath, clock } = setup();
  try {
    const prep = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: project });
    const cycleId = prep.cycle_id as string;
    assert.equal(controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: project }).started, true);
    for (let i = 1; i <= 20; i += 1) {
      clock.now = new Date(Date.parse("2026-12-21T00:00:00Z") + i * 60_000);
      const got = controller.beginIntake(cycleId, {
        intakeKey: `k${i}`, owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project,
        initialResource: "USTC/deepseek-flash", initialEffort: "low", sessionKey: "s1",
      });
      assert.equal(got.enrolled, true, JSON.stringify(got));
      assert.equal(got.ordinal, i);
      assert.equal(got.state_after, i === 20 ? "draining" : "active");
    }
    const twentyFirst = controller.beginIntake(cycleId, {
      intakeKey: "k21", owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project,
      initialResource: "USTC/deepseek-flash", initialEffort: "low",
    });
    assert.equal(twentyFirst.enrolled, false);
    assert.ok((twentyFirst.reasons as string[]).includes("quota_reached"));
    // Duplicate of 20th remains idempotent even after draining.
    const duplicate20 = controller.beginIntake(cycleId, {
      intakeKey: "k20", owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project,
      initialResource: "USTC/deepseek-flash", initialEffort: "low",
    });
    assert.equal(duplicate20.duplicate, true);
    assert.equal(duplicate20.ordinal, 20);
    // Open tasks prevent seal.
    const refusedSeal = controller.sealCycle(cycleId, { owner: "owner:test", generation: 1 });
    assert.equal(refusedSeal.sealed, false);
    assert.ok((refusedSeal.reasons as string[]).includes("open_tasks"));
    // Resume increments generation, preserves deadline/count, invalidates old owner.
    const resumed = controller.resumeCycle(cycleId, { confirmPreviousEnded: true, now: clock.now });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.generation, 2);
    assert.equal(resumed.deadline_at, "2026-12-28T00:00:00Z");
    assert.equal(controller.gateEvent(cycleId, "owner:test", 1).allowed, false);
    assert.equal(controller.gateEvent(cycleId, "owner:test", 2).allowed, true);
    assert.equal(controller.status({ cycleId }).enrolled, 20);
    // Stop is idempotent and seals with open tasks converted to partial.
    const stopped = controller.stopCycle(cycleId, { owner: "owner:test", generation: 2, reason: "user_stop" });
    assert.equal(stopped.stopped, true);
    assert.equal(controller.stopCycle(cycleId, { owner: "owner:test", generation: 2 }).already, true);
    const sealed = controller.sealCycle(cycleId, { owner: "owner:test", generation: 2 });
    assert.equal(sealed.sealed, true, JSON.stringify(sealed));
    assert.equal(controller.sealCycle(cycleId, { owner: "owner:test", generation: 2 }).already, true);
  } finally { controller.close(); rmSync(base, { recursive: true, force: true }); }
});

it("v1.5.1: feedback add/re-evaluate/undo/episode semantics and standalone report", () => {
  const { base, project, controller, templatePath, clock } = setup(["proj"], true);
  try {
    const prep = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: project });
    const cycleId = prep.cycle_id as string;
    const started = controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    const cycleDir = started.cycle_dir as string;
    const taskA = controller.beginIntake(cycleId, {
      intakeKey: "a", owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project,
      initialResource: "USTC/deepseek-flash", initialEffort: "low", sessionKey: "s1",
    });
    const taskB = controller.beginIntake(cycleId, {
      intakeKey: "b", owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project,
      initialResource: "openai-codex/gpt-6.3-astra", initialEffort: "low", sessionKey: "s1",
    });
    const idA = taskA.study_task_id as string;
    const idB = taskB.study_task_id as string;
    controller.markEnrollmentTerminal(cycleId, idA, "completed", undefined, clock.now);
    controller.markEnrollmentTerminal(cycleId, idB, "completed", undefined, clock.now);
    writeRun(cycleDir, taskA.run_id as string, idA, completionEvents(taskA.run_id as string, idA, "proj"));
    writeRun(cycleDir, taskB.run_id as string, idB, completionEvents(taskB.run_id as string, idB, "proj"));
    const closeDigestA = createHash("sha256").update(readFileSync(join(cycleDir, "runs", taskA.run_id as string, "close.json"))).digest("hex");
    const closeDigestB = createHash("sha256").update(readFileSync(join(cycleDir, "runs", taskB.run_id as string, "close.json"))).digest("hex");
    controller.recordRunClose(cycleId, taskA.run_id as string, closeDigestA);
    controller.recordRunClose(cycleId, taskB.run_id as string, closeDigestB);
    // Ambiguous default target (two completed in same session) is rejected.
    assert.equal(controller.addFeedback(cycleId, { scope: "research", sessionKey: "s1", verdict: "good" }).added, false);
    const good = controller.addFeedback(cycleId, { scope: "research", sessionKey: "s1", targetTaskId: idA, verdict: "good", tags: ["slow"] });
    assert.equal(good.added, true);
    assert.equal(controller.effectiveFeedback(cycleId).length, 1);
    assert.equal(controller.effectiveFeedback(cycleId)[0]?.verdict, "good");
    // Invalid tags/targets/cross scope rejected.
    assert.equal(controller.addFeedback(cycleId, { scope: "research", targetTaskId: idA, verdict: "good", tags: ["bad-tag"] }).added, false);
    assert.equal(controller.addFeedback(cycleId, { scope: "research", targetTaskId: "unknown", verdict: "good" }).added, false);
    assert.equal(controller.undoFeedback(cycleId, { scope: "other", feedbackId: good.feedback_id as string }).undone, false);
    assert.equal(controller.undoFeedback(cycleId, { scope: "research", feedbackId: "previous" }).undone, false);
    // Re-evaluation supersedes old; undo new returns to none (does not resurrect old).
    const partial = controller.addFeedback(cycleId, { scope: "research", sessionKey: "s1", targetTaskId: idA, verdict: "partial", tags: ["rework"] });
    assert.equal(partial.supersedes, good.feedback_id);
    assert.equal(controller.effectiveFeedback(cycleId)[0]?.verdict, "partial");
    const undone = controller.undoFeedback(cycleId, { scope: "research", sessionKey: "s1" });
    assert.equal(undone.undone, true);
    assert.equal(undone.feedback_id, partial.feedback_id);
    assert.equal(controller.effectiveFeedback(cycleId).length, 0);
    const again = controller.undoFeedback(cycleId, { scope: "research", feedbackId: partial.feedback_id as string });
    assert.equal(again.undone, true);
    assert.equal(again.already, true);
    // Episode grouping does not change denominator; duplicate assignment/cross cycle rejected.
    const episode = controller.createEpisode(cycleId, "research", clock.now);
    assert.equal(episode.created, true);
    const epId = episode.episode_id as string;
    assert.equal(controller.addEpisodeTask(cycleId, epId, idA, clock.now).added, true);
    assert.equal(controller.addEpisodeTask(cycleId, epId, idA, clock.now).duplicate, true);
    const secondEpisode = controller.createEpisode(cycleId, "research", clock.now).episode_id as string;
    assert.equal(controller.addEpisodeTask(cycleId, secondEpisode, idA, clock.now).added, false);
    assert.equal(controller.addEpisodeTask(cycleId, epId, "not-enrolled", clock.now).added, false);
    assert.equal(controller.addFeedback(cycleId, { scope: "research", targetType: "episode", targetId: epId, verdict: "good" }).added, true);
    // Seal and independent Python report.
    const sealed = controller.sealCycle(cycleId, { owner: "owner:test", generation: 1 });
    assert.equal(sealed.sealed, true, JSON.stringify(sealed));
    const out = join(base, "report.json");
    execFileSync("python3", ["-B", "-c", `
import sys, json
sys.path.insert(0, ${JSON.stringify(join(REPO, "tools"))})
import v151_cycle as c
r=c.reconcile_cycle(${JSON.stringify(cycleDir)})
open(${JSON.stringify(out)}, "w").write(json.dumps(r, indent=2))
`], { cwd: REPO });
    const report = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(report.counts.enrolled, 2);
    assert.equal(report.counts.verified, 2);
    assert.equal(report.counts.partial, 0);
    assert.equal(report.formula_check.ok, true);
    assert.equal(report.feedback.effective_records, 1);
    assert.equal(report.feedback.verified_tasks_with_feedback, 0);
    assert.equal(report.feedback.episode_count, 2);
    assert.equal(report.behavior.status, "unavailable");
    assert.equal(report.resources.totals.team_sum_complete, true);
  } finally { controller.close(); rmSync(base, { recursive: true, force: true }); }
});

it("v1.5.1: reconciliation separates verified, partial, missing, quarantined, orphan and idle", () => {
  const { base, project, controller, templatePath, clock } = setup();
  try {
    const prep = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: project });
    const cycleId = prep.cycle_id as string;
    const started = controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    const cycleDir = started.cycle_dir as string;
    const make = (key: string, runId: string) => controller.beginIntake(cycleId, {
      intakeKey: key, runId, owner: "owner:test", generation: 1, projectBinding: "proj",
      projectRoot: project, initialResource: "USTC/deepseek-flash", initialEffort: "low",
    }).study_task_id as string;
    const vId = make("v", "run-v");
    const pId = make("p", "run-p");
    const mId = make("m", "run-m");
    const qId = make("q", "run-q");
    for (const id of [vId, pId, mId, qId]) controller.markEnrollmentTerminal(cycleId, id, "completed", undefined, clock.now);
    writeRun(cycleDir, "run-v", vId, completionEvents("run-v", vId, "proj"));
    writeRun(cycleDir, "run-p", pId, completionEvents("run-p", pId, "proj"), false);
    mkdirSync(join(cycleDir, "runs", "run-m"), { recursive: true });
    writeFileSync(join(cycleDir, "runs", "run-m", "events.jsonl"), "");
    writeFileSync(join(cycleDir, "runs", "run-m", "close.json"), JSON.stringify({
      closed: true, complete: true, runId: "run-m", event_count: 0,
      events_sha256: createHash("sha256").update("").digest("hex"),
      attempted: 0, accepted: 0, written: 0, pending: 0, dropped: 0, errors: 0,
    }));
    const deviation = completionEvents("run-q", qId, "proj");
    deviation.splice(1, 0, { schemaVersion: "adaptive-pi-v1.4.3.1-events-1", runId: "run-q", taskId: qId,
      branchId: "root", seq: 2, clockDomain: "mock", monotonicMs: 2, eventKind: "dispatch",
      attemptId: "a1", inferenceSpanId: "a1", model: "openai-codex/gpt-6.3-astra", effort: "low", controlVersion: 1 });
    deviation.splice(2, 0, { schemaVersion: "adaptive-pi-v1.4.3.1-events-1", runId: "run-q", taskId: qId,
      branchId: "root", seq: 3, clockDomain: "mock", monotonicMs: 3, eventKind: "settle",
      attemptId: "a1", inferenceSpanId: "a1", usageSource: "message_end", status: "stop",
      usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3 } });
    const devTerminal = deviation[deviation.length - 1]!;
    devTerminal.seq = 4;
    writeRun(cycleDir, "run-q", qId, deviation);
    // Unbound complete orphan run and unbound idle run.
    const orphanId = "study:orphan";
    writeRun(cycleDir, "run-orphan", orphanId, completionEvents("run-orphan", orphanId, "proj"));
    mkdirSync(join(cycleDir, "runs", "run-idle"), { recursive: true });
    writeFileSync(join(cycleDir, "runs", "run-idle", "events.jsonl"), "");
    writeFileSync(join(cycleDir, "runs", "run-idle", "close.json"), JSON.stringify({
      closed: true, complete: true, runId: "run-idle", event_count: 0,
      events_sha256: createHash("sha256").update("").digest("hex"),
      attempted: 0, accepted: 0, written: 0, pending: 0, dropped: 0, errors: 0,
    }));
    for (const rid of ["run-v", "run-m", "run-q"]) {
      const digest = createHash("sha256").update(readFileSync(join(cycleDir, "runs", rid, "close.json"))).digest("hex");
      controller.recordRunClose(cycleId, rid, digest, clock.now);
    }
    const sealed = controller.sealCycle(cycleId, { owner: "owner:test", generation: 1 });
    assert.equal(sealed.sealed, true, JSON.stringify(sealed));
    const python = `
import sys, json
sys.path.insert(0, ${JSON.stringify(join(REPO, "tools"))})
import v151_cycle as c
try:
  r=c.reconcile_cycle(${JSON.stringify(cycleDir)})
  print(json.dumps({"report": r}))
except c.ReportError as e:
  print(json.dumps({"error": str(e), "code": e.exit_code, "report": e.details.get("report")}))
`;
    const raw = execFileSync("python3", ["-B", "-c", python], { cwd: REPO, encoding: "utf8" });
    const got = JSON.parse(raw);
    assert.equal(got.error, "orphan_evidence_present");
    const report = got.report;
    assert.equal(report.counts.enrolled, 4);
    assert.equal(report.counts.verified, 1);
    assert.equal(report.counts.partial, 1);
    assert.equal(report.counts.missing, 1);
    assert.equal(report.counts.quarantined_enrolled, 1);
    assert.equal(report.counts.orphan_rows, 1);
    assert.equal(report.counts.idle_runs, 1);
    assert.equal(report.formula_check.ok, true);
        // Tampering with snapshot breaks digest verification.
    const snapPath = join(cycleDir, "snapshot.json");
    const snap = JSON.parse(readFileSync(snapPath, "utf8"));
    snap.cycle.state = "active";
    writeFileSync(snapPath, JSON.stringify(snap));
    let tamperCode = 0;
    try {
      execFileSync("python3", ["-B", join(REPO, "tools/v151_cycle.py"), "--cycle-dir", cycleDir],
        { cwd: REPO, stdio: "ignore" });
    } catch (error: any) { tamperCode = error.status; }
    assert.equal(tamperCode, 2);
  } finally { controller.close(); rmSync(base, { recursive: true, force: true }); }
});

it("v1.5.1: two competing controllers only commit the final enrollment slot once", async () => {
  const { base, project, controller, templatePath, clock } = setup();
  try {
    const prep = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: project });
    const cycleId = prep.cycle_id as string;
    controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    for (let i = 1; i <= 19; i += 1) {
      assert.equal(controller.beginIntake(cycleId, {
        intakeKey: `pre-${i}`, owner: "owner:test", generation: 1, projectBinding: "proj",
        projectRoot: project, initialResource: "USTC/deepseek-flash", initialEffort: "low",
        now: clock.now,
      }).enrolled, true);
    }
    controller.close();
    const script = `
import {FieldController} from ${JSON.stringify(join(REPO, "src/field/controller.ts"))};
const c = new FieldController({studiesRoot: process.argv[1], ownerId: "owner:test"});
const out = c.beginIntake(process.argv[2], {
  intakeKey: process.argv[3], owner: "owner:test", generation: 1, projectBinding: "proj",
  projectRoot: process.argv[4], initialResource: "USTC/deepseek-flash", initialEffort: "low",
  now: new Date(${JSON.stringify(clock.now.toISOString())})
});
console.log(JSON.stringify(out)); c.close();
`;
    const child = (key: string) => new Promise<string>((resolvePromise, reject) => {
      const p = spawn("node", ["--input-type=module", "-e", script, join(base, "studies"), cycleId, key, project]);
      let out = ""; let err = "";
      p.stdout.on("data", d => { out += d; });
      p.stderr.on("data", d => { err += d; });
      p.on("close", code => code === 0 ? resolvePromise(out.trim().split("\n").pop() ?? "") : reject(new Error(err)));
    });
    const [a, b] = await Promise.all([child("race-a"), child("race-b")]);
    const results = [JSON.parse(a), JSON.parse(b)];
    assert.equal(results.filter(r => r.enrolled === true).length, 1, JSON.stringify(results));
    assert.equal(results.filter(r => r.enrolled === false && (r.reasons ?? []).includes("quota_reached")).length, 1);
    const verify = new FieldController({ studiesRoot: join(base, "studies"), now: () => clock.now });
    try {
      assert.equal(verify.status({ cycleId }).enrolled, 20);
      assert.equal(verify.status({ cycleId }).state, "draining");
    } finally { verify.close(); }
  } finally { controller.close(); rmSync(base, { recursive: true, force: true }); }
});
it("v1.5.1 review fix: seal permission matrix enforces collector, project and state boundaries", () => {
  const { base, project, studies, controller, templatePath, clock } = setup(["proj", "proj2"]);
  const other = new FieldController({ studiesRoot: studies, now: () => clock.now, ownerId: "owner:other" });
  const projectB = join(base, "projectB");
  mkdirSync(projectB);
  try {
    const prep = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: project });
    const cycleId = prep.cycle_id as string;
    assert.equal(controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: project }).started, true);
    // Active: foreign project denied; same-project non-collector denied; current collector allowed (after stop).
    const foreignActive = other.sealCycle(cycleId, {
      owner: "owner:test", generation: 1, projectBinding: "proj2", projectRoot: projectB,
    });
    assert.equal(foreignActive.sealed, false);
    assert.ok((foreignActive.reasons as string[]).includes("project_mismatch"));
    const nonCollectorActive = other.sealCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    assert.equal(nonCollectorActive.sealed, false);
    assert.ok((nonCollectorActive.reasons as string[]).includes("collector_busy"));
    const wrongRoot = other.sealCycle(cycleId, {
      owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: projectB,
    });
    assert.equal(wrongRoot.sealed, false);
    assert.ok((wrongRoot.reasons as string[]).includes("root_mismatch"));
    // Stopped: same-project other terminal allowed, foreign project denied.
    const stopped = controller.stopCycle(cycleId, {
      owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project, reason: "manual_stop",
    });
    assert.equal(stopped.stopped, true);
    const foreignStopped = other.sealCycle(cycleId, { projectBinding: "proj2", projectRoot: projectB });
    assert.equal(foreignStopped.sealed, false);
    assert.ok((foreignStopped.reasons as string[]).includes("project_mismatch"));
    const sealedStopped = other.sealCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    assert.equal(sealedStopped.sealed, true, JSON.stringify(sealedStopped));
    // Sealed query allowed in same project, denied from another project.
    const querySame = other.sealCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    assert.equal(querySame.sealed, true);
    assert.equal(querySame.already, true);
    const queryForeign = other.sealCycle(cycleId, { projectBinding: "proj2", projectRoot: projectB });
    assert.equal(queryForeign.sealed, false);
    assert.ok((queryForeign.reasons as string[]).includes("project_mismatch"));
    // Expired: same-project other terminal allowed; foreign denied.
    const prep2 = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: project });
    const cycle2 = prep2.cycle_id as string;
    controller.startCycle(cycle2, { projectBinding: "proj", projectRoot: project, now: clock.now });
    clock.now = new Date("2026-12-29T00:00:00Z");
    const foreignExpired = other.sealCycle(cycle2, { projectBinding: "proj2", projectRoot: projectB });
    assert.equal(foreignExpired.sealed, false);
    assert.ok((foreignExpired.reasons as string[]).includes("project_mismatch"));
    const sealedExpired = other.sealCycle(cycle2, { projectBinding: "proj", projectRoot: project });
    assert.equal(sealedExpired.sealed, true, JSON.stringify(sealedExpired));
  } finally { controller.close(); other.close(); rmSync(base, { recursive: true, force: true }); }
});

it("v1.5.1 review fix: seal re-validates manifest and quarantines instead of marking sealed", () => {
  const { base, project, controller, templatePath, clock } = setup();
  try {
    const prep = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: project });
    const cycleId = prep.cycle_id as string;
    const started = controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    const manifest = join(started.cycle_dir as string, "manifest.json");
    rmSync(manifest);
    const result = controller.sealCycle(cycleId, {
      owner: "owner:test", generation: 1, projectBinding: "proj", projectRoot: project, now: clock.now,
    });
    assert.equal(result.sealed, false);
    assert.equal(result.state, "quarantined");
    assert.ok((result.reasons as string[]).includes("manifest_missing"));
    const status = controller.status({ cycleId });
    assert.equal(status.state, "quarantined");
    assert.equal(status.report_ready, false);
    const again = controller.sealCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    assert.equal(again.sealed, false);
    assert.ok((again.reasons as string[])[0]?.includes("cannot_seal:quarantined"));
  } finally { controller.close(); rmSync(base, { recursive: true, force: true }); }
});

it("v1.5.1 review fix: missing close receipt digest classifies as partial, never verified", () => {
  const { base, project, controller, templatePath, clock } = setup();
  try {
    const prep = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: project });
    const cycleId = prep.cycle_id as string;
    const started = controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: project });
    const cycleDir = started.cycle_dir as string;
    const got = controller.beginIntake(cycleId, {
      intakeKey: "no-digest", runId: "run-no-digest", owner: "owner:test", generation: 1,
      projectBinding: "proj", projectRoot: project,
      initialResource: "USTC/deepseek-flash", initialEffort: "low",
    });
    const taskId = got.study_task_id as string;
    controller.markEnrollmentTerminal(cycleId, taskId, "completed", "pass", clock.now);
    writeRun(cycleDir, "run-no-digest", taskId, completionEvents("run-no-digest", taskId, "proj"));
    // Deliberately do NOT call recordRunClose: close_receipt_digest stays NULL.
    const sealed = controller.sealCycle(cycleId, { owner: "owner:test", generation: 1 });
    assert.equal(sealed.sealed, true, JSON.stringify(sealed));
    const python = `
import sys, json
sys.path.insert(0, ${JSON.stringify(join(REPO, "tools"))})
import v151_cycle as c
r = c.reconcile_cycle(${JSON.stringify(cycleDir)})
print(json.dumps(r))
`;
    const report = JSON.parse(execFileSync("python3", ["-B", "-c", python], { cwd: REPO, encoding: "utf8" }));
    assert.equal(report.counts.enrolled, 1);
    assert.equal(report.counts.verified, 0);
    assert.equal(report.counts.partial, 1);
    assert.equal(report.counts.quarantined_enrolled, 0);
    assert.equal(report.formula_check.ok, true);
    assert.equal(report.partial_rows[0].reason, "close_receipt_digest_missing");
  } finally { controller.close(); rmSync(base, { recursive: true, force: true }); }
});
