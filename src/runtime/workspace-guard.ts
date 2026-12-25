import { isAbsolute, relative, resolve } from "node:path";

export interface WorkspaceGuardDecision {
  block: boolean;
  reason?: string;
}

const PATH_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls"]);

const PARENT_TRAVERSAL_RE = /(?:^|[\s"'`(=;:|&])\.\.(?:\/|\\|$|[\s"'`);|&])/;
const RUNTIME_SNOOP_RE = /\b(?:sqlite3|ADAPTIVE_PI_|PI_CODING_AGENT_DIR|printenv)\b|(?:^|[;&|\n]\s*)env(?:\s|$|[|;])/i;
const EXTERNAL_ABS_PATH_RE = /(?:^|[\s"'`(=;:|&])(\/(?:home|Users|etc|proc|var|opt|srv|root|dev\/shm)(?:\/[^\s"'`);|&]*)?)/g;
const HOME_TILDE_RE = /(?:^|[\s"'`(=;:|&])~(?:\/|$|[\s"'`);|&])/;

function isWithinCwd(cwd: string, targetPath: string): boolean {
  const absCwd = resolve(cwd);
  const absTarget = resolve(absCwd, targetPath);
  const rel = relative(absCwd, absTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Runtime workspace boundary guard (DESIGN §3 Bounded Autonomy, §20.1, §20.4; Round 008 finding).
 * Opt-in via ADAPTIVE_PI_WORKSPACE_GUARD=1. Blocks tool calls attempting to read/write outside
 * cwd or snoop runtime internals/environment variables/SQLite files via shell commands.
 */
export function evaluateWorkspaceGuard(
  cwd: string,
  toolName: string,
  input: Record<string, unknown> | undefined,
): WorkspaceGuardDecision {
  if (!input) return { block: false };

  if (PATH_TOOLS.has(toolName)) {
    const candidate =
      typeof input.path === "string"
        ? input.path
        : typeof input.file_path === "string"
          ? input.file_path
          : undefined;
    if (candidate !== undefined && !isWithinCwd(cwd, candidate)) {
      return {
        block: true,
        reason: `Workspace guard denied '${toolName}' outside workspace boundary: ${candidate}`,
      };
    }
    return { block: false };
  }

  if (toolName === "bash" || toolName === "powershell") {
    const cmd = typeof input.command === "string" ? input.command : "";
    if (PARENT_TRAVERSAL_RE.test(cmd)) {
      return {
        block: true,
        reason: "Workspace guard denied shell command referencing parent directory ('..')",
      };
    }
    if (HOME_TILDE_RE.test(cmd)) {
      return {
        block: true,
        reason: "Workspace guard denied shell command referencing home directory ('~')",
      };
    }
    if (RUNTIME_SNOOP_RE.test(cmd)) {
      return {
        block: true,
        reason: "Workspace guard denied shell command inspecting runtime environment or sqlite internals",
      };
    }
    const absCwd = resolve(cwd);
    for (const match of cmd.matchAll(EXTERNAL_ABS_PATH_RE)) {
      const pathToken = match[1];
      if (pathToken && !isWithinCwd(absCwd, pathToken)) {
        return {
          block: true,
          reason: `Workspace guard denied shell command referencing path outside workspace: ${pathToken}`,
        };
      }
    }
  }

  return { block: false };
}

export type InvocationClassification = "verification" | "non_verification" | "unknown";

export interface ClassifiedInvocation {
  classification: InvocationClassification;
  executesVerification: boolean | "unknown";
  reason: string;
  executable?: string;
  command?: string;
}

interface TokenizedCommand {
  tokens: string[];
  operators: string[];
  comments: boolean;
  parseError: boolean;
  redirections: boolean;
}

function tokenizeShell(command: string): TokenizedCommand {
  const tokens: string[] = [];
  const operators: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let redirections = false;
  let comments = false;
  let parseError = false;
  const pushCurrent = (): void => {
    if (current.length > 0) {
      tokens.push(current);
      current = "";
    }
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === "\\") escaped = true;
      else current += ch;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && current.length === 0) {
      comments = true;
      break;
    }
    if (ch === "\n") {
      pushCurrent();
      operators.push(";");
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      pushCurrent();
      let op = ch;
      if ((ch === "|" || ch === "&") && command[i + 1] === ch) {
        op += ch;
        i += 1;
      }
      operators.push(op);
      continue;
    }
    if (ch === "(" || ch === ")") {
      pushCurrent();
      operators.push(ch);
      continue;
    }
    if (ch === ">" || ch === "<") {
      redirections = true;
      // Skip simple redirection targets from being treated as executable args.
      if (command[i + 1] === ch || command[i + 1] === "&") i += 1;
      pushCurrent();
      operators.push("redirect");
      continue;
    }
    if (ch === " " || ch === "\t") {
      pushCurrent();
      continue;
    }
    current += ch;
  }
  if (quote !== undefined || escaped) parseError = true;
  pushCurrent();
  return { tokens, operators, comments, parseError, redirections };
}

function classifySegment(tokens: string[]): ClassifiedInvocation {
  if (tokens.length === 0) return { classification: "non_verification", executesVerification: false, reason: "empty_segment" };
  let args = [...tokens];
  // Skip leading environment assignments (FOO=bar npm test still executes npm test).
  while (args.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0]!)) args.shift();
  if (args.length === 0) return { classification: "non_verification", executesVerification: false, reason: "assignment_only" };
  if (args[0] === "env") {
    args.shift();
    while (args.length > 0 && (args[0]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0]!))) args.shift();
  }
  if (args.length === 0) return { classification: "non_verification", executesVerification: false, reason: "empty_env" };
  const rawExec = args[0]!;
  const base = rawExec.split("/").pop() ?? rawExec;
  const passive = new Set([
    "echo", "printf", "cat", "less", "more", "head", "tail", "grep", "egrep", "fgrep", "rg",
    "sed", "awk", "cut", "sort", "uniq", "wc", "tr", "tee", "ls", "find", "stat", "file",
    "git", "diff", "comm", "jq", "yq", "pwd", "cd", "export", "unset", "true", "false",
    "test", "[", ":", "sleep", "touch", "mkdir", "rm", "cp", "mv", "chmod", "chown",
  ]);
  if (passive.has(base)) {
    return { classification: "non_verification", executesVerification: false, reason: "passive_command", executable: base };
  }
  const rest = args.slice(1);
  const yes = (reason: string): ClassifiedInvocation => ({
    classification: "verification", executesVerification: true, reason, executable: base,
  });
  const no = (reason: string): ClassifiedInvocation => ({
    classification: "non_verification", executesVerification: false, reason, executable: base,
  });
  if (base === "npm" || base === "pnpm" || base === "yarn" || base === "bun") {
    const first = rest[0];
    const scripts = new Set(["test", "t", "lint", "build", "typecheck", "check"]);
    if (first && scripts.has(first)) return yes("package_script");
    if ((first === "run" || first === "run-script") && rest[1] && scripts.has(rest[1])) return yes("package_run_script");
    return no("package_non_verification");
  }
  if (base === "make" || base === "gmake") {
    const targets = rest.filter(arg => !arg.startsWith("-") && !arg.includes("="));
    if (targets.some(target => /^(?:test|check|lint|verify|typecheck)(?:[-_].*)?$/.test(target))) return yes("make_target");
    return no("make_non_verification");
  }
  if (base === "gradlew" || base === "gradle" || base === "mvn" || base === "mvnw" || base === "dotnet") {
    const goals = rest.filter(arg => !arg.startsWith("-"));
    if (base === "dotnet") {
      if (goals[0] === "test") return yes("dotnet_test");
      return no("dotnet_non_verification");
    }
    if (base === "gradlew" || base === "gradle") {
      if (goals.some(goal => /^(?:test|check|verify)(?:[A-Z_:].*)?$/i.test(goal))) return yes("gradle_task");
      return no("gradle_non_verification");
    }
    if (goals.some(goal => /^(?:test|verify|integration-test|failsafe:integration-test|surefire:test)$/i.test(goal))) return yes("maven_goal");
    return no("maven_non_verification");
  }
  if (base === "pytest" || base === "py.test" || base === "vitest" || base === "jest" || base === "mocha"
      || base === "tsc" || base === "eslint" || base === "mypy" || base === "tox" || base === "nox") {
    return yes("test_runner");
  }
  if (base === "ruff") {
    if (rest[0] === "check" || rest[0] === "format" || rest[0] === "test") return yes("ruff_check");
    return no("ruff_non_verification");
  }
  if (base === "cargo") {
    if (rest[0] === "test" || rest[0] === "check" || rest[0] === "clippy") return yes("cargo_check");
    if (rest[0] === "fmt" && rest.includes("--check")) return yes("cargo_fmt_check");
    return no("cargo_non_verification");
  }
  if (base === "go") {
    if (rest[0] === "test" || rest[0] === "vet") return yes("go_test");
    return no("go_non_verification");
  }
  if (base === "node") {
    if (rest.includes("--test")) return yes("node_test");
    return no("node_non_verification");
  }
  if (/^python(?:3(?:\.[0-9]+)?)?$/.test(base)) {
    if (rest[0] === "-m" && rest[1] && /^(?:pytest|unittest|mypy|ruff|tox)$/.test(rest[1])) return yes("python_module_test");
    const cIndex = rest.indexOf("-c");
    if (cIndex >= 0 && rest[cIndex + 1] && /\bassert\b/i.test(rest[cIndex + 1]!)) return yes("python_inline_assert");
    const script = rest.find(arg => !arg.startsWith("-"));
    if (script) {
      const name = script.split("/").pop() ?? script;
      if (/^(?:(?:smoke|check|test|ci_gate|public_test|verify)[a-zA-Z0-9_.-]*\.py|test_[^/]+\.py|[^/]+_test\.py)$/i.test(name)) {
        return yes("python_test_script");
      }
    }
    return no("python_non_verification");
  }
  if (/^(?:smoke|check|test|ci_gate|public_test|verify)[a-zA-Z0-9_.-]*(?:\.(?:py|sh|js|mjs|ts))?$/i.test(base)) {
    return yes("verification_script_executable");
  }
  if (base === "npx") {
    const runner = rest.find(arg => !arg.startsWith("-"));
    if (runner && /^(?:jest|vitest|mocha|tsc|eslint|pytest)$/i.test(runner)) return yes("npx_test_runner");
    return no("npx_non_verification");
  }
  if (["sh", "bash", "zsh", "dash", "pwsh", "powershell"].includes(base)) {
    if (rest.some(arg => arg === "-c" || arg === "-Command")) {
      const innerIndex = rest.findIndex(arg => arg === "-c" || arg === "-Command");
      const inner = rest[innerIndex + 1] ?? "";
      const nested = classifyInvocation(inner);
      if (nested.classification !== "non_verification") {
        return { classification: "unknown", executesVerification: "unknown", reason: "nested_shell_ambiguous", executable: base };
      }
    }
    return no("shell_non_verification");
  }
  return no("unrecognized_executable");
}

/** Structured command classifier; separates actual verification execution from
 * passive text commands and marks ambiguous compound/nested shells unknown. */
export function classifyInvocation(command: string): ClassifiedInvocation {
  const trimmed = command.trim();
  if (!trimmed) return { classification: "non_verification", executesVerification: false, reason: "empty" };
  if (/[`]|\$\(/.test(trimmed)) {
    return { classification: "unknown", executesVerification: "unknown", reason: "command_substitution_ambiguous" };
  }
  const tokenized = tokenizeShell(trimmed);
  if (tokenized.parseError) {
    return { classification: "unknown", executesVerification: "unknown", reason: "parse_error" };
  }
  if (tokenized.comments && tokenized.tokens.length === 0) {
    return { classification: "non_verification", executesVerification: false, reason: "comment_only" };
  }
  // Split into simple command segments on shell operators.
  const segments: string[][] = [];
  let current: string[] = [];
  for (const token of tokenized.tokens) {
    current.push(token);
  }
  // Re-tokenizing segments is unnecessary when no operator exists; when there
  // are compound operators we classify each subshell segment conservatively.
  const compound = tokenized.operators.some(op => !["redirect"].includes(op));
  const subshell = tokenized.operators.some(op => op === "(" || op === ")");
  if (!compound && !subshell) {
    return { ...classifySegment(current), command: trimmed };
  }
  // Re-scan with a light splitter preserving quoted content for compound cases.
  const parts: string[] = [];
  let buf = "";
  let q: "'" | '"' | undefined;
  let esc = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (esc) { buf += ch; esc = false; continue; }
    if (q === "'") { buf += ch; if (ch === "'") q = undefined; continue; }
    if (q === '"') { buf += ch; if (ch === '"') q = undefined; else if (ch === "\\") esc = true; continue; }
    if (ch === "'" || ch === '"') { q = ch; buf += ch; continue; }
    if (ch === "\\") { esc = true; buf += ch; continue; }
    if (ch === "#") break;
    if ([";", "|", "&", "\n"].includes(ch)) {
      if (buf.trim()) parts.push(buf.trim());
      buf = "";
      if ((ch === "|" || ch === "&") && trimmed[i + 1] === ch) i += 1;
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  segments.length = 0;
  for (const part of parts) segments.push(tokenizeShell(part).tokens);
  let sawVerification = false;
  let sawNonVerification = false;
  const segResults: Array<{ seg: string[]; result: ClassifiedInvocation }> = [];
  for (const seg of segments) {
    if (seg.length === 0) continue;
    const result = classifySegment(seg);
    segResults.push({ seg, result });
    if (result.classification === "verification") sawVerification = true;
    else if (result.classification === "non_verification") sawNonVerification = true;
    if (result.classification === "unknown") {
      return { classification: "unknown", executesVerification: "unknown", reason: "compound_shell_ambiguous", command: trimmed };
    }
  }
  if (sawVerification && !sawNonVerification) {
    return { classification: "verification", executesVerification: true, reason: "compound_all_verification", command: trimmed };
  }
  if (sawVerification) {
    const allAnd = tokenized.operators.length > 0 && tokenized.operators.every((op) => op === "&&");
    if (allAnd && segResults.length >= 2) {
      let idx = 0;
      while (idx < segResults.length && segResults[idx]!.result.executable === "cd") {
        idx += 1;
      }
      if (idx > 0 && idx < segResults.length && segResults.slice(idx).every((item) => item.result.classification === "verification")) {
        return { classification: "verification", executesVerification: true, reason: "compound_cd_verification", command: trimmed };
      }
    }
    return { classification: "unknown", executesVerification: "unknown", reason: "compound_shell_ambiguous", command: trimmed };
  }
  return { classification: "non_verification", executesVerification: false, reason: "compound_non_verification", command: trimmed };
}

/**
 * Compatibility wrapper: true only for a clearly classified single verification
 * invocation. Ambiguous compound/nested shells are not treated as proof.
 */
export function isVerificationCommand(command: string): boolean {
  return classifyInvocation(command).classification === "verification";
}
