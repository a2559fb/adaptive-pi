import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sections } from './i1-samples.mjs';
import { collection, requests, searchPage, variants } from './i2-access.mjs';
import { probe, searchSummary, readSummary } from './i2-measure.mjs';
import { encodedBytes } from './i2-messages.mjs';

const repo = resolve(import.meta.dirname, '../..');
const read = path => readFileSync(join(repo, path));
const sha = data => createHash('sha256').update(data).digest('hex');
const plan = 'docs/v1.10-env-i2-controls.md';
const batch = 'experiments/data/v1.10/i2.json';
const paths = [plan, batch, 'experiments/v1.10/audit_i2_controls.mjs', 'experiments/v1.10/i2-messages.mjs',
  ...['openai-completions', 'openai-responses-shared'].map(n => `node_modules/@earendil-works/pi-ai/dist/api/${n}.js`)];
const hashes = Object.fromEntries(paths.map(path => [path, sha(read(path))]));
assert.equal(hashes[plan], '9289a1f031adc969846ccb89c05f3e2374f7110d08239f1c3384eca5cc481a4f');
assert.equal(hashes[batch], '3c8a2f21df41d8adf68ce812e86d8af231f82b334c8ff205be3f02760c4c70ac');
assert.equal(JSON.parse(read('node_modules/@earendil-works/pi-ai/package.json')).version, '1.10.0');
const original = JSON.parse(read(batch));
const prior = JSON.parse(read('experiments/data/v1.10/i1.json'));
for (const item of [prior, original]) {
  for (const [path, hash] of Object.entries(item.hashes)) assert.equal(sha(read(path)), hash);
}
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8',
  env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
git('diff', '--quiet', original.reference, '--', 'src', 'package.json', 'package-lock.json');
assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
const items = Object.keys(prior.sources.M.files).flatMap(path => sections(git('show', `${original.reference}:${path}`)));
const queries = [...new Set(items.flatMap(i => i.queries))];
const cwd = mkdtempSync(join(tmpdir(), 'i2-encoding-'));
const compactBytes = pairs => pairs.reduce((n, p) => n + Buffer.byteLength(JSON.stringify({ name: p.name, arguments: p.args })) +
  Buffer.byteLength(p.text), 0);

async function encode(page, query, row) {
  const calls = {};
  for (const variant of variants) {
    calls[variant] = [{ name: 'memory_search', args: { query }, text: JSON.stringify(page.screens[variant]) }];
    assert.equal(compactBytes(calls[variant]), row.bytes[variant]);
  }
  const index = page.screens.N.hits.findIndex(hit => hit.location);
  assert.ok(index >= 0 && row.open);
  const hit = page.screens.N.hits[index];
  for (const key of ['lines', 'span', 'D']) {
    const actions = key === 'D' ? [{ path: hit.location.path }] : requests(hit, key);
    const pairs = [...calls[key === 'D' ? 'A' : 'N']];
    for (const args of actions) {
      const part = await page.read(index, args);
      pairs.push({ name: 'read', args, text: part.text });
    }
    assert.equal(actions.length, row.open.calls[key]);
    assert.equal(compactBytes(pairs), row.open.cost[key]);
    calls[key] = pairs;
  }
  assert.ok(page.valid());
  const out = {};
  for (const format of ['compact', 'chat', 'responses']) {
    const size = (pairs, grouped = false) => format === 'compact' ? compactBytes(pairs) : encodedBytes(format, pairs, grouped);
    const counts = Object.fromEntries(Object.entries(calls).map(([name, pairs]) => [name, size(pairs)]));
    counts.batched = size(calls.lines, true);
    out[format] = counts;
  }
  return out;
}

function summarize(rows) {
  const out = { queries: rows.length, reads: rows.reduce((s, row) => s + row.open.calls.lines, 0) };
  for (const format of ['compact', 'chat', 'responses']) {
    const totals = {};
    for (const row of rows) {
      for (const [k, v] of Object.entries(row.wire[format])) totals[k] = (totals[k] ?? 0) + v;
    }
    const { lines, G, N, batched } = totals;
    const point = amount => amount > N ? Number(((G - N) / (amount - N)).toFixed(5)) : null;
    out[format] = { bytes: totals, lines_minus_G: lines - G, batched_minus_G: batched - G,
      break_even: point(lines), batched_break_even: point(batched) };
  }
  return out;
}

async function replay(source) {
  const bodies = items.map(i => i.body);
  const doc = collection(source, bodies), mirror = collection(source, bodies);
  try {
    const catalog = new Map(doc.ids.map((id, i) => [id, bodies[i]]));
    const baseline = original.sources[source];
    const rows = [];
    for (const query of queries) {
      const { row, ids } = await probe(doc, query, cwd, catalog);
      const page = await searchPage(mirror, query, cwd);
      assert.deepEqual(page.screens.P.hits.map(hit => hit.id), [...ids]);
      rows.push({ ...row, wire: await encode(page, query, row) });
    }
    const single = rows.filter(r => r.hits === 1), multiple = rows.filter(r => r.hits > 1);
    for (const [key, group] of Object.entries({ all: rows, single, multiple, empty: rows.filter(r => !r.hits) })) {
      assert.deepEqual(searchSummary(group), baseline.search[key]);
    }
    assert.deepEqual(readSummary(rows), baseline.read);
    assert.deepEqual(readSummary(multiple), baseline.read_multiple);
    assert.deepEqual(readSummary(rows.filter(r => r.open.targets > 1)), baseline.read_repeated_in_selected);
    return { all: summarize(rows), single: summarize(single), multiple: summarize(multiple) };
  } finally { doc.store.close(); mirror.store.close(); }
}
try {
  const sources = { M: await replay('M'), J: await replay('J') };
  console.log(JSON.stringify({ study: 'ENV-I2-controls', hashes, model_requests: 0, sources }, null, 2));
} finally { rmSync(cwd, { recursive: true, force: true }); }
