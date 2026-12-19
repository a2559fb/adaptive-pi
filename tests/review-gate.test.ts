import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadFeatureConfiguration } from "../src/config.ts";
import { PermissionError } from "../src/errors.ts";
import { ResourceRegistry, type ComputeResource } from "../src/resources/registry.ts";
import { ComputeRuntime } from "../src/runtime/agent-manager.ts";
import type { ComputeExecutor, ConsultInput, SpawnInput } from "../src/runtime/executor.ts";
import {
  buildReviewPrompt,
  canTriggerPreDeliveryReview,
  collectReviewContext,
  formatReviewForModel,
  isReviewPathAllowed,
  loadReviewFile,
  ReviewGate,
  validateReviewResult,
} from "../src/runtime/review-gate.ts";
import { TaskEnvelopeTracker } from "../src/runtime/task-envelope.ts";
import { JsonlTraceRecorder } from "../src/telemetry/trace.ts";
import { computeWorkspaceIdentity, VerificationLedger } from "../src/telemetry/verification.ts";

const tempDirs: string[] = [];
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function gitRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "review-gate-"));
  tempDirs.push(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "T"], { cwd });
  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(join(cwd, "hidden"), { recursive: true });
  writeFileSync(join(cwd, "src", "app.ts"), "export const limit = 3;\n", "utf8");
  writeFileSync(join(cwd, "ci_gate.py"), "assert True\n", "utf8");
  writeFileSync(join(cwd, "hidden", "answer.txt"), "SECRET_HIDDEN_ANSWER\n", "utf8");
  writeFileSync(join(cwd, "check.py"), "SECRET_CHECK_ASSERTION\n", "utf8");
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd });
  writeFileSync(join(cwd, "src", "app.ts"), "export const limit = 5;\n", "utf8");
  writeFileSync(join(cwd, "hidden", "answer.txt"), "SECRET_HIDDEN_ANSWER_CHANGED\n", "utf8");
  writeFileSync(join(cwd, "check.py"), "SECRET_CHECK_ASSERTION_CHANGED\n", "utf8");
  return cwd;
}

function passCheck(cwd: string, ledger: VerificationLedger) {
  const id = computeWorkspaceIdentity(cwd);
  ledger.record({
    source: "project_public_test", criterionRef: "shell:python3 ci_gate.py", commandSummary: "python3 ci_gate.py",
    checkerVersion: `tests:${id.testDigest}`, workingDirLabel: "repo", gitRevision: id.gitRevision,
    preWorktreeDigest: id.worktreeDigest, postWorktreeDigest: id.worktreeDigest,
    preCheckerDigest: id.testDigest, postCheckerDigest: id.testDigest, executed: true, exitCode: 0,
    outcome: "pass", coverageScope: "unknown", evidenceRefs: ["tool_call:c1"], observedAt: 1,
  });
  return id;
}

function runtimeWith(mode: "review" | "exhausted", reviewer = "demo/strong") {
  const makeResource = (id: string): ComputeResource => {
    const [provider = "demo", model = "x"] = id.split("/");
    return { id, provider, model, harness: "pi",
      capabilities: { contextWindow: 8_000, maxOutputTokens: 1_000, modalities: ["text"], toolCalling: true },
      availability: { state: "available" }, quota: { type: "subscription", confidence: "unknown" } };
  };
  const dir = mkdtempSync(join(tmpdir(), "review-rt-"));
  tempDirs.push(dir);
  const calls: ConsultInput[] = [];
  const executor: ComputeExecutor = {
    async consult(input: ConsultInput) {
      calls.push(input);
      if (mode === "exhausted") throw new Error("provider down");
      return {
        summary: JSON.stringify({ verdict: "risks_found", findings: [{
          claim: "limit is not enforced at zero boundary", evidenceRefs: ["src/app.ts:1"],
          epistemicStatus: "observed", path: "src/app.ts", line: 1,
          boundaryCondition: "limit=0 should reject but check is only > 0",
        }] }),
        usage: { inputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 400, costUsd: 0.002 },
      };
    },
    async spawn(_input: SpawnInput) { throw new Error("unused"); },
  };
  const runtime = new ComputeRuntime({
    registry: new ResourceRegistry([makeResource("demo/flash"), makeResource(reviewer)]),
    executor, trace: new JsonlTraceRecorder(join(dir, "trace.jsonl")),
    constraints: { maxConcurrency: 2, maxRequests: 8, maxAgents: 2, maxRecursion: 0, defaultTimeoutMs: 1000 },
  });
  return { runtime, calls };
}

describe("v1.2 direction B pre-delivery review gate", () => {
  it("config defaults off and validates modes", () => {
    assert.equal(loadFeatureConfiguration({}).review.preDelivery, "off");
    assert.equal(loadFeatureConfiguration({ ADAPTIVE_PI_PREDELIVERY_REVIEW: "tool_only" }).review.preDelivery, "tool_only");
    assert.equal(loadFeatureConfiguration({ ADAPTIVE_PI_PREDELIVERY_REVIEW: "gate" }).review.preDelivery, "gate");
    assert.throws(() => loadFeatureConfiguration({ ADAPTIVE_PI_PREDELIVERY_REVIEW: "always" }));
    assert.equal(loadFeatureConfiguration({}).memory.inplaceSupersession, false);
    assert.equal(loadFeatureConfiguration({ ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION: "1" }).memory.inplaceSupersession, true);
  });

  it("gate eligibility enforces public check, no-tool-call finish, >=60s and single digest", () => {
    const cwd = gitRepo();
    const ledger = new VerificationLedger();
    const identity = passCheck(cwd, ledger);
    assert.deepEqual(canTriggerPreDeliveryReview({ mode: "gate", identity, ledger, remainingMs: 60_000,
      outcome: "completed", latestAttemptHadToolCalls: false }), { ok: true });
    assert.deepEqual(canTriggerPreDeliveryReview({ mode: "gate", identity, ledger, remainingMs: 59_999,
      outcome: "completed", latestAttemptHadToolCalls: false }), { ok: false, reason: "deadline_under_60s" });
    assert.deepEqual(canTriggerPreDeliveryReview({ mode: "gate", identity, ledger, remainingMs: 90_000,
      outcome: "completed", latestAttemptHadToolCalls: true }), { ok: false, reason: "tool_call_in_latest_attempt" });
    assert.deepEqual(canTriggerPreDeliveryReview({ mode: "gate", identity, ledger, remainingMs: 90_000,
      outcome: "aborted", latestAttemptHadToolCalls: false }), { ok: false, reason: "not_completed" });
    assert.equal(ledger.markPreDeliveryReview(identity.worktreeDigest), true);
    assert.equal(ledger.markPreDeliveryReview(identity.worktreeDigest), false);
    assert.deepEqual(canTriggerPreDeliveryReview({ mode: "gate", identity, ledger, remainingMs: 90_000,
      outcome: "completed", latestAttemptHadToolCalls: false }), { ok: false, reason: "already_reviewed_for_digest" });
    const noPass = new VerificationLedger();
    assert.deepEqual(canTriggerPreDeliveryReview({ mode: "gate", identity, ledger: noPass, remainingMs: 90_000,
      outcome: "completed", latestAttemptHadToolCalls: false }), { ok: false, reason: "no_current_public_check_pass" });
  });

  it("strictly isolates hidden tests, symlinks and traversal from review context", () => {
    const cwd = gitRepo();
    assert.equal(isReviewPathAllowed(cwd, "src/app.ts"), true);
    assert.equal(isReviewPathAllowed(cwd, "hidden/answer.txt"), false);
    assert.equal(isReviewPathAllowed(cwd, "check.py"), false);
    assert.equal(isReviewPathAllowed(cwd, "../outside.ts"), false);
    assert.equal(isReviewPathAllowed(cwd, "/etc/passwd"), false);
    symlinkSync(join(cwd, "src", "app.ts"), join(cwd, "link.ts"));
    assert.equal(isReviewPathAllowed(cwd, "link.ts"), false);
    assert.throws(() => loadReviewFile(cwd, "hidden/answer.txt"), (e: unknown) => e instanceof PermissionError);
    assert.throws(() => loadReviewFile(cwd, "check.py"), (e: unknown) => e instanceof PermissionError);
    const context = collectReviewContext(cwd, { objective: "Fix limit", publicCheckOutput: "1 passed" });
    const serialized = JSON.stringify(context) + buildReviewPrompt(context);
    assert.doesNotMatch(serialized, /SECRET_HIDDEN_ANSWER|SECRET_CHECK_ASSERTION/);
    assert.match(serialized, /limit = 5/);
    assert.ok(context.omittedFiles.includes("hidden/answer.txt"));
    assert.ok(context.omittedFiles.includes("check.py"));
    assert.equal(context.truncated, true);
  });

  it("validates strict TypeBox findings and rejects vague or inconsistent output", () => {
    const good = { verdict: "risks_found", findings: [{
      claim: "negative budget crashes", evidenceRefs: ["src/app.ts:1"], path: "src/app.ts", line: 1,
      boundaryCondition: "budget=-1 throws unhandled",
    }] } as const;
    const parsed = validateReviewResult(JSON.stringify(good));
    assert.equal(parsed.verdict, "risks_found");
    assert.throws(() => validateReviewResult({ verdict: "risks_found", findings: [] }));
    assert.throws(() => validateReviewResult({ verdict: "clear", findings: good.findings }));
    assert.throws(() => validateReviewResult({ verdict: "clear", findings: [], extra: [] }));
    assert.throws(() => validateReviewResult({ verdict: "risks_found", findings: [{
      ...good.findings[0], path: "../escape.ts" }] }));
    assert.throws(() => validateReviewResult({ verdict: "risks_found", findings: [{
      ...good.findings[0], boundaryCondition: "consider edge cases" }] }));
    assert.throws(() => validateReviewResult("not json"));
    assert.deepEqual(validateReviewResult({ verdict: "clear", findings: [] }), { verdict: "clear", findings: [] });
  });

  it("runs one bounded review, deducts shared TaskEnvelope, and skips same digest twice", async () => {
    const cwd = gitRepo();
    const ledger = new VerificationLedger();
    passCheck(cwd, ledger);
    const calls: ConsultInput[] = [];
    const traceDir = mkdtempSync(join(tmpdir(), "review-trace-"));
    tempDirs.push(traceDir);
    const envelope = new TaskEnvelopeTracker({ taskId: "t", startedAt: Date.now(), deadlineAt: Date.now() + 300_000,
      limits: { maxRequests: 4, maxNonCachedTokens: 10_000 } });
    const rt = new ComputeRuntime({
      registry: new ResourceRegistry([
        { id: "demo/flash", provider: "demo", model: "flash", harness: "pi",
          capabilities: { contextWindow: 8000, maxOutputTokens: 1000, modalities: ["text"], toolCalling: true },
          availability: { state: "available" }, quota: { type: "subscription", confidence: "unknown" } },
        { id: "demo/strong", provider: "demo", model: "strong", harness: "pi",
          capabilities: { contextWindow: 8000, maxOutputTokens: 1000, modalities: ["text"], toolCalling: true },
          availability: { state: "available" }, quota: { type: "subscription", confidence: "unknown" } },
      ]),
      executor: { async consult(input: ConsultInput) {
        calls.push(input);
        return { summary: JSON.stringify({ verdict: "clear", findings: [] }),
          usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150, costUsd: 0.001 } };
      }, async spawn() { throw new Error("unused"); } },
      trace: new JsonlTraceRecorder(join(traceDir, "trace2.jsonl")), envelope,
      constraints: { maxConcurrency: 2, maxRequests: 8, maxAgents: 2, maxRecursion: 0, defaultTimeoutMs: 1000 },
    });
    const gate = new ReviewGate({ cwd, runtime: rt, ledger, reviewerResourceId: "demo/strong", timeoutMs: 999_999 });
    const first = await gate.review({ objective: "Fix limit", publicCheckOutput: "1 passed", taskId: "t" });
    assert.equal(first.status, "completed");
    assert.equal(calls.length, 1);
    const snap = envelope.snapshot();
    assert.equal(snap.childRequests, 1);
    assert.equal(snap.reservedRequests, 0);
    assert.equal(snap.totalTokens, 150);
    assert.equal(snap.nonCachedTokens, 150);
    const second = await gate.review({ objective: "Fix limit", publicCheckOutput: "1 passed", taskId: "t" });
    assert.deepEqual(second, { status: "skipped", reason: "already_reviewed_for_digest" });
    assert.equal(calls.length, 1);
    assert.match(formatReviewForModel(first), /adaptive_pi_predelivery_review/);
    // Under 60s remaining skips before any provider call.
    const shortEnvelope = new TaskEnvelopeTracker({ taskId: "t2", startedAt: Date.now(), deadlineAt: Date.now() + 59_000, limits: {} });
    const rtShort = new ComputeRuntime({
      registry: new ResourceRegistry([{ id: "demo/strong", provider: "demo", model: "strong", harness: "pi",
        capabilities: { contextWindow: 8000, maxOutputTokens: 1000, modalities: ["text"], toolCalling: true },
        availability: { state: "available" }, quota: { type: "subscription", confidence: "unknown" } }]),
      executor: { async consult() { calls.push({} as ConsultInput); return { summary: "{}", usage: {} }; },
        async spawn() { throw new Error("unused"); } },
      trace: new JsonlTraceRecorder(join(traceDir, "trace3.jsonl")), envelope: shortEnvelope,
      constraints: { maxConcurrency: 2, maxRequests: 8, maxAgents: 2, maxRecursion: 0, defaultTimeoutMs: 1000 },
    });
    const shortGate = new ReviewGate({ cwd, runtime: rtShort, ledger: new VerificationLedger(), reviewerResourceId: "demo/strong" });
    const skipped = await shortGate.review({ objective: "Fix" });
    assert.deepEqual(skipped, { status: "skipped", reason: "deadline_under_60s" });
    assert.equal(calls.length, 1);
  });
});
