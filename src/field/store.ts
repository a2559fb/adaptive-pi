import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml } from "yaml";

export interface FieldTemplate {
  schema: string;
  enabled: boolean;
  purpose: string;
  source: string;
  scope: {
    project_allowlist: string[];
    require_local_root_binding: boolean;
    follow_project_switch: boolean;
    allow_external_roots: boolean;
    single_active_collector: boolean;
  };
  cycle: {
    cycle_id: string | null;
    started_at: string | null;
    timezone: string;
    max_elapsed_hours: number;
    max_accepted_tasks: number;
    stop_on_first_limit: boolean;
    min_tasks_for_patterns: number;
    count_cancelled: boolean;
    count_censored: boolean;
    re_enroll_skipped: boolean;
  };
  runtime: Record<string, unknown>;
  observer: Record<string, unknown>;
  memory: Record<string, unknown>;
  verification: Record<string, unknown>;
  privacy: Record<string, unknown>;
  feedback: { enabled: boolean; [key: string]: unknown };
  analysis: {
    strong_resources?: string[];
    cheap_resources?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function getPath(value: unknown, dotted: string): unknown {
  let cur: unknown = value;
  for (const part of dotted.split(".")) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function parseFieldTemplate(source: string): FieldTemplate {
  const parsed = parseYaml(source) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("template must be a YAML/JSON object");
  }
  return parsed as FieldTemplate;
}

export function validateFieldTemplate(template: Record<string, unknown>): { valid: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (template.schema !== "adaptive-pi-field-template-v1.5-1") reasons.push("schema_mismatch");
  if (template.purpose !== "descriptive_only") reasons.push("purpose_must_be_descriptive_only");
  if (template.enabled !== false) reasons.push("template_must_be_disabled");
  if (template.source !== "field_observation") reasons.push("source_must_be_field_observation");
  const allow = getPath(template, "scope.project_allowlist");
  if (!Array.isArray(allow)) reasons.push("project_allowlist_invalid");
  for (const [key, wanted] of [
    ["scope.single_active_collector", true],
    ["scope.require_local_root_binding", true],
    ["scope.follow_project_switch", false],
    ["scope.allow_external_roots", false],
    ["runtime.storage", "user_external"],
    ["runtime.auto_migrate_legacy", false],
    ["runtime.auto_prune_worktrees", false],
    ["observer.atomic_close_receipt", true],
    ["observer.destructive_retention", false],
    ["privacy.raw_content_in_research", false],
    ["privacy.upload", false],
    ["privacy.export_raw_runtime_trace", false],
    ["privacy.export_join_keys", false],
    ["privacy.exclude_revoked", true],
    ["feedback.prompt_after_each_task", false],
    ["feedback.local_only", true],
    ["feedback.free_text", false],
    ["feedback.inject_into_model", false],
    ["feedback.write_to_memory", false],
    ["feedback.auto_route", false],
    ["analysis.verified_only_primary", true],
    ["analysis.separate_partial", true],
    ["analysis.include_unknown_counts", true],
    ["analysis.formal_d0", false],
    ["analysis.execute_047_cf", false],
    ["analysis.production_default_change", false],
    ["analysis.d2_release", false],
    ["verification.auto_run_baseline", false],
    ["verification.allow_inferred_pass", false],
  ] as const) {
    if (getPath(template, key) !== wanted) reasons.push(`policy_violation:${key}`);
  }
  if (getPath(template, "analysis.extra_provider_requests") !== 0) reasons.push("extra_provider_requests_nonzero");
  for (const [key, code] of [
    ["analysis.strong_resources", "invalid_analysis_strong_resources"],
    ["analysis.cheap_resources", "invalid_analysis_cheap_resources"],
  ] as const) {
    const value = getPath(template, key);
    if (value !== undefined) {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
        reasons.push(code);
      }
    }
  }
  const maxTasks = getPath(template, "cycle.max_accepted_tasks");
  const maxHours = getPath(template, "cycle.max_elapsed_hours");
  const minPatterns = getPath(template, "cycle.min_tasks_for_patterns");
  if (typeof maxTasks !== "number" || !Number.isInteger(maxTasks) || maxTasks <= 0) reasons.push("invalid_max_accepted_tasks");
  if (typeof maxHours !== "number" || !Number.isInteger(maxHours) || maxHours <= 0) reasons.push("invalid_max_elapsed_hours");
  if (typeof minPatterns !== "number" || !Number.isInteger(minPatterns) || minPatterns < 0
      || (typeof maxTasks === "number" && minPatterns > maxTasks)) reasons.push("invalid_min_tasks_for_patterns");
  if (getPath(template, "cycle.stop_on_first_limit") !== true) reasons.push("stop_on_first_limit_required");
  const timezone = getPath(template, "cycle.timezone");
  if (typeof timezone !== "string" || !timezone.trim()) reasons.push("invalid_timezone");
  else {
    try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }); }
    catch { reasons.push("invalid_timezone"); }
  }
  return { valid: reasons.length === 0, reasons: [...new Set(reasons)].sort() };
}

export function ensurePrivateDirectory(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch { /* best effort */ }
}

export const FIELD_SCHEMA = `
CREATE TABLE IF NOT EXISTS cycles (
  cycle_id TEXT PRIMARY KEY,
  project_binding TEXT NOT NULL,
  root_binding TEXT NOT NULL,
  template_sha256 TEXT NOT NULL,
  template_path TEXT,
  template_json TEXT NOT NULL,
  manifest_digest TEXT,
  state TEXT NOT NULL,
  owner TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  deadline_at TEXT,
  max_tasks INTEGER NOT NULL,
  max_hours INTEGER NOT NULL,
  stop_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sealed_at TEXT,
  last_seen_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cycles_one_open_scope
  ON cycles(project_binding, root_binding)
  WHERE state IN ('prepared','preparing','active','draining','expired','stopped','sealing');
CREATE TABLE IF NOT EXISTS enrollments (
  cycle_id TEXT NOT NULL,
  study_task_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 20),
  intake_key TEXT NOT NULL,
  run_id TEXT,
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  owner_generation INTEGER NOT NULL,
  session_key TEXT,
  enrolled_at TEXT NOT NULL,
  initial_resource TEXT NOT NULL,
  initial_effort TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  terminal_reason TEXT,
  terminal_at TEXT,
  PRIMARY KEY(cycle_id, study_task_id),
  UNIQUE(cycle_id, ordinal),
  UNIQUE(cycle_id, intake_key)
);
CREATE TABLE IF NOT EXISTS run_bindings (
  cycle_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  relative_dir TEXT NOT NULL,
  close_receipt_digest TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  PRIMARY KEY(cycle_id, run_id)
);
CREATE TABLE IF NOT EXISTS feedback (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id TEXT NOT NULL UNIQUE,
  cycle_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  kind TEXT NOT NULL,
  verdict TEXT,
  tags_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  supersedes TEXT,
  session_key TEXT
);
CREATE TABLE IF NOT EXISTS episodes (
  episode_id TEXT PRIMARY KEY,
  cycle_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS episode_tasks (
  episode_id TEXT NOT NULL,
  cycle_id TEXT NOT NULL,
  study_task_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY(episode_id, cycle_id, study_task_id)
);
`;

export class FieldStore {
  readonly path: string;
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.path = resolve(path);
    ensurePrivateDirectory(dirname(this.path));
    this.db = new DatabaseSync(this.path);
    this.db.exec("PRAGMA busy_timeout = 50;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(FIELD_SCHEMA);
    try { chmodSync(this.path, 0o600); } catch { /* best effort */ }
  }

  transaction<T>(immediate: boolean, fn: () => T): T {
    this.db.exec(immediate ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  close(): void {
    try { this.db.close(); } catch { /* ignore */ }
  }
}

export function canonicalRoot(path: string): string {
  if (!isAbsolute(path)) return resolve(path);
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
