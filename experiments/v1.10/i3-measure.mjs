import assert from 'node:assert/strict';
import { reader } from './i1-replay.mjs';
import { collection, positions, requests, searchPage } from './i2-access.mjs';
import { encodedBytes } from './i2-messages.mjs';
import { observeAppends, registry } from './i3-view.mjs';

const sum = (rows, get) => rows.reduce((s, row) => s + get(row), 0);
const compact = pairs => sum(pairs, p => Buffer.byteLength(JSON.stringify({ name: p.name, arguments: p.args })) + Buffer.byteLength(p.text));
const formats = ['compact', 'chat', 'responses'];
const arms = ['N', 'O', 'V', 'B'];

function argsFor(screens, i, { offset, limit }) {
  const o = screens.O.hits[i], v = screens.V.hits[i];
  return { O: { ref: o.location.ref, offset, limit }, V: { id: v.id, view: screens.V.view, offset, limit },
    B: { id: v.id, offset, limit } };
}

async function exchange(doc, monitor, registry, query, cwd) {
  const start = monitor.stamp();
  const old = await searchPage(doc, query, cwd);
  const { P, N } = old.screens;
  const current = registry.issue(P, query, start);
  assert.ok(current?.valid());
  const screens = { P, N, ...current.screens };
  const calls = Object.fromEntries(Object.entries(screens).map(([k, data]) =>
    [k, [{ name: 'memory_search', args: { query }, text: JSON.stringify(data) }]]));
  const addressed = N.hits.filter(h => h.location).length;
  assert.ok(addressed > 0);
  let verified = 0;
  for (const [i, hit] of N.hits.entries()) {
    const { location, ...native } = hit;
    assert.deepEqual(native, P.hits[i]);
    for (const k of ['O', 'V', 'B']) {
      const { location: actual, ...original } = screens[k].hits[i];
      assert.deepEqual(original, native);
      assert.deepEqual(positions(actual), positions(location));
      assert.equal(actual?.omitted, location?.omitted);
    }
    if (!location) continue;
    const body = doc.retrieval.read(hit.id, reader).record.content.split('\n');
    for (const offset of positions(location)) {
      const args = argsFor(screens, i, { offset, limit: 1 });
      const a = await registry.open(args.O), b = await registry.open(args.V);
      assert.equal(a, b);
      assert.equal(a.split('\n')[0], body[offset - 1]);
      verified++;
    }
  }
  const i = N.hits.findIndex(h => h.location);
  const selected = N.hits[i];
  for (const request of requests(selected, 'lines')) {
    const { text } = await old.read(i, request);
    calls.N.push({ name: 'read', args: request, text });
    const input = argsFor(screens, i, request);
    for (const k of ['O', 'V', 'B']) {
      if (k !== 'B') assert.equal(await registry.open(input[k]), text);
      calls[k].push({ name: 'memory_read', args: input[k], text });
    }
  }
  const full = await doc.invoke('memory_read', { id: selected.id });
  assert.equal(full.data.record.content, doc.retrieval.read(selected.id, reader).record.content);
  assert.ok(current.valid() && old.valid());
  current.release();
  const row = { addressed, verified, calls: calls.N.length - 1, full: full.bytes };
  for (const fmt of formats) {
    const size = fmt === 'compact' ? compact : pairs => encodedBytes(fmt, pairs);
    const search = Object.fromEntries(['P', ...arms].map(k => [k, size(calls[k].slice(0, 1))]));
    const lines = Object.fromEntries(arms.map(k => [k, size(calls[k])]));
    row[fmt] = { search, lines };
  }
  return row;
}

function totals(rows, extra) {
  const out = { queries: rows.length, addresses: sum(rows, r => r.addressed), verified_per_arm: sum(rows, r => r.verified),
    reads: sum(rows, r => r.calls), fallback_bytes: sum(rows, r => r.full) };
  out.extra_if_declarations_repeat = { search: extra * out.queries, lines: extra * (out.queries + out.reads) };
  for (const f of formats) {
    out[f] = {};
    for (const phase of ['search', 'lines']) {
      const keys = phase === 'search' ? ['P', ...arms] : arms;
      const bytes = Object.fromEntries(keys.map(k => [k, sum(rows, r => r[f][phase][k])]));
      const signs = rows.map(r => Math.sign(r[f][phase].V - r[f][phase].O));
      const compare = sign => signs.filter(s => s === sign).length;
      out[f][phase] = { bytes, V_minus_O: bytes.V - bytes.O, V_smaller: compare(-1), equal: compare(0), V_larger: compare(1) };
    }
  }
  out.compact.after_full = Object.fromEntries(arms.map(k => [k, out.compact.lines.bytes[k] + out.fallback_bytes]));
  return out;
}

export async function pooled(source, bodies, queries, cwd, baseline, control, extra) {
  const doc = collection(source, bodies);
  const monitor = observeAppends(doc.store);
  const api = registry(doc, monitor, () => reader, cwd);
  try {
    const rows = [];
    for (const q of queries) rows.push(await exchange(doc, monitor, api, q, cwd));
    const all = totals(rows, extra);
    for (const f of formats) {
      const wire = control.all[f].bytes;
      assert.equal(all[f].search.bytes.P, wire.P);
      assert.equal(all[f].search.bytes.N, wire.N);
      assert.equal(all[f].lines.bytes.N, wire.lines);
    }
    assert.equal(all.verified_per_arm, baseline.search.all.listed_lines);
    assert.equal(all.addresses, baseline.search.all.exact);
    assert.equal(all.reads, baseline.read.extra_calls.lines);
    assert.equal(all.compact.search.bytes.P + all.fallback_bytes, baseline.read.total_bytes.F);
    return { all, one: totals(rows.filter(r => r.addressed === 1), extra), many: totals(rows.filter(r => r.addressed > 1), extra) };
  } finally { monitor.close(); doc.store.close(); }
}

export function decide(host, sources) {
  const edges = host.rows.flatMap(r => r.edges);
  const standard = host.rows.filter(r => r.telemetry_index).flatMap(r => r.edges);
  const price = Object.values(sources).flatMap(s => formats.flatMap(f => ['search', 'lines'].map(p => s.all[f][p].V_minus_O)));
  assert.ok(edges.length && price.length);
  const { native, extended } = host.idle;
  return {
    strict: standard.some(e => !e.strict) ? 'STOP_GLOBAL_EQUALITY' : 'NO_OBSERVED_BREAK',
    witnessed: edges.every(e => e.witnessed && e.both_ranges) && edges.some(e => !e.strict) ? 'FIXTURE_ONLY' : 'STOP',
    id_reuse: price.every(d => d <= 0) && price.some(d => d < 0) ? 'STABLE_BYTE_REDUCTION' : 'NO_STABLE_REDUCTION',
    interface: Math.max(extended.tools - native.tools, extended.first - native.first) > 1024 ? 'STOP_SIZE' : 'NO_PRODUCTION_DECISION',
  };
}
