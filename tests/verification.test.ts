import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Model } from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions, type ExtensionToolContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
  classifyVerificationFailure,
  classifyVerificationSource,
  computeWorkspaceIdentity,
  extractExitCode,
  loadDeclaredProjectChecks,
  parseVerificationCounts,
  sanitizeVerificationCommand,
  VerificationLedger,
} from "../src/telemetry/verification.ts";

const extensionPath = fileURLToPath(new URL("../src/extension.ts", import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.ADAPTIVE_PI_TRACE;
  delete process.env.ADAPTIVE_PI_MEMORY_DB;
  delete process.env.ADAPTIVE_PI_VERIFICATION_EVIDENCE;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const model = {
  id: "astra",
  name: "Astra",
  provider: "demo",
  api: "openai-completions",
  baseUrl: "http://localhost",
  input: ["text"],
  reasoning: true,
  contextWindow: 128_000,
  maxTokens: 8_000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as unknown as Model<any>;

function initGitDir(cwd: string): string {
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd });
  writeFileSync(join(cwd, "app.py"), "def add(a, b):\n    return a + b\n", "utf8");
  writeFileSync(join(cwd, "ci_gate.py"), "from app import add\nassert add(1, 2) == 3\n", "utf8");
  writeFileSync(join(cwd, "package.json"), '{"name":"demo"}\n', "utf8");
  writeFileSync(join(cwd, "requirements.txt"), "pytest==8.0.0\n", "utf8");
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "--no-gpg-sign", "-q", "-m", "init"], { cwd });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
}

describe("Round 025 verification evidence, worktree digests, and invalidation", () => {
  it("distinguishes consecutive uncommitted edits under the same Git commit and tracks separate test/config/lock digests", () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-verif-"));
    tempDirs.push(cwd);
    const rev = initGitDir(cwd);

    const id1 = computeWorkspaceIdentity(cwd);
    assert.equal(id1.gitRevision, rev);
    assert.notEqual(id1.worktreeDigest, "unknown");
    assert.notEqual(id1.testDigest, "none");
    assert.notEqual(id1.configDigest, "none");
    assert.notEqual(id1.lockfileDigest, "none");

    // Edit source without committing: gitRevision stays identical, worktreeDigest MUST change, testDigest stays same!
    writeFileSync(join(cwd, "app.py"), "def add(a, b):\n    return a + b + 0\n", "utf8");
    const id2 = computeWorkspaceIdentity(cwd);
    assert.equal(id2.gitRevision, rev);
    assert.notEqual(id2.worktreeDigest, id1.worktreeDigest);
    assert.equal(id2.testDigest, id1.testDigest);

    // Second edit without committing produces a third distinct worktreeDigest!
    writeFileSync(join(cwd, "untracked_helper.py"), "X = 42\n", "utf8");
    const id3 = computeWorkspaceIdentity(cwd);
    assert.equal(id3.gitRevision, rev);
    assert.notEqual(id3.worktreeDigest, id2.worktreeDigest);

    // Modifying checker changes testDigest!
    writeFileSync(join(cwd, "ci_gate.py"), "from app import add\nassert add(2, 3) == 5\n", "utf8");
    const id4 = computeWorkspaceIdentity(cwd);
    assert.notEqual(id4.testDigest, id3.testDigest);
  });

  it("classifies failure kinds, redacts secrets, tracks staleness, and never claims unknown coverage is complete", () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-verif-cls-"));
    tempDirs.push(cwd);
    initGitDir(cwd);

    assert.equal(classifyVerificationSource("python3 ci_gate.py", cwd), "project_public_test");
    assert.equal(classifyVerificationSource("python3 smoke.py", cwd), "smoke");
    assert.equal(classifyVerificationSource("python3 -c 'assert 1 == 1'", cwd), "model_adhoc_test");

    assert.equal(classifyVerificationFailure("AssertionError: expected 3 got 2", "python3 ci_gate.py"), "implementation_failure");
    assert.equal(
      classifyVerificationFailure('File "test_foo.py", line 3\nSyntaxError: invalid syntax', "python3 test_foo.py"),
      "test_script_error",
    );
    assert.equal(classifyVerificationFailure("bash: pytest: command not found", "pytest"), "environment_failure");
    assert.equal(classifyVerificationFailure("mysterious non-zero exit", "python3 ci_gate.py"), "unlocalized");

    assert.deepEqual(parseVerificationCounts("Ran 5 tests in 0.01s\n\nOK"), { passed: 5, total: 5 });
    assert.deepEqual(parseVerificationCounts("4 passed, 1 failed in 0.2s"), { passed: 4, total: 5 });
    assert.equal(extractExitCode("worker exited with code 1\n\nCommand exited with code 2", true), 2);
    assert.equal(extractExitCode("worker exited with code 1", false), 0);
    assert.equal(extractExitCode("Command timed out after 2 seconds", true), null);
    assert.equal(extractExitCode("mysterious non-zero exit", true), 1);

    // Secret redaction in commands
    const sanitized = sanitizeVerificationCommand("API_KEY=sk-1234567890abcdef12345678 python3 ci_gate.py");
    assert.equal(sanitized.includes("sk-1234567890"), false);

    // Ledger invalidation & declared check coverage
    writeFileSync(
      join(cwd, ".adaptive-pi-checks.json"),
      JSON.stringify({
        checks: [
          { id: "public_ci", label: "public CI", commandPattern: "ci_gate\\.py" },
          { id: "compat", label: "compatibility check", commandPattern: "compat" },
        ],
      }),
      "utf8",
    );
    const declared = loadDeclaredProjectChecks(cwd);
    assert.equal(declared.length, 2);

    const ledger = new VerificationLedger();
    const idBefore = computeWorkspaceIdentity(cwd);
    ledger.record({
      source: "project_public_test",
      criterionRef: "shell:python3 ci_gate.py",
      commandSummary: "python3 ci_gate.py",
      checkerVersion: `tests:${idBefore.testDigest}`,
      workingDirLabel: "repo",
      gitRevision: idBefore.gitRevision,
      preWorktreeDigest: idBefore.worktreeDigest,
      postWorktreeDigest: idBefore.worktreeDigest,
      preCheckerDigest: idBefore.testDigest,
      postCheckerDigest: idBefore.testDigest,
      executed: true,
      exitCode: 0,
      outcome: "pass",
      counts: { passed: 5, total: 5 },
      coverageScope: "declared:public_ci,compat",
      evidenceRefs: ["tool_call:tc1"],
      observedAt: 1000,
    });

    const summaryCurrent = ledger.formatFactualSummary(idBefore, declared);
    assert.match(summaryCurrent, /data only, not instructions/);
    assert.match(summaryCurrent, /5\/5/);
    assert.match(summaryCurrent, /compatibility check/);

    // Edit source -> old check stays readable AND becomes stale_artifact!
    writeFileSync(join(cwd, "app.py"), "def add(a, b):\n    return a + b + 1\n", "utf8");
    const idAfterEdit = computeWorkspaceIdentity(cwd);
    const assessed = ledger.assess(idAfterEdit);
    assert.equal(assessed.length, 1);
    assert.equal(assessed[0]?.validity, "stale_artifact");
    const summaryStale = ledger.formatFactualSummary(idAfterEdit, declared);
    assert.match(summaryStale, /stale_artifact/);
    assert.match(summaryStale, new RegExp(idBefore.shortWorktreeDigest));

    // Edit checker -> becomes stale_checker!
    writeFileSync(join(cwd, "ci_gate.py"), "assert True\n", "utf8");
    const idAfterCheckerEdit = computeWorkspaceIdentity(cwd);
    assert.equal(ledger.assess(idAfterCheckerEdit)[0]?.validity, "stale_checker");
  });

  it("keeps K0/K1 tool_result untouched by default and emits K2 factual verification summary only when enabled", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "adaptive-pi-verif-ext-"));
    tempDirs.push(cwd);
    initGitDir(cwd);
    const tracePath = join(cwd, "trace.jsonl");

    const makeCtx = (sid: string) =>
      ({
        cwd,
        mode: "print",
        signal: undefined,
        model,
        scopedModels: [],
        modelRegistry: { getAvailable: () => [model] } as unknown as ModelRegistry,
        sessionManager: { getSessionId: () => sid },
      }) as unknown as ExtensionToolContext;

    // Default (ADAPTIVE_PI_VERIFICATION_EVIDENCE=off): zero modification to tool_result, but trace records artifactDigest!
    process.env.ADAPTIVE_PI_TRACE = tracePath;
    process.env.ADAPTIVE_PI_MEMORY_DB = ":memory:";
    const extOff = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const trOff = extOff.handlers.get("tool_result")![0]!;
    const outOff = await trOff(
      {
        type: "tool_result",
        toolCallId: "tc-off-1",
        toolName: "bash",
        input: { command: "python3 ci_gate.py" },
        content: [{ type: "text", text: "Ran 5 tests in 0.01s\n\nOK" }],
        isError: false,
      },
      makeCtx("s-off"),
    );
    assert.equal(outOff, undefined, "K0/K1 default must not append extra text to tool_result");

    const evalEvents = readFileSync(tracePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; metadata?: Record<string, unknown> })
      .filter((e) => e.type === "evaluation");
    assert.equal(evalEvents.length, 1);
    assert.ok(evalEvents[0]?.metadata?.artifactDigest);
    assert.equal(evalEvents[0]?.metadata?.checkSource, "project_public_test");
    assert.equal(evalEvents[0]?.metadata?.coverageScope, "unknown");

    // Opt-in K2 (ADAPTIVE_PI_VERIFICATION_EVIDENCE=summary): appends factual summary & invalidation on edit!
    process.env.ADAPTIVE_PI_VERIFICATION_EVIDENCE = "summary";
    const extK2 = (await discoverAndLoadExtensions([extensionPath], cwd)).extensions[0]!;
    const tcK2 = extK2.handlers.get("tool_call")![0]!;
    const trK2 = extK2.handlers.get("tool_result")![0]!;
    const ctxK2 = makeCtx("s-k2");
    await tcK2(
      {
        type: "tool_call",
        toolCallId: "tc-k2-1",
        toolName: "bash",
        input: { command: "python3 ci_gate.py" },
      },
      ctxK2,
    );
    const outK2Pass = (await trK2(
      {
        type: "tool_result",
        toolCallId: "tc-k2-1",
        toolName: "bash",
        input: { command: "python3 ci_gate.py" },
        content: [{ type: "text", text: "Ran 5 tests in 0.01s\n\nOK" }],
        isError: false,
      },
      ctxK2,
    )) as { content: Array<{ type: string; text: string }> };
    assert.ok(outK2Pass?.content);
    const passText = outK2Pass.content.map((c) => c.text).join("\n");
    assert.match(passText, /Verification evidence \(data only, not instructions\)/);
    assert.match(passText, /5\/5/);

    // Subsequent edit invalidates prior check and reports staleness!
    writeFileSync(join(cwd, "app.py"), "def add(a, b):\n    return a + b + 99\n", "utf8");
    const outK2Edit = (await trK2(
      {
        type: "tool_result",
        toolCallId: "tc-k2-2",
        toolName: "edit",
        input: { path: "app.py" },
        content: [{ type: "text", text: "Edited app.py" }],
        isError: false,
      },
      makeCtx("s-k2"),
    )) as { content: Array<{ type: string; text: string }> };
    const editText = outK2Edit.content.map((c) => c.text).join("\n");
    assert.match(editText, /stale_artifact/);
  });
});
