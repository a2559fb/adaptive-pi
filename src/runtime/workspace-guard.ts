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

/**
 * Distinguishes actual execution of test/verification commands from passive file reads
 * like `cat smoke.py` (Round 008 audit finding).
 */
export function isVerificationCommand(command: string): boolean {
  if (!command.trim()) return false;
  if (
    /\b(?:pytest|vitest|jest|mocha|unittest|tsc|eslint|mypy|ruff|cargo\s+test|go\s+test|npm\s+(?:run\s+)?(?:test|check)|node\s+--test)\b/i.test(
      command,
    )
  ) {
    return true;
  }
  // Detect python actually executing smoke/check/test/ci_gate/verify scripts or inline assertions.
  if (/\bpython3?\b[\s\S]*(?:\b(?:smoke|check|test|ci_gate|public_test|verify)[a-zA-Z0-9_.-]*\.py\b|\bassert\b)/i.test(command)) {
    return true;
  }
  return false;
}
