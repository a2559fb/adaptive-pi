import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canReadRecord, isWithinApplicabilityWindow, type MemoryRecord } from "./provenance.ts";
import type { MemoryStore } from "./store.ts";

/** Host-owned identity, never supplied by a model or reconstructed from a search hit. */
export interface Viewer {
  project: string;
  session: string;
  member: string;
  branch: string;
  provider: string;
  model: string;
  domain: string;
  contextEpoch: number;
  aclEpoch: number;
  controlVersion: number;
  allow: (record: MemoryRecord) => boolean;
  allowEvidence: (ref: string) => boolean;
  discloseRetraction: (record: MemoryRecord) => boolean;
}

/** Same digest as memory_viewers.viewer. Epochs are checked separately. */
export function viewerIdentity(v: Viewer): string {
  const parts = [v.project, v.session, v.member, v.branch, v.provider, v.model, v.domain];
  if (parts.some(p => !p) || ![v.contextEpoch, v.aclEpoch, v.controlVersion].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error("Incomplete viewer identity");
  }
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function isStaleEpoch(v: Viewer, row: Record<string, unknown>): boolean {
  return Number(row.context_epoch) > v.contextEpoch || Number(row.acl_epoch) > v.aclEpoch ||
    Number(row.control_version) > v.controlVersion;
}

function immutableFields({ status: _, ...fields }: MemoryRecord) {
  return fields;
}

/** Resolve a trusted read without installing view tables, enrolling a viewer, or
 * advancing an epoch. A savepoint also works in an outer transaction. */
export function readRevisionSnapshot(store: MemoryStore, v: Viewer, read: MemoryRecord, now: number) {
  const viewer = viewerIdentity(v);
  const { db } = store;
  db.exec("SAVEPOINT evidence_read");
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_viewers'").get()) {
      const row = db.prepare("SELECT * FROM memory_viewers WHERE viewer=?").get(viewer);
      if (row && isStaleEpoch(v, row)) return;
    }
    const chain = authorizedChain(store, v, read.id, now);
    const old = chain?.find(r => r.id === read.id);
    const head = chain?.at(-1);
    if (!chain || !old || !head) return;
    // The store allows explicit ids. Reject a different record reusing a deleted id.
    if (!isDeepStrictEqual(immutableFields(old), immutableFields(read))) return;
    const state = revisionState(v, head, now);
    if (state) return { lineage: chain[0]!.id, revision: old.id, source: old.source, currentRevision: head.id, state };
  } finally {
    db.exec("RELEASE evidence_read");
  }
}

/** Internal primitives. The caller owns the transaction and checks the viewer epoch. */
export function authorizedRecord(store: MemoryStore, v: Viewer, id: string, now: number): MemoryRecord | undefined {
  const r = store.getByIdUnsafe(id);
  if (!r || r.scope.projectId !== v.project || !canReadRecord({ actorType: "model", projectId: v.project, provider: v.provider }, r)
    || (r.validUntil !== undefined && r.validUntil <= now) || !v.allow(r) || !r.evidenceRefs.every(ref => v.allowEvidence(ref))) return;
  return r;
}

/** Require a unique, explicit, fully authorized chain in both directions. A fork
 * is not permission to disclose either branch or select one by timestamp. */
export function authorizedChain(store: MemoryStore, v: Viewer, id: string, now: number): MemoryRecord[] | undefined {
  let r = authorizedRecord(store, v, id, now);
  const seen = new Set<string>();
  while (r?.revisionOf) {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    r = authorizedRecord(store, v, r.revisionOf, now);
  }
  const chain: MemoryRecord[] = [];
  const children = store.db.prepare("SELECT id FROM memory_records WHERE revision_of=? LIMIT 2");
  while (r) {
    chain.push(r);
    const next = children.all(r.id);
    if (!next.length) return r.status !== "superseded" && chain.some(x => x.id === id) ? chain : undefined;
    if (r.status !== "superseded" || next.length !== 1) return;
    const child = authorizedRecord(store, v, String(next[0]!.id), now);
    if (!child?.supersedes?.includes(r.id)) return;
    r = child;
  }
  return;
}

export function revisionState(v: Viewer, r: MemoryRecord, now: number): "active" | "retracted" | "invalidated" | undefined {
  if (r.status === "retracted") return v.discloseRetraction(r) ? "retracted" : undefined;
  if (r.status === "obsolete" || !isWithinApplicabilityWindow(r.applicability, now)) return "invalidated";
  return "active";
}
