import { createHash } from "node:crypto";
import type { MemoryAccessContext } from "./provenance.ts";
import type { MemorySearchHit, MemorySearchQuery } from "./retrieval.ts";

export type SearchStatus = "matched" | "no_match" | "unavailable";

/**
 * Lightweight scope-safe retrieval diagnostics (Roadmap §8.2).
 * Never exposes hidden or unauthorized record counts.
 */
export interface SearchDiagnostics {
  indexRevision: string;
  returnedCount: number;
  newResultCount: number;
  repeatedQuery?: boolean;
  consecutiveNoMatchCount?: number;
  truncated: boolean;
  searchStatus: SearchStatus;
}

interface CachedSearchValue {
  hits: MemorySearchHit[];
  truncated: boolean;
  revalidateAt?: number;
}

interface SessionScopeTracker {
  deletionRevision: number;
  seenQueryHashes: Set<string>;
  seenHitVersions: Map<string, string>;
  consecutiveNoMatch: number;
}

function scopeKeyOf(access: MemoryAccessContext): string {
  return JSON.stringify({
    projectId: access.projectId ?? null,
    actorType: access.actorType,
    actorId: access.actorId ?? null,
    provider: access.provider ?? null,
    allowObservations: access.allowObservations ?? true,
    allowCrossProject: access.allowCrossProject ?? false,
  });
}

function hitVersionFingerprint(hit: MemorySearchHit): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: hit.id,
        kind: hit.kind,
        status: hit.status,
        createdAt: hit.createdAt,
        validUntil: hit.validUntil ?? null,
        snippet: hit.snippet,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function queryHashOf(query: MemorySearchQuery): string {
  const normalized = {
    query: (query.query ?? "").trim().replace(/\s+/g, " ").toLowerCase(),
    kinds: query.kinds ? [...query.kinds].sort() : null,
    scope: query.scope ?? null,
    since: query.since ?? null,
    limit: query.limit ?? null,
    includeSuperseded: Boolean(query.includeSuperseded),
    includeExpired: Boolean(query.includeExpired),
  };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 16);
}

/**
 * Per-scope search result cache + repeat-query / zero-new-result diagnostics (Roadmap §8.2–8.4).
 * Cache entries are strictly keyed by caller scope + indexRevision so writes, revisions,
 * deletions, or journal appends automatically invalidate stale cache entries without ever
 * crossing authorization boundaries.
 */
export class SearchDiagnosticsTracker {
  readonly #cache = new Map<string, CachedSearchValue>();
  readonly #sessions = new Map<string, SessionScopeTracker>();
  readonly #maxCacheEntries: number;

  constructor(maxCacheEntries = 128) {
    this.#maxCacheEntries = maxCacheEntries;
  }

  getCached(
    query: MemorySearchQuery,
    access: MemoryAccessContext,
    indexRevision: string,
    now: number,
  ): CachedSearchValue | undefined {
    const key = this.#cacheKey(query, access, indexRevision);
    const hit = this.#cache.get(key);
    if (!hit) return undefined;
    // Validity check (Roadmap §8.4, §9.2): invalidate once clock reaches next expiration or future activation.
    if (!query.includeExpired && hit.revalidateAt !== undefined && now >= hit.revalidateAt) {
      this.#cache.delete(key);
      return undefined;
    }
    return {
      hits: structuredClone(hit.hits),
      truncated: hit.truncated,
      ...(hit.revalidateAt === undefined ? {} : { revalidateAt: hit.revalidateAt }),
    };
  }

  setCached(
    query: MemorySearchQuery,
    access: MemoryAccessContext,
    indexRevision: string,
    value: CachedSearchValue,
  ): void {
    const key = this.#cacheKey(query, access, indexRevision);
    if (this.#cache.size >= this.#maxCacheEntries && !this.#cache.has(key)) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(key, {
      hits: structuredClone(value.hits),
      truncated: value.truncated,
      ...(value.revalidateAt === undefined ? {} : { revalidateAt: value.revalidateAt }),
    });
  }

  recordAndDiagnose(
    query: MemorySearchQuery,
    access: MemoryAccessContext,
    indexRevision: string,
    hits: readonly MemorySearchHit[],
    truncated: boolean,
    deletionRevision = 0,
  ): SearchDiagnostics {
    // Separate cache validity (indexRevision) from session search history (Review §2.1):
    // unrelated telemetry/observation writes advance indexRevision to force fresh DB reads,
    // without wiping the caller's repeat-query or consecutive-no-match history within the same
    // authorization boundary. Deletions, expirations, or scope/actor/provider changes reset cleanly.
    const sessionScopeKey = `${access.sessionId ?? "anon"}::${scopeKeyOf(access)}`;
    let tracker = this.#sessions.get(sessionScopeKey);
    if (!tracker || tracker.deletionRevision !== deletionRevision) {
      tracker = {
        deletionRevision,
        seenQueryHashes: new Set<string>(),
        seenHitVersions: new Map<string, string>(),
        consecutiveNoMatch: 0,
      };
      this.#sessions.set(sessionScopeKey, tracker);
    }

    const qHash = queryHashOf(query);
    const repeatedQuery = tracker.seenQueryHashes.has(qHash);
    tracker.seenQueryHashes.add(qHash);

    let newResultCount = 0;
    for (const h of hits) {
      const fp = hitVersionFingerprint(h);
      if (tracker.seenHitVersions.get(h.id) !== fp) {
        newResultCount += 1;
        tracker.seenHitVersions.set(h.id, fp);
      }
    }

    if (hits.length === 0) {
      tracker.consecutiveNoMatch += 1;
    } else {
      tracker.consecutiveNoMatch = 0;
    }

    return {
      indexRevision,
      returnedCount: hits.length,
      newResultCount,
      ...(repeatedQuery ? { repeatedQuery: true } : {}),
      ...(tracker.consecutiveNoMatch > 0 ? { consecutiveNoMatchCount: tracker.consecutiveNoMatch } : {}),
      truncated,
      searchStatus: hits.length > 0 ? "matched" : "no_match",
    };
  }

  clear(): void {
    this.#cache.clear();
    this.#sessions.clear();
  }

  #cacheKey(query: MemorySearchQuery, access: MemoryAccessContext, indexRevision: string): string {
    return `${indexRevision}::${scopeKeyOf(access)}::${queryHashOf(query)}`;
  }
}
