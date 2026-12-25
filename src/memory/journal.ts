import { copyFileSync, existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { JournalMode } from "../config.ts";
import { MemoryAuthorityError, PermissionError, RuntimeError } from "../errors.ts";
import { redactSensitiveText, type MemoryAccessContext, type MemoryRecord } from "./provenance.ts";
import type { MemoryReadResponse, MemorySearchHit, MemorySearchQuery } from "./retrieval.ts";
import { buildSafeFtsQuery, indexableFtsText } from "./tokenize.ts";

export type JournalActor = "user" | "assistant" | "tool";
export type JournalStatus = "available" | "missing" | "deleted";

/**
 * Passive raw session history entry (Roadmap §7.4).
 * `sourceActor` is strictly runtime-enforced; models cannot author or forge journal entries.
 */
export interface JournalEntry {
  id: string;
  projectId: string;
  sessionId: string;
  messageRef: string;
  sourceActor: JournalActor;
  capturedAt: number;
  repositoryRevision?: string;
  workspaceId?: string;
  contentHash: string;
  searchableText?: string;
  contentRef?: string;
  artifactRefs: string[];
  allowedProviders?: string[];
  retentionUntil?: number;
  status: JournalStatus;
}

export interface JournalAppendInput {
  id?: string;
  projectId: string;
  sessionId: string;
  messageRef: string;
  sourceActor: JournalActor;
  capturedAt?: number;
  repositoryRevision?: string;
  workspaceId?: string;
  rawText?: string;
  contentRef?: string;
  artifactRefs?: string[];
  allowedProviders?: string[];
  retentionUntil?: number;
}

interface RawJournalRow {
  id: string;
  project_id: string;
  session_id: string;
  message_ref: string;
  source_actor: JournalActor;
  captured_at: number;
  repository_revision: string | null;
  workspace_id: string | null;
  content_hash: string;
  searchable_text: string | null;
  content_ref: string | null;
  artifact_refs: string;
  allowed_providers: string | null;
  retention_until: number | null;
  status: JournalStatus;
}

export const JOURNAL_ID_PREFIX = "journal:";
const MAX_INDEXED_CHARS = 4_000;
const JOURNAL_SNIPPET_CHARS = 320;

export const CURRENT_SCHEMA_VERSION = 2;

/**
 * Idempotent transactional SQLite schema migration (v0.5 -> v0.6, Roadmap §19).
 * Opens legacy v0.5 databases cleanly without resetting existing records, creates a
 * pre-migration backup for file-backed DBs, and rolls back atomically on failure.
 */
export function migrateMemoryStoreSchema(
  db: DatabaseSync,
  dbPath: string,
  now: () => number = Date.now,
  options?: { isLegacyV05?: boolean },
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);
  const current = db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations").get() as { v: number };
  if (current.v >= CURRENT_SCHEMA_VERSION) return;

  // Detect existing legacy v0.5 database (has memory_records before schema_migrations existed)
  // and create a non-destructive pre-migration backup on disk before altering schema.
  if (dbPath !== ":memory:" && current.v === 0 && existsSync(dbPath)) {
    const shouldBackup = options?.isLegacyV05 !== undefined
      ? options.isLegacyV05
      : Boolean(
          (db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_records'")
            .get() as { name?: string } | undefined)?.name,
        );
    if (shouldBackup) {
      const backupPath = `${dbPath}.v05.bak`;
      if (!existsSync(backupPath)) {
        try {
          copyFileSync(dbPath, backupPath);
        } catch {
          // Best-effort backup if directory permissions prevent extra sibling file.
        }
      }
    }
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    if (current.v < 1) {
      db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, ?)").run(now());
    }
    if (current.v < 2) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS journal_entries (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          message_ref TEXT NOT NULL,
          source_actor TEXT NOT NULL,
          captured_at INTEGER NOT NULL,
          repository_revision TEXT,
          workspace_id TEXT,
          content_hash TEXT NOT NULL,
          searchable_text TEXT,
          content_ref TEXT,
          artifact_refs TEXT NOT NULL DEFAULT '[]',
          allowed_providers TEXT,
          retention_until INTEGER,
          status TEXT NOT NULL DEFAULT 'available'
        );

        CREATE INDEX IF NOT EXISTS idx_journal_entries_scope
          ON journal_entries (project_id, status, captured_at DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_dedup
          ON journal_entries (project_id, session_id, source_actor, content_hash);

        CREATE VIRTUAL TABLE IF NOT EXISTS journal_entries_fts USING fts5(
          entry_id UNINDEXED,
          searchable_text,
          source_actor,
          project_id
        );
      `);
      db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, ?)").run(now());
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if transaction already closed.
    }
    throw error;
  }
}

function rowToJournalEntry(row: RawJournalRow): JournalEntry {
  return {
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    messageRef: row.message_ref,
    sourceActor: row.source_actor,
    capturedAt: row.captured_at,
    ...(row.repository_revision === null ? {} : { repositoryRevision: row.repository_revision }),
    ...(row.workspace_id === null ? {} : { workspaceId: row.workspace_id }),
    contentHash: row.content_hash,
    ...(row.searchable_text === null ? {} : { searchableText: row.searchable_text }),
    ...(row.content_ref === null ? {} : { contentRef: row.content_ref }),
    artifactRefs: JSON.parse(row.artifact_refs) as string[],
    ...(row.allowed_providers === null ? {} : { allowedProviders: JSON.parse(row.allowed_providers) as string[] }),
    ...(row.retention_until === null ? {} : { retentionUntil: row.retention_until }),
    status: row.status,
  };
}

function canReadJournalEntry(access: MemoryAccessContext, entry: JournalEntry): boolean {
  if (entry.status !== "available") return false;
  if (!access.allowCrossProject && access.projectId !== undefined && entry.projectId !== access.projectId) {
    return false;
  }
  if (
    access.provider !== undefined &&
    entry.allowedProviders &&
    entry.allowedProviders.length > 0 &&
    !entry.allowedProviders.includes(access.provider)
  ) {
    return false;
  }
  return true;
}

function journalToMemoryRecord(entry: JournalEntry): MemoryRecord {
  const sourceType = entry.sourceActor === "user" ? "user" : entry.sourceActor === "tool" ? "runtime" : "model";
  const epistemicStatus =
    entry.sourceActor === "user" ? "reported" : entry.sourceActor === "tool" ? "observed" : "hypothesis";
  return {
    id: `${JOURNAL_ID_PREFIX}${entry.id}`,
    kind: "episodic",
    content: entry.searchableText ?? `[journal ref: ${entry.contentRef ?? entry.messageRef}]`,
    source: {
      type: sourceType,
      actorId: `session-journal:${entry.sourceActor}`,
      eventRef: entry.messageRef,
    },
    epistemicStatus,
    scope: {
      projectId: entry.projectId,
      sessionId: entry.sessionId,
      ...(entry.allowedProviders ? { allowedProviders: entry.allowedProviders } : {}),
    },
    evidenceRefs: [`${JOURNAL_ID_PREFIX}${entry.id}`, ...entry.artifactRefs],
    createdAt: entry.capturedAt,
    ...(entry.retentionUntil === undefined ? {} : { validUntil: entry.retentionUntil }),
    status: "active",
    metadata: {
      journalEntry: true,
      sourceActor: entry.sourceActor,
      contentHash: entry.contentHash,
      ...(entry.repositoryRevision === undefined ? {} : { repositoryRevision: entry.repositoryRevision }),
      ...(entry.workspaceId === undefined ? {} : { workspaceId: entry.workspaceId }),
      ...(entry.contentRef === undefined ? {} : { contentRef: entry.contentRef }),
    },
  };
}

function makeSnippet(text: string, maxChars = JOURNAL_SNIPPET_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 3)}...`;
}

export class SessionJournalStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #onMutate: () => void;

  constructor(db: DatabaseSync, options?: { now?: () => number; onMutate?: () => void }) {
    this.#db = db;
    this.#now = options?.now ?? Date.now;
    this.#onMutate = options?.onMutate ?? (() => {});
  }

  /**
   * Append a runtime-captured journal entry according to JournalMode (off | refs | indexed).
   * Deduplicates idempotently on (projectId, sessionId, sourceActor, contentHash).
   */
  append(input: JournalAppendInput, mode: JournalMode): JournalEntry | undefined {
    if (mode === "off") return undefined;
    const rawTrimmed = (input.rawText ?? "").trim();
    const redacted = rawTrimmed.length > 0 ? redactSensitiveText(rawTrimmed) : "";
    if (redacted.length === 0 && !input.contentRef && (!input.artifactRefs || input.artifactRefs.length === 0)) {
      return undefined;
    }

    const hashSeed = redacted.length > 0 ? redacted : `${input.contentRef ?? ""}|${(input.artifactRefs ?? []).join(",")}`;
    const contentHash = createHash("sha256").update(hashSeed).digest("hex").slice(0, 32);

    const existing = this.#db
      .prepare(
        `SELECT * FROM journal_entries
         WHERE project_id = ? AND session_id = ? AND source_actor = ? AND content_hash = ?`,
      )
      .get(input.projectId, input.sessionId, input.sourceActor, contentHash) as RawJournalRow | undefined;
    if (existing) {
      return rowToJournalEntry(existing);
    }

    const id = input.id ?? randomUUID();
    const capturedAt = input.capturedAt ?? this.#now();
    const searchableText =
      mode === "indexed" && redacted.length > 0
        ? redacted.length > MAX_INDEXED_CHARS
          ? `${redacted.slice(0, MAX_INDEXED_CHARS - 3)}...`
          : redacted
        : undefined;

    const entry: JournalEntry = {
      id,
      projectId: input.projectId,
      sessionId: input.sessionId,
      messageRef: input.messageRef,
      sourceActor: input.sourceActor,
      capturedAt,
      ...(input.repositoryRevision === undefined ? {} : { repositoryRevision: input.repositoryRevision }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      contentHash,
      ...(searchableText === undefined ? {} : { searchableText }),
      ...(input.contentRef === undefined ? {} : { contentRef: input.contentRef }),
      artifactRefs: [...(input.artifactRefs ?? [])],
      ...(input.allowedProviders === undefined ? {} : { allowedProviders: [...input.allowedProviders] }),
      ...(input.retentionUntil === undefined ? {} : { retentionUntil: input.retentionUntil }),
      status: "available",
    };

    this.#db
      .prepare(
        `INSERT INTO journal_entries (
          id, project_id, session_id, message_ref, source_actor, captured_at,
          repository_revision, workspace_id, content_hash, searchable_text, content_ref,
          artifact_refs, allowed_providers, retention_until, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.projectId,
        entry.sessionId,
        entry.messageRef,
        entry.sourceActor,
        entry.capturedAt,
        entry.repositoryRevision ?? null,
        entry.workspaceId ?? null,
        entry.contentHash,
        entry.searchableText ?? null,
        entry.contentRef ?? null,
        JSON.stringify(entry.artifactRefs),
        entry.allowedProviders ? JSON.stringify(entry.allowedProviders) : null,
        entry.retentionUntil ?? null,
        entry.status,
      );

    if (entry.searchableText) {
      this.#db
        .prepare(
          `INSERT INTO journal_entries_fts (entry_id, searchable_text, source_actor, project_id)
           VALUES (?, ?, ?, ?)`,
        )
        .run(entry.id, indexableFtsText(entry.searchableText), entry.sourceActor, entry.projectId);
    }

    this.#onMutate();
    return entry;
  }

  search(query: MemorySearchQuery, access: MemoryAccessContext, limit = 8): MemorySearchHit[] {
    if (query.kinds && query.kinds.length > 0 && !query.kinds.includes("episodic")) {
      return [];
    }
    const now = this.#now();
    const conditions: string[] = ["j.status = 'available'"];
    const params: Array<string | number> = [];

    const effectiveProject =
      access.projectId !== undefined && !access.allowCrossProject
        ? access.projectId
        : query.scope?.projectId;
    if (effectiveProject !== undefined) {
      conditions.push("j.project_id = ?");
      params.push(effectiveProject);
    }
    if (query.scope?.sessionId !== undefined) {
      conditions.push("j.session_id = ?");
      params.push(query.scope.sessionId);
    }
    if (query.since !== undefined) {
      conditions.push("j.captured_at >= ?");
      params.push(query.since);
    }
    if (!query.includeExpired) {
      conditions.push("(j.retention_until IS NULL OR j.retention_until > ?)");
      params.push(now);
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`;
    const ftsExpr = query.query ? buildSafeFtsQuery(query.query) : undefined;
    const fetchLimit = Math.max(limit * 3, 12);

    let rows: RawJournalRow[];
    if (ftsExpr) {
      rows = this.#db
        .prepare(
          `SELECT j.*
           FROM journal_entries_fts f
           JOIN journal_entries j ON j.id = f.entry_id
           ${whereClause} AND f.journal_entries_fts MATCH ?
           ORDER BY bm25(journal_entries_fts), j.captured_at DESC
           LIMIT ?`,
        )
        .all(...params, ftsExpr, fetchLimit) as unknown as RawJournalRow[];
    } else {
      rows = this.#db
        .prepare(
          `SELECT j.*
           FROM journal_entries j
           ${whereClause}
           ORDER BY j.captured_at DESC
           LIMIT ?`,
        )
        .all(...params, fetchLimit) as unknown as RawJournalRow[];
    }

    const hits: MemorySearchHit[] = [];
    for (const row of rows) {
      const entry = rowToJournalEntry(row);
      if (!canReadJournalEntry(access, entry)) continue;
      const rec = journalToMemoryRecord(entry);
      hits.push({
        id: rec.id,
        kind: rec.kind,
        snippet: makeSnippet(rec.content),
        source: rec.source,
        epistemicStatus: rec.epistemicStatus,
        status: rec.status,
        scope: rec.scope,
        evidenceRefs: rec.evidenceRefs,
        createdAt: rec.createdAt,
        ...(rec.validUntil === undefined ? {} : { validUntil: rec.validUntil }),
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  /**
   * Read-only authorized enumeration of non-expired, available journal entries (v0.9 §3.2).
   * Filters strictly by project, provider allowlist, retention window, and excluded session BEFORE
   * returning entries sorted chronologically (captured_at DESC, id ASC).
   */
  listAuthorizedEntries(
    access: MemoryAccessContext,
    options?: { excludeSessionId?: string; now?: number },
  ): JournalEntry[] {
    const now = options?.now ?? this.#now();
    const conditions: string[] = [
      "status = 'available'",
      "(retention_until IS NULL OR retention_until > ?)",
    ];
    const params: Array<string | number> = [now];
    if (!access.allowCrossProject && access.projectId !== undefined) {
      conditions.push("project_id = ?");
      params.push(access.projectId);
    }
    if (options?.excludeSessionId !== undefined) {
      conditions.push("session_id != ?");
      params.push(options.excludeSessionId);
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM journal_entries
         WHERE ${conditions.join(" AND ")}
         ORDER BY captured_at DESC, id ASC`,
      )
      .all(...params) as unknown as RawJournalRow[];

    const out: JournalEntry[] = [];
    for (const row of rows) {
      const entry = rowToJournalEntry(row);
      if (!canReadJournalEntry(access, entry)) continue;
      out.push(entry);
    }
    return out;
  }

  readAsMemory(prefixedId: string, access: MemoryAccessContext): MemoryReadResponse {
    const rawId = prefixedId.startsWith(JOURNAL_ID_PREFIX) ? prefixedId.slice(JOURNAL_ID_PREFIX.length) : prefixedId;
    const row = this.#db.prepare("SELECT * FROM journal_entries WHERE id = ?").get(rawId) as RawJournalRow | undefined;
    if (!row) {
      throw new RuntimeError("memory_not_found", `Unknown journal entry: ${prefixedId}`);
    }
    const entry = rowToJournalEntry(row);
    if (!canReadJournalEntry(access, entry)) {
      throw new PermissionError(`Journal entry '${prefixedId}' is outside the authorized scope`);
    }
    if (entry.retentionUntil !== undefined && entry.retentionUntil <= this.#now()) {
      throw new PermissionError(`Journal entry '${prefixedId}' has expired`);
    }
    return {
      record: journalToMemoryRecord(entry),
      links: [],
      revisions: [],
    };
  }

  deleteEntry(idOrPrefixed: string, access: MemoryAccessContext): boolean {
    if (access.actorType !== "user" && access.actorType !== "runtime") {
      throw new MemoryAuthorityError("Models cannot delete journal entries");
    }
    const rawId = idOrPrefixed.startsWith(JOURNAL_ID_PREFIX) ? idOrPrefixed.slice(JOURNAL_ID_PREFIX.length) : idOrPrefixed;
    const existing = this.#db.prepare("SELECT id FROM journal_entries WHERE id = ?").get(rawId);
    if (!existing) return false;
    this.#db.prepare("DELETE FROM journal_entries_fts WHERE entry_id = ?").run(rawId);
    this.#db.prepare("DELETE FROM journal_entries WHERE id = ?").run(rawId);
    this.#onMutate();
    return true;
  }

  purgeExpired(access: MemoryAccessContext, now = this.#now()): number {
    if (access.actorType !== "user" && access.actorType !== "runtime") {
      throw new MemoryAuthorityError("Only user or runtime may purge expired journal entries");
    }
    const expired = this.#db
      .prepare("SELECT id FROM journal_entries WHERE retention_until IS NOT NULL AND retention_until <= ?")
      .all(now) as Array<{ id: string }>;
    for (const row of expired) {
      this.#db.prepare("DELETE FROM journal_entries_fts WHERE entry_id = ?").run(row.id);
      this.#db.prepare("DELETE FROM journal_entries WHERE id = ?").run(row.id);
    }
    if (expired.length > 0) this.#onMutate();
    return expired.length;
  }
}
