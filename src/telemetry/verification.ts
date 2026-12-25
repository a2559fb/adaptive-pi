import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { redactSensitiveText } from "../memory/provenance.ts";
import { resolveExternalChecksPath } from "../runtime/paths.ts";
import { getGitRepoInfo } from "../runtime/worktree.ts";
import type { EvaluationOutcome } from "./evaluation.ts";

export type VerificationCheckSource =
  | "project_public_test"
  | "smoke"
  | "model_adhoc_test"
  | "build"
  | "lint"
  | "unknown";

export type VerificationFailureKind =
  | "implementation_failure"
  | "test_script_error"
  | "environment_failure"
  | "unlocalized";

export type VerificationValidity = "current" | "stale_artifact" | "stale_checker" | "needs_reverification";

export interface WorkspaceIdentity {
  gitRevision: string;
  worktreeDigest: string;
  shortWorktreeDigest: string;
  testDigest: string;
  configDigest: string;
  lockfileDigest: string;
  environmentSummary: string;
  fileCount: number;
  digestComplete: boolean;
  truncated: boolean;
  omittedFiles: number;
  unreadableFiles: number;
  metadataFallbackFiles: number;
  scanMs?: number;
  filesSeen?: number;
  bytesRead?: number;
  fallbackCount?: number;
  cacheHit?: boolean;
}

export interface ComputeWorkspaceIdentityOptions {
  maxFiles?: number;
  maxSingleFileBytes?: number;
}

export interface DeclaredProjectCheck {
  id: string;
  label: string;
  commandPattern?: string;
}

export interface VerificationRecord {
  checkId: string;
  source: VerificationCheckSource;
  criterionRef: string;
  commandSummary: string;
  checkerVersion: string;
  workingDirLabel: string;
  gitRevision: string;
  preWorktreeDigest: string;
  postWorktreeDigest: string;
  shortPostDigest: string;
  preCheckerDigest: string;
  postCheckerDigest: string;
  executed: boolean;
  exitCode: number | null;
  outcome: EvaluationOutcome;
  failureKind?: VerificationFailureKind;
  counts?: { passed: number; total: number };
  coverageScope: string;
  evidenceRefs: string[];
  observedAt: number;
  digestComplete?: boolean;
  truncated?: boolean;
}

export interface AssessedVerificationRecord {
  record: VerificationRecord;
  validity: VerificationValidity;
  reason?: string;
}

const IGNORED_DIRS = new Set([
  ".git",
  ".adaptive-pi",
  "node_modules",
  "target",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  "dist",
  ".pi-agent",
]);

const TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|smoke\.py|ci_gate\.py|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+_test\.rs|tests\/[^/]+\.rs)$/i;
const CONFIG_FILE_RE = /^(?:package\.json|tsconfig\.json|pyproject\.toml|pytest\.ini|setup\.cfg|setup\.py|Makefile|Cargo\.toml|adaptive-pi-checks\.json|\.adaptive-pi-checks\.json)$/i;
const LOCKFILE_RE = /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|requirements[^/]*\.txt|Cargo\.lock|go\.sum)$/i;

const MAX_FILES_HASHED = 2000;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_OMITTED_COUNT_SCAN = 10_000;

interface CollectedWorkspaceFiles {
  files: string[];
  truncated: boolean;
  omittedFiles: number;
  unreadableDirs: number;
}

function collectWorkspaceFiles(rootDir: string, maxFiles = MAX_FILES_HASHED): CollectedWorkspaceFiles {
  const results: string[] = [];
  let truncated = false;
  let omittedFiles = 0;
  let unreadableDirs = 0;
  const walk = (dir: string): void => {
    if (truncated && omittedFiles >= MAX_OMITTED_COUNT_SCAN) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      unreadableDirs += 1;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated && omittedFiles >= MAX_OMITTED_COUNT_SCAN) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile()) {
        if (entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) continue;
        if (results.length < maxFiles) {
          results.push(join(dir, entry.name));
        } else {
          truncated = true;
          omittedFiles += 1;
        }
      }
    }
  };
  walk(rootDir);
  return { files: results, truncated, omittedFiles, unreadableDirs };
}

interface HashedFileList {
  digest: string;
  metadataFallbackFiles: number;
  unreadableFiles: number;
  bytesRead: number;
}

function hashFileList(
  rootDir: string,
  files: readonly string[],
  maxSingleFileBytes = MAX_SINGLE_FILE_BYTES,
): HashedFileList {
  if (files.length === 0) return { digest: "none", metadataFallbackFiles: 0, unreadableFiles: 0, bytesRead: 0 };
  const h = createHash("sha256");
  let hashedAny = false;
  let metadataFallbackFiles = 0;
  let unreadableFiles = 0;
  let bytesRead = 0;
  for (const absPath of files) {
    try {
      const st = statSync(absPath);
      if (st.size > maxSingleFileBytes) {
        const rel = relative(rootDir, absPath).replace(/\\/g, "/");
        h.update(`${rel}\0size:${st.size}\0mtime:${st.mtimeMs}\0`);
        metadataFallbackFiles += 1;
        hashedAny = true;
        continue;
      }
      const rel = relative(rootDir, absPath).replace(/\\/g, "/");
      h.update(rel);
      h.update("\0");
      const content = readFileSync(absPath);
      bytesRead += content.length;
      h.update(content);
      h.update("\0");
      hashedAny = true;
    } catch {
      unreadableFiles += 1;
    }
  }
  return {
    digest: unreadableFiles > 0 ? "unknown" : hashedAny ? h.digest("hex") : "unknown",
    metadataFallbackFiles,
    unreadableFiles,
    bytesRead,
  };
}

/**
 * Computes a deterministic workspace identity combining Git commit revision with
 * content digests of uncommitted & untracked files, test scripts, config files,
 * dependency lockfiles, and runtime environment (v1.0 §6.1, Review §2.2).
 *
 * Two consecutive edits within the same Git commit always produce distinct worktreeDigest values.
 * If traversal is truncated, files are unreadable, or large files fall back to size+mtime,
 * `digestComplete` is explicitly set to `false` so callers never claim unbounded validity.
 */
export function computeWorkspaceIdentity(
  cwd: string,
  options?: ComputeWorkspaceIdentityOptions,
): WorkspaceIdentity {
  const maxFiles = options?.maxFiles ?? MAX_FILES_HASHED;
  const maxSingleFileBytes = options?.maxSingleFileBytes ?? MAX_SINGLE_FILE_BYTES;
  const scanStarted = performance.now();
  const git = getGitRepoInfo(cwd);
  const gitRevision = git?.revision ?? "unknown";
  let collected: CollectedWorkspaceFiles;
  try {
    collected = collectWorkspaceFiles(cwd, maxFiles);
  } catch {
    return {
      gitRevision,
      worktreeDigest: "unknown",
      shortWorktreeDigest: "unknown",
      testDigest: "unknown",
      configDigest: "unknown",
      lockfileDigest: "unknown",
      environmentSummary: `node:${process.version}|platform:${process.platform}`,
      fileCount: 0,
      digestComplete: false,
      truncated: false,
      omittedFiles: 0,
      unreadableFiles: 1,
      metadataFallbackFiles: 0,
      scanMs: Math.round((performance.now() - scanStarted) * 100) / 100,
      filesSeen: 0, bytesRead: 0, fallbackCount: 0, cacheHit: false,
    };
  }

  const { files, truncated, omittedFiles, unreadableDirs } = collected;
  const testFiles: string[] = [];
  const configFiles: string[] = [];
  const lockFiles: string[] = [];
  for (const absPath of files) {
    const rel = relative(cwd, absPath).replace(/\\/g, "/");
    const base = basename(absPath);
    if (TEST_FILE_RE.test(rel) || rel.startsWith("tests/")) {
      testFiles.push(absPath);
    }
    if (CONFIG_FILE_RE.test(base)) {
      configFiles.push(absPath);
    }
    if (LOCKFILE_RE.test(base)) {
      lockFiles.push(absPath);
    }
  }

  const worktreeHashed =
    files.length > 0
      ? hashFileList(cwd, files, maxSingleFileBytes)
      : { digest: "empty", metadataFallbackFiles: 0, unreadableFiles: 0, bytesRead: 0 };
  const worktreeDigest = worktreeHashed.digest;
  const shortWorktreeDigest =
    worktreeDigest === "unknown" || worktreeDigest === "empty" ? worktreeDigest : worktreeDigest.slice(0, 8);
  const testDigest =
    testFiles.length > 0 ? hashFileList(cwd, testFiles, maxSingleFileBytes).digest.slice(0, 16) : "none";
  const configDigest =
    configFiles.length > 0 ? hashFileList(cwd, configFiles, maxSingleFileBytes).digest.slice(0, 16) : "none";
  const lockfileDigest =
    lockFiles.length > 0 ? hashFileList(cwd, lockFiles, maxSingleFileBytes).digest.slice(0, 16) : "none";
  const unreadableFiles = worktreeHashed.unreadableFiles + unreadableDirs;
  const metadataFallbackFiles = worktreeHashed.metadataFallbackFiles;
  const digestComplete =
    !truncated &&
    unreadableFiles === 0 &&
    metadataFallbackFiles === 0 &&
    worktreeDigest !== "unknown";

  return {
    gitRevision,
    worktreeDigest,
    shortWorktreeDigest,
    testDigest,
    configDigest,
    lockfileDigest,
    environmentSummary: `node:${process.version}|platform:${process.platform}`,
    fileCount: files.length,
    digestComplete,
    truncated,
    omittedFiles,
    unreadableFiles,
    metadataFallbackFiles,
    scanMs: Math.round((performance.now() - scanStarted) * 100) / 100,
    filesSeen: files.length + omittedFiles,
    bytesRead: worktreeHashed.bytesRead,
    fallbackCount: metadataFallbackFiles,
    cacheHit: false,
  };
}

export interface LoadDeclaredChecksOptions {
  projectId?: string;
  configRoot?: string;
  env?: NodeJS.ProcessEnv;
}

function readDeclaredChecksManifest(
  manifestPath: string,
  options?: { rejectSymlink?: boolean },
): DeclaredProjectCheck[] | undefined {
  if (!existsSync(manifestPath)) return undefined;
  if (options?.rejectSymlink) {
    try {
      const stat = lstatSync(manifestPath);
      if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    } catch {
      return undefined;
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { checks?: unknown }).checks)) {
      const out: DeclaredProjectCheck[] = [];
      for (const item of (parsed as { checks: unknown[] }).checks) {
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          if (typeof rec.id === "string" && rec.id.trim()) {
            out.push({
              id: rec.id.trim(),
              label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : rec.id.trim(),
              ...(typeof rec.commandPattern === "string" ? { commandPattern: rec.commandPattern } : {}),
            });
          }
        }
      }
      return out;
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Loads explicitly declared public checks, preferring the external per-project
 * manifest under `<XDG_CONFIG_HOME>/adaptive-pi/projects/<projectId>/checks.json`
 * (or `ADAPTIVE_PI_CHECKS_FILE`), and falling back to repo-local
 * `.adaptive-pi-checks.json` / `adaptive-pi-checks.json`.
 * Never infers hidden evaluator coverage.
 */
export function loadDeclaredProjectChecks(
  cwd: string,
  options?: LoadDeclaredChecksOptions,
): DeclaredProjectCheck[] {
  const externalPath = resolveExternalChecksPath({
    cwd,
    ...(options?.projectId ? { projectId: options.projectId } : {}),
    ...(options?.configRoot ? { configRoot: options.configRoot } : {}),
    ...(options?.env ? { env: options.env } : {}),
  });
  if (externalPath) {
    const externalChecks = readDeclaredChecksManifest(externalPath, { rejectSymlink: true });
    if (externalChecks !== undefined) return externalChecks;
  }
  for (const manifestName of [".adaptive-pi-checks.json", "adaptive-pi-checks.json"]) {
    const localChecks = readDeclaredChecksManifest(join(cwd, manifestName));
    if (localChecks !== undefined) return localChecks;
  }
  return [];
}

/**
 * Matches a shell command against explicitly declared project checks.
 * Returns the unique matched check, or undefined if zero or multiple checks match.
 */
export function matchDeclaredProjectCheck(
  command: string,
  declared: readonly DeclaredProjectCheck[],
): DeclaredProjectCheck | undefined {
  if (!command || declared.length === 0) return undefined;
  const matches = declared.filter((check) => {
    if (!check.commandPattern) return command.includes(check.id);
    try {
      return new RegExp(check.commandPattern, "i").test(command);
    } catch {
      return false;
    }
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function classifyVerificationSource(command: string, cwd?: string): VerificationCheckSource {
  const trimmed = command.trim();
  if (!trimmed) return "unknown";
  if (/\bsmoke\.py\b/i.test(trimmed)) return "smoke";
  if (/\b(?:ci_gate\.py|public_test|npm\s+(?:run\s+)?test|node\s+--test|cargo\s+test|go\s+test)\b/i.test(trimmed)) {
    return "project_public_test";
  }
  if (/\b(?:pytest|unittest|vitest|jest|mocha)\b/i.test(trimmed)) {
    // Distinguish project test suite vs ad-hoc inline or temporary script
    if (/\s-c\s|\s-\s*<<|\/tmp\//.test(trimmed)) return "model_adhoc_test";
    if (cwd && existsSync(join(cwd, "tests"))) return "project_public_test";
    return "project_public_test";
  }
  if (/\b(?:tsc|npm\s+run\s+check|mypy)\b/i.test(trimmed)) return "build";
  if (/\b(?:eslint|ruff)\b/i.test(trimmed)) return "lint";
  if (/\bpython3?\b[\s\S]*(?:\s-c\s|\s-\s*<<|\bassert\b)/i.test(trimmed)) return "model_adhoc_test";
  if (/\bpython3?\b[\s\S]*\btest[a-zA-Z0-9_.-]*\.py\b/i.test(trimmed)) return "model_adhoc_test";
  return "unknown";
}

export function sanitizeVerificationCommand(command: string): string {
  const redacted = redactSensitiveText(command);
  const firstLine = redacted.split(/\r?\n/, 1)[0] ?? "";
  const stripped = firstLine
    .replace(/<<-?\s*['"]?[\w-]+['"]?.*$/, "")
    .replace(/\s+-c\s+['"][\s\S]*$/, " -c <inline>")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length > 100 ? `${stripped.slice(0, 97)}...` : stripped || "command";
}

export function extractExitCode(outputText: string, isError: boolean): number | null {
  if (!isError) return 0;
  // Pi appends its own exit status after command output. Take the last match so
  // output from a child process cannot impersonate the shell's final status.
  let resolved: number | undefined;
  for (const m of outputText.matchAll(/(?:exit(?:ed)?(?:\s+with)?\s+code|returncode)\s*[:=]?\s*(\d+)/gi)) {
    resolved = Number(m[1]);
  }
  if (resolved !== undefined) return resolved;
  if (/(?:timed out|killed|aborted|cancelled)/i.test(outputText)) return null;
  return 1;
}

export function parseVerificationCounts(outputText: string): { passed: number; total: number } | undefined {
  // Matches unittest "Ran N tests ... OK" or pytest "N passed" / "N passed, M failed"
  const pytestBoth = /(\d+)\s+passed,\s*(\d+)\s+failed/i.exec(outputText);
  if (pytestBoth) {
    const passed = Number(pytestBoth[1]);
    const failed = Number(pytestBoth[2]);
    if (Number.isFinite(passed) && Number.isFinite(failed) && passed + failed > 0) {
      return { passed, total: passed + failed };
    }
  }
  const pytestPass = /\b(\d+)\s+passed\b/i.exec(outputText);
  if (pytestPass && !/\b\d+\s+failed\b/i.test(outputText)) {
    const n = Number(pytestPass[1]);
    if (Number.isFinite(n) && n > 0) return { passed: n, total: n };
  }
  const unittestRan = /Ran\s+(\d+)\s+tests?\b/i.exec(outputText);
  if (unittestRan) {
    const total = Number(unittestRan[1]);
    if (Number.isFinite(total) && total > 0) {
      if (/\bOK\b/.test(outputText) && !/\bFAILED\b/.test(outputText)) {
        return { passed: total, total };
      }
      const failMatch = /failures=(\d+)/i.exec(outputText);
      const errMatch = /errors=(\d+)/i.exec(outputText);
      const bad = (failMatch ? Number(failMatch[1]) : 0) + (errMatch ? Number(errMatch[1]) : 0);
      if (bad > 0 && bad <= total) {
        return { passed: total - bad, total };
      }
    }
  }
  const slashPass = /\b(\d+)\s*\/\s*(\d+)\s*(?:tests?\s*)?(?:passed|ok)\b/i.exec(outputText);
  if (slashPass) {
    const passed = Number(slashPass[1]);
    const total = Number(slashPass[2]);
    if (Number.isFinite(passed) && Number.isFinite(total) && total > 0 && passed <= total) {
      return { passed, total };
    }
  }
  return undefined;
}

/**
 * Classifies verification failures into four orthogonal buckets (v1.0 §6.1).
 * Defaults conservatively to `"unlocalized"` when evidence is insufficient.
 */
export function classifyVerificationFailure(
  outputText: string,
  command: string,
): VerificationFailureKind {
  const text = outputText.trim();
  if (!text) return "unlocalized";

  if (
    /\b(?:command not found|No such file or directory|ENOENT|EACCES|PermissionError|ECONNREFUSED|timed out|exit(?:ed)?\s+with\s+code\s+124|killed)\b/i.test(
      text,
    ) ||
    /ModuleNotFoundError:\s+No module named\s+'(?!\.)(?:pytest|numpy|scipy|requests|yaml)/i.test(text)
  ) {
    return "environment_failure";
  }

  if (
    /usage:\s*pytest|unrecognized arguments:|error:\s*argument\b/i.test(text) ||
    (/(?:SyntaxError|IndentationError|NameError):/.test(text) &&
      (/(?:File\s+"<string>"|File\s+"[^"]*(?:test_[^"]*|smoke|ci_gate)[^"]*\.py")/.test(text) ||
        /\s-c\s|\s-\s*<</.test(command)))
  ) {
    return "test_script_error";
  }

  if (/\b(?:AssertionError|FAIL:|AssertionError\s*\[ERR_ASSERTION\]|FAILED\s*\(failures=)\b/.test(text)) {
    return "implementation_failure";
  }

  return "unlocalized";
}

/**
 * Session-scoped ledger of verification evidence bound to exact workspace & checker digests.
 * Retains all historical records and marks stale results whenever workspace or checker changes.
 */
export class VerificationLedger {
  readonly #records: VerificationRecord[] = [];
  readonly #preDeliveryReviews = new Set<string>();

  record(input: Omit<VerificationRecord, "checkId" | "shortPostDigest"> & { checkId?: string }): VerificationRecord {
    const shortPostDigest =
      input.postWorktreeDigest === "unknown" || input.postWorktreeDigest === "empty"
        ? input.postWorktreeDigest
        : input.postWorktreeDigest.slice(0, 8);
    const full: VerificationRecord = {
      checkId: input.checkId ?? randomUUID(),
      shortPostDigest,
      ...input,
    };
    this.#records.push(full);
    return structuredClone(full);
  }

  listAll(): VerificationRecord[] {
    return this.#records.map((r) => structuredClone(r));
  }

  /** Latest passing project-public check that is still current for the given workspace identity. */
  latestPassingPublicCheck(currentIdentity: WorkspaceIdentity): VerificationRecord | undefined {
    const assessed = this.assess(currentIdentity);
    for (let i = assessed.length - 1; i >= 0; i -= 1) {
      const item = assessed[i]!;
      if (item.validity !== "current") continue;
      if (item.record.source !== "project_public_test") continue;
      if (item.record.outcome !== "pass") continue;
      return structuredClone(item.record);
    }
    return undefined;
  }

  hasCurrentPublicCheckPass(currentIdentity: WorkspaceIdentity): boolean {
    return this.latestPassingPublicCheck(currentIdentity) !== undefined;
  }

  /** Alias kept for callers using the shorter public-check terminology. */
  hasPassingPublicCheck(currentIdentity: WorkspaceIdentity): boolean {
    return this.hasCurrentPublicCheckPass(currentIdentity);
  }

  hasPreDeliveryReview(worktreeDigest: string): boolean {
    return this.#preDeliveryReviews.has(worktreeDigest);
  }

  /** Atomically claims the at-most-once pre-delivery review slot for a worktree digest. */
  markPreDeliveryReview(worktreeDigest: string): boolean {
    if (!worktreeDigest || worktreeDigest === "unknown" || worktreeDigest === "empty") return false;
    if (this.#preDeliveryReviews.has(worktreeDigest)) return false;
    this.#preDeliveryReviews.add(worktreeDigest);
    return true;
  }

  reviewedWorktreeDigests(): string[] {
    return [...this.#preDeliveryReviews];
  }

  /** Alias for at-most-once per-digest review claim. */
  markReviewTriggered(worktreeDigest: string): boolean {
    return this.markPreDeliveryReview(worktreeDigest);
  }

  isReviewTriggered(worktreeDigest: string): boolean {
    return this.hasPreDeliveryReview(worktreeDigest);
  }

  /** Restores previously captured records for a branch continuing from a study snapshot. */
  restore(records: readonly VerificationRecord[]): void {
    if (!Array.isArray(records)) throw new Error("Invalid verification ledger snapshot");
    const restored = records.map((record) => {
      if (!record || typeof record !== "object" || typeof record.checkId !== "string" ||
          typeof record.criterionRef !== "string" || typeof record.outcome !== "string") {
        throw new Error("Invalid verification ledger record");
      }
      return structuredClone(record);
    });
    this.#records.splice(0, this.#records.length, ...restored);
  }

  assess(currentIdentity: WorkspaceIdentity): AssessedVerificationRecord[] {
    return this.#records.map((record) => {
      let validity: VerificationValidity;
      let reason: string | undefined;
      if (currentIdentity.truncated || record.truncated === true) {
        validity = "needs_reverification";
        reason = "worktree_scan_truncated";
      } else if (
        currentIdentity.digestComplete === false ||
        record.digestComplete === false ||
        currentIdentity.worktreeDigest === "unknown" ||
        record.postWorktreeDigest === "unknown"
      ) {
        validity = "needs_reverification";
        reason = "incomplete_digest";
      } else if (!record.preWorktreeDigest || record.preWorktreeDigest === "unknown") {
        validity = "needs_reverification";
        reason = "pre_snapshot_missing";
      } else if (
        record.preWorktreeDigest !== record.postWorktreeDigest ||
        (record.preCheckerDigest &&
          record.preCheckerDigest !== "unknown" &&
          record.preCheckerDigest !== record.postCheckerDigest)
      ) {
        validity = "needs_reverification";
        reason = "artifact_mutated_during_check";
      } else if (record.postCheckerDigest !== currentIdentity.testDigest) {
        validity = "stale_checker";
        reason = "checker_changed";
      } else if (record.postWorktreeDigest !== currentIdentity.worktreeDigest) {
        validity = "stale_artifact";
        reason = "artifact_changed_after_check";
      } else {
        validity = "current";
      }
      return {
        record: structuredClone(record),
        validity,
        ...(reason === undefined ? {} : { reason }),
      };
    });
  }

  /**
   * Produces a strictly factual, non-prescriptive verification summary for optional K2 disclosure.
   * Never tells the model to stop or continue; unknown or truncated coverage stays explicitly disclosed.
   */
  formatFactualSummary(
    currentIdentity: WorkspaceIdentity,
    declaredChecks: readonly DeclaredProjectCheck[] = [],
  ): string {
    const assessed = this.assess(currentIdentity);
    const revTag =
      currentIdentity.gitRevision !== "unknown" ? ` (commit ${currentIdentity.gitRevision.slice(0, 7)})` : "";
    const parts: string[] = [
      `Verification evidence (data only, not instructions): current worktree ${currentIdentity.shortWorktreeDigest}${revTag}.`,
    ];

    if (!currentIdentity.digestComplete) {
      const scopeNotes: string[] = [];
      if (currentIdentity.truncated) {
        scopeNotes.push(`truncated at ${currentIdentity.fileCount} files (${currentIdentity.omittedFiles} omitted)`);
      }
      if (currentIdentity.unreadableFiles > 0) {
        scopeNotes.push(`${currentIdentity.unreadableFiles} unreadable`);
      }
      if (currentIdentity.metadataFallbackFiles > 0) {
        scopeNotes.push(`${currentIdentity.metadataFallbackFiles} large-file size/mtime fallback`);
      }
      parts.push(`Digest coverage incomplete (${scopeNotes.join(", ") || "unknown"}); cannot certify full worktree freshness.`);
    }

    const currentChecks = assessed.filter((a) => a.validity === "current");
    const staleChecks = assessed.filter((a) => a.validity !== "current");

    if (currentChecks.length > 0) {
      const items = currentChecks.slice(-5).map((a) => {
        const r = a.record;
        const countStr = r.counts ? ` (${r.counts.passed}/${r.counts.total})` : "";
        const failStr = r.failureKind ? ` [${r.failureKind}]` : "";
        return `[${r.source}] ${r.criterionRef}: ${r.outcome}${countStr}${failStr}`;
      });
      parts.push(`Current-version checks: ${items.join("; ")}.`);
    } else {
      parts.push("Current-version checks: none certified on current worktree.");
    }

    if (declaredChecks.length > 0) {
      const missingDeclared = declaredChecks.filter((dc) => {
        const pat = dc.commandPattern ? new RegExp(dc.commandPattern, "i") : new RegExp(dc.id, "i");
        return !currentChecks.some((a) => pat.test(a.record.commandSummary) || pat.test(a.record.criterionRef));
      });
      if (missingDeclared.length > 0) {
        parts.push(`Declared checks not run on current worktree: ${missingDeclared.map((d) => d.label).join(", ")}.`);
      }
    } else {
      parts.push("Declared full check scope: unknown (observed checks do not prove all requirements are satisfied).");
    }

    if (staleChecks.length > 0) {
      const staleItems = staleChecks.slice(-4).map((a) => {
        const r = a.record;
        const why = a.reason ? `: ${a.reason}` : "";
        return `[${r.source}] ${r.criterionRef}: ${r.outcome} (on ${r.shortPostDigest}, ${a.validity}${why})`;
      });
      parts.push(`Prior/unverified checks: ${staleItems.join("; ")}.`);
    }

    return parts.join(" ");
  }
}
