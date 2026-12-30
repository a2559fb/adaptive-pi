import assert from 'node:assert/strict';
import { matches, positions, requests, searchPage, variants } from './i2-access.mjs';
import { reader } from './i1-replay.mjs';

const sum = (rows, fn) => rows.reduce((s, r) => s + fn(r), 0);
const count = (rows, fn) => rows.filter(fn).length;
const ratio = (n, d) => d > 0 ? Number((n / d).toFixed(5)) : null;
const totalKeys = (rows, keys) => Object.fromEntries(keys.map(k => [k, sum(rows, r => r[k])]));
const opened = ['F', 'D', 'lines', 'span', 'G'];

// Check independently that each advertised line opens, including non-selected hits.
// These are integrity assertions, not calls attributed to the user's chosen branch.
async function verifyLocations(page, index, body, query) {
  const hit = page.screens.N.hits[index];
  const expected = matches(body, query);
  const listed = positions(hit.location);
  const rows = body.split('\n');
  if (hit.snippet === body || !expected.length) assert.deepEqual(listed, []);
  else {
    assert.deepEqual(listed, expected.slice(0, 16));
    assert.equal(listed.length + (hit.location.omitted ?? 0), expected.length);
    assert.equal(page.screens.A.hits[index].location.path, hit.location.path);
  }
  for (const offset of listed) {
    const result = await page.read(index, { path: hit.location.path, offset, limit: 1 });
    assert.ok(result);
    assert.equal(result.text.split('\n')[0], rows[offset - 1]);
  }
  return listed.length;
}

function prefixRows(hit, body) {
  const lines = body.split('\n');
  const visible = hit.snippet === body ? body.length : hit.snippet.length - 3;
  let end = -1;
  const shown = new Set();
  lines.forEach((row, i) => {
    end += row.length + 1;
    if (end <= visible) shown.add(i + 1);
  });
  return shown;
}

async function openOne(doc, page, index, body, query) {
  const hit = page.screens.N.hits[index];
  const target = matches(body, query);
  const listed = positions(hit.location);
  const initial = prefixRows(hit, body);
  const rows = body.split('\n');
  const all = new Set(rows.map((_, i) => i + 1));
  const visible = { P: initial, N: new Set(initial), G: new Set(initial), D: all, F: all };
  for (const [n, text] of page.screens.G.hits[index].excerpts ?? []) {
    assert.equal(rows[n - 1], text);
    visible.G.add(n);
  }
  const native = await doc.invoke('memory_read', { id: hit.id });
  assert.ok(page.valid());
  assert.equal(native.data.record.content, body);
  const entire = await page.read(index, { path: hit.location.path });
  assert.equal(entire.text, body);
  const { bytes } = page;
  const cost = { F: bytes.P + native.bytes, D: bytes.A + entire.bytes, G: bytes.G };
  const calls = { F: 1, D: 1, G: 0 };
  for (const strategy of ['lines', 'span']) {
    const actions = requests(hit, strategy);
    visible[strategy] = new Set(initial);
    calls[strategy] = actions.length;
    cost[strategy] = bytes.N;
    for (const args of actions) {
      const part = await page.read(index, args);
      assert.ok(part);
      cost[strategy] += part.bytes;
      const returned = part.text.split('\n');
      for (let j = 0; j < args.limit; j++) {
        assert.equal(returned[j], rows[args.offset - 1 + j]);
        visible[strategy].add(args.offset + j);
      }
    }
  }
  const actual = {};
  for (const arm of opened) {
    assert.ok(listed.every(i => visible[arm].has(i)));
    actual[arm] = count(target, n => visible[arm].has(n));
  }
  assert.ok(page.valid());
  return { visible, cost, calls, actual, targets: target.length, listed: listed.length,
    other_body_bytes: bytes.G - bytes.N - page.excerptCost[index] };
}

export async function probe(doc, query, cwd, catalog) {
  const page = await searchPage(doc, query, cwd);
  assert.ok(page, 'invalidated page');
  const hits = page.screens.N.hits;
  const index = hits.findIndex(h => h.location);
  const row = { hits: hits.length, bytes: page.bytes, exact: 0, addressed: 0, multi_line: 0,
    target_lines: 0, listed_lines: 0, other_lines: 0, omitted_lines: 0 };
  for (const [i, hit] of hits.entries()) {
    const body = catalog.get(hit.id);
    assert.ok(body);
    const locations = matches(body, query);
    const n = await verifyLocations(page, i, body, query);
    row.exact += Number(locations.length > 0);
    row.addressed += Number(n > 0);
    row.multi_line += Number(locations.length > 1);
    row.target_lines += locations.length;
    row.listed_lines += n;
    row.other_lines += Math.max(0, n - 1);
    row.omitted_lines += hit.location?.omitted ?? 0;
  }
  if (index >= 0) row.open = await openOne(doc, page, index, catalog.get(hits[index].id), query);
  assert.ok(page.valid());
  return { row, ids: new Set(hits.map(h => h.id)) };
}

export function searchSummary(rows) {
  if (!rows.length) return { queries: 0 };
  const delta = (to, from) => {
    const changes = rows.map(r => r.bytes[to] - r.bytes[from]).sort((a, b) => a - b);
    const total = sum(changes, n => n);
    return { total, mean: ratio(total, changes.length), p95: changes[Math.ceil(changes.length * 0.95) - 1],
      max: changes.at(-1), affected: count(changes, n => n > 0) };
  };
  return {
    queries: rows.length, ...totalKeys(rows, ['hits', 'exact', 'addressed', 'multi_line', 'target_lines', 'listed_lines', 'other_lines', 'omitted_lines']),
    terms_only: sum(rows, r => r.hits - r.exact), no_location: count(rows, r => !r.open),
    bytes: totalKeys(rows.map(r => r.bytes), variants),
    A_P: delta('A', 'P'), N_A: delta('N', 'A'), G_N: delta('G', 'N'), N_P: delta('N', 'P'),
  };
}

export function readSummary(rows) {
  const pairs = rows.filter(r => r.open);
  if (!pairs.length) return { pairs: 0 };
  const bytes = totalKeys(pairs.map(r => r.open.cost), opened);
  const searches = totalKeys(pairs.map(r => r.bytes), variants);
  const lineExtra = bytes.lines - searches.N;
  return { pairs: pairs.length, search_bytes: searches, total_bytes: bytes,
    extra_calls: totalKeys(pairs.map(r => r.open.calls), opened),
    matching_lines: sum(pairs, r => r.open.targets), listed: sum(pairs, r => r.open.listed),
    obtained: totalKeys(pairs.map(r => r.open.actual), opened),
    no_additional_read: count(pairs, r => r.open.calls.lines === 0),
    multiple_line_reads: count(pairs, r => r.open.calls.lines > 1),
    max_line_reads: Math.max(...pairs.map(r => r.open.calls.lines)),
    heavier_than_D: Object.fromEntries(opened.map(k => [k, count(pairs, r => r.open.cost[k] > r.open.cost.D)])),
    G_other_records_bytes: sum(pairs, r => r.open.other_body_bytes),
    break_even_G: ratio(searches.G - searches.N, lineExtra),
    break_even_F: ratio(searches.N - searches.P, bytes.F - searches.P - lineExtra),
  };
}

export function decide(sources) {
  const stop = [];
  for (const s of ['M', 'J']) {
    const { search: { all }, read, synthetic } = sources[s];
    if (!all.queries || !read.pairs || all.addressed + all.other_lines !== all.listed_lines ||
        all.target_lines !== all.listed_lines + all.omitted_lines || synthetic.N.new_old_only || synthetic.N.lost ||
        synthetic.N.complete !== synthetic.P.complete || synthetic.N.old_only !== synthetic.P.old_only) {
      return { addressing: 'HOLD_INVALID', source: s };
    }
    if (!all.other_lines) stop.push(`${s}:no_extra_positions`);
    if (all.N_A.total > 16 * all.queries) stop.push(`${s}:mean`);
    if (all.N_A.max > 128) stop.push(`${s}:max`);
    if (all.N_P.total * 10 > all.bytes.P) stop.push(`${s}:relative_cost`);
  }
  const reading = {};
  for (const k of ['G', 'lines', 'span']) {
    reading[k] = Object.values(sources).some(g => g.synthetic[k].new_old_only || g.synthetic[k].lost)
      ? 'STOP_AS_DEFAULT' : 'NO_TASK_EVIDENCE';
  }
  return { addressing: stop.length ? 'STOP_AS_PLANNED' : 'OPTIONAL_ADDRESSING_ONLY', stop, reading };
}
