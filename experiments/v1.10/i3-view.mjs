// Isolated, synchronous MemoryStore fixtures only. No production registration.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { Type } from 'typebox';
import { isWithinApplicabilityWindow } from '../../src/memory/provenance.ts';
import { lineReference, projectSnippet } from './i1-display.mjs';
import { matches } from './i2-access.mjs';

const generation = store => {
  const v = /^rev-(\d+)$/.exec(store.indexRevision);
  assert.ok(v && Number.isSafeInteger(Number(v[1])));
  return Number(v[1]);
};
const version = store => store.db.prepare('PRAGMA data_version').get().data_version;

// Only synchronous, successful INSERTs on the two audited paths can explain a
// generation. Unknown updates, even a single one, leave an unreconciled gap.
export function observeAppends(store) {
  let live = true;
  const external = version(store);
  const counts = { root: 0, journal: 0, other: 0 };
  const restore = [];
  function observe(target, method, kind) {
    const original = target[method];
    assert.ok(!Object.hasOwn(target, method));
    target[method] = function (...args) {
      const before = generation(store);
      const result = original.apply(this, args);
      if (this === target && result && generation(store) === before + 1) counts[kind(result)]++;
      return result;
    };
    restore.push(() => { delete target[method]; });
  }
  observe(store, 'write', row => row.kind === 'observation' && row.metadata?.type === 'root_inference' ? 'root' : 'other');
  observe(store.journal, 'append', () => 'journal');
  function stamp() {
    if (!live || store.db.isTransaction || version(store) !== external) return;
    return { revision: generation(store), deletion: store.deletionRevision, ...counts };
  }
  function unchanged(start) {
    const end = stamp();
    if (!start || !end || start.deletion !== end.deletion) return false;
    const inserted = Object.keys(counts).reduce((n, k) => n + end[k] - start[k], 0);
    return end.revision - start.revision === inserted;
  }
  return { store, stamp, unchanged, close() { if (live) restore.forEach(f => f()); live = false; } };
}

export function rangeDeclaration(native) {
  assert.equal(native.name, 'memory_read');
  return { ...native,
    description: native.description + ' For text lines use ref or id plus view, with 1-based offset and limit.',
    parameters: Type.Object({
      id: Type.Optional(Type.String({ minLength: 1 })),
      ref: Type.Optional(Type.String({ minLength: 16, maxLength: 16 })),
      view: Type.Optional(Type.String({ minLength: 16, maxLength: 16 })),
      offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1 })),
    }, { additionalProperties: false }),
  };
}

function permitted(doc, owner, hit) {
  const r = doc.retrieval.read(hit.id, owner).record;
  const time = doc.now();
  if (!Number.isFinite(time) || r.status !== 'active' || r.scope.projectId !== owner.projectId ||
      !isWithinApplicabilityWindow(r.applicability, time) || (r.validUntil !== undefined && r.validUntil <= time)) return;
  for (const [k, value] of Object.entries(hit)) if (k !== 'snippet' && !equal(r[k], value)) return;
  return r;
}

// One registry per caller and store. The outer holder owns its lifetime. No
// filesystem fallback or implicit last-result slot. The full-read path stays native.
export function registry(doc, monitor, caller, cwd) {
  assert.equal(doc.store, monitor.store);
  const owner = structuredClone(caller());
  const pages = new Map(), singles = new Map();
  const here = () => owner?.actorType === 'model' && owner.actorId && owner.projectId && owner.sessionId &&
    owner.provider && equal(owner, caller());
  const token = () => randomBytes(12).toString('base64url');
  function issue(packet, query, start, { signal, beforeEmit } = {}) {
    try {
      if (!start || !here() || signal?.aborted || !equal(monitor.stamp(), start) ||
          packet.diagnostics.indexRevision !== `rev-${start.revision}`) return;
      const hits = structuredClone(packet.hits);
      if (new Set(hits.map(h => h.id)).size !== hits.length) return;
      const snapshot = hits.map(h => permitted(doc, owner, h));
      let live = true;
      const valid = () => live && !signal?.aborted && here() && monitor.unchanged(start) &&
        snapshot.every((r, i) => r && equal(r, permitted(doc, owner, hits[i]))) && monitor.unchanged(start);
      if (!valid()) return;
      const view = token();
      const targets = new Map();
      const output = { O: [], V: [], B: [] };
      for (const [i, hit] of hits.entries()) {
        const body = snapshot[i].content;
        const cap = hit.id.startsWith('journal:') ? 320 : 520;
        projectSnippet(body, query, hit.snippet, cap, 'P');
        const address = lineReference({ query, cwd, cap, caller, current: () => valid() ? body : undefined });
        if (!address) {
          for (const a of Object.values(output)) a.push(hit);
          continue;
        }
        const lines = matches(body, query);
        const location = { line: lines[0] };
        if (lines.length > 1) location.also = lines.slice(1, 16);
        if (lines.length > 16) location.omitted = lines.length - 16;
        const ref = token();
        targets.set(hit.id, { ref, address, valid });
        output.O.push({ ...hit, location: { ref, ...location } });
        for (const k of ['V', 'B']) output[k].push({ ...hit, location });
      }
      const screens = Object.fromEntries(Object.entries(output).map(([k, rows]) => [k, { ...packet, hits: rows }]));
      if (targets.size) screens.V.view = view;
      const keys = [view, ...[...targets.values()].map(t => t.ref)];
      if (new Set(keys).size !== keys.length || keys.some(k => pages.has(k) || singles.has(k))) return;
      beforeEmit?.();
      if (!valid() || !equal(monitor.stamp(), start)) return;
      if (targets.size) pages.set(view, targets);
      for (const t of targets.values()) singles.set(t.ref, t);
      return { screens, valid, release() {
        live = false;
        pages.delete(view);
        for (const t of targets.values()) singles.delete(t.ref);
      } };
    } catch { return; }
  }
  async function open(args, { signal, beforeEmit } = {}) {
    try {
      if (!here() || signal?.aborted || Object.getPrototypeOf(args) !== Object.prototype) return;
      const keys = Object.keys(args).sort().join(',');
      const entry = keys === 'limit,offset,ref' ? singles.get(args.ref) :
        keys === 'id,limit,offset,view' ? pages.get(args.view)?.get(args.id) : undefined;
      if (!entry?.valid()) return;
      const { offset, limit } = args;
      const part = await entry.address.open({ path: entry.address.address.path, offset, limit });
      if (!part) return;
      if (beforeEmit) await beforeEmit();
      if (!signal?.aborted && entry.valid()) return part.text;
    } catch { return; }
  }
  return { issue, open };
}
