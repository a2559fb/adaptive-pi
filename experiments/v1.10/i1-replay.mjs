import assert from 'node:assert/strict';
import { MemoryStore } from '../../src/memory/store.ts';
import { MemoryRetrieval } from '../../src/memory/retrieval.ts';
import { registerMemoryTools } from '../../src/tools/memory.ts';
import { bindHit, covers, lineReference, linesOf, projectSnippet } from './i1-display.mjs';

const size = value => Buffer.byteLength(JSON.stringify(value));
const cost = (name, args, text) => size({ name, arguments: args }) + Buffer.byteLength(text);
export const arms = ['P', 'W', 'S', 'F', 'R2', 'R8'];
export const reader = Object.freeze({ actorType: 'model', actorId: 'local/script', provider: 'local',
  projectId: 'fixture', sessionId: 'new', allowObservations: true });
const owner = { projectId: 'fixture', sessionId: 'past', actorType: 'user' };
const key = '00000000-0000-4000-8000-000000000001';

export function fixture(source, raw, { now = () => 1700000000000, until } = {}) {
  assert.ok(['M', 'J'].includes(source));
  const store = new MemoryStore(':memory:', { now });
  const retrieval = new MemoryRetrieval(store, now);
  const tools = new Map();
  registerMemoryTools({ registerTool(tool) { tools.set(tool.name, tool); } }, 'full', () => ({
    store, retrieval, runtime: { recordExternalEvent() {} }, accessFor: () => reader,
  }));
  function write(text) {
    if (source === 'M') return store.write({ id: key, kind: 'semantic', content: text,
      validUntil: until, scope: { allowedProviders: [reader.provider] } }, owner).id;
    const entry = store.journal.append({ id: key, projectId: owner.projectId, sessionId: owner.sessionId,
      messageRef: 'msg:past:user:1', sourceActor: 'user', rawText: text, allowedProviders: [reader.provider],
      retentionUntil: until }, 'indexed');
    return `journal:${entry.id}`;
  }
  const id = write(raw);
  async function invoke(name, args) {
    const ctx = { sessionManager: { getSessionId: () => reader.sessionId } };
    const result = await tools.get(name).execute('script', args, undefined, undefined, ctx);
    assert.equal(result.content.length, 1);
    const { text } = result.content[0];
    return { data: JSON.parse(text), bytes: cost(name, args, text) };
  }
  return { id, store, retrieval, now, write, owner, invoke, cap: source === 'M' ? 520 : 320 };
}

export async function search(doc, query) {
  const revision = doc.store.indexRevision;
  const packet = await doc.invoke('memory_search', { query });
  assert.equal(doc.store.indexRevision, revision);
  const { hits } = packet.data;
  if (!hits.length) return;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, doc.id);
  const current = bindHit({ ...doc, access: reader, hit: hits[0] });
  const body = current(reader);
  assert.ok(body, 'missing or stale target');
  return { packet, current, body, hit: hits[0] };
}

function visibility(body, query, sample, spans) {
  const lines = linesOf(body);
  const at = body.indexOf(query);
  const line = body.slice(0, at).split('\n').length - 1;
  const top = lines.find(([a, b]) => body.slice(a, b).trim().length > 0);
  const present = n => covers(spans, lines[n - 1]);
  return {
    literal: at >= 0 && covers(spans, [at, at + query.length]),
    first: covers(spans, top),
    line: at >= 0 && present(line + 1),
    neighborhood: at >= 0 && covers(spans, [lines[Math.max(line - 1, 0)][0], lines[Math.min(line + 1, lines.length - 1)][1]]),
    complete: sample.required?.every(present) ?? false,
    old_only: !!sample.conflict && present(27) && !sample.required.every(present),
  };
}

// No choice uses evaluation anchors. Compute all continuations, including unnecessary ones.
export async function replay(doc, sample, cwd) {
  const { query } = sample;
  const result = await search(doc, query);
  if (!result) return { hit: false };
  const { packet, current, body, hit } = result;
  const full = await doc.invoke('memory_read', { id: hit.id });
  assert.equal(full.data.record.id, hit.id);
  assert.equal(full.data.record.content, body);
  const replace = patch => cost('memory_search', { query }, JSON.stringify({ ...packet.data, hits: [{ ...hit, ...patch }] }));
  const row = { hit: true, same_body: body === sample.body, eligible: false, extra_read: full.bytes };
  for (const arm of ['P', 'W', 'S']) {
    const { snippet, spans } = projectSnippet(body, query, hit.snippet, doc.cap, arm);
    const bytes = replace({ snippet });
    if (arm === 'P') assert.equal(bytes, packet.bytes);
    row[arm] = { bytes, spans, ...visibility(body, query, sample, spans) };
  }
  const ref = lineReference({ current, caller: () => reader, cwd, query, cap: doc.cap });
  if (ref) {
    row.eligible = true;
    row.address_cost = replace({ location: ref.address }) - packet.bytes;
    row.F = { bytes: packet.bytes + full.bytes, ...visibility(body, query, sample, [[0, body.length]]) };
    const lineCount = linesOf(body).length;
    for (const radius of [2, 8]) {
      const { path, line } = ref.address;
      const offset = Math.max(1, line - radius);
      const args = { path, offset, limit: Math.min(line + radius, lineCount) - offset + 1 };
      const range = await ref.open(args);
      assert.ok(range, 'range rejected or Pi output differed from source');
      const spans = [...row.P.spans, range.span];
      row[`R${radius}`] = { bytes: packet.bytes + row.address_cost + cost('read', args, range.text),
        ...visibility(body, query, sample, spans) };
    }
  }
  assert.equal(current(reader), body, 'view changed during projection');
  return row;
}
