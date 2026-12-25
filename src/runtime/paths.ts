import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { getGitRepoInfo } from "./worktree.ts";

export type RuntimeMode = "daily" | "legacy";

export interface RuntimePathRequest {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runId?: string;
  projectRoot?: string;
}

export interface RuntimePathConfig {
  mode?: RuntimeMode;
  runId?: string;
  trace?: string;
  memoryDb?: string;
  artifactsDir?: string;
  worktreesDir?: string;
}

export interface LegacyLocation {
  found: boolean;
  oldMemoryDb?: string;
  oldTrace?: string;
  oldArtifacts?: string;
  newMemoryDb?: string;
  newTrace?: string;
  newArtifacts?: string;
  walPresent?: boolean;
  shmPresent?: boolean;
  preflight?: {
    readable: boolean;
    bytes?: number;
    tables?: string[];
    error?: string;
  };
}

export interface ResolvedRuntimePaths {
  schema: "adaptive-pi-runtime-paths-v1.5-1";
  mode: RuntimeMode;
  platform: string;
  cwd: string;
  projectRoot: string;
  storageKey: string;
  projectId: string;
  runId: string;
  sources: Record<string, string>;
  paths: {
    configRoot: string;
    dataRoot: string;
    projectData: string;
    stateRoot: string;
    projectState: string;
    runDir: string;
    studiesRoot: string;
    worktreesRoot: string;
    cacheRoot: string;
    tracePath: string;
    memoryDbPath: string;
    artifactsDir: string;
  };
  warnings: string[];
  safe: boolean;
  conflicts: string[];
  capabilities: {
    privateDirectories: boolean;
    externalState: boolean;
    migrationDryRunAvailable: boolean;
  };
  legacy: LegacyLocation;
}

function sha(value: string, length = 16): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !isAbsolute(rel));
}

function xdgRoot(env: NodeJS.ProcessEnv, key: string, fallback: string, warnings: string[]): string {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!isAbsolute(raw)) {
    warnings.push(`invalid_xdg_absolute:${key}`);
    return fallback;
  }
  return raw;
}

function localProjectId(root: string, env: NodeJS.ProcessEnv): string {
  const explicit = env.ADAPTIVE_PI_PROJECT_ID?.trim();
  if (explicit) return explicit;
  const rootPath = canonical(root);
  return `${basename(rootPath)}-${sha(rootPath, 12)}`;
}

function inspectExisting(path: string, warnings: string[], conflicts: string[], label: string): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      conflicts.push(`symlink:${label}`);
      return false;
    }
    if (!stat.isDirectory()) {
      conflicts.push(`not_directory:${label}`);
      return false;
    }
    // Existing private directories should not be group/world writable.
    if ((stat.mode & 0o022) !== 0) warnings.push(`permissions_loose:${label}`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    conflicts.push(`unreadable:${label}`);
    return false;
  }
}

function preflightLegacy(memoryDb: string): LegacyLocation["preflight"] {
  if (!existsSync(memoryDb)) return undefined;
  try {
    const bytes = statSync(memoryDb).size;
    return { readable: true, bytes };
  } catch (error) {
    return { readable: false, error: typeError(error) };
  }
}

function typeError(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function readUserConfigMode(configRoot: string, warnings: string[]): RuntimeMode | undefined {
  const path = join(configRoot, "adaptive-pi", "config.json");
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      warnings.push("invalid_user_config");
      return undefined;
    }
    const mode = (parsed as Record<string, unknown>).mode;
    if (mode === "daily" || mode === "legacy") return mode;
    if (mode !== undefined) warnings.push("invalid_user_config_mode");
  } catch {
    warnings.push("invalid_user_config_json");
  }
  return undefined;
}

/**
 * Resolves whether local `/feedback` capture is enabled.
 * Explicit `ADAPTIVE_PI_FEEDBACK_ENABLED` ("1"/"0") takes precedence; otherwise
 * falls back to `<XDG_CONFIG_HOME>/adaptive-pi/config.json` (`feedback.enabled === true`),
 * except under `NODE_TEST_CONTEXT` to preserve test isolation.
 */
export function readUserFeedbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ADAPTIVE_PI_FEEDBACK_ENABLED?.trim();
  if (raw === "1") return true;
  if (raw === "0") return false;
  if (env.NODE_TEST_CONTEXT) return false;
  const home = env.HOME?.trim() || homedir() || tmpdir();
  const warnings: string[] = [];
  const configRoot = xdgRoot(env, "XDG_CONFIG_HOME", join(home, ".config"), warnings);
  const path = join(configRoot, "adaptive-pi", "config.json");
  if (!existsSync(path)) return false;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const feedback = (parsed as Record<string, unknown>).feedback;
    if (!feedback || typeof feedback !== "object" || Array.isArray(feedback)) return false;
    return (feedback as Record<string, unknown>).enabled === true;
  } catch {
    return false;
  }
}

export interface ExternalChecksPathOptions {
  cwd?: string;
  projectId?: string;
  configRoot?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the external per-project declared checks manifest path under
 * `<XDG_CONFIG_HOME>/adaptive-pi/projects/<projectId>/checks.json` (or explicit
 * absolute `ADAPTIVE_PI_CHECKS_FILE`), keeping observed workspaces free of
 * harness files. Returns `undefined` under `NODE_TEST_CONTEXT` unless callers
 * explicitly supply `env`, `configRoot`, or `ADAPTIVE_PI_CHECKS_FILE`.
 */
export function resolveExternalChecksPath(options?: ExternalChecksPathOptions): string | undefined {
  const env = options?.env ?? process.env;
  const explicit = env.ADAPTIVE_PI_CHECKS_FILE?.trim();
  if (
    Boolean(env.NODE_TEST_CONTEXT) &&
    options?.env === undefined &&
    options?.configRoot === undefined &&
    !explicit
  ) {
    return undefined;
  }
  if (explicit) {
    return isAbsolute(explicit) ? resolve(explicit) : undefined;
  }
  let projectId = options?.projectId?.trim();
  if (!projectId && options?.cwd) {
    const absCwd = resolve(options.cwd);
    const git = getGitRepoInfo(absCwd);
    const root = canonical(git?.repoRoot ?? absCwd);
    projectId = localProjectId(root, env);
  }
  if (!projectId || projectId === "." || projectId === ".." || /[/\\]/.test(projectId)) {
    return undefined;
  }
  let configBase: string;
  if (options?.configRoot) {
    configBase = resolve(options.configRoot);
  } else {
    const home = env.HOME?.trim() || homedir() || tmpdir();
    const warnings: string[] = [];
    const xdg = xdgRoot(env, "XDG_CONFIG_HOME", join(home, ".config"), warnings);
    configBase = join(xdg, "adaptive-pi");
  }
  const projectsDir = join(configBase, "projects");
  const candidate = join(projectsDir, projectId, "checks.json");
  if (!within(projectsDir, candidate)) return undefined;
  return candidate;
}

export function resolveRuntimePaths(request: RuntimePathRequest, config: RuntimePathConfig = {}): ResolvedRuntimePaths {
  const env = request.env ?? process.env;
  const platform = request.platform ?? process.platform;
  const cwd = resolve(request.cwd);
  const git = getGitRepoInfo(cwd);
  const projectRoot = canonical(request.projectRoot ?? git?.repoRoot ?? cwd);
  const warnings: string[] = [];
  const home = env.HOME?.trim() || homedir() || tmpdir();
  const configRoot = xdgRoot(env, "XDG_CONFIG_HOME", join(home, ".config"), warnings);
  const userConfigMode = env.NODE_TEST_CONTEXT ? undefined : readUserConfigMode(configRoot, warnings);
  const envMode = (env.ADAPTIVE_PI_MODE ?? env.ADAPTIVE_PI_RUNTIME_MODE) === "daily" ? "daily" as const
    : (env.ADAPTIVE_PI_MODE ?? env.ADAPTIVE_PI_RUNTIME_MODE) === "legacy" ? "legacy" as const : undefined;
  const mode: RuntimeMode = config.mode ?? envMode ?? userConfigMode ?? "legacy";
  const runId = config.runId ?? request.runId ?? env.ADAPTIVE_PI_RUN_ID?.trim() ?? `run:${randomUUID()}`;
  const storageKey = `project-${sha(projectRoot, 16)}`;
  const projectId = localProjectId(projectRoot, env);
  const conflicts: string[] = [];
  const sources: Record<string, string> = {
    mode: config.mode ? "config" : envMode ? "env" : userConfigMode ? "user_config" : "default",
    projectRoot: git ? "git" : "cwd",
  };
  if (platform !== "linux" && mode === "daily") {
    warnings.push("non_linux_daily_experimental");
  }
  const dataRoot = xdgRoot(env, "XDG_DATA_HOME", join(home, ".local", "share"), warnings);
  const stateRoot = xdgRoot(env, "XDG_STATE_HOME", join(home, ".local", "state"), warnings);
  const cacheRoot = xdgRoot(env, "XDG_CACHE_HOME", join(home, ".cache"), warnings);
  let paths: ResolvedRuntimePaths["paths"];
  if (mode === "daily") {
    const projectData = join(dataRoot, "adaptive-pi", "projects", storageKey);
    const projectState = join(stateRoot, "adaptive-pi", "projects", storageKey);
    const runDir = join(projectState, "runs", runId.replace(/[^a-zA-Z0-9._-]/g, "_"));
    const studiesRoot = join(stateRoot, "adaptive-pi", "studies");
    const worktreesRoot = join(stateRoot, "adaptive-pi", "worktrees", storageKey);
    const dailyTrace = join(runDir, "trace.jsonl");
    const dailyMemory = join(projectData, "memory.sqlite");
    const dailyArtifacts = join(projectData, "artifacts");
    const tracePath = config.trace ?? env.ADAPTIVE_PI_TRACE ?? dailyTrace;
    const memoryRaw = config.memoryDb ?? env.ADAPTIVE_PI_MEMORY_DB;
    const memoryDbPath = memoryRaw === ":memory:" ? ":memory:" : (memoryRaw ?? dailyMemory);
    const artifactsDir = config.artifactsDir ?? env.ADAPTIVE_PI_ARTIFACTS_DIR ?? dailyArtifacts;
    const worktreesDir = config.worktreesDir ?? env.ADAPTIVE_PI_WORKTREES_DIR ?? worktreesRoot;
    sources.tracePath = config.trace ? "config" : env.ADAPTIVE_PI_TRACE ? "env" : "daily";
    sources.memoryDbPath = config.memoryDb ? "config" : memoryRaw ? "env" : "daily";
    sources.artifactsDir = config.artifactsDir ? "config" : env.ADAPTIVE_PI_ARTIFACTS_DIR ? "env" : "daily";
    sources.worktreesRoot = config.worktreesDir ? "config" : env.ADAPTIVE_PI_WORKTREES_DIR ? "env" : "daily";
    sources.configRoot = env.XDG_CONFIG_HOME ? "xdg" : "default";
    sources.dataRoot = env.XDG_DATA_HOME ? "xdg" : "default";
    sources.stateRoot = env.XDG_STATE_HOME ? "xdg" : "default";
    sources.cacheRoot = env.XDG_CACHE_HOME ? "xdg" : "default";
    paths = {
      configRoot: join(configRoot, "adaptive-pi"),
      dataRoot: join(dataRoot, "adaptive-pi"),
      projectData,
      stateRoot: join(stateRoot, "adaptive-pi"),
      projectState,
      runDir,
      studiesRoot,
      worktreesRoot: worktreesDir,
      cacheRoot: join(cacheRoot, "adaptive-pi"),
      tracePath,
      memoryDbPath,
      artifactsDir,
    };
    // Runtime data must never live inside the observed business workspace.
    const externalChecks: Array<[string, string]> = [
      ["projectData", projectData], ["projectState", projectState], ["runDir", runDir],
      ["studiesRoot", studiesRoot], ["worktreesRoot", worktreesDir], ["cacheRoot", join(cacheRoot, "adaptive-pi")],
      ["tracePath", tracePath], ["memoryDbPath", memoryDbPath === ":memory:" ? projectData : memoryDbPath],
      ["artifactsDir", artifactsDir],
    ];
    for (const [label, value] of externalChecks) {
      if (memoryDbPath === ":memory:" && label === "memoryDbPath") continue;
      const abs = resolve(value);
      if (within(projectRoot, abs) || within(abs, projectRoot)) {
        conflicts.push(`runtime_path_inside_workspace:${label}`);
      }
      if (label !== "tracePath" && label !== "memoryDbPath" && label !== "artifactsDir") {
        inspectExisting(abs, warnings, conflicts, label);
      } else {
        // Check existing parent directory without creating or following links.
        let parent = label === "artifactsDir"
          ? abs
          : dirname(abs);
        while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent);
        if (existsSync(parent)) inspectExisting(parent, warnings, conflicts, `${label}_parent`);
      }
    }
    const legacyMemory = join(projectRoot, ".adaptive-pi", "memory.sqlite");
    const legacyFound = existsSync(legacyMemory) || existsSync(join(projectRoot, ".adaptive-pi", "traces.jsonl"))
      || existsSync(join(projectRoot, ".adaptive-pi", "artifacts"));
    const legacy: LegacyLocation = {
      found: legacyFound,
      ...(existsSync(legacyMemory) ? { oldMemoryDb: legacyMemory, newMemoryDb: dailyMemory } : {}),
      ...(existsSync(join(projectRoot, ".adaptive-pi", "traces.jsonl")) ? { oldTrace: join(projectRoot, ".adaptive-pi", "traces.jsonl"), newTrace: dailyTrace } : {}),
      ...(existsSync(join(projectRoot, ".adaptive-pi", "artifacts")) ? { oldArtifacts: join(projectRoot, ".adaptive-pi", "artifacts"), newArtifacts: dailyArtifacts } : {}),
      ...(existsSync(`${legacyMemory}-wal`) ? { walPresent: true } : {}),
      ...(existsSync(`${legacyMemory}-shm`) ? { shmPresent: true } : {}),
      ...(existsSync(legacyMemory) ? { preflight: preflightLegacy(legacyMemory) } : {}),
    };
    return {
      schema: "adaptive-pi-runtime-paths-v1.5-1", mode, platform, cwd, projectRoot,
      storageKey, projectId, runId, sources, paths, warnings,
      safe: conflicts.length === 0,
      conflicts,
      capabilities: { privateDirectories: true, externalState: conflicts.length === 0, migrationDryRunAvailable: legacyFound },
      legacy,
    };
  }
  // Frozen legacy compatibility mode (default): preserve v1.4 behavior.
  const base = join(projectRoot, ".adaptive-pi");
  const tracePath = config.trace ?? env.ADAPTIVE_PI_TRACE ?? join(cwd, ".adaptive-pi", "traces.jsonl");
  const memoryRaw = config.memoryDb ?? env.ADAPTIVE_PI_MEMORY_DB;
  const memoryDbPath = memoryRaw === ":memory:" ? ":memory:" : (memoryRaw ? resolve(cwd, memoryRaw) : resolve(cwd, ".adaptive-pi", "memory.sqlite"));
  const artifactsDir = config.artifactsDir ?? env.ADAPTIVE_PI_ARTIFACTS_DIR ?? resolve(cwd, ".adaptive-pi", "artifacts");
  const worktreesRoot = config.worktreesDir ?? env.ADAPTIVE_PI_WORKTREES_DIR ?? join(projectRoot, ".adaptive-pi", "worktrees");
  sources.tracePath = config.trace ? "config" : env.ADAPTIVE_PI_TRACE ? "env" : "legacy";
  sources.memoryDbPath = config.memoryDb ? "config" : memoryRaw ? "env" : "legacy";
  sources.artifactsDir = config.artifactsDir ? "config" : env.ADAPTIVE_PI_ARTIFACTS_DIR ? "env" : "legacy";
  sources.worktreesRoot = config.worktreesDir ? "config" : env.ADAPTIVE_PI_WORKTREES_DIR ? "env" : "legacy";
  paths = {
    configRoot: join(configRoot, "adaptive-pi"),
    dataRoot: join(dataRoot, "adaptive-pi"),
    projectData: base,
    stateRoot: join(stateRoot, "adaptive-pi"),
    projectState: base,
    runDir: base,
    studiesRoot: join(projectRoot, ".adaptive-pi", "studies"),
    worktreesRoot,
    cacheRoot: join(cacheRoot, "adaptive-pi"),
    tracePath: resolve(cwd, tracePath),
    memoryDbPath,
    artifactsDir,
  };
  for (const [label, value] of [["tracePath", paths.tracePath], ["memoryDbPath", memoryDbPath], ["artifactsDir", artifactsDir]] as const) {
    if (value !== ":memory:" && within(projectRoot, resolve(value))) {
      warnings.push(`legacy_repo_local_path:${label}`);
    }
  }
  return {
    schema: "adaptive-pi-runtime-paths-v1.5-1", mode, platform, cwd, projectRoot,
    storageKey, projectId, runId, sources, paths, warnings,
    safe: conflicts.length === 0, conflicts,
    capabilities: { privateDirectories: false, externalState: false, migrationDryRunAvailable: false },
    legacy: { found: false },
  };
}

export function ensurePrivateDirectory(path: string): { ok: boolean; reason?: string } {
  try {
    const abs = resolve(path);
    let probe = abs;
    while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
    if (existsSync(probe)) {
      const stat = lstatSync(probe);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false, reason: "unsafe_parent" };
    }
    if (!existsSync(abs)) mkdirSync(abs, { recursive: true, mode: 0o700 });
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false, reason: "unsafe_directory" };
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: typeError(error) };
  }
}

export function migrationPreflight(paths: ResolvedRuntimePaths): {
  dryRun: true;
  safeToMigrate: boolean;
  reasons: string[];
  legacyFound: boolean;
  oldPath?: string;
  newPath?: string;
  database?: NonNullable<LegacyLocation["preflight"]>;
} {
  const legacy = paths.legacy;
  const reasons: string[] = [];
  if (!legacy.found) reasons.push("no_legacy_state");
  if (!legacy.oldMemoryDb) reasons.push("legacy_memory_missing");
  if (legacy.walPresent || legacy.shmPresent) reasons.push("wal_or_shm_present");
  if (legacy.preflight && !legacy.preflight.readable) reasons.push("legacy_unreadable");
  const wal = legacy.walPresent || legacy.shmPresent;
  return {
    dryRun: true,
    safeToMigrate: Boolean(legacy.found && legacy.oldMemoryDb && legacy.preflight?.readable && !wal),
    reasons,
    legacyFound: legacy.found,
    ...(legacy.oldMemoryDb ? { oldPath: legacy.oldMemoryDb } : {}),
    ...(legacy.newMemoryDb ? { newPath: legacy.newMemoryDb } : {}),
    ...(legacy.preflight ? { database: legacy.preflight } : {}),
  };
}
