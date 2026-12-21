import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FieldController } from "../src/field/controller.ts";
import { parseFieldTemplate } from "../src/field/store.ts";

const outRoot = resolve(process.argv[2]);
const repo = resolve(import.meta.dirname, "..");
const template = parseFieldTemplate(readFileSync(join(repo, "experiments/manifests/adaptive-pi-v1.5-field.yaml"), "utf8"));
template.scope.project_allowlist = ["proj"];
template.feedback.enabled = true;
const templatePath = join(outRoot, "template.json");
writeFileSync(templatePath, JSON.stringify(template));
const studiesRoot = join(outRoot, "studies");
const controller = new FieldController({
  studiesRoot, ownerId: "owner:fixture",
  now: () => new Date("2026-12-21T00:00:00Z"),
});
const prepared = controller.prepareCycle(templatePath, { projectBinding: "proj", projectRoot: join(outRoot, "project") });
if (!prepared.prepared) throw new Error(`prepare failed: ${JSON.stringify(prepared)}`);
const cycleId = prepared.cycle_id;
const started = controller.startCycle(cycleId, { projectBinding: "proj", projectRoot: join(outRoot, "project"),
  now: new Date("2026-12-21T00:00:00Z") });
if (!started.started) throw new Error(`start failed: ${JSON.stringify(started)}`);
const cycleDir = started.cycle_dir;
const now = new Date("2026-12-21T00:10:00Z");

function writeRun(runId, taskId, status) {
  const dir = join(cycleDir, "runs", runId);
  mkdirSync(dir, { recursive: true });
  const events = [
    { schemaVersion: "adaptive-pi-v1.4.3.1-events-1", runId, taskId, branchId: "root", seq: 1,
      clockDomain: "mock", monotonicMs: 1, eventKind: "task_open", source: "field_observation",
      project: "proj", model: "USTC/deepseek-flash", effort: "low", declaredChecks: [], authorized: true },
    { schemaVersion: "adaptive-pi-v1.4.3.1-events-1", runId, taskId, branchId: "root", seq: 2,
      clockDomain: "mock", monotonicMs: 2, eventKind: "task_terminal", status },
  ];
  const raw = events.map(e => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(join(dir, "events.jsonl"), raw);
  const proof = {
    schema: "adaptive-pi-v1.4.3.2-close-1", closed: true, complete: true, runId,
    event_count: events.length, events_sha256: createHash("sha256").update(raw).digest("hex"),
    attempted: events.length, accepted: events.length, written: events.length,
    pending: 0, dropped: 0, errors: 0,
  };
  const proofText = JSON.stringify(proof, null, 2) + "\n";
  writeFileSync(join(dir, "close.json"), proofText);
  controller.recordRunClose(cycleId, runId, createHash("sha256").update(proofText).digest("hex"), now);
}

for (let i = 1; i <= 20; i += 1) {
  const runId = `run:fixture-${i}`;
  const got = controller.beginIntake(cycleId, {
    intakeKey: `fixture-${i}`, runId, owner: "owner:fixture", generation: 1,
    projectBinding: "proj", projectRoot: join(outRoot, "project"),
    initialResource: "USTC/deepseek-flash", initialEffort: "low", sessionKey: "fixture-session", now,
  });
  if (!got.enrolled || got.ordinal !== i) throw new Error(`enroll ${i} failed: ${JSON.stringify(got)}`);
  const taskId = got.study_task_id;
  if (i === 4) {
    writeRun(runId, taskId, "cancelled");
    controller.markEnrollmentTerminal(cycleId, taskId, "cancelled", "cancelled", now);
  } else if (i === 8) {
    controller.markEnrollmentTerminal(cycleId, taskId, "missing", "registration_then_crash", now);
  } else {
    writeRun(runId, taskId, "pass");
    controller.markEnrollmentTerminal(cycleId, taskId, "completed", "pass", now);
  }
}
const extra = controller.beginIntake(cycleId, {
  intakeKey: "fixture-21", runId: "run:fixture-21", owner: "owner:fixture", generation: 1,
  projectBinding: "proj", projectRoot: join(outRoot, "project"),
  initialResource: "USTC/deepseek-flash", initialEffort: "low", sessionKey: "fixture-session", now,
});
if (extra.enrolled !== false) throw new Error("21st enrollment must be rejected");
const sealed = controller.sealCycle(cycleId, { owner: "owner:fixture", generation: 1, now });
if (!sealed.sealed) throw new Error(`seal failed: ${JSON.stringify(sealed)}`);
controller.close();
// Copy good cycle and add one unregistered complete orphan run.
const orphanDir = join(outRoot, "orphan-cycle");
cpSync(cycleDir, orphanDir, { recursive: true });
const orphanId = "study:orphan";
const orphanRun = "run:orphan";
const orphanRunDir = join(orphanDir, "runs", orphanRun);
mkdirSync(orphanRunDir, { recursive: true });
const orphanEvents = [
  { schemaVersion: "adaptive-pi-v1.4.3.1-events-1", runId: orphanRun, taskId: orphanId, branchId: "root", seq: 1,
    clockDomain: "mock", monotonicMs: 1, eventKind: "task_open", source: "field_observation",
    project: "proj", model: "USTC/deepseek-flash", effort: "low", declaredChecks: [], authorized: true },
  { schemaVersion: "adaptive-pi-v1.4.3.1-events-1", runId: orphanRun, taskId: orphanId, branchId: "root", seq: 2,
    clockDomain: "mock", monotonicMs: 2, eventKind: "task_terminal", status: "pass" },
];
const orphanRaw = orphanEvents.map(e => JSON.stringify(e)).join("\n") + "\n";
writeFileSync(join(orphanRunDir, "events.jsonl"), orphanRaw);
writeFileSync(join(orphanRunDir, "close.json"), JSON.stringify({
  closed: true, complete: true, runId: orphanRun, event_count: 2,
  events_sha256: createHash("sha256").update(orphanRaw).digest("hex"),
  attempted: 2, accepted: 2, written: 2, pending: 0, dropped: 0, errors: 0,
}));
console.log(JSON.stringify({ cycleId, goodCycleDir: cycleDir, orphanCycleDir: orphanDir,
  extra21: extra.reasons, sealed: sealed.sealed }));
