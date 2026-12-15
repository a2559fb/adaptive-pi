import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { PermissionError, RuntimeError } from "../errors.ts";

export interface IsolatedWorktree {
  readonly agentId: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseRevision: string;
  /** Captures modified/untracked files and a unified patch relative to baseRevision. */
  captureChanges(): WorktreeChanges;
  /** Removes the temporary git worktree directory and prunes git worktree metadata. */
  cleanup(): void;
}

export interface WorktreeChanges {
  baseRevision: string;
  modifiedFiles: string[];
  untrackedFiles: string[];
  patch: string;
  hasChanges: boolean;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

export function getGitRepoInfo(cwd: string): { repoRoot: string; revision: string } | undefined {
  try {
    const repoRoot = runGit(cwd, ["rev-parse", "--show-toplevel"]);
    const revision = runGit(repoRoot, ["rev-parse", "HEAD"]);
    return { repoRoot, revision };
  } catch {
    return undefined;
  }
}

/**
 * Creates a detached Git worktree for isolated candidate edits (DESIGN §5.1, §20.2).
 * Note: Git worktree provides filesystem branch/edit isolation, NOT an OS security sandbox.
 */
export function createIsolatedWorktree(cwd: string, agentId: string, baseDir?: string): IsolatedWorktree {
  const info = getGitRepoInfo(cwd);
  if (!info) {
    throw new PermissionError(
      "Workspace mode 'isolated' requires a Git repository with at least one commit",
    );
  }

  const safeId = agentId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const worktreesRoot = resolve(baseDir ?? join(info.repoRoot, ".adaptive-pi", "worktrees"));
  mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = join(worktreesRoot, safeId);

  try {
    runGit(info.repoRoot, ["worktree", "add", "--detach", worktreePath, info.revision]);
  } catch (error) {
    throw new RuntimeError(
      "worktree_create_failed",
      `Failed to create isolated git worktree: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let cleaned = false;

  const captureChanges = (): WorktreeChanges => {
    if (cleaned || !existsSync(worktreePath)) {
      return {
        baseRevision: info.revision,
        modifiedFiles: [],
        untrackedFiles: [],
        patch: "",
        hasChanges: false,
      };
    }
    const statusOutput = runGit(worktreePath, ["status", "--porcelain"]);
    const modifiedFiles: string[] = [];
    const untrackedFiles: string[] = [];
    for (const line of statusOutput.split("\n")) {
      if (!line.trim()) continue;
      const code = line.slice(0, 2);
      const filePath = line.slice(3).trim();
      if (!filePath) continue;
      if (code === "??") untrackedFiles.push(filePath);
      else modifiedFiles.push(filePath);
    }

    const parts: string[] = [];
    const trackedDiff = runGit(worktreePath, ["diff", "HEAD"]);
    if (trackedDiff.length > 0) parts.push(trackedDiff);

    for (const relPath of untrackedFiles) {
      const fullPath = join(worktreePath, relPath);
      try {
        const content = readFileSync(fullPath, "utf8");
        const lines = content.split("\n");
        const body = lines.map((l) => `+${l}`).join("\n");
        parts.push(
          `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}`,
        );
      } catch {
        parts.push(`# untracked binary or unreadable file: ${relPath}`);
      }
    }

    const patch = parts.join("\n");
    return {
      baseRevision: info.revision,
      modifiedFiles,
      untrackedFiles,
      patch,
      hasChanges: modifiedFiles.length > 0 || untrackedFiles.length > 0,
    };
  };

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      runGit(info.repoRoot, ["worktree", "remove", "--force", worktreePath]);
    } catch {
      rmSync(worktreePath, { recursive: true, force: true });
      try {
        runGit(info.repoRoot, ["worktree", "prune"]);
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  return {
    agentId,
    repoRoot: info.repoRoot,
    worktreePath,
    baseRevision: info.revision,
    captureChanges,
    cleanup,
  };
}
