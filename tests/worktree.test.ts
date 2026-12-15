import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { PermissionError } from "../src/errors.ts";
import { createIsolatedWorktree, getGitRepoInfo } from "../src/runtime/worktree.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-git-"));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "app.txt"), "hello v1\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

describe("Git worktree isolation", () => {
  it("rejects non-git directories cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "adaptive-pi-nongit-"));
    tempDirs.push(dir);
    assert.equal(getGitRepoInfo(dir), undefined);
    assert.throws(() => createIsolatedWorktree(dir, "agent-1"), PermissionError);
  });

  it("isolates edits from main workspace, captures unified patch + untracked files, and cleans up", () => {
    const repo = initGitRepo();
    const wt = createIsolatedWorktree(repo, "agent-42");

    try {
      assert.equal(existsSync(wt.worktreePath), true);
      writeFileSync(join(wt.worktreePath, "app.txt"), "hello v2\n", "utf8");
      writeFileSync(join(wt.worktreePath, "new_helper.txt"), "new content\n", "utf8");

      // Main workspace remains completely untouched.
      assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "hello v1\n");
      assert.equal(existsSync(join(repo, "new_helper.txt")), false);

      const changes = wt.captureChanges();
      assert.equal(changes.hasChanges, true);
      assert.deepEqual(changes.modifiedFiles, ["app.txt"]);
      assert.deepEqual(changes.untrackedFiles, ["new_helper.txt"]);
      assert.match(changes.patch, /-hello v1/);
      assert.match(changes.patch, /\+hello v2/);
      assert.match(changes.patch, /\+new content/);
    } finally {
      wt.cleanup();
    }

    assert.equal(existsSync(wt.worktreePath), false);
  });
});
