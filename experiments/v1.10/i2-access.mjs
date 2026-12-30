// Experiment-only search projections. No aliases are installed on the host filesystem.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createReadTool } from '@earendil-works/pi-coding-agent';
import { bindHit, lineReference, projectSnippet, toolShape } from './i1-display.mjs';
import { fixture, reader } from './i1-replay.mjs';

const size = value => Buffer.byteLength(JSON.stringify(value));
const callSize = (name, args, text) => size({ name, arguments: args }) + Buffer.byteLength(text);
export const variants = ['P', 'A', 'N', 'G'];

// Reuse I1's native registration and insert the remaining sections before searching.
export function collection(source, bodies) {
  assert.ok(bodies.length > 0);
  let clock = 1700000000000;
  const doc = fixture(source, bodies[0], { now: () => clock });
  const ids = [doc.id];
  try {
    for (let i = 1; i < bodies.length; i++) {
      clock++;
      const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      const allowedProviders = [reader.provider];
      if (source === 'M') {
        ids.push(doc.store.write({ id, kind: 'semantic', content: bodies[i], scope: { allowedProviders } }, doc.owner).id);
      } else {
        const saved = doc.store.journal.append({ id, projectId: doc.owner.projectId, sessionId: doc.owner.sessionId,
          messageRef: `msg:past:user:${i + 1}`, sourceActor: 'user', rawText: bodies[i], allowedProviders }, 'indexed');
        ids.push(`journal:${saved.id}`);
      }
    }
    assert.equal(new Set(ids).size, bodies.length);
    ids.forEach((id, i) => assert.equal(doc.retrieval.read(id, reader).record.content, bodies[i]));
    return { ...doc, ids };
  } catch (error) { doc.store.close(); throw error; }
}

export function matches(body, query) {
  assert.ok(query && !query.includes('\n'));
  return body.split('\n').flatMap((line, i) => line.includes(query) ? [i + 1] : []);
}
export function positions(location) {
  return location ? [location.line, ...(location.also ?? [])] : [];
}

// The caller only has the visible prefix and the list. An unfinished last line is not free.
export function missingLines(hit) {
  const complete = hit.snippet.split('\n').length - 1;
  return positions(hit.location).filter(n => n > complete);
}
export function requests(hit, strategy) {
  const missing = missingLines(hit);
  if (!missing.length) return [];
  const path = hit.location.path;
  if (strategy === 'span') return [{ path, offset: missing[0], limit: missing.at(-1) - missing[0] + 1 }];
  assert.equal(strategy, 'lines');
  const runs = [];
  for (const offset of missing) {
    const last = runs.at(-1);
    if (last && last.offset + last.limit === offset) last.limit++;
    else runs.push({ path, offset, limit: 1 });
  }
  return runs;
}

// P, A, N and G share the same native result. Only G projects any extra body text.
export async function searchPage(doc, query, cwd, { caller = () => reader, beforeEmit } = {}) {
  const rev = doc.store.indexRevision;
  if (!isDeepStrictEqual(caller(), reader)) return;
  const packet = await doc.invoke('memory_search', { query });
  const hits = packet.data.hits;
  assert.equal(new Set(hits.map(h => h.id)).size, hits.length);
  const entries = hits.map(hit => {
    const current = bindHit({ ...doc, hit, access: reader });
    const body = current(caller());
    if (!body) return;
    projectSnippet(body, query, hit.snippet, doc.cap, 'P');
    const rows = body.split('\n');
    const numbers = matches(body, query);
    const ref = lineReference({ current, caller, cwd, query, cap: doc.cap });
    const views = { P: hit, A: hit, N: hit, G: hit };
    if (ref) {
      assert.equal(ref.address.line, numbers[0]);
      const location = { ...ref.address };
      if (numbers.length > 1) location.also = numbers.slice(1, 16);
      if (numbers.length > 16) location.omitted = numbers.length - 16;
      views.A = { ...hit, location: ref.address };
      views.N = { ...hit, location };
      const excerpts = missingLines(views.N).map(n => [n, rows[n - 1]]);
      views.G = excerpts.length ? { ...views.N, excerpts } : views.N;
    } else assert.ok(!numbers.length || body.length <= doc.cap);
    return { views, ref, body, current, numbers };
  });
  const valid = () => isDeepStrictEqual(caller(), reader) && rev === doc.store.indexRevision &&
    entries.every(e => e && e.current(caller()) === e.body);
  if (!valid()) return;
  const paths = entries.filter(e => e.ref).map(e => e.ref.address.path);
  assert.equal(new Set(paths).size, paths.length);
  const screens = {};
  const bytes = {};
  for (const variant of variants) {
    const data = { ...packet.data, hits: entries.map(e => e.views[variant]) };
    const original = data.hits.map(({ location, excerpts, ...hit }) => hit);
    assert.deepEqual(original, hits);
    screens[variant] = data;
    bytes[variant] = callSize('memory_search', { query }, JSON.stringify(data));
  }
  assert.equal(bytes.P, packet.bytes);
  const excerptCost = entries.map(e => size(e.views.G) - size(e.views.N));
  assert.equal(bytes.G - bytes.N, excerptCost.reduce((a, b) => a + b, 0));
  if (beforeEmit) await beforeEmit();
  if (!valid()) return;

  // Require both the correct slot and the address issued for it. A missing/invalid
  // handle never falls through to normal filesystem access. Recheck siblings too.
  async function read(index, args, beforeReturn) {
    const entry = entries[index];
    if (!valid() || !entry?.ref || entry.ref.address.path !== args.path) return;
    let text;
    if (Object.keys(args).length === 1) {
      const target = resolve(cwd, args.path);
      const check = name => {
        if (name !== target || !valid()) throw new Error('unavailable');
      };
      const full = createReadTool(cwd, { operations: {
        async access(name) { check(name); },
        async readFile(name) { check(name); return Buffer.from(entry.body); },
      } });
      assert.deepEqual(toolShape(full), toolShape(createReadTool(cwd)));
      let result;
      try { result = await full.execute('local', { path: args.path }); } catch { return; }
      assert.equal(result.content.length, 1);
      text = result.content[0].text;
      assert.equal(text, entry.body);
    } else {
      const part = await entry.ref.open(args);
      if (!part) return;
      text = part.text;
    }
    if (beforeReturn) await beforeReturn();
    if (!valid()) return;
    return { text, bytes: callSize('read', args, text) };
  }
  return { screens, bytes, excerptCost, read, valid };
}
