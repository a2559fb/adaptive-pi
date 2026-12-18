import { RuntimeError } from "../errors.ts";
import {
  assertCanReadRecord,
  canReadRecord,
  isWithinApplicabilityWindow,
  type EpistemicStatus,
  type MemoryAccessContext,
  type MemoryApplicability,
  type MemoryKind,
  type MemoryLink,
  type MemoryRecord,
  type MemoryRecordStatus,
  type MemoryRevisionEntry,
  type MemoryScope,
  type MemorySource,
} from "./provenance.ts";
import { JOURNAL_ID_PREFIX } from "./journal.ts";
import {
  SearchDiagnosticsTracker,
  type SearchDiagnostics,
} from "./search-diagnostics.ts";
import type { MemoryStore } from "./store.ts";
import { buildSafeFtsQuery } from "./tokenize.ts";

export { buildSafeFtsQuery };
export type { SearchDiagnostics };

export interface MemorySearchQuery {
  query?: string;
  kinds?: MemoryKind[];
  scope?: MemoryScope;
  since?: number;
  limit?: number;
  includeSuperseded?: boolean;
  includeExpired?: boolean;
  /** Internal flag: set false for background recall so manual search diagnostics remain accurate. */
  recordDiagnostics?: boolean;
}

export interface MemorySearchHit {
  id: string;
  kind: MemoryKind;
  snippet: string;
  source: MemorySource;
  epistemicStatus: EpistemicStatus;
  status: MemoryRecordStatus;
  scope: MemoryScope;
  applicability?: MemoryApplicability;
  evidenceRefs: string[];
  createdAt: number;
  validUntil?: number;
}

export interface MemorySearchResponse {
  hits: MemorySearchHit[];
  totalReturned: number;
  truncated: boolean;
  diagnostics: SearchDiagnostics;
}

export interface MemoryReadResponse {
  record: MemoryRecord;
  links: MemoryLink[];
  revisions: MemoryRevisionEntry[];
}

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 50;
// Raised from 320 -> 520 (Round 016 finding: 320-char snippets clipped trailing calibration params like effort='low');
// MemoryRecall still enforces the global maxChars cap strictly.
const SNIPPET_MAX_CHARS = 520;

function makeSnippet(content: string, maxChars = SNIPPET_MAX_CHARS): string {
  if (content.length <= maxChars) return content;
  return `${content.slice(0, maxChars - 3)}...`;
}

export class MemoryRetrieval {
  readonly #store: MemoryStore;
  readonly #now: () => number;
  readonly #diagnostics: SearchDiagnosticsTracker;
  readonly #snippetMaxChars: number;

  constructor(
    store: MemoryStore,
    now: () => number = Date.now,
    diagnostics?: SearchDiagnosticsTracker,
    snippetMaxChars = SNIPPET_MAX_CHARS,
  ) {
    this.#store = store;
    this.#now = now;
    this.#diagnostics = diagnostics ?? new SearchDiagnosticsTracker();
    this.#snippetMaxChars = Math.max(64, Math.min(snippetMaxChars, 4000));
  }

  search(query: MemorySearchQuery, access: MemoryAccessContext): MemorySearchResponse {
    const limit = Math.max(1, Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
    const indexRevision = this.#store.indexRevision;
    const deletionRevision = this.#store.deletionRevision;
    const recordDiag = query.recordDiagnostics !== false;

    const now = this.#now();
    const cached = this.#diagnostics.getCached(query, access, indexRevision, now);
    if (cached) {
      const diagnostics = recordDiag
        ? this.#diagnostics.recordAndDiagnose(
            query,
            access,
            indexRevision,
            cached.hits,
            cached.truncated,
            deletionRevision,
          )
        : {
            indexRevision,
            returnedCount: cached.hits.length,
            newResultCount: cached.hits.length,
            truncated: cached.truncated,
            searchStatus: (cached.hits.length > 0 ? "matched" : "no_match") as "matched" | "no_match",
          };
      return {
        hits: cached.hits,
        totalReturned: cached.hits.length,
        truncated: cached.truncated,
        diagnostics,
      };
    }

    const fetchLimit = limit * 4;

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
        const emptyDiag = recordDiag
          ? this.#diagnostics.recordAndDiagnose(query, access, indexRevision, [], false, deletionRevision)
          : { indexRevision, returnedCount: 0, newResultCount: 0, truncated: false, searchStatus: "no_match" as const };
        return { hits: [], totalReturned: 0, truncated: false, diagnostics: emptyDiag };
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

    const rawHits: MemorySearchHit[] = [];
    let revalidateAt: number | undefined;
    const noteBoundary = (ts: number | undefined): void => {
      if (ts !== undefined && ts > now) {
        revalidateAt = revalidateAt === undefined ? ts : Math.min(revalidateAt, ts);
      }
    };
    for (const id of ids) {
      const record = this.#store.getByIdUnsafe(id);
      if (!record) continue;
      if (!canReadRecord(access, record)) continue;
      if (!query.includeExpired && !isWithinApplicabilityWindow(record.applicability, now)) {
        noteBoundary(record.applicability?.effectiveFrom);
        continue;
      }
      noteBoundary(record.validUntil);
      noteBoundary(record.applicability?.effectiveUntil);
      rawHits.push({
        id: record.id,
        kind: record.kind,
        snippet: makeSnippet(record.content, this.#snippetMaxChars),
        source: record.source,
        epistemicStatus: record.epistemicStatus,
        status: record.status,
        scope: record.scope,
        ...(record.applicability === undefined ? {} : { applicability: record.applicability }),
        evidenceRefs: record.evidenceRefs,
        createdAt: record.createdAt,
        ...(record.validUntil === undefined ? {} : { validUntil: record.validUntil }),
      });
    }

    // Unified Session Journal search (v0.6, Roadmap §7.6):
    // Surface authorized raw session history alongside structured memory via the exact same API.
    const journalHits = this.#store.journal.search(query, access, limit);
    const combinedRaw = journalHits.length > 0 ? [...rawHits, ...journalHits] : rawHits;

    // Round 008b optimization: on broad untyped text queries (kinds omitted), cap raw observation
    // noise when editable knowledge or session journal hits already matched.
    let orderedHits = combinedRaw;
    const explicitKinds = query.kinds !== undefined && query.kinds.length > 0;
    if (!explicitKinds && ftsExpr) {
      const knowledge = combinedRaw.filter((h) => h.kind !== "observation");
      const observations = combinedRaw.filter((h) => h.kind === "observation");
      if (knowledge.length > 0 && observations.length > 0) {
        const obsCap = Math.min(2, Math.max(1, Math.floor(limit / 3)));
        orderedHits = [...knowledge, ...observations.slice(0, obsCap)];
      }
    }

    const truncated = orderedHits.length > limit;
    const hits = orderedHits.slice(0, limit);
    this.#diagnostics.setCached(query, access, indexRevision, {
      hits,
      truncated,
      ...(revalidateAt === undefined ? {} : { revalidateAt }),
    });
    const diagnostics = recordDiag
      ? this.#diagnostics.recordAndDiagnose(query, access, indexRevision, hits, truncated, deletionRevision)
      : {
          indexRevision,
          returnedCount: hits.length,
          newResultCount: hits.length,
          truncated,
          searchStatus: (hits.length > 0 ? "matched" : "no_match") as "matched" | "no_match",
        };

    return {
      hits,
      totalReturned: hits.length,
      truncated,
      diagnostics,
    };
  }

  read(id: string, access: MemoryAccessContext): MemoryReadResponse {
    if (id.startsWith(JOURNAL_ID_PREFIX)) {
      return this.#store.journal.readAsMemory(id, access);
    }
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
