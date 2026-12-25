import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ArtifactRef } from "../context/context-pack.ts";
import { RuntimeError } from "../errors.ts";
import type { Evaluation } from "../telemetry/evaluation.ts";
import type { TraceEvent } from "../telemetry/trace.ts";
import {
  assertCanDeleteRecord,
  assertCanReviseRecord,
  assertCanWriteKind,
  canReadRecord,
  enforceWriteMetadata,
  isWithinApplicabilityWindow,
  redactSensitiveText,
  type EpistemicStatus,
  type MemoryAccessContext,
  type MemoryApplicability,
  type MemoryKind,
  type MemoryLink,
  type MemoryRecord,
  type MemoryRecordStatus,
  type MemoryRevisionEntry,
  type MemoryScope,
  type MemorySourceType,
} from "./provenance.ts";
import {
  JOURNAL_ID_PREFIX,
  SessionJournalStore,
  migrateMemoryStoreSchema,
} from "./journal.ts";
import { indexableFtsText } from "./tokenize.ts";

export interface MemoryWriteInput {
  id?: string;
  kind: MemoryKind;
  content: string;
  epistemicStatus?: EpistemicStatus;
  scope?: MemoryScope;
  applicability?: MemoryApplicability;
  evidenceRefs?: string[];
  eventRef?: string;
  validUntil?: number;
  revisionOf?: string;
  supersedes?: string[];
  createdAt?: number;
  metadata?: Record<string, unknown>;
}

export interface MemoryReviseInput {
  targetId: string;
  action: "supersede" | "retract" | "mark_obsolete" | "link";
  content?: string;
  reason?: string;
  epistemicStatus?: EpistemicStatus;
  evidenceRefs?: string[];
  validUntil?: number;
  linkToId?: string;
  linkRelation?: string;
}

export interface MemoryReviseResult {
  target: MemoryRecord;
  replacement?: MemoryRecord;
  link?: MemoryLink;
}

interface RawMemoryRow {
  id: string;
  kind: MemoryKind;
  content: string;
  source_type: MemorySourceType;
  actor_id: string | null;
  event_ref: string | null;
  epistemic_status: EpistemicStatus;
  project_id: string | null;
  session_id: string | null;
  resource_id: string | null;
  allowed_providers: string | null;
  evidence_refs: string;
  created_at: number;
  valid_until: number | null;
  revision_of: string | null;
  supersedes: string | null;
  status: MemoryRecordStatus;
  metadata_json: string | null;
}

function rowToRecord(row: RawMemoryRow): MemoryRecord {
  const scope: MemoryScope = {
    ...(row.project_id === null ? {} : { projectId: row.project_id }),
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
    ...(row.resource_id === null ? {} : { resourceId: row.resource_id }),
    ...(row.allowed_providers === null ? {} : { allowedProviders: JSON.parse(row.allowed_providers) as string[] }),
  };
  const parsedMetadata = row.metadata_json === null ? undefined : (JSON.parse(row.metadata_json) as Record<string, unknown>);
  const applicability =
    parsedMetadata && typeof parsedMetadata._applicability === "object" && parsedMetadata._applicability !== null
      ? (parsedMetadata._applicability as MemoryApplicability)
      : undefined;
  return {
    id: row.id,
    kind: row.kind,
    content: row.content,
    source: {
      type: row.source_type,
      ...(row.actor_id === null ? {} : { actorId: row.actor_id }),
      ...(row.event_ref === null ? {} : { eventRef: row.event_ref }),
    },
    epistemicStatus: row.epistemic_status,
    scope,
    ...(applicability === undefined ? {} : { applicability }),
    evidenceRefs: JSON.parse(row.evidence_refs) as string[],
    createdAt: row.created_at,
    ...(row.valid_until === null ? {} : { validUntil: row.valid_until }),
    ...(row.revision_of === null ? {} : { revisionOf: row.revision_of }),
    ...(row.supersedes === null ? {} : { supersedes: JSON.parse(row.supersedes) as string[] }),
    status: row.status,
    ...(parsedMetadata === undefined ? {} : { metadata: parsedMetadata }),
  };
}

/**
 * SQLite + FTS5 persistent Unified Memory store (DESIGN §15.3, §15.6, §20.4).
 * Uses Node's built-in `node:sqlite` without external native dependencies.
 */
export class MemoryStore {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  readonly journal: SessionJournalStore;
  readonly #now: () => number;
  #revisionCounter = 0;
  #deletionCounter = 0;

  constructor(dbPath: string, options?: { now?: () => number }) {
    this.dbPath = dbPath;
    this.#now = options?.now ?? Date.now;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const existedBeforeOpen = dbPath !== ":memory:" && existsSync(dbPath);
    this.db = new DatabaseSync(dbPath);
    // Short local wait before reporting contention; bounded work is scheduled
    // outside transaction bodies and never stretched to multi-second blocking.
    this.db.exec("PRAGMA busy_timeout = 50;");
    let isLegacyV05 = false;
    if (existedBeforeOpen) {
      const hasRecords = Boolean(
        this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_records'").get(),
      );
      const hasMigrations = Boolean(
        this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get(),
      );
      isLegacyV05 = hasRecords && !hasMigrations;
    }
    this.#initSchema();
    migrateMemoryStoreSchema(this.db, dbPath, this.#now, { isLegacyV05 });
    this.journal = new SessionJournalStore(this.db, {
      now: this.#now,
      onMutate: () => {
        this.bumpIndexRevision();
      },
    });
  }

  get indexRevision(): string {
    return `rev-${this.#revisionCounter}`;
  }

  get deletionRevision(): number {
    return this.#deletionCounter;
  }

  bumpIndexRevision(): string {
    this.#revisionCounter += 1;
    return this.indexRevision;
  }

  bumpDeletionRevision(): number {
    this.#deletionCounter += 1;
    return this.#deletionCounter;
  }

  #initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS memory_records (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        source_type TEXT NOT NULL,
        actor_id TEXT,
        event_ref TEXT,
        epistemic_status TEXT NOT NULL,
        project_id TEXT,
        session_id TEXT,
        resource_id TEXT,
        allowed_providers TEXT,
        evidence_refs TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        valid_until INTEGER,
        revision_of TEXT,
        supersedes TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memory_records_scope
        ON memory_records (project_id, kind, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_memory_records_resource
        ON memory_records (resource_id, created_at);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_records_fts USING fts5(
        record_id UNINDEXED,
        content,
        kind,
        project_id,
        resource_id
      );

      CREATE TABLE IF NOT EXISTS memory_links (
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (from_id, to_id, relation)
      );

      CREATE TABLE IF NOT EXISTS memory_revisions (
        revision_id TEXT PRIMARY KEY,
        target_id TEXT NOT NULL,
        action TEXT NOT NULL,
        reason TEXT,
        actor_type TEXT NOT NULL,
        actor_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memory_revisions_target
        ON memory_revisions (target_id, created_at);

      CREATE TABLE IF NOT EXISTS event_index (
        span_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        task_id TEXT NOT NULL,
        agent_id TEXT,
        resource_id TEXT,
        provider TEXT,
        model TEXT,
        effort TEXT,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        failure_category TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        duration_ms INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        reasoning_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        usage_incomplete INTEGER NOT NULL DEFAULT 0,
        project_id TEXT,
        session_id TEXT,
        trace_path TEXT,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_event_index_project_resource
        ON event_index (project_id, resource_id, started_at);

      CREATE TABLE IF NOT EXISTS artifact_index (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        kind TEXT NOT NULL,
        hash TEXT,
        revision TEXT,
        byte_length INTEGER,
        task_id TEXT,
        session_id TEXT,
        project_id TEXT,
        created_at INTEGER NOT NULL,
        metadata_json TEXT
      );

      CREATE TABLE IF NOT EXISTS evaluations (
        id TEXT PRIMARY KEY,
        target_id TEXT NOT NULL,
        artifact_revision TEXT,
        outcome TEXT NOT NULL,
        source TEXT NOT NULL,
        criterion_ref TEXT,
        evidence_refs TEXT NOT NULL DEFAULT '[]',
        evaluator_id TEXT,
        evaluator_version TEXT,
        observed_at INTEGER NOT NULL,
        project_id TEXT,
        session_id TEXT,
        resource_id TEXT,
        note TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_evaluations_project_target
        ON evaluations (project_id, target_id, observed_at);
    `);
  }

  write(input: MemoryWriteInput, access: MemoryAccessContext): MemoryRecord {
    assertCanWriteKind(access, input.kind);
    const trimmed = input.content.trim();
    if (trimmed.length === 0) {
      throw new RuntimeError("invalid_argument", "Memory content must be non-empty");
    }

    const sanitizedContent = redactSensitiveText(trimmed);
    const { source, epistemicStatus } = enforceWriteMetadata(access, input.epistemicStatus);
    if (input.eventRef !== undefined && access.actorType === "runtime") {
      source.eventRef = input.eventRef;
    }

    // Server enforces project scope boundary when access context pins a project (DESIGN §15.3).
    const effectiveProjectId =
      access.projectId !== undefined && !access.allowCrossProject
        ? access.projectId
        : (input.scope?.projectId ?? access.projectId);

    const scope: MemoryScope = {
      ...(effectiveProjectId === undefined ? {} : { projectId: effectiveProjectId }),
      ...(input.scope?.sessionId ?? access.sessionId
        ? { sessionId: input.scope?.sessionId ?? access.sessionId }
        : {}),
      ...(input.scope?.resourceId === undefined ? {} : { resourceId: input.scope.resourceId }),
      ...(input.scope?.allowedProviders === undefined ? {} : { allowedProviders: [...input.scope.allowedProviders] }),
    };

    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? this.#now();
    const evidenceRefs = [...(input.evidenceRefs ?? [])];

    const storedMetadata: Record<string, unknown> | undefined =
      input.metadata !== undefined || input.applicability !== undefined
        ? {
            ...(input.metadata === undefined ? {} : structuredClone(input.metadata)),
            ...(input.applicability === undefined ? {} : { _applicability: structuredClone(input.applicability) }),
          }
        : undefined;

    const record: MemoryRecord = {
      id,
      kind: input.kind,
      content: sanitizedContent,
      source,
      epistemicStatus,
      scope,
      ...(input.applicability === undefined ? {} : { applicability: structuredClone(input.applicability) }),
      evidenceRefs,
      createdAt,
      ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
      ...(input.revisionOf === undefined ? {} : { revisionOf: input.revisionOf }),
      ...(input.supersedes === undefined ? {} : { supersedes: [...input.supersedes] }),
      status: "active",
      ...(storedMetadata === undefined ? {} : { metadata: storedMetadata }),
    };

    this.#inTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO memory_records (
            id, kind, content, source_type, actor_id, event_ref, epistemic_status,
            project_id, session_id, resource_id, allowed_providers, evidence_refs,
            created_at, valid_until, revision_of, supersedes, status, metadata_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.kind,
          record.content,
          record.source.type,
          record.source.actorId ?? null,
          record.source.eventRef ?? null,
          record.epistemicStatus,
          record.scope.projectId ?? null,
          record.scope.sessionId ?? null,
          record.scope.resourceId ?? null,
          record.scope.allowedProviders ? JSON.stringify(record.scope.allowedProviders) : null,
          JSON.stringify(record.evidenceRefs),
          record.createdAt,
          record.validUntil ?? null,
          record.revisionOf ?? null,
          record.supersedes ? JSON.stringify(record.supersedes) : null,
          record.status,
          record.metadata ? JSON.stringify(record.metadata) : null,
        );

      this.db
        .prepare(
          `INSERT INTO memory_records_fts (record_id, content, kind, project_id, resource_id)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          indexableFtsText(record.content),
          record.kind,
          record.scope.projectId ?? "",
          record.scope.resourceId ?? "",
        );
    });

    this.bumpIndexRevision();
    return structuredClone(record);
  }

  /** Rebuilds the FTS5 table deterministically from authoritative `memory_records` rows. */
  rebuildFtsIndex(): number {
    const rows = this.db
      .prepare(`SELECT id, content, kind, project_id, resource_id FROM memory_records`)
      .all() as Array<{ id: string; content: string; kind: string; project_id: string | null; resource_id: string | null }>;
    this.#inTransaction(() => {
      this.db.exec(`DELETE FROM memory_records_fts`);
      const insert = this.db.prepare(
        `INSERT INTO memory_records_fts (record_id, content, kind, project_id, resource_id)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const row of rows) {
        insert.run(
          row.id,
          indexableFtsText(row.content),
          row.kind,
          row.project_id ?? "",
          row.resource_id ?? "",
        );
      }
    });
    return rows.length;
  }

  getByIdUnsafe(id: string): MemoryRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM memory_records WHERE id = ?`)
      .get(id) as unknown as RawMemoryRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  revise(input: MemoryReviseInput, access: MemoryAccessContext): MemoryReviseResult {
    const target = this.getByIdUnsafe(input.targetId);
    if (!target) {
      throw new RuntimeError("memory_not_found", `Unknown memory record: ${input.targetId}`);
    }
    assertCanReviseRecord(access, target);

    const now = this.#now();
    let replacement: MemoryRecord | undefined;
    let link: MemoryLink | undefined;

    if (input.action === "supersede") {
      if (!input.content || input.content.trim().length === 0) {
        throw new RuntimeError("invalid_argument", "Superseding a memory record requires non-empty replacement content");
      }
      replacement = this.write(
        {
          kind: target.kind,
          content: input.content,
          ...(input.epistemicStatus === undefined ? {} : { epistemicStatus: input.epistemicStatus }),
          scope: target.scope,
          evidenceRefs: input.evidenceRefs ?? target.evidenceRefs,
          ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
          revisionOf: target.id,
          supersedes: [target.id],
        },
        access,
      );
      this.#inTransaction(() => {
        this.db.prepare(`UPDATE memory_records SET status = 'superseded' WHERE id = ?`).run(target.id);
        this.db
          .prepare(
            `INSERT INTO memory_revisions (revision_id, target_id, action, reason, actor_type, actor_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            target.id,
            "supersede",
            input.reason ? redactSensitiveText(input.reason) : null,
            access.actorType,
            access.actorId ?? null,
            now,
          );
        this.db
          .prepare(
            `INSERT OR REPLACE INTO memory_links (from_id, to_id, relation, created_at)
             VALUES (?, ?, 'supersedes', ?)`,
          )
          .run(replacement!.id, target.id, now);
      });
    } else if (input.action === "retract" || input.action === "mark_obsolete") {
      const nextStatus: MemoryRecordStatus = input.action === "retract" ? "retracted" : "obsolete";
      this.#inTransaction(() => {
        this.db.prepare(`UPDATE memory_records SET status = ? WHERE id = ?`).run(nextStatus, target.id);
        this.db
          .prepare(
            `INSERT INTO memory_revisions (revision_id, target_id, action, reason, actor_type, actor_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            target.id,
            input.action,
            input.reason ? redactSensitiveText(input.reason) : null,
            access.actorType,
            access.actorId ?? null,
            now,
          );
      });
    } else if (input.action === "link") {
      if (!input.linkToId || !input.linkRelation) {
        throw new RuntimeError("invalid_argument", "Action 'link' requires linkToId and linkRelation");
      }
      const linkedTarget = this.getByIdUnsafe(input.linkToId);
      if (!linkedTarget) {
        throw new RuntimeError("memory_not_found", `Unknown target memory for link: ${input.linkToId}`);
      }
      link = {
        fromId: target.id,
        toId: linkedTarget.id,
        relation: input.linkRelation,
        createdAt: now,
      };
      this.#inTransaction(() => {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO memory_links (from_id, to_id, relation, created_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(link!.fromId, link!.toId, link!.relation, link!.createdAt);
        this.db
          .prepare(
            `INSERT INTO memory_revisions (revision_id, target_id, action, reason, actor_type, actor_id, created_at)
             VALUES (?, ?, 'link', ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            target.id,
            input.reason ? redactSensitiveText(input.reason) : `linked:${link!.relation}:${link!.toId}`,
            access.actorType,
            access.actorId ?? null,
            now,
          );
      });
    }

    const updatedTarget = this.getByIdUnsafe(target.id)!;
    if (input.action === "retract" || input.action === "mark_obsolete") {
      this.bumpDeletionRevision();
    }
    this.bumpIndexRevision();
    return {
      target: updatedTarget,
      ...(replacement === undefined ? {} : { replacement }),
      ...(link === undefined ? {} : { link }),
    };
  }

  getLinks(recordId: string): MemoryLink[] {
    const rows = this.db
      .prepare(`SELECT from_id, to_id, relation, created_at FROM memory_links WHERE from_id = ? OR to_id = ?`)
      .all(recordId, recordId) as Array<{ from_id: string; to_id: string; relation: string; created_at: number }>;
    return rows.map((r) => ({
      fromId: r.from_id,
      toId: r.to_id,
      relation: r.relation,
      createdAt: r.created_at,
    }));
  }

  getRevisions(targetId: string): MemoryRevisionEntry[] {
    const rows = this.db
      .prepare(
        `SELECT revision_id, target_id, action, reason, actor_type, actor_id, created_at
         FROM memory_revisions WHERE target_id = ? ORDER BY created_at ASC`,
      )
      .all(targetId) as Array<{
      revision_id: string;
      target_id: string;
      action: MemoryRevisionEntry["action"];
      reason: string | null;
      actor_type: MemorySourceType;
      actor_id: string | null;
      created_at: number;
    }>;
    return rows.map((r) => ({
      revisionId: r.revision_id,
      targetId: r.target_id,
      action: r.action,
      ...(r.reason === null ? {} : { reason: r.reason }),
      actorType: r.actor_type,
      ...(r.actor_id === null ? {} : { actorId: r.actor_id }),
      createdAt: r.created_at,
    }));
  }

  /**
   * Authorized hard deletion with full index/link/revision propagation (DESIGN §15.2, §20.4).
   * Deleted records can never be returned by search, FTS, or recall.
   */
  deleteRecord(id: string, access: MemoryAccessContext): boolean {
    assertCanDeleteRecord(access);
    if (id.startsWith(JOURNAL_ID_PREFIX)) {
      return this.journal.deleteEntry(id, access);
    }
    let deleted = false;
    this.#inTransaction(() => {
      const info = this.db.prepare(`DELETE FROM memory_records WHERE id = ?`).run(id);
      deleted = Number(info.changes) > 0;
      this.db.prepare(`DELETE FROM memory_records_fts WHERE record_id = ?`).run(id);
      this.db.prepare(`DELETE FROM memory_links WHERE from_id = ? OR to_id = ?`).run(id, id);
      this.db.prepare(`DELETE FROM memory_revisions WHERE target_id = ?`).run(id);
    });
    if (deleted) {
      this.bumpDeletionRevision();
      this.bumpIndexRevision();
    }
    return deleted;
  }

  /** Retention cleanup: purges expired records & journal entries and propagates deletion across all indexes. */
  purgeExpired(access: MemoryAccessContext, now = this.#now()): number {
    assertCanDeleteRecord(access);
    const expired = this.db
      .prepare(`SELECT id FROM memory_records WHERE valid_until IS NOT NULL AND valid_until <= ?`)
      .all(now) as Array<{ id: string }>;
    let count = 0;
    this.#inTransaction(() => {
      for (const { id } of expired) {
        this.db.prepare(`DELETE FROM memory_records WHERE id = ?`).run(id);
        this.db.prepare(`DELETE FROM memory_records_fts WHERE record_id = ?`).run(id);
        this.db.prepare(`DELETE FROM memory_links WHERE from_id = ? OR to_id = ?`).run(id, id);
        this.db.prepare(`DELETE FROM memory_revisions WHERE target_id = ?`).run(id);
        count += 1;
      }
    });
    if (count > 0) {
      this.bumpDeletionRevision();
      this.bumpIndexRevision();
    }
    const journalPurged = this.journal.purgeExpired(access, now);
    if (journalPurged > 0) this.bumpDeletionRevision();
    return count + journalPurged;
  }

  /** Authorized project-level wipe including indexes, journal entries, and derived evidence (DESIGN §20.4). */
  deleteProjectData(projectId: string, access: MemoryAccessContext): number {
    assertCanDeleteRecord(access);
    const rows = this.db
      .prepare(`SELECT id FROM memory_records WHERE project_id = ?`)
      .all(projectId) as Array<{ id: string }>;
    const journalRows = this.db
      .prepare(`SELECT id FROM journal_entries WHERE project_id = ?`)
      .all(projectId) as Array<{ id: string }>;
    this.#inTransaction(() => {
      for (const { id } of rows) {
        this.db.prepare(`DELETE FROM memory_records_fts WHERE record_id = ?`).run(id);
        this.db.prepare(`DELETE FROM memory_links WHERE from_id = ? OR to_id = ?`).run(id, id);
        this.db.prepare(`DELETE FROM memory_revisions WHERE target_id = ?`).run(id);
      }
      for (const { id } of journalRows) {
        this.db.prepare(`DELETE FROM journal_entries_fts WHERE entry_id = ?`).run(id);
      }
      this.db.prepare(`DELETE FROM journal_entries WHERE project_id = ?`).run(projectId);
      this.db.prepare(`DELETE FROM memory_records WHERE project_id = ?`).run(projectId);
      this.db.prepare(`DELETE FROM event_index WHERE project_id = ?`).run(projectId);
      this.db.prepare(`DELETE FROM artifact_index WHERE project_id = ?`).run(projectId);
      this.db.prepare(`DELETE FROM evaluations WHERE project_id = ?`).run(projectId);
    });
    if (rows.length > 0 || journalRows.length > 0) {
      this.bumpDeletionRevision();
      this.bumpIndexRevision();
    }
    return rows.length;
  }

  upsertEventIndex(
    event: TraceEvent,
    context?: { projectId?: string; tracePath?: string },
  ): void {
    const md = event.metadata ?? {};
    const provider =
      typeof md.provider === "string"
        ? md.provider
        : event.resourceId?.includes("/")
          ? event.resourceId.split("/", 1)[0]
          : null;
    const model =
      typeof md.model === "string"
        ? md.model
        : event.resourceId?.includes("/")
          ? event.resourceId.slice(event.resourceId.indexOf("/") + 1)
          : null;
    const effort = typeof md.effort === "string" ? md.effort : null;
    const failureCategory = typeof md.failureCategory === "string" ? md.failureCategory : null;
    const sessionId = typeof md.sessionId === "string" ? md.sessionId : null;
    const durationMs =
      event.usage?.durationMs ??
      (event.endedAt !== undefined ? Math.max(0, event.endedAt - event.startedAt) : null);
    const usageIncomplete = md.usageIncomplete === true ? 1 : 0;

    this.db
      .prepare(
        `INSERT INTO event_index (
          span_id, trace_id, parent_span_id, task_id, agent_id, resource_id,
          provider, model, effort, type, status, failure_category,
          started_at, ended_at, duration_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          reasoning_tokens, total_tokens, cost_usd, usage_incomplete,
          project_id, session_id, trace_path, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(span_id) DO UPDATE SET
          status = excluded.status,
          failure_category = COALESCE(excluded.failure_category, event_index.failure_category),
          ended_at = COALESCE(excluded.ended_at, event_index.ended_at),
          duration_ms = COALESCE(excluded.duration_ms, event_index.duration_ms),
          input_tokens = COALESCE(excluded.input_tokens, event_index.input_tokens),
          output_tokens = COALESCE(excluded.output_tokens, event_index.output_tokens),
          cache_read_tokens = COALESCE(excluded.cache_read_tokens, event_index.cache_read_tokens),
          cache_write_tokens = COALESCE(excluded.cache_write_tokens, event_index.cache_write_tokens),
          reasoning_tokens = COALESCE(excluded.reasoning_tokens, event_index.reasoning_tokens),
          total_tokens = COALESCE(excluded.total_tokens, event_index.total_tokens),
          cost_usd = COALESCE(excluded.cost_usd, event_index.cost_usd),
          usage_incomplete = excluded.usage_incomplete,
          metadata_json = excluded.metadata_json`,
      )
      .run(
        event.spanId,
        event.traceId,
        event.parentSpanId ?? null,
        event.taskId,
        event.agentId ?? null,
        event.resourceId ?? null,
        provider,
        model,
        effort,
        event.type,
        event.status,
        failureCategory,
        event.startedAt,
        event.endedAt ?? null,
        durationMs,
        event.usage?.inputTokens ?? null,
        event.usage?.outputTokens ?? null,
        event.usage?.cacheReadTokens ?? null,
        event.usage?.cacheWriteTokens ?? null,
        event.usage?.reasoningTokens ?? null,
        event.usage?.totalTokens ?? null,
        event.usage?.costUsd ?? null,
        usageIncomplete,
        context?.projectId ?? null,
        sessionId,
        context?.tracePath ?? null,
        event.metadata ? JSON.stringify(event.metadata) : null,
      );
  }

  upsertArtifactIndex(artifact: ArtifactRef, projectId?: string): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO artifact_index (
          id, path, kind, hash, revision, byte_length, task_id, session_id, project_id, created_at, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        artifact.id,
        artifact.path,
        artifact.kind,
        artifact.hash ?? null,
        artifact.revision ?? null,
        artifact.byteLength ?? null,
        artifact.taskId ?? null,
        artifact.sessionId ?? null,
        projectId ?? null,
        artifact.createdAt,
        artifact.metadata ? JSON.stringify(artifact.metadata) : null,
      );
  }

  upsertEvaluation(
    evaluation: Evaluation,
    context?: { projectId?: string; sessionId?: string; resourceId?: string },
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO evaluations (
          id, target_id, artifact_revision, outcome, source, criterion_ref,
          evidence_refs, evaluator_id, evaluator_version, observed_at,
          project_id, session_id, resource_id, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        evaluation.id,
        evaluation.targetId,
        evaluation.artifactRevision ?? null,
        evaluation.outcome,
        evaluation.source,
        evaluation.criterionRef ?? null,
        JSON.stringify(evaluation.evidenceRefs),
        evaluation.evaluatorId ?? null,
        evaluation.evaluatorVersion ?? null,
        evaluation.observedAt,
        context?.projectId ?? null,
        context?.sessionId ?? null,
        context?.resourceId ?? null,
        evaluation.note ? redactSensitiveText(evaluation.note) : null,
      );
  }

  /**
   * Read-only authorized enumeration of active, valid, in-window memory_records (v0.9 §3.2).
   * Enforces project, provider, M1 observation hiding, validUntil, applicability window,
   * and optional session exclusion strictly before any disclosure counting.
   */
  listAuthorizedRecords(
    access: MemoryAccessContext,
    options?: { excludeSessionId?: string; now?: number },
  ): MemoryRecord[] {
    const now = options?.now ?? this.#now();
    const conditions: string[] = [
      "status = 'active'",
      "(valid_until IS NULL OR valid_until > ?)",
    ];
    const params: Array<string | number> = [now];
    if (!access.allowCrossProject && access.projectId !== undefined) {
      conditions.push("project_id = ?");
      params.push(access.projectId);
    }
    if (options?.excludeSessionId !== undefined) {
      conditions.push("(session_id IS NULL OR session_id != ?)");
      params.push(options.excludeSessionId);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_records
         WHERE ${conditions.join(" AND ")}
         ORDER BY created_at DESC, id ASC`,
      )
      .all(...params) as unknown as RawMemoryRow[];

    const out: MemoryRecord[] = [];
    for (const row of rows) {
      const rec = rowToRecord(row);
      if (!canReadRecord(access, rec)) continue;
      if (!isWithinApplicabilityWindow(rec.applicability, now)) continue;
      out.push(rec);
    }
    return out;
  }

  close(): void {
    this.db.close();
  }

  #inTransaction(fn: () => void): void {
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
