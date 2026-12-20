import { randomUUID } from "node:crypto";
import { isWithinApplicabilityWindow, type MemoryRecord } from "./provenance.ts";
import { authorizedChain, authorizedRecord, isStaleEpoch, revisionState, viewerIdentity, type Viewer } from "./revisions.ts";
import type { MemoryReadResponse } from "./retrieval.ts";
import type { MemoryStore } from "./store.ts";

export { viewerIdentity, type Viewer };

type Field = "content" | "title";
type State = "active" | "retracted" | "invalidated";
interface Projection {
  lineage: string;
  field: Field;
  record: string;
  state: State;
}
interface Change extends Projection {
  from: string;
  item: Record<string, unknown>;
}
export interface Presentation {
  /** An exact host-generated projection, not a substring search in arbitrary conversation text. */
  record: string;
  field: Field;
  callId: string;
  /** Exact serialized memory_read result captured from the trusted tool event. */
  toolResult?: string;
}
export interface StudyMessage {
  role: string;
  content: unknown;
  tool_call_id?: string;
}
export type ChangeMode = "none" | "current_only" | "semantic_delta";
export interface PendingDelta {
  viewer: string;
  epoch: string;
  mode: ChangeMode;
  text?: string;
  changes: Change[];
  shadow: Array<"conflicted" | "evidence_added" | "evidence_removed">;
}

/** Outbound projection-only supersession descriptor (v1.2 direction A). */
export interface InplaceSupersession {
  /** Stable lineage root record id (never changes across revisions). */
  recordId: string;
  previousRevisionId: string;
  currentRevisionId: string;
  previousValue: unknown;
  currentValue?: unknown;
  changeKind: "revised" | "retracted" | "invalidated";
}

export type InplaceSupersessionResult =
  | { status: "unchanged" }
  | { status: "superseded"; change: InplaceSupersession }
  | { status: "deleted" };

export interface InplaceProjection {
  recordId: string;
  status: "superseded_in_projection";
  previouslyRead: { revisionId: string; value: unknown };
  current: {
    revisionId: string;
    value?: unknown;
    change: InplaceSupersession["changeKind"];
  };
}

export function formatInplaceProjection(
  change: InplaceSupersession,
  mode: "mark_only" | "replace_value" = "replace_value",
): InplaceProjection {
  return {
    recordId: change.recordId,
    status: "superseded_in_projection",
    previouslyRead: { revisionId: change.previousRevisionId, value: change.previousValue },
    current: {
      revisionId: change.currentRevisionId,
      ...(mode === "mark_only" || change.currentValue === undefined ? {} : { value: change.currentValue }),
      change: change.changeKind,
    },
  };
}

function epoch(v: Viewer): string {
  return `${v.contextEpoch}:${v.aclEpoch}:${v.controlVersion}`;
}

function value(r: MemoryRecord, field: Field): string | undefined {
  if (field === "content") return r.content;
  return typeof r.metadata?.title === "string" ? r.metadata.title : undefined;
}

function structured(r: MemoryRecord, field: Field): { key: string; value: unknown } | undefined {
  if (field !== "content") return;
  try {
    const p = JSON.parse(r.content);
    if (typeof p?.key === "string" && p.key && Object.hasOwn(p, "value") && Object.keys(p).length === 2) return p;
  } catch { /* Free text: disclose the replacement reference, not a guessed key/value. */ }
  return;
}

function equivalent(a: MemoryRecord, b: MemoryRecord, field: Field): boolean {
  const signature = (r: MemoryRecord) => JSON.stringify([value(r, field), r.source, r.epistemicStatus,
    [...r.evidenceRefs].sort(), r.scope, r.applicability, r.validUntil]);
  return signature(a) === signature(b);
}

/** 036 only. Construct explicitly: no new schema, tools or prompt on the default path.
 * Records are immutable except status. FK references pin the revision and field, never its text.
 */
export class MemoryViews {
  readonly #store: MemoryStore;
  readonly #now: () => number;

  constructor(store: MemoryStore, now = Date.now) {
    this.#store = store;
    this.#now = now;
    store.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memory_revision_of ON memory_records(revision_of);
      CREATE TABLE IF NOT EXISTS memory_viewers (
        viewer TEXT PRIMARY KEY, project TEXT NOT NULL, context_epoch INTEGER NOT NULL,
        acl_epoch INTEGER NOT NULL, control_version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_presentations (
        viewer TEXT REFERENCES memory_viewers(viewer) ON DELETE CASCADE,
        lineage TEXT REFERENCES memory_records(id) ON DELETE CASCADE, field TEXT NOT NULL,
        record TEXT REFERENCES memory_records(id) ON DELETE CASCADE, state TEXT NOT NULL, seq INTEGER NOT NULL,
        PRIMARY KEY(viewer,lineage,field)
      );
      CREATE TABLE IF NOT EXISTS memory_delivery_items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, request TEXT NOT NULL,
        viewer TEXT REFERENCES memory_viewers(viewer) ON DELETE CASCADE, epoch TEXT NOT NULL,
        lineage TEXT REFERENCES memory_records(id) ON DELETE CASCADE, field TEXT NOT NULL,
        record TEXT REFERENCES memory_records(id) ON DELETE CASCADE, state TEXT NOT NULL,
        UNIQUE(request,viewer,lineage,field)
      );
      CREATE INDEX IF NOT EXISTS idx_delivery_viewer ON memory_delivery_items(viewer);
      CREATE TRIGGER IF NOT EXISTS memory_view_purge BEFORE DELETE ON memory_records BEGIN
        DELETE FROM memory_presentations WHERE lineage IN (
          WITH RECURSIVE chain(id) AS (SELECT OLD.id UNION SELECT r.revision_of FROM memory_records r JOIN chain c ON r.id=c.id)
          SELECT id FROM chain);
        DELETE FROM memory_delivery_items WHERE lineage IN (
          WITH RECURSIVE chain(id) AS (SELECT OLD.id UNION SELECT r.revision_of FROM memory_records r JOIN chain c ON r.id=c.id)
          SELECT id FROM chain);
      END;
    `);
  }

  #atomic<T>(fn: () => T): T {
    const db = this.#store.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  evict(v: Viewer): void {
    this.#store.db.prepare("DELETE FROM memory_viewers WHERE viewer=?").run(viewerIdentity(v));
  }

  #viewer(v: Viewer): string | undefined {
    const db = this.#store.db;
    const id = viewerIdentity(v);
    const row = db.prepare("SELECT * FROM memory_viewers WHERE viewer=?").get(id);
    if (row) {
      if (isStaleEpoch(v, row)) return;
      if (row.context_epoch !== v.contextEpoch || row.acl_epoch !== v.aclEpoch) this.evict(v);
      else if (row.control_version !== v.controlVersion) {
        db.prepare("DELETE FROM memory_delivery_items WHERE viewer=?").run(id);
        db.prepare("UPDATE memory_viewers SET control_version=? WHERE viewer=?").run(v.controlVersion, id);
      }
    }
    db.prepare("INSERT OR IGNORE INTO memory_viewers VALUES(?,?,?,?,?)")
      .run(id, v.project, v.contextEpoch, v.aclEpoch, v.controlVersion);
    return id;
  }

  #authorized(v: Viewer, id: string, now: number): MemoryRecord | undefined {
    return authorizedRecord(this.#store, v, id, now);
  }

  #chain(v: Viewer, id: string, now: number): MemoryRecord[] | undefined {
    return authorizedChain(this.#store, v, id, now);
  }

  #purge(viewer: string, lineage: string): void {
    for (const table of ["memory_presentations", "memory_delivery_items"]) {
      this.#store.db.prepare(`DELETE FROM ${table} WHERE viewer=? AND lineage=?`).run(viewer, lineage);
    }
  }

  #state(v: Viewer, r: MemoryRecord, now: number): State | undefined {
    return revisionState(v, r, now);
  }

  /** A private study transcript may outlive a permission or record. Do not retain
   * even a previously authorized tool result if its linked records are no longer visible. */
  canReplayRead(v: Viewer, text: string): boolean {
    let result;
    try { result = JSON.parse(text); } catch { return false; }
    const id = result?.record?.id;
    if (typeof id !== "string" || !Array.isArray(result.links) || !Array.isArray(result.revisions)) return false;
    return this.#atomic(() => {
      const now = this.#now();
      return Boolean(this.#viewer(v)) && this.#matchesRead(v, result, now);
    });
  }

  #matchesRead(v: Viewer, result: MemoryReadResponse, now: number): boolean {
    const id = result.record.id;
    const chain = this.#chain(v, id, now);
    const r = chain?.find(item => item.id === id);
    if (!r || !this.#state(v, chain!.at(-1)!, now) || result.record.content !== r.content ||
        result.record.createdAt !== r.createdAt || JSON.stringify(result.record.source) !== JSON.stringify(r.source)) return false;
    for (const link of result.links) {
      if (typeof link?.fromId !== "string" || typeof link?.toId !== "string" ||
          !this.#authorized(v, link.fromId, now) || !this.#authorized(v, link.toId, now)) return false;
    }
    return result.revisions.every(entry => entry?.targetId === id);
  }

  /** Shadow inspection only. Unlike #viewer, never enroll, purge, or commit a
   * receipt. Only an exact epoch and an active, confirmed baseline qualify.
   * The returned change is transient: never put it in telemetry. */
  inspectConfirmedContent(v: Viewer, lineage: string, pairedReads: readonly MemoryReadResponse[]) {
    const viewer = viewerIdentity(v);
    const db = this.#store.db;
    db.exec("SAVEPOINT inspect_content");
    try {
      const row = db.prepare(`SELECT p.record FROM memory_presentations p JOIN memory_viewers v USING(viewer)
        WHERE p.viewer=? AND p.lineage=? AND p.field='content' AND p.state='active'
        AND v.context_epoch=? AND v.acl_epoch=? AND v.control_version=?`)
        .get(viewer, lineage, v.contextEpoch, v.aclEpoch, v.controlVersion);
      if (!row) return;
      const now = this.#now();
      const baseline = String(row.record);
      const resolved = this.#resolveRead(v, lineage, baseline, now);
      if (resolved.status === "deleted") return;
      const change = resolved.status === "superseded" ? resolved.change : undefined;
      const current = change?.currentRevisionId ?? baseline;
      const visible = (id: string) => pairedReads.some(read => read.record.id === id && this.#matchesRead(v, read, now));
      return {
        change,
        baselineBodyVisible: visible(baseline),
        currentBodyVisible: (!change || change.changeKind === "revised") && visible(current),
      };
    } finally {
      db.exec("RELEASE inspect_content");
    }
  }

  #rawChain(id: string, now: number): MemoryRecord[] | undefined {
    const chain: MemoryRecord[] = [];
    const seen = new Set<string>();
    let r = this.#store.getByIdUnsafe(id);
    if (!r) return;
    while (r?.revisionOf) {
      if (seen.has(r.id)) return;
      seen.add(r.id);
      r = this.#store.getByIdUnsafe(r.revisionOf);
    }
    const children = this.#store.db.prepare("SELECT id FROM memory_records WHERE revision_of=? LIMIT 2");
    let cursor = r;
    while (cursor) {
      const c: MemoryRecord = cursor;
      chain.push(c);
      const next = children.all(c.id);
      if (!next.length) return chain.some(x => x.id === id) ? chain : undefined;
      if (c.status !== "superseded" || next.length !== 1) return;
      const child = this.#store.getByIdUnsafe(String(next[0]!.id));
      if (!child?.supersedes?.includes(c.id)) return;
      cursor = child;
    }
    return chain.some(x => x.id === id) ? chain : undefined;
  }

  #stateRaw(r: MemoryRecord, now: number): State | undefined {
    if (r.status === "retracted") return "retracted";
    if (r.status === "obsolete" || !isWithinApplicabilityWindow(r.applicability, now)) return "invalidated";
    return "active";
  }

  #fieldValue(r: MemoryRecord, field: Field): unknown {
    if (field === "title") {
      return typeof r.metadata?.title === "string" ? r.metadata.title : undefined;
    }
    try {
      const p = JSON.parse(r.content);
      if (typeof p?.key === "string" && Object.hasOwn(p, "value") && Object.keys(p).length === 2) {
        return p.value;
      }
    } catch { /* free text */ }
    return r.content;
  }

  /**
   * v1.2 direction A: compute stale presented records for a viewer.
   * Accepts either a Viewer (authorized chain) or a viewer identity digest (presentation rows only).
   */
  computeInplaceSupersessions(viewerOrId: Viewer | string): InplaceSupersession[] {
    return this.#atomic(() => {
      const now = this.#now();
      let viewer: string | undefined;
      let v: Viewer | undefined;
      if (typeof viewerOrId === "string") {
        viewer = viewerOrId;
      } else {
        v = viewerOrId;
        viewer = this.#viewer(v) ?? undefined;
      }
      if (!viewer) return [];
      const rows = this.#store.db.prepare("SELECT * FROM memory_presentations WHERE viewer=? ORDER BY seq,lineage,field")
        .all(viewer) as unknown as Projection[];
      const changes: InplaceSupersession[] = [];
      for (const row of rows) {
        const old = this.#store.getByIdUnsafe(row.record);
        if (!old) continue;
        const base = this.#resolveRead(v, row.lineage, row.record, now, row.field);
        if (base.status === "superseded") changes.push(base.change);
      }
      return changes;
    });
  }

  /** Resolve one actual memory_read tool output against the current explicit revision chain. */
  computeInplaceSupersessionForRead(
    v: Viewer,
    recordId: string,
    field: Field = "content",
  ): InplaceSupersessionResult {
    return this.#atomic(() => {
      const now = this.#now();
      if (!this.#viewer(v)) return { status: "deleted" };
      const old = this.#store.getByIdUnsafe(recordId);
      if (!old) return { status: "deleted" };
      let root = old;
      const seen = new Set<string>();
      while (root.revisionOf) {
        if (seen.has(root.id)) break;
        seen.add(root.id);
        const parent = this.#store.getByIdUnsafe(root.revisionOf);
        if (!parent) break;
        root = parent;
      }
      return this.#resolveRead(v, root.id, recordId, now, field);
    });
  }

  #resolveRead(
    v: Viewer | undefined,
    lineage: string,
    previousRevisionId: string,
    now: number,
    field: Field = "content",
  ): InplaceSupersessionResult {
    const old = this.#store.getByIdUnsafe(previousRevisionId);
    if (!old) return { status: "deleted" };
    let current: MemoryRecord | undefined;
    let state: State | undefined;
    if (v) {
      const chain = this.#chain(v, previousRevisionId, now);
      if (!chain || chain[0]?.id !== lineage || !chain.some(r => r.id === previousRevisionId)) {
        return { status: "deleted" };
      }
      current = chain.at(-1);
      if (current) state = this.#state(v, current, now);
    } else {
      const chain = this.#rawChain(previousRevisionId, now);
      if (!chain || chain[0]?.id !== lineage || !chain.some(r => r.id === previousRevisionId)) {
        return { status: "deleted" };
      }
      current = chain.at(-1);
      if (current) state = this.#stateRaw(current, now);
    }
    if (!current || !state) return { status: "deleted" };
    if (current.id === previousRevisionId && state === "active") return { status: "unchanged" };
    const before = this.#fieldValue(old, field);
    const after = state === "active" ? this.#fieldValue(current, field) : undefined;
    const changeKind: InplaceSupersession["changeKind"] =
      state === "retracted" ? "retracted" : state === "invalidated" ? "invalidated" : "revised";
    return {
      status: "superseded",
      change: {
        recordId: lineage,
        previousRevisionId,
        currentRevisionId: current.id,
        previousValue: before,
        ...(after === undefined ? {} : { currentValue: after }),
        changeKind,
      },
    };
  }

  prepareDelta(v: Viewer, mode: ChangeMode = "semantic_delta"): PendingDelta {
    return this.#atomic(() => {
      const now = this.#now();
      const viewer = this.#viewer(v);
      const pending: PendingDelta = { viewer: viewer ?? "", epoch: epoch(v), mode, changes: [], shadow: [] };
      if (!viewer) return pending;
      const staged = this.#store.db.prepare("SELECT DISTINCT record,lineage FROM memory_delivery_items WHERE viewer=?").all(viewer);
      for (const entry of staged) {
        if (!this.#chain(v, String(entry.record), now)) this.#purge(viewer, String(entry.lineage));
      }
      const rows = this.#store.db.prepare("SELECT * FROM memory_presentations WHERE viewer=? ORDER BY seq,lineage,field")
        .all(viewer) as unknown as Projection[];
      for (const row of rows) {
        const chain = this.#chain(v, row.record, now);
        const current = chain?.at(-1);
        const old = chain?.find(r => r.id === row.record);
        const state = current && this.#state(v, current, now);
        if (!old || !current || !state || chain?.[0]?.id !== row.lineage) {
          this.#purge(viewer, row.lineage);
          continue;
        }
        for (const link of this.#store.getLinks(current.id)) {
          if (link.fromId !== current.id || !this.#authorized(v, link.toId, now)) continue;
          if (link.relation === "conflicts") pending.shadow.push("conflicted");
          if (link.relation === "supports") pending.shadow.push("evidence_added");
        }
        if (current.evidenceRefs.some(ref => !old.evidenceRefs.includes(ref))) pending.shadow.push("evidence_added");
        if (old.evidenceRefs.some(ref => !current.evidenceRefs.includes(ref))) pending.shadow.push("evidence_removed");
        if (mode === "none" || (state === row.state && equivalent(old, current, row.field))) continue;
        // CUR is a revised-value control, not a way to present a withdrawn value as current.
        if (mode === "current_only" && state !== "active") continue;
        if (row.field === "title" && value(current, "title") === undefined) continue;
        if (pending.changes.length >= 4) continue;
        const previous = structured(old, row.field);
        const target = structured(current, row.field);
        const matched = previous && target && previous.key === target.key;
        const item = {
          change: mode === "current_only" ? "current" : state === "active" ? "revised" : state,
          ...(matched ? { key: target.key } : {}),
          ...(mode === "semantic_delta" ? { from: { revision: old.id, ...(matched ? { value: previous.value } : {}) } } : {}),
          to: { revision: current.id, ...(matched && state === "active" ? { value: target.value } : {}) },
          source: current.source.type, evidenceRefs: current.evidenceRefs,
        };
        const text = JSON.stringify({ kind: mode === "current_only" ? "memory_current" : "memory_delta",
          items: [...pending.changes.map(c => c.item), item] });
        if (Array.from(text).length > 960) continue;
        pending.text = text;
        pending.changes.push({ lineage: row.lineage, field: row.field, record: current.id, state, from: old.id, item });
      }
      return pending;
    });
  }

  /** Called at dispatch. A stale render is discarded, never appended to the outgoing payload. */
  recheck(v: Viewer, pending: PendingDelta): PendingDelta | undefined {
    const fresh = this.prepareDelta(v, pending.mode);
    return fresh.viewer && fresh.viewer === pending.viewer && fresh.epoch === pending.epoch && fresh.text === pending.text ? fresh : undefined;
  }

  /** Exact final adapter projection; only trusted tool results and the independent host message count.
   * The token is host-generated and single use. Missing acceptance never commits a baseline. */
  matchPresentation(v: Viewer, messages: readonly StudyMessage[], reads: readonly Presentation[], pending?: PendingDelta): string {
    const checked = pending && this.recheck(v, pending);
    const request = randomUUID();
    this.#atomic(() => {
      const viewer = this.#viewer(v);
      if (!viewer) return;
      const now = this.#now();
      const stage = this.#store.db.prepare(`INSERT OR REPLACE INTO memory_delivery_items
        (request,viewer,epoch,lineage,field,record,state) VALUES(?,?,?,?,?,?,?)`);
      if (checked?.text && messages.filter(m => m.role === "system" && m.content === checked.text).length === 1) {
        for (const c of checked.changes) stage.run(request, viewer, epoch(v), c.lineage, c.field, c.record, c.state);
      }
      for (const read of reads) {
        const chain = this.#chain(v, read.record, now);
        const record = chain?.at(-1);
        if (!chain || !record || read.record !== record.id || this.#state(v, record, now) !== "active") continue;
        const body = value(record, read.field);
        if (body === undefined) continue;
        let text = JSON.stringify({ id: record.id, [read.field]: body });
        if (read.toolResult !== undefined) {
          try {
            const presented = JSON.parse(read.toolResult)?.record;
            if (read.field !== "content" || presented?.id !== record.id || presented.content !== body) continue;
            text = read.toolResult;
          } catch { continue; }
        }
        if (messages.filter(m => m.role === "tool" && m.tool_call_id === read.callId && m.content === text).length !== 1) continue;
        stage.run(request, viewer, epoch(v), chain[0]!.id, read.field, record.id, "active");
      }
    });
    return request;
  }

  confirmPresentation(v: Viewer, request: string, outcome: "confirmed" | "unknown"): number {
    return this.#atomic(() => {
      const viewer = this.#viewer(v);
      if (!viewer) return 0;
      const db = this.#store.db;
      const rows = db.prepare("SELECT * FROM memory_delivery_items WHERE request=? AND viewer=? AND epoch=?")
        .all(request, viewer, epoch(v)) as unknown as Array<Projection & { seq: number }>;
      db.prepare("DELETE FROM memory_delivery_items WHERE request=? AND viewer=?").run(request, viewer);
      let committed = 0;
      const now = this.#now();
      for (const r of rows) {
        const chain = this.#chain(v, r.record, now);
        if (chain?.[0]?.id !== r.lineage || !this.#state(v, chain.at(-1)!, now)) {
          this.#purge(viewer, r.lineage);
          continue;
        }
        if (outcome !== "confirmed") continue;
        const result = db.prepare(`INSERT INTO memory_presentations(viewer,lineage,field,record,state,seq) VALUES(?,?,?,?,?,?)
          ON CONFLICT(viewer,lineage,field) DO UPDATE SET record=excluded.record,state=excluded.state,seq=excluded.seq
          WHERE excluded.seq > memory_presentations.seq`).run(viewer, r.lineage, r.field, r.record, r.state, r.seq);
        committed += Number(result.changes);
      }
      return committed;
    });
  }
}
