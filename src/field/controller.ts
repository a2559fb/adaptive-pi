import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FieldStore, canonicalRoot, ensurePrivateDirectory, parseFieldTemplate, sha256Text, validateFieldTemplate, type FieldTemplate } from "./store.ts";

export type CycleState = "prepared" | "preparing" | "active" | "draining" | "expired" | "stopped" | "sealing" | "quarantined" | "sealed";
export type EnrollmentState = "open" | "completed" | "failed" | "cancelled" | "censored" | "partial" | "missing" | "quarantined";

export interface FieldControllerOptions {
  studiesRoot: string;
  now?: () => Date;
  ownerId?: string;
}

export interface CycleRow {
  cycle_id: string;
  project_binding: string;
  root_binding: string;
  template_sha256: string;
  template_path?: string;
  template_json: string;
  manifest_digest?: string;
  state: CycleState;
  owner?: string;
  generation: number;
  started_at?: string;
  deadline_at?: string;
  max_tasks: number;
  max_hours: number;
  stop_reason?: string;
  revision: number;
  created_at: string;
  updated_at: string;
  sealed_at?: string;
  last_seen_at?: string;
}

export interface EnrollmentRow {
  cycle_id: string;
  study_task_id: string;
  ordinal: number;
  intake_key: string;
  run_id?: string;
  project_id: string;
  source: string;
  owner_generation: number;
  session_key?: string;
  enrolled_at: string;
  initial_resource: string;
  initial_effort: string;
  state: EnrollmentState;
  terminal_reason?: string;
  terminal_at?: string;
}

export interface FeedbackRow {
  seq: number;
  feedback_id: string;
  cycle_id: string;
  scope: string;
  target_type: string;
  target_id?: string;
  kind: string;
  verdict?: string;
  tags_json: string;
  recorded_at: string;
  revoked: number;
  supersedes?: string;
  session_key?: string;
}

export const FEEDBACK_TAGS = new Set([
  "rework", "wrong_context", "stale_evidence", "handoff_failed", "slow",
  "helpful_memory", "helpful_delegation",
]);

export interface FieldTaskSummary {
  ordinal: number;
  study_task_id: string;
  state: string;
  enrolled_at: string;
  terminal_at: string | null;
  session_key: string | null;
  feedback: Array<{ verdict?: string; tags: string[] }>;
}

export interface FieldTaskListResult {
  available: boolean;
  cycle_id?: string;
  state: string;
  max_tasks?: number;
  timezone?: string;
  total: number;
  tasks: FieldTaskSummary[];
  reason?: string;
}
export const FEEDBACK_VERDICTS = new Set(["good", "partial", "failed"]);

function nowIso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parseIso(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time) : undefined;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isBusy(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /locked|busy/i.test(message);
}

function parseOwnerPid(owner: string | undefined): number | undefined {
  if (!owner) return undefined;
  const match = /^owner:(\d+):/.exec(owner);
  if (!match) return undefined;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !isAbsolute(rel));
}

function atomicWriteFile(path: string, content: string): void {
  ensurePrivateDirectory(dirname(path));
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(temp, 0o600);
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

export class FieldController {
  readonly studiesRoot: string;
  readonly controlDbPath: string;
  readonly ownerId: string;
  readonly #now: () => Date;
  #store?: FieldStore;

  constructor(options: FieldControllerOptions) {
    this.studiesRoot = resolve(options.studiesRoot);
    this.controlDbPath = join(this.studiesRoot, "control.sqlite");
    this.ownerId = options.ownerId ?? `owner:${process.pid}:${randomUUID()}`;
    this.#now = options.now ?? (() => new Date());
  }

  #nowDate(): Date { return this.#now(); }
  #nowText(): string { return nowIso(this.#nowDate()); }

  #needStore(): FieldStore {
    if (!this.#store) {
      if (existsSync(this.controlDbPath)) ensurePrivateDirectory(dirname(this.controlDbPath));
      this.#store = new FieldStore(this.controlDbPath);
    }
    return this.#store;
  }

  #readStore(): FieldStore | undefined {
    if (this.#store) return this.#store;
    if (!existsSync(this.controlDbPath)) return undefined;
    this.#store = new FieldStore(this.controlDbPath);
    return this.#store;
  }

  close(): void {
    this.#store?.close();
    this.#store = undefined;
  }

  #withBusyRetry<T>(fn: () => T): T {
    let last: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try { return fn(); } catch (error) {
        last = error;
        if (!isBusy(error) || attempt === 3) throw error;
        sleepSync(5 + attempt * 10);
      }
    }
    throw last;
  }

  #writeManifest(manifest: Record<string, unknown>, path: string): string {
    const text = JSON.stringify(manifest, null, 2) + "\n";
    atomicWriteFile(path, text);
    return sha256Text(text);
  }

  #cycleById(store: FieldStore, cycleId: string): CycleRow | undefined {
    return store.db.prepare("SELECT * FROM cycles WHERE cycle_id = ?").get(cycleId) as unknown as CycleRow | undefined;
  }

  #templateOf(row: CycleRow): FieldTemplate {
    return parseFieldTemplate(row.template_json);
  }

  #verifyOwner(row: CycleRow, owner: string, generation: number): string | null {
    if (row.owner !== owner) return "collector_busy";
    if (row.generation !== generation) return "stale_generation";
    return null;
  }

  #verifyManifest(row: CycleRow): string | null {
    if (!row.manifest_digest) return "manifest_digest_missing";
    const manifestPath = join(this.studiesRoot, "cycles", row.cycle_id, "manifest.json");
    let raw: string;
    try {
      raw = readFileSync(manifestPath, "utf8");
    } catch {
      return "manifest_missing";
    }
    if (sha256Text(raw) !== row.manifest_digest) return "manifest_digest_mismatch";
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.schema !== "adaptive-pi-v1.5.1-manifest-1"
          || parsed.cycle_id !== row.cycle_id
          || parsed.project_binding !== row.project_binding
          || parsed.root_binding !== row.root_binding
          || parsed.template_sha256 !== row.template_sha256) {
        return "manifest_content_mismatch";
      }
      const cycle = parsed.cycle as Record<string, unknown> | undefined;
      if (!cycle || cycle.cycle_id !== row.cycle_id
          || typeof cycle.started_at !== "string" || typeof cycle.deadline_at !== "string"
          || typeof cycle.timezone !== "string" || !cycle.timezone) {
        return "manifest_content_mismatch";
      }
    } catch {
      return "manifest_unparseable";
    }
    return null;
  }

  #expireIfDue(store: FieldStore, row: CycleRow, now: Date): CycleRow {
    if ((row.state === "active" || row.state === "draining") && row.deadline_at) {
      const deadline = parseIso(row.deadline_at);
      if (deadline && now.getTime() >= deadline.getTime()) {
        const text = nowIso(now);
        store.db.prepare("UPDATE cycles SET state = 'expired', stop_reason = 'deadline_reached', updated_at = ?, revision = revision + 1 WHERE cycle_id = ?")
          .run(text, row.cycle_id);
        store.db.prepare("UPDATE enrollments SET state = 'partial', terminal_reason = 'deadline_reached', terminal_at = ? WHERE cycle_id = ? AND state = 'open'")
          .run(text, row.cycle_id);
        return { ...row, state: "expired", stop_reason: "deadline_reached" };
      }
    }
    return row;
  }

  prepareCycle(templatePath: string, options: {
    projectBinding: string; projectRoot: string; cycleId?: string; now?: Date;
  }): Record<string, unknown> {
    const resolvedTemplate = resolve(templatePath);
    let raw: string;
    try {
      raw = readFileSync(resolvedTemplate, "utf8");
    } catch {
      return { prepared: false, reasons: ["template_missing"] };
    }
    let template: FieldTemplate;
    try {
      template = parseFieldTemplate(raw);
    } catch {
      return { prepared: false, reasons: ["template_parse_error"] };
    }
    const validation = validateFieldTemplate(template as unknown as Record<string, unknown>);
    const reasons = [...validation.reasons];
    const allow = template.scope?.project_allowlist ?? [];
    if (!options.projectBinding) reasons.push("missing_project_binding");
    else if (!allow.includes(options.projectBinding)) reasons.push("project_not_allowlisted");
    if (allow.length === 0) reasons.push("empty_project_allowlist");
    if (!options.projectRoot || !isAbsolute(options.projectRoot)) reasons.push("root_must_be_absolute");
    const root = canonicalRoot(options.projectRoot);
    const studiesRoot = canonicalRoot(this.studiesRoot);
    if (within(root, studiesRoot) || within(studiesRoot, root)) reasons.push("studies_root_inside_workspace");
    if (process.env.ADAPTIVE_PI_V143_OBSERVER_FILE && process.env.ADAPTIVE_PI_V1432_OBSERVER_DIR) {
      reasons.push("observer_config_conflict");
    }
    const cycleId = options.cycleId ?? `cycle:${randomUUID()}`;
    if (!cycleId || cycleId.includes("/") || cycleId.includes("..")) reasons.push("invalid_cycle_id");
    if (reasons.length > 0) return { prepared: false, reasons: [...new Set(reasons)].sort() };
    const now = options.now ?? this.#nowDate();
    const text = nowIso(now);
    const templateDigest = sha256Text(raw);
    const maxTasks = Math.min(20, template.cycle.max_accepted_tasks);
    const maxHours = template.cycle.max_elapsed_hours;
    const store = this.#needStore();
    try {
      const result = this.#withBusyRetry(() => store.transaction(true, () => {
        const existing = store.db.prepare("SELECT cycle_id FROM cycles WHERE project_binding = ? AND root_binding = ? AND state IN ('prepared','preparing','active','draining','expired','stopped','sealing')")
          .get(options.projectBinding, root) as { cycle_id?: string } | undefined;
        if (existing?.cycle_id) return { ok: false, reasons: ["open_cycle_exists"] as string[] };
        if (this.#cycleById(store, cycleId)) return { ok: false, reasons: ["cycle_id_exists"] as string[] };
        store.db.prepare(`INSERT INTO cycles
          (cycle_id, project_binding, root_binding, template_sha256, template_path, template_json, state,
           generation, max_tasks, max_hours, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'prepared', 0, ?, ?, ?, ?)`)
          .run(cycleId, options.projectBinding, root, templateDigest, resolvedTemplate, JSON.stringify(template), maxTasks, maxHours, text, text);
        return { ok: true };
      }));
      if (!result.ok) return { prepared: false, reasons: result.reasons };
      return {
        prepared: true, state: "prepared", cycle_id: cycleId, project_binding: options.projectBinding,
        root_binding: root, template_sha256: templateDigest, cycle_dir: join(this.studiesRoot, "cycles", cycleId),
        max_accepted_tasks: maxTasks, max_elapsed_hours: maxHours,
      };
    } catch (error) {
      return { prepared: false, reasons: [error instanceof Error ? error.name : "store_error"] };
    }
  }

  startCycle(cycleId: string, options: { projectBinding?: string; projectRoot?: string; now?: Date } = {}): Record<string, unknown> {
    const store = this.#needStore();
    const now = options.now ?? this.#nowDate();
    const text = nowIso(now);
    const pre = this.#withBusyRetry(() => store.transaction(true, () => {
      const row = this.#cycleById(store, cycleId);
      if (!row) return { ok: false, reasons: ["cycle_not_found"] as string[] };
      if (row.state !== "prepared") return { ok: false, reasons: ["cycle_not_prepared"] as string[] };
      const template = this.#templateOf(row);
      const check = validateFieldTemplate(template as unknown as Record<string, unknown>);
      const reasons = [...check.reasons];
      const allow = template.scope?.project_allowlist ?? [];
      if (!allow.includes(row.project_binding)) reasons.push("project_not_allowlisted");
      if (options.projectBinding && options.projectBinding !== row.project_binding) reasons.push("project_switch_rejected");
      if (options.projectRoot && canonicalRoot(options.projectRoot) !== row.root_binding) reasons.push("root_mismatch");
      if (row.template_path) {
        try {
          const raw = readFileSync(row.template_path, "utf8");
          if (sha256Text(raw) !== row.template_sha256) reasons.push("template_modified");
        } catch { reasons.push("template_missing"); }
      }
      const studiesRoot = canonicalRoot(this.studiesRoot);
      if (within(row.root_binding, studiesRoot) || within(studiesRoot, row.root_binding)) reasons.push("studies_root_inside_workspace");
      if (reasons.length > 0) return { ok: false, reasons: [...new Set(reasons)].sort() };
      store.db.prepare("UPDATE cycles SET state = 'preparing', owner = ?, generation = 1, updated_at = ? WHERE cycle_id = ?")
        .run(this.ownerId, text, cycleId);
      return { ok: true, row: { ...row, state: "preparing" as CycleState, owner: this.ownerId, generation: 1 } };
    }));
    if (!pre.ok || !pre.row) return { started: false, reasons: pre.reasons };
    const row = pre.row;
    const started = now;
    const deadline = new Date(started.getTime() + row.max_hours * 3600_000);
    const cycleDir = join(this.studiesRoot, "cycles", cycleId);
    ensurePrivateDirectory(cycleDir);
    ensurePrivateDirectory(join(cycleDir, "runs"));
    const parsedTpl = this.#templateOf(row);
    const strongResources = Array.isArray(parsedTpl.analysis?.strong_resources)
      ? parsedTpl.analysis.strong_resources.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const cheapResources = Array.isArray(parsedTpl.analysis?.cheap_resources)
      ? parsedTpl.analysis.cheap_resources.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const manifest: Record<string, unknown> = {
      schema: "adaptive-pi-v1.5.1-manifest-1",
      cycle_id: cycleId,
      enabled: true,
      purpose: "descriptive_only",
      source: "field_observation",
      project_binding: row.project_binding,
      root_binding: row.root_binding,
      template_sha256: row.template_sha256,
      cycle: {
        cycle_id: cycleId,
        started_at: nowIso(started), deadline_at: nowIso(deadline),
        timezone: parsedTpl.cycle.timezone,
        max_accepted_tasks: row.max_tasks, max_elapsed_hours: row.max_hours,
        stop_on_first_limit: true,
        min_tasks_for_patterns: parsedTpl.cycle.min_tasks_for_patterns,
      },
      privacy: parsedTpl.privacy,
      observer: parsedTpl.observer,
      feedback_enabled: parsedTpl.feedback?.enabled === true,
      ...(strongResources.length > 0 || cheapResources.length > 0
        ? {
            analysis: {
              ...(strongResources.length > 0 ? { strong_resources: strongResources } : {}),
              ...(cheapResources.length > 0 ? { cheap_resources: cheapResources } : {}),
            },
          }
        : {}),
    };
    let digest: string;
    try {
      digest = this.#writeManifest(manifest, join(cycleDir, "manifest.json"));
    } catch (error) {
      store.transaction(true, () => {
        store.db.prepare("UPDATE cycles SET state = 'prepared', owner = NULL, generation = 0, updated_at = ? WHERE cycle_id = ? AND state = 'preparing'")
          .run(text, cycleId);
      });
      return { started: false, reasons: [`manifest_write_failed:${error instanceof Error ? error.name : "error"}`] };
    }
    const activated = this.#withBusyRetry(() => store.transaction(true, () => {
      const current = this.#cycleById(store, cycleId);
      if (!current || current.state !== "preparing") return { ok: false, reasons: ["preparing_state_lost"] };
      store.db.prepare(`UPDATE cycles SET state = 'active', started_at = ?, deadline_at = ?, manifest_digest = ?,
        owner = ?, generation = 1, updated_at = ?, last_seen_at = ? WHERE cycle_id = ?`)
        .run(nowIso(started), nowIso(deadline), digest, this.ownerId, text, text, cycleId);
      return { ok: true };
    }));
    if (!activated.ok) return { started: false, reasons: activated.reasons };
    return {
      started: true, state: "active", cycle_id: cycleId, project_binding: row.project_binding,
      root_binding: row.root_binding, owner: this.ownerId, generation: 1,
      started_at: nowIso(started), deadline_at: nowIso(deadline),
      cycle_dir: cycleDir, manifest_digest: digest,
    };
  }

  checkPreviousOwnerEnded(cycleId: string): { ended: boolean; reason?: string } {
    const store = this.#readStore();
    if (!store) return { ended: false, reason: "cycle_not_found" };
    const row = this.#cycleById(store, cycleId);
    if (!row) return { ended: false, reason: "cycle_not_found" };
    if (!row.owner || row.owner === this.ownerId) return { ended: true };
    const pid = parseOwnerPid(row.owner);
    if (pid === undefined) return { ended: false, reason: "confirm_previous_owner_ended_required" };
    return isPidAlive(pid) ? { ended: false, reason: "previous_owner_still_alive" } : { ended: true };
  }

  resumeCycle(cycleId: string, options: {
    confirmPreviousEnded?: boolean; projectBinding?: string; projectRoot?: string; now?: Date;
  } = {}): Record<string, unknown> {
    if (options.confirmPreviousEnded !== true) return { resumed: false, reasons: ["confirm_previous_owner_ended_required"] };
    const store = this.#needStore();
    const now = options.now ?? this.#nowDate();
    const text = nowIso(now);
    return this.#withBusyRetry(() => store.transaction(true, () => {
      let row = this.#cycleById(store, cycleId);
      if (!row) return { resumed: false, reasons: ["cycle_not_found"] };
      row = this.#expireIfDue(store, row, now);
      if (row.state !== "active" && row.state !== "draining") {
        return { resumed: false, reasons: [`cannot_resume:${row.state}`] };
      }
      const scopeReasons: string[] = [];
      if (options.projectBinding && options.projectBinding !== row.project_binding) {
        scopeReasons.push("project_switch_rejected");
      }
      if (options.projectRoot && canonicalRoot(options.projectRoot) !== row.root_binding) {
        scopeReasons.push("root_mismatch");
      }
      if (scopeReasons.length > 0) return { resumed: false, reasons: scopeReasons };
      const manifestErr = this.#verifyManifest(row);
      if (manifestErr) return { resumed: false, reasons: [manifestErr] };
      const generation = row.generation + 1;
      store.db.prepare(`UPDATE cycles SET owner = ?, generation = ?, updated_at = ?, last_seen_at = ? WHERE cycle_id = ?`)
        .run(this.ownerId, generation, text, text, cycleId);
      store.db.prepare("UPDATE enrollments SET state = 'partial', terminal_reason = 'owner_interrupted', terminal_at = ? WHERE cycle_id = ? AND state = 'open'")
        .run(text, cycleId);
      return {
        resumed: true, cycle_id: cycleId, state: row.state, owner: this.ownerId, generation,
        started_at: row.started_at, deadline_at: row.deadline_at,
        cycle_dir: join(this.studiesRoot, "cycles", cycleId),
      };
    }));
  }

  beginIntake(cycleId: string, input: {
    intakeKey: string; owner: string; generation: number; projectBinding: string; projectRoot?: string;
    initialResource: string; initialEffort: string; studyTaskId?: string; runId?: string;
    sessionKey?: string; source?: string; now?: Date;
  }): Record<string, unknown> {
    const store = this.#needStore();
    const now = input.now ?? this.#nowDate();
    const text = nowIso(now);
    if (input.source && input.source !== "field_observation") {
      return { enrolled: false, reasons: ["untrusted_source"] };
    }
    if (!input.intakeKey) return { enrolled: false, reasons: ["missing_intake_key"] };
    if (!input.initialResource || !input.initialEffort) return { enrolled: false, reasons: ["missing_initial_resource"] };
    return this.#withBusyRetry(() => store.transaction(true, () => {
      let row = this.#cycleById(store, cycleId);
      if (!row) return { enrolled: false, reasons: ["cycle_not_found"] };
      const ownerErr = this.#verifyOwner(row, input.owner, input.generation);
      if (ownerErr) return { enrolled: false, reasons: [ownerErr] };
      if (input.projectBinding !== row.project_binding) return { enrolled: false, reasons: ["project_mismatch"] };
      if (input.projectRoot && canonicalRoot(input.projectRoot) !== row.root_binding) {
        return { enrolled: false, reasons: ["root_mismatch"] };
      }
      const startedAt = parseIso(row.started_at);
      if (startedAt && now.getTime() < startedAt.getTime()) return { enrolled: false, reasons: ["clock_regression"] };
      row = this.#expireIfDue(store, row, now);
      const existingKey = store.db.prepare("SELECT * FROM enrollments WHERE cycle_id = ? AND intake_key = ?")
        .get(cycleId, input.intakeKey) as unknown as EnrollmentRow | undefined;
      if (existingKey) {
        return { enrolled: true, duplicate: true, study_task_id: existingKey.study_task_id,
          ordinal: existingKey.ordinal, run_id: existingKey.run_id, state_after: row.state };
      }
      if (row.state !== "active") return { enrolled: false, reasons: [row.state === "draining" ? "quota_reached" : row.state] };
      const manifestErr = this.#verifyManifest(row);
      if (manifestErr) return { enrolled: false, reasons: [manifestErr] };
      const deadline = parseIso(row.deadline_at);
      if (deadline && now.getTime() >= deadline.getTime()) {
        store.db.prepare("UPDATE cycles SET state = 'expired', stop_reason = 'deadline_reached', updated_at = ?, revision = revision + 1 WHERE cycle_id = ?")
          .run(text, cycleId);
        store.db.prepare("UPDATE enrollments SET state = 'partial', terminal_reason = 'deadline_reached', terminal_at = ? WHERE cycle_id = ? AND state = 'open'")
          .run(text, cycleId);
        return { enrolled: false, reasons: ["deadline_reached"] };
      }
      if (input.studyTaskId) {
        const existingTask = store.db.prepare("SELECT * FROM enrollments WHERE cycle_id = ? AND study_task_id = ?")
          .get(cycleId, input.studyTaskId) as unknown as EnrollmentRow | undefined;
        if (existingTask) return { enrolled: false, reasons: ["duplicate_task_id"] };
      }
      const count = Number((store.db.prepare("SELECT COUNT(*) AS n FROM enrollments WHERE cycle_id = ?").get(cycleId) as { n: number }).n);
      if (count >= row.max_tasks) {
        store.db.prepare("UPDATE cycles SET state = 'draining', updated_at = ? WHERE cycle_id = ? AND state = 'active'").run(text, cycleId);
        return { enrolled: false, reasons: ["quota_reached"] };
      }
      const ordinal = count + 1;
      const studyTaskId = input.studyTaskId ?? `study:${randomUUID()}`;
      const runId = input.runId ?? `run:${randomUUID()}`;
      store.db.prepare(`INSERT INTO enrollments
        (cycle_id, study_task_id, ordinal, intake_key, run_id, project_id, source, owner_generation,
         session_key, enrolled_at, initial_resource, initial_effort, state)
        VALUES (?, ?, ?, ?, ?, ?, 'field_observation', ?, ?, ?, ?, ?, 'open')`)
        .run(cycleId, studyTaskId, ordinal, input.intakeKey, runId, row.project_binding,
          input.generation, input.sessionKey ?? null, text, input.initialResource, input.initialEffort);
      store.db.prepare(`INSERT OR IGNORE INTO run_bindings
        (cycle_id, run_id, project_id, generation, relative_dir, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(cycleId, runId, row.project_binding, input.generation, `runs/${runId}`, text);
      const stateAfter: CycleState = ordinal >= row.max_tasks ? "draining" : "active";
      store.db.prepare("UPDATE cycles SET state = ?, updated_at = ?, last_seen_at = ? WHERE cycle_id = ?")
        .run(stateAfter, text, text, cycleId);
      return { enrolled: true, duplicate: false, study_task_id: studyTaskId, ordinal,
               run_id: runId, state_after: stateAfter };
    }));
  }

  gateEvent(cycleId: string, owner: string, generation: number, options: {
    now?: Date; projectBinding?: string; projectRoot?: string;
  } = {}): Record<string, unknown> {
    const store = this.#readStore();
    if (!store) return { allowed: false, reason: "control_db_missing" };
    const now = options.now ?? this.#nowDate();
    return this.#withBusyRetry(() => store.transaction(true, () => {
      let row = this.#cycleById(store, cycleId);
      if (!row) return { allowed: false, reason: "cycle_not_found" };
      const ownerErr = this.#verifyOwner(row, owner, generation);
      if (ownerErr) return { allowed: false, reason: ownerErr };
      if (options.projectBinding && options.projectBinding !== row.project_binding) {
        return { allowed: false, reason: "project_mismatch" };
      }
      if (options.projectRoot && canonicalRoot(options.projectRoot) !== row.root_binding) {
        return { allowed: false, reason: "root_mismatch" };
      }
      const startedAt = parseIso(row.started_at);
      if (startedAt && now.getTime() < startedAt.getTime()) return { allowed: false, reason: "clock_regression" };
      row = this.#expireIfDue(store, row, now);
      if (row.state === "expired" || row.state === "stopped" || row.state === "quarantined" || row.state === "sealed") {
        return { allowed: false, reason: row.state };
      }
      if (row.state !== "active" && row.state !== "draining") return { allowed: false, reason: row.state };
      const deadline = parseIso(row.deadline_at);
      if (deadline && now.getTime() >= deadline.getTime()) return { allowed: false, reason: "deadline_reached" };
      store.db.prepare("UPDATE cycles SET last_seen_at = ? WHERE cycle_id = ?").run(nowIso(now), cycleId);
      return { allowed: true, state: row.state };
    }));
  }

  markEnrollmentTerminal(cycleId: string, studyTaskId: string, state: EnrollmentState, reason?: string, now?: Date): boolean {
    const store = this.#needStore();
    const text = nowIso(now ?? this.#nowDate());
    const info = store.db.prepare(`UPDATE enrollments SET state = ?, terminal_reason = ?, terminal_at = ?
      WHERE cycle_id = ? AND study_task_id = ? AND state = 'open'`)
      .run(state, reason ?? null, text, cycleId, studyTaskId);
    return Number(info.changes) > 0;
  }

  recordRunClose(cycleId: string, runId: string, digest: string, now?: Date): void {
    const store = this.#needStore();
    const text = nowIso(now ?? this.#nowDate());
    store.db.prepare("UPDATE run_bindings SET close_receipt_digest = ?, closed_at = ? WHERE cycle_id = ? AND run_id = ?")
      .run(digest, text, cycleId, runId);
  }

  stopCycle(cycleId: string, options: {
    owner?: string; generation?: number; reason?: string; now?: Date;
    projectBinding?: string; projectRoot?: string;
  } = {}): Record<string, unknown> {
    const store = this.#needStore();
    const now = options.now ?? this.#nowDate();
    const text = nowIso(now);
    return this.#withBusyRetry(() => store.transaction(true, () => {
      const row = this.#cycleById(store, cycleId);
      if (!row) return { stopped: false, reasons: ["cycle_not_found"] };
      if (options.projectBinding !== undefined && options.projectBinding !== row.project_binding) {
        return { stopped: false, reasons: ["project_mismatch"] };
      }
      if (options.projectRoot !== undefined && canonicalRoot(options.projectRoot) !== row.root_binding) {
        return { stopped: false, reasons: ["root_mismatch"] };
      }
      if (row.state === "stopped") return { stopped: true, already: true, state: "stopped", cycle_id: cycleId };
      if (row.state === "sealed" || row.state === "sealing") return { stopped: false, reasons: [row.state === "sealing" ? "cycle_sealing" : "cycle_sealed"] };
      if (options.owner && options.generation !== undefined) {
        const ownerErr = this.#verifyOwner(row, options.owner, options.generation);
        if (ownerErr) return { stopped: false, reasons: [ownerErr] };
      }
      store.db.prepare("UPDATE cycles SET state = 'stopped', stop_reason = ?, owner = NULL, updated_at = ?, revision = revision + 1 WHERE cycle_id = ?")
        .run(options.reason ?? "manual_stop", text, cycleId);
      store.db.prepare("UPDATE enrollments SET state = 'partial', terminal_reason = 'stopped', terminal_at = ? WHERE cycle_id = ? AND state = 'open'")
        .run(text, cycleId);
      return { stopped: true, already: false, state: "stopped", cycle_id: cycleId, reason: options.reason ?? "manual_stop" };
    }));
  }

  #snapshot(store: FieldStore, cycleId: string, provisional: boolean, now: Date): Record<string, unknown> | undefined {
    const cycle = this.#cycleById(store, cycleId);
    if (!cycle) return undefined;
    const enrollments = store.db.prepare("SELECT * FROM enrollments WHERE cycle_id = ? ORDER BY ordinal").all(cycleId) as unknown as EnrollmentRow[];
    const bindings = store.db.prepare("SELECT * FROM run_bindings WHERE cycle_id = ? ORDER BY run_id").all(cycleId) as unknown as Record<string, unknown>[];
    const feedback = store.db.prepare("SELECT * FROM feedback WHERE cycle_id = ? ORDER BY seq").all(cycleId) as unknown as FeedbackRow[];
    const episodes = store.db.prepare("SELECT * FROM episodes WHERE cycle_id = ? ORDER BY episode_id").all(cycleId) as unknown as Record<string, unknown>[];
    const episodeTasks = store.db.prepare("SELECT * FROM episode_tasks WHERE cycle_id = ? ORDER BY episode_id, study_task_id").all(cycleId) as unknown as Record<string, unknown>[];
    const snapshot = {
      schema: "adaptive-pi-v1.5.1-snapshot-1",
      snapshot_version: 1,
      exported_at: nowIso(now),
      provisional,
      cycle: {
        cycle_id: cycle.cycle_id, project_binding: cycle.project_binding,
        template_sha256: cycle.template_sha256, manifest_digest: cycle.manifest_digest,
        state: cycle.state, started_at: cycle.started_at, deadline_at: cycle.deadline_at,
        max_tasks: cycle.max_tasks, max_hours: cycle.max_hours,
        stop_reason: cycle.stop_reason, revision: cycle.revision, sealed_at: cycle.sealed_at,
      },
      enrollments,
      bindings,
      feedback,
      episodes,
      episode_tasks: episodeTasks,
    };
    return { ...snapshot, snapshot_digest: sha256Text(JSON.stringify(snapshot)) };
  }

  #writeSnapshot(cycleId: string, snapshot: Record<string, unknown>): string {
    const cycleDir = join(this.studiesRoot, "cycles", cycleId);
    ensurePrivateDirectory(cycleDir);
    const snapshotText = JSON.stringify(snapshot, null, 2) + "\n";
    atomicWriteFile(join(cycleDir, "snapshot.json"), snapshotText);
    const enrollments = (snapshot.enrollments as unknown[]) ?? [];
    atomicWriteFile(join(cycleDir, "enrollment.jsonl"),
      enrollments.map(item => JSON.stringify(item)).join("\n") + (enrollments.length ? "\n" : ""));
    const feedback = (snapshot.feedback as unknown[]) ?? [];
    atomicWriteFile(join(cycleDir, "feedback.jsonl"),
      feedback.map(item => JSON.stringify(item)).join("\n") + (feedback.length ? "\n" : ""));
    const bindings = (snapshot.bindings as unknown[]) ?? [];
    atomicWriteFile(join(cycleDir, "bindings.jsonl"),
      bindings.map(item => JSON.stringify(item)).join("\n") + (bindings.length ? "\n" : ""));
    return sha256Text(snapshotText);
  }

  exportSnapshot(cycleId: string, options: { provisional?: boolean; now?: Date } = {}): Record<string, unknown> {
    const store = this.#needStore();
    const now = options.now ?? this.#nowDate();
    const snapshot = store.transaction(false, () => this.#snapshot(store, cycleId, options.provisional !== false, now));
    if (!snapshot) return { exported: false, reasons: ["cycle_not_found"] };
    const digest = this.#writeSnapshot(cycleId, snapshot);
    return { exported: true, cycle_id: cycleId, provisional: options.provisional !== false,
             snapshot_digest: snapshot.snapshot_digest, file_digest: digest,
             directory: join(this.studiesRoot, "cycles", cycleId) };
  }

  sealCycle(cycleId: string, options: {
    owner?: string; generation?: number; now?: Date;
    projectBinding?: string; projectRoot?: string; confirmPreviousEnded?: boolean;
  } = {}): Record<string, unknown> {
    const store = this.#needStore();
    const now = options.now ?? this.#nowDate();
    const text = nowIso(now);
    const cycleDir = join(this.studiesRoot, "cycles", cycleId);
    const phase1 = this.#withBusyRetry(() => store.transaction(true, () => {
      let row = this.#cycleById(store, cycleId);
      if (!row) return { ok: false, sealed: false, reasons: ["cycle_not_found"] };
      // Project/root isolation applies to every query and lifecycle action,
      // including already-sealed queries and foreign cycle IDs.
      if (options.projectBinding !== undefined && options.projectBinding !== row.project_binding) {
        return { ok: false, sealed: false, reasons: ["project_mismatch"] };
      }
      if (options.projectRoot !== undefined && canonicalRoot(options.projectRoot) !== row.root_binding) {
        return { ok: false, sealed: false, reasons: ["root_mismatch"] };
      }
      if (row.state === "sealed") {
        let existingDigest: string | null = null;
        try {
          const snap = JSON.parse(readFileSync(join(cycleDir, "snapshot.json"), "utf8")) as { snapshot_digest?: string };
          if (typeof snap.snapshot_digest === "string") existingDigest = snap.snapshot_digest;
        } catch { /* best effort */ }
        return {
          ok: true, sealed: true, already: true, state: "sealed", cycle_id: cycleId,
          directory: cycleDir, snapshot_digest: existingDigest,
        };
      }
      if (row.state === "prepared" || row.state === "preparing" || row.state === "quarantined") {
        return { ok: false, sealed: false, reasons: [`cannot_seal:${row.state}`] };
      }
      if (row.state === "active" || row.state === "draining") {
        row = this.#expireIfDue(store, row, now);
      }
      const hasOwnerCaller = options.owner !== undefined && options.generation !== undefined;
      if (row.state === "active" || row.state === "draining") {
        if (!hasOwnerCaller) return { ok: false, sealed: false, reasons: ["collector_busy"] };
        const ownerErr = this.#verifyOwner(row, options.owner!, options.generation!);
        if (ownerErr) return { ok: false, sealed: false, reasons: [ownerErr] };
      } else if (row.state === "sealing") {
        const currentCollector = hasOwnerCaller && this.#verifyOwner(row, options.owner!, options.generation!) === null;
        if (!currentCollector) {
          if (options.confirmPreviousEnded === true) {
            // explicit confirmation from the local lifecycle layer
          } else {
            const previous = this.checkPreviousOwnerEnded(cycleId);
            if (!previous.ended) {
              return { ok: false, sealed: false, reasons: [previous.reason ?? "sealing_collector_busy"] };
            }
          }
        }
      }
      // stopped/expired are recoverable by same-project terminals; owner
      // mismatch is allowed there but cross-project was rejected above.
      // Manifest must still be present and intact at seal time; otherwise the
      // cycle enters quarantined (never sealed without a reproducible report).
      const manifestErr = this.#verifyManifest(row);
      if (manifestErr) {
        store.db.prepare("UPDATE cycles SET state = 'quarantined', stop_reason = ?, updated_at = ?, revision = revision + 1 WHERE cycle_id = ?")
          .run(manifestErr, text, cycleId);
        store.db.prepare("UPDATE enrollments SET state = 'partial', terminal_reason = ?, terminal_at = ? WHERE cycle_id = ? AND state = 'open'")
          .run(`manifest_error:${manifestErr}`, text, cycleId);
        return { ok: false, sealed: false, state: "quarantined", cycle_id: cycleId, reasons: [manifestErr] };
      }
      if (row.state !== "sealing") {
        row = this.#expireIfDue(store, row, now);
        if (row.state === "stopped") {
          store.db.prepare("UPDATE enrollments SET state = 'partial', terminal_reason = 'stopped', terminal_at = ? WHERE cycle_id = ? AND state = 'open'")
            .run(text, cycleId);
        }
        const openCount = Number((store.db.prepare("SELECT COUNT(*) AS n FROM enrollments WHERE cycle_id = ? AND state = 'open'").get(cycleId) as { n: number }).n);
        if (openCount > 0) return { ok: false, sealed: false, reasons: ["open_tasks"], open_tasks: openCount };
        store.db.prepare("UPDATE cycles SET state = 'sealing', sealed_at = COALESCE(sealed_at, ?), updated_at = ?, revision = revision + 1, stop_reason = COALESCE(stop_reason, 'sealed') WHERE cycle_id = ?")
          .run(text, text, cycleId);
        row = this.#cycleById(store, cycleId)!;
      }
      const sealedAt = row.sealed_at ?? text;
      const snapshot = this.#snapshot(store, cycleId, false, now);
      return { ok: true, sealed: false, already: false, revision: row.revision, sealedAt, snapshot };
    }));
    if (!phase1.ok) return {
      sealed: false, ...(phase1.state ? { state: phase1.state } : {}),
      ...(phase1.cycle_id ? { cycle_id: phase1.cycle_id } : {}),
      reasons: phase1.reasons,
      ...("open_tasks" in phase1 ? { open_tasks: phase1.open_tasks } : {}),
    };
    if (phase1.already) {
      return {
        sealed: true, already: true, state: "sealed", cycle_id: cycleId,
        directory: phase1.directory, snapshot_digest: phase1.snapshot_digest,
      };
    }
    const snapshot = phase1.snapshot as Record<string, unknown> | undefined;
    if (!snapshot) return { sealed: false, state: "sealing", cycle_id: cycleId, reasons: ["snapshot_failed"] };
    const sealedAt = String(phase1.sealedAt ?? text);
    const cycle = snapshot.cycle as Record<string, unknown>;
    cycle.state = "sealed";
    cycle.sealed_at = sealedAt;
    delete snapshot.snapshot_digest;
    snapshot.snapshot_digest = sha256Text(JSON.stringify(snapshot));
    let digest: string;
    try {
      digest = this.#writeSnapshot(cycleId, snapshot);
      const verifyText = readFileSync(join(cycleDir, "snapshot.json"), "utf8");
      if (sha256Text(verifyText) !== digest) {
        return { sealed: false, state: "sealing", cycle_id: cycleId, reasons: ["snapshot_verify_mismatch"] };
      }
    } catch (error) {
      return {
        sealed: false, state: "sealing", cycle_id: cycleId,
        reasons: [`snapshot_write_failed:${error instanceof Error ? error.name : "error"}`],
      };
    }
    const committed = this.#withBusyRetry(() => store.transaction(true, () => {
      const current = this.#cycleById(store, cycleId);
      if (!current || current.state !== "sealing" || current.revision !== phase1.revision) {
        return { ok: false, reasons: ["sealing_revision_conflict"] };
      }
      store.db.prepare("UPDATE cycles SET state = 'sealed', sealed_at = ?, updated_at = ? WHERE cycle_id = ? AND state = 'sealing' AND revision = ?")
        .run(sealedAt, text, cycleId, phase1.revision);
      return { ok: true };
    }));
    if (!committed.ok) return { sealed: false, state: "sealing", cycle_id: cycleId, reasons: committed.reasons };
    return { sealed: true, already: false, state: "sealed", cycle_id: cycleId,
             snapshot_digest: snapshot.snapshot_digest, file_digest: digest,
             directory: cycleDir };
  }

  effectiveFeedback(cycleId: string, scope?: string): Array<FeedbackRow & { tags: string[] }> {
    const store = this.#readStore();
    if (!store) return [];
    const rows = store.db.prepare("SELECT * FROM feedback WHERE cycle_id = ? ORDER BY seq").all(cycleId) as unknown as FeedbackRow[];
    const superseded = new Set(rows.map(row => row.supersedes).filter((value): value is string => Boolean(value)));
    // A row that is explicitly revoked itself is not effective; it may also supersede another row.
    return rows
      .filter(row => row.revoked === 0 && row.kind !== "revoke" && !superseded.has(row.feedback_id)
        && (!scope || row.scope === scope))
      .map(row => ({ ...row, tags: JSON.parse(row.tags_json) as string[] }));
  }

  addFeedback(cycleId: string, input: {
    scope: string; sessionKey?: string; targetTaskId?: string; targetId?: string; targetType?: "task" | "episode" | "cycle";
    verdict?: string; tags?: string[]; kind?: string; now?: Date;
  }): Record<string, unknown> {
    const store = this.#needStore();
    const now = input.now ?? this.#nowDate();
    const tags = input.tags ?? [];
    if (input.verdict !== undefined && !FEEDBACK_VERDICTS.has(input.verdict)) return { added: false, reasons: ["invalid_verdict"] };
    const invalidTags = tags.filter(tag => !FEEDBACK_TAGS.has(tag));
    if (invalidTags.length > 0) return { added: false, reasons: ["unknown_tag", ...invalidTags.map(t => `tag:${t}`)] };
    if (input.verdict === undefined && tags.length === 0) return { added: false, reasons: ["missing_verdict_or_tags"] };
    return this.#withBusyRetry(() => store.transaction(true, () => {
      const cycle = this.#cycleById(store, cycleId);
      if (!cycle) return { added: false, reasons: ["cycle_not_found"] };
      if (cycle.state === "sealed" || cycle.state === "sealing") return { added: false, reasons: [cycle.state === "sealing" ? "cycle_sealing" : "cycle_sealed"] };
      if (cycle.state === "quarantined") return { added: false, reasons: ["cycle_quarantined"] };
      const template = this.#templateOf(cycle);
      if (template.feedback?.enabled !== true && !input.scope.startsWith("daily:")) {
        return { added: false, reasons: ["feedback_disabled"] };
      }
      let targetType = input.targetType ?? (input.targetTaskId || input.targetId ? "task" : "task");
      let targetId = input.targetTaskId ?? input.targetId;
      if (targetType === "episode" && targetId) {
        const ep = store.db.prepare("SELECT episode_id FROM episodes WHERE episode_id = ? AND cycle_id = ?").get(targetId, cycleId);
        if (!ep) return { added: false, reasons: ["unknown_episode"] };
      }
      if (targetType === "task") {
        if (!targetId) {
          const candidates = store.db.prepare(`SELECT study_task_id FROM enrollments
            WHERE cycle_id = ? AND session_key = ? AND state NOT IN ('open','missing')
            ORDER BY ordinal DESC LIMIT 2`).all(cycleId, input.sessionKey ?? "") as unknown as Array<{ study_task_id: string }>;
          if (candidates.length !== 1) return { added: false, reasons: ["target_ambiguous_or_missing"] };
          targetId = candidates[0]!.study_task_id;
        } else {
          const enrollment = store.db.prepare("SELECT study_task_id FROM enrollments WHERE cycle_id = ? AND study_task_id = ?")
            .get(cycleId, targetId);
          if (!enrollment) return { added: false, reasons: ["unknown_target"] };
        }
      } else if (targetType === "cycle") {
        targetId = cycleId;
      }
      const prior = this.effectiveFeedback(cycleId, input.scope).filter(row => row.target_id === targetId && row.target_type === targetType)
        .sort((a, b) => b.seq - a.seq)[0];
      const feedbackId = `fb:${randomUUID()}`;
      const kind = input.kind ?? "evaluation";
      const text = nowIso(now);
      store.db.prepare(`INSERT INTO feedback
        (feedback_id, cycle_id, scope, target_type, target_id, kind, verdict, tags_json, recorded_at,
         revoked, supersedes, session_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
        .run(feedbackId, cycleId, input.scope, targetType, targetId ?? null, kind,
          input.verdict ?? null, JSON.stringify(tags), text, prior?.feedback_id ?? null, input.sessionKey ?? null);
      return { added: true, feedback_id: feedbackId, cycle_id: cycleId, scope: input.scope,
               target_type: targetType, target_id: targetId, supersedes: prior?.feedback_id ?? null,
               verdict: input.verdict ?? null, tags };
    }));
  }

  undoFeedback(cycleId: string, input: { scope: string; feedbackId?: string; sessionKey?: string; now?: Date }): Record<string, unknown> {
    const store = this.#needStore();
    const now = input.now ?? this.#nowDate();
    return this.#withBusyRetry(() => store.transaction(true, () => {
      const cycle = this.#cycleById(store, cycleId);
      if (!cycle) return { undone: false, reasons: ["cycle_not_found"] };
      if (cycle.state === "sealed" || cycle.state === "sealing") return { undone: false, reasons: [cycle.state === "sealing" ? "cycle_sealing" : "cycle_sealed"] };
      const rows = store.db.prepare("SELECT * FROM feedback WHERE cycle_id = ? AND scope = ? ORDER BY seq").all(cycleId, input.scope) as unknown as FeedbackRow[];
      const superseded = new Set(rows.map(row => row.supersedes).filter((value): value is string => Boolean(value)));
      const active = rows.filter(row => row.revoked === 0 && row.kind !== "revoke" && !superseded.has(row.feedback_id));
      let target: FeedbackRow | undefined;
      if (input.feedbackId) {
        if (!input.feedbackId || input.feedbackId === "previous") return { undone: false, reasons: ["invalid_feedback_id"] };
        target = rows.find(row => row.feedback_id === input.feedbackId);
        if (!target) return { undone: false, reasons: ["unknown_feedback_id_or_scope"] };
        if (superseded.has(target.feedback_id) || target.revoked === 1) {
          return { undone: true, already: true, feedback_id: target.feedback_id };
        }
      } else {
        const forSession = active.filter(row => !input.sessionKey || row.session_key === input.sessionKey)
          .filter(row => row.kind !== "episode");
        target = forSession[forSession.length - 1];
        if (!target) return { undone: false, reasons: ["no_effective_feedback"] };
      }
      const revokeId = `fb:${randomUUID()}`;
      const text = nowIso(now);
      store.db.prepare(`INSERT INTO feedback
        (feedback_id, cycle_id, scope, target_type, target_id, kind, verdict, tags_json, recorded_at,
         revoked, supersedes, session_key)
        VALUES (?, ?, ?, ?, ?, 'revoke', NULL, '[]', ?, 1, ?, ?)`)
        .run(revokeId, cycleId, input.scope, target.target_type, target.target_id ?? null,
          text, target.feedback_id, input.sessionKey ?? null);
      return { undone: true, already: false, feedback_id: target.feedback_id, revoke_id: revokeId };
    }));
  }

  createEpisode(cycleId: string, scope: string, now?: Date): Record<string, unknown> {
    const store = this.#needStore();
    return this.#withBusyRetry(() => store.transaction(true, () => {
      const cycle = this.#cycleById(store, cycleId);
      if (!cycle) return { created: false, reasons: ["cycle_not_found"] };
      if (cycle.state === "sealed" || cycle.state === "sealing") return { created: false, reasons: [cycle.state === "sealing" ? "cycle_sealing" : "cycle_sealed"] };
      const episodeId = `ep:${randomUUID()}`;
      store.db.prepare("INSERT INTO episodes (episode_id, cycle_id, scope, created_at) VALUES (?, ?, ?, ?)")
        .run(episodeId, cycleId, scope, nowIso(now ?? this.#nowDate()));
      return { created: true, episode_id: episodeId, cycle_id: cycleId, scope };
    }));
  }

  addEpisodeTask(cycleId: string, episodeId: string, studyTaskId: string, now?: Date): Record<string, unknown> {
    const store = this.#needStore();
    return this.#withBusyRetry(() => store.transaction(true, () => {
      const cycle = this.#cycleById(store, cycleId);
      if (!cycle) return { added: false, reasons: ["cycle_not_found"] };
      if (cycle.state === "sealed" || cycle.state === "sealing") return { added: false, reasons: [cycle.state === "sealing" ? "cycle_sealing" : "cycle_sealed"] };
      const ep = store.db.prepare("SELECT episode_id FROM episodes WHERE episode_id = ? AND cycle_id = ?").get(episodeId, cycleId);
      if (!ep) return { added: false, reasons: ["unknown_episode_or_cycle"] };
      const task = store.db.prepare("SELECT study_task_id FROM enrollments WHERE cycle_id = ? AND study_task_id = ?").get(cycleId, studyTaskId);
      if (!task) return { added: false, reasons: ["unknown_task_or_cycle"] };
      const existingEpisode = store.db.prepare("SELECT episode_id FROM episode_tasks WHERE cycle_id = ? AND study_task_id = ?").get(cycleId, studyTaskId) as { episode_id?: string } | undefined;
      if (existingEpisode) {
        if (existingEpisode.episode_id === episodeId) return { added: true, duplicate: true, episode_id: episodeId, study_task_id: studyTaskId };
        return { added: false, reasons: ["task_already_in_episode"] };
      }
      store.db.prepare("INSERT INTO episode_tasks (episode_id, cycle_id, study_task_id, added_at) VALUES (?, ?, ?, ?)")
        .run(episodeId, cycleId, studyTaskId, nowIso(now ?? this.#nowDate()));
      return { added: true, duplicate: false, episode_id: episodeId, study_task_id: studyTaskId };
    }));
  }

  status(options: { cycleId?: string; projectBinding?: string; projectRoot?: string; owner?: string; generation?: number; now?: Date } = {}): Record<string, unknown> {
    const store = this.#readStore();
    if (!store) return { available: false, state: "not_started", reason: "control_db_missing", collector_busy: false };
    try {
      let row: CycleRow | undefined;
      if (options.cycleId) row = this.#cycleById(store, options.cycleId);
      else if (options.projectBinding && options.projectRoot) {
        row = store.db.prepare(`SELECT * FROM cycles WHERE project_binding = ? AND root_binding = ?
          ORDER BY CASE WHEN state IN ('active','draining','prepared','preparing','sealing','stopped','expired') THEN 0 ELSE 1 END, created_at DESC LIMIT 1`)
          .get(options.projectBinding, canonicalRoot(options.projectRoot)) as unknown as CycleRow | undefined;
      } else {
        row = store.db.prepare("SELECT * FROM cycles ORDER BY created_at DESC LIMIT 1").get() as unknown as CycleRow | undefined;
      }
      if (!row) return { available: true, state: "not_started", collector_busy: false };
      const now = options.now ?? this.#nowDate();
      const deadline = parseIso(row.deadline_at);
      let state: CycleState = row.state;
      if ((state === "active" || state === "draining") && deadline && now.getTime() >= deadline.getTime()) state = "expired";
      const counts = store.db.prepare(`SELECT state, COUNT(*) AS n FROM enrollments WHERE cycle_id = ? GROUP BY state`).all(row.cycle_id) as unknown as Array<{ state: string; n: number }>;
      const byState = Object.fromEntries(counts.map(item => [item.state, item.n]));
      const enrolled = counts.reduce((sum, item) => sum + Number(item.n), 0);
      const openTasks = byState.open ?? 0;
      const ownerMatches = row.owner === (options.owner ?? this.ownerId);
      const generationMatches = options.generation === undefined || options.generation === row.generation;
      const activeOwner = row.owner === this.ownerId;
      const collectorBusy = (state === "active" || state === "draining" || state === "preparing")
        && row.owner !== (options.owner ?? this.ownerId);
      return {
        available: true, state, cycle_id: row.cycle_id, project_binding: row.project_binding,
        started_at: row.started_at, deadline_at: row.deadline_at,
        remaining_ms: deadline ? Math.max(0, deadline.getTime() - now.getTime()) : null,
        enrolled, by_state: byState, open_tasks: openTasks,
        max_tasks: row.max_tasks, feedback_enabled: this.#templateOf(row).feedback?.enabled === true,
        owner_matches: ownerMatches && generationMatches,
        current_process_collector: activeOwner && !collectorBusy,
        collector_busy: collectorBusy, sealed_at: row.sealed_at ?? null,
        report_ready: state === "sealed" && this.#verifyManifest(row) === null,
        revision: row.revision,
        ...(collectorBusy ? { reason: "collector_busy" } : {}),
      };
    } catch (error) {
      return { available: false, state: "unavailable", reason: error instanceof Error ? error.name : "store_error", collector_busy: false };
    }
  }

  listTasks(options: { cycleId?: string; projectBinding?: string; projectRoot?: string; limit?: number } = {}): FieldTaskListResult {
    const store = this.#readStore();
    if (!store) return { available: false, state: "not_started", reason: "control_db_missing", total: 0, tasks: [] };
    try {
      let row: CycleRow | undefined;
      if (options.cycleId) row = this.#cycleById(store, options.cycleId);
      else if (options.projectBinding && options.projectRoot) {
        row = store.db.prepare(`SELECT * FROM cycles WHERE project_binding = ? AND root_binding = ?
          ORDER BY CASE WHEN state IN ('active','draining','prepared','preparing','sealing','stopped','expired') THEN 0 ELSE 1 END, created_at DESC LIMIT 1`)
          .get(options.projectBinding, canonicalRoot(options.projectRoot)) as unknown as CycleRow | undefined;
      } else {
        row = store.db.prepare("SELECT * FROM cycles ORDER BY created_at DESC LIMIT 1").get() as unknown as CycleRow | undefined;
      }
      if (!row) return { available: true, state: "not_started", total: 0, tasks: [] };
      const enrollmentRows = store.db.prepare(
        "SELECT ordinal, study_task_id, state, enrolled_at, terminal_at, session_key FROM enrollments WHERE cycle_id = ? ORDER BY ordinal ASC",
      ).all(row.cycle_id) as unknown as Array<{
        ordinal: number;
        study_task_id: string;
        state: string;
        enrolled_at: string;
        terminal_at: string | null;
        session_key: string | null;
      }>;
      const fbByTask = new Map<string, Array<{ verdict?: string; tags: string[] }>>();
      for (const fb of this.effectiveFeedback(row.cycle_id)) {
        if (fb.target_type === "task" && fb.target_id) {
          const list = fbByTask.get(fb.target_id) ?? [];
          list.push({ ...(fb.verdict !== undefined ? { verdict: fb.verdict } : {}), tags: fb.tags });
          fbByTask.set(fb.target_id, list);
        }
      }
      const allTasks: FieldTaskSummary[] = enrollmentRows.map(item => ({
        ordinal: Number(item.ordinal),
        study_task_id: item.study_task_id,
        state: item.state,
        enrolled_at: item.enrolled_at,
        terminal_at: item.terminal_at ?? null,
        session_key: item.session_key ?? null,
        feedback: fbByTask.get(item.study_task_id) ?? [],
      }));
      const tasks = options.limit !== undefined && Number.isInteger(options.limit) && options.limit > 0
        ? allTasks.slice(-options.limit)
        : allTasks;
      const timezone = this.#templateOf(row).cycle?.timezone ?? "UTC";
      return {
        available: true,
        cycle_id: row.cycle_id,
        state: row.state,
        max_tasks: row.max_tasks,
        timezone,
        total: allTasks.length,
        tasks,
      };
    } catch (error) {
      return {
        available: false,
        state: "unavailable",
        reason: error instanceof Error ? error.name : "store_error",
        total: 0,
        tasks: [],
      };
    }
  }
}
