import { RuntimeError } from "../errors.ts";
import {
  assertCanReadRecord,
  canReadRecord,
  type EpistemicStatus,
  type MemoryAccessContext,
  type MemoryKind,
  type MemoryLink,
  type MemoryRecord,
  type MemoryRecordStatus,
  type MemoryRevisionEntry,
  type MemoryScope,
  type MemorySource,
} from "./provenance.ts";
import type { MemoryStore } from "./store.ts";

export interface MemorySearchQuery {
  query?: string;
  kinds?: MemoryKind[];
  scope?: MemoryScope;
  since?: number;
  limit?: number;
  includeSuperseded?: boolean;
  includeExpired?: boolean;
}

export interface MemorySearchHit {
  id: string;
  kind: MemoryKind;
  snippet: string;
  source: MemorySource;
  epistemicStatus: EpistemicStatus;
  status: MemoryRecordStatus;
  scope: MemoryScope;
  evidenceRefs: string[];
  createdAt: number;
  validUntil?: number;
}

export interface MemorySearchResponse {
  hits: MemorySearchHit[];
  totalReturned: number;
  truncated: boolean;
}

export interface MemoryReadResponse {
  record: MemoryRecord;
  links: MemoryLink[];
  revisions: MemoryRevisionEntry[];
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const SNIPPET_MAX_CHARS = 320;

/**
 * Escapes arbitrary user/model query text into a safe FTS5 MATCH expression
 * so punctuation or boolean keywords never trigger FTS syntax errors.
 */
export function buildSafeFtsQuery(raw: string): string | undefined {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["*^():]/g, "").trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return undefined;
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

function makeSnippet(content: string, maxChars = SNIPPET_MAX_CHARS): string {
  if (content.length <= maxChars) return content;
  return `${content.slice(0, maxChars - 3)}...`;
}

export class MemoryRetrieval {
  readonly #store: MemoryStore;
  readonly #now: () => number;

  constructor(store: MemoryStore, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
  }

  search(query: MemorySearchQuery, access: MemoryAccessContext): MemorySearchResponse {
    const limit = Math.max(1, Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
    const fetchLimit = limit * 4;
    const now = this.#now();

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    const effectiveProject =
      access.projectId !== undefined && !access.allowCrossProject
        ? access.projectId
        : query.scope?.projectId;
    if (effectiveProject !== undefined) {
      conditions.push("(r.project_id = ? OR r.project_id IS NULL)");
      params.push(effectiveProject);
    }
    if (query.scope?.sessionId !== undefined) {
      conditions.push("r.session_id = ?");
      params.push(query.scope.sessionId);
    }
    if (query.scope?.resourceId !== undefined) {
      conditions.push("r.resource_id = ?");
      params.push(query.scope.resourceId);
    }
    if (query.kinds && query.kinds.length > 0) {
      const allowedKinds = query.kinds.filter(
        (kind) => !(kind === "observation" && access.allowObservations === false && access.actorType === "model"),
      );
      if (allowedKinds.length === 0) {
        return { hits: [], totalReturned: 0, truncated: false };
      }
      conditions.push(`r.kind IN (${allowedKinds.map(() => "?").join(", ")})`);
      params.push(...allowedKinds);
    } else if (access.allowObservations === false && access.actorType === "model") {
      conditions.push("r.kind != 'observation'");
    }

    if (query.since !== undefined) {
      conditions.push("r.created_at >= ?");
      params.push(query.since);
    }
    if (!query.includeSuperseded) {
      conditions.push("r.status = 'active'");
    }
    if (!query.includeExpired) {
      conditions.push("(r.valid_until IS NULL OR r.valid_until > ?)");
      params.push(now);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const ftsExpr = query.query ? buildSafeFtsQuery(query.query) : undefined;

    let ids: string[];
    if (ftsExpr) {
      const sql = `
        SELECT r.id
        FROM memory_records_fts f
        JOIN memory_records r ON r.id = f.record_id
        ${whereClause ? `${whereClause} AND f.memory_records_fts MATCH ?` : "WHERE f.memory_records_fts MATCH ?"}
        ORDER BY bm25(memory_records_fts), r.created_at DESC
        LIMIT ?
      `;
      const rows = this.#store.db.prepare(sql).all(...params, ftsExpr, fetchLimit + 1) as Array<{ id: string }>;
      ids = rows.map((r) => r.id);
    } else {
      const sql = `
        SELECT r.id
        FROM memory_records r
        ${whereClause}
        ORDER BY r.created_at DESC
        LIMIT ?
      `;
      const rows = this.#store.db.prepare(sql).all(...params, fetchLimit + 1) as Array<{ id: string }>;
      ids = rows.map((r) => r.id);
    }

    const hits: MemorySearchHit[] = [];
    let truncated = false;
    for (const id of ids) {
      const record = this.#store.getByIdUnsafe(id);
      if (!record) continue;
      if (!canReadRecord(access, record)) continue;
      if (hits.length >= limit) {
        truncated = true;
        break;
      }
      hits.push({
        id: record.id,
        kind: record.kind,
        snippet: makeSnippet(record.content),
        source: record.source,
        epistemicStatus: record.epistemicStatus,
        status: record.status,
        scope: record.scope,
        evidenceRefs: record.evidenceRefs,
        createdAt: record.createdAt,
        ...(record.validUntil === undefined ? {} : { validUntil: record.validUntil }),
      });
    }

    return {
      hits,
      totalReturned: hits.length,
      truncated,
    };
  }

  read(id: string, access: MemoryAccessContext): MemoryReadResponse {
    const record = this.#store.getByIdUnsafe(id);
    if (!record) {
      throw new RuntimeError("memory_not_found", `Unknown memory record: ${id}`);
    }
    assertCanReadRecord(access, record);
    return {
      record,
      links: this.#store.getLinks(record.id),
      revisions: this.#store.getRevisions(record.id),
    };
  }
}
