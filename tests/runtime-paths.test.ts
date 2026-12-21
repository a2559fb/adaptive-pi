import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { ensurePrivateDirectory, migrationPreflight, resolveRuntimePaths } from "../src/runtime/paths.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

it("v1.5 daily runtime paths are external, private and never silently repo-local", () => {
  const root = tempDir("v15-repo-");
  const xdg = tempDir("v15-xdg-");
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "a.txt"), "x");
    const env = { HOME: xdg, XDG_CONFIG_HOME: join(xdg, "config"), XDG_DATA_HOME: join(xdg, "data"),
      XDG_STATE_HOME: join(xdg, "state"), XDG_CACHE_HOME: join(xdg, "cache"), ADAPTIVE_PI_MODE: "daily" } as NodeJS.ProcessEnv;
    const resolved = resolveRuntimePaths({ cwd: root, env, runId: "run:test1" });
    assert.equal(resolved.mode, "daily");
    assert.equal(resolved.safe, true, JSON.stringify(resolved.conflicts));
    assert.equal(resolved.projectRoot.startsWith("/") || resolved.projectRoot.length > 0, true);
    for (const key of ["tracePath", "memoryDbPath", "artifactsDir", "worktreesRoot"] as const) {
      assert.equal(resolved.paths[key]!.startsWith(join(xdg)), true, key);
    }
    assert.equal(resolved.paths.memoryDbPath.includes(join(root, ".adaptive-pi")), false);
    assert.match(resolved.paths.tracePath, /runs\/run_test1\/trace\.jsonl$/);
    assert.equal(resolved.storageKey.startsWith("project-"), true);
    // Relative XDG root is rejected with a warning and never points into the repo.
    const relative = resolveRuntimePaths({ cwd: root, env: { ...env, XDG_STATE_HOME: "relative/state" }, runId: "run:test2" });
    assert.ok(relative.warnings.includes("invalid_xdg_absolute:XDG_STATE_HOME"));
    assert.equal(relative.safe, true);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(xdg, { recursive: true, force: true }); }
});

it("v1.5 daily paths conflict inside workspace and support read-only legacy preflight", () => {
  const root = tempDir("v15-repo2-");
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    const inside = resolveRuntimePaths({ cwd: root, env: {
      HOME: root, XDG_STATE_HOME: join(root, "state"), XDG_DATA_HOME: join(root, "data"),
      XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
      ADAPTIVE_PI_MODE: "daily",
    } as NodeJS.ProcessEnv, runId: "run:test" });
    assert.equal(inside.safe, false);
    assert.ok(inside.conflicts.some(c => c.startsWith("runtime_path_inside_workspace:")));
    mkdirSync(join(root, ".adaptive-pi"), { recursive: true });
    writeFileSync(join(root, ".adaptive-pi", "memory.sqlite"), "not-a-real-db");
    const xdg = tempDir("v15-xdg2-");
    try {
      const daily = resolveRuntimePaths({ cwd: root, env: {
        HOME: xdg, XDG_STATE_HOME: join(xdg, "state"), XDG_DATA_HOME: join(xdg, "data"),
        XDG_CONFIG_HOME: join(xdg, "config"), XDG_CACHE_HOME: join(xdg, "cache"),
        ADAPTIVE_PI_MODE: "daily",
      } as NodeJS.ProcessEnv, runId: "run:test" });
      assert.equal(daily.legacy.found, true);
      const preflight = migrationPreflight(daily);
      assert.equal(preflight.dryRun, true);
      assert.equal(preflight.oldPath?.startsWith(root), true);
      assert.equal(preflight.newPath?.startsWith(xdg), true);
      writeFileSync(join(root, ".adaptive-pi", "memory.sqlite-wal"), "wal");
      const withWal = resolveRuntimePaths({ cwd: root, env: {
        HOME: xdg, XDG_STATE_HOME: join(xdg, "state"), XDG_DATA_HOME: join(xdg, "data"),
        XDG_CONFIG_HOME: join(xdg, "config"), XDG_CACHE_HOME: join(xdg, "cache"),
        ADAPTIVE_PI_MODE: "daily",
      } as NodeJS.ProcessEnv, runId: "run:test" });
      assert.equal(migrationPreflight(withWal).safeToMigrate, false);
    } finally { rmSync(xdg, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("v1.5 ensurePrivateDirectory rejects symlinked parents", () => {
  const base = tempDir("v15-safe-");
  try {
    const real = join(base, "real");
    mkdirSync(real, { mode: 0o700 });
    const link = join(base, "link");
    symlinkSync(real, link);
    const got = ensurePrivateDirectory(join(link, "child"));
    assert.equal(got.ok, false);
    assert.equal(ensurePrivateDirectory(join(base, "ok")).ok, true);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
it("v1.5 persistent user config selects daily mode without env override", () => {
  const root = tempDir("v15-cfg-root-");
  const home = tempDir("v15-cfg-home-");
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    mkdirSync(join(home, ".config", "adaptive-pi"), { recursive: true });
    writeFileSync(join(home, ".config", "adaptive-pi", "config.json"), JSON.stringify({ mode: "daily" }));
    const resolved = resolveRuntimePaths({ cwd: root, env: { HOME: home } as NodeJS.ProcessEnv, runId: "run:cfg" });
    assert.equal(resolved.mode, "daily");
    assert.equal(resolved.sources.mode, "user_config");
    assert.equal(resolved.paths.memoryDbPath.startsWith(join(home, ".local")), true);
    // Explicit environment override still wins over the persisted config.
    const legacy = resolveRuntimePaths({ cwd: root, env: { HOME: home, ADAPTIVE_PI_MODE: "legacy" } as NodeJS.ProcessEnv, runId: "run:cfg2" });
    assert.equal(legacy.mode, "legacy");
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});
