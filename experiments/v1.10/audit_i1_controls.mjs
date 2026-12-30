import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createReadTool } from '@earendil-works/pi-coding-agent';
import { covers, lineReference, linesOf } from './i1-display.mjs';
import { fixture, reader, replay, search } from './i1-replay.mjs';
import { sections } from './i1-samples.mjs';
import { summarize } from './i1-score.mjs';

const repo = resolve(import.meta.dirname, '../..');
const plan = 'docs/v1.10-env-i1-controls.md';
const prior = 'experiments/data/v1.10/i1.json';
const file = 'experiments/v1.10/audit_i1_controls.mjs';
const digest = data => createHash('sha256').update(data).digest('hex');
const read = path => readFileSync(join(repo, path));
const hashes = Object.fromEntries([plan, prior, file].map(path => [path, digest(read(path))]));
assert.equal(hashes[plan], '331a5e2524d7f78267aaa879f3506da98464b936b4c1d98edb80dcd5a8fb2b3d');
assert.equal(hashes[prior], '4b8f01f5469044c3d2184c02ff7b6784833398ffa22e461b618c0d9c75671144');
const original = JSON.parse(read(prior));
for (const [path, sha] of Object.entries(original.hashes)) assert.equal(digest(read(path)), sha);
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8',
  env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
git('diff', '--quiet', original.reference, '--', 'src', 'package.json', 'package-lock.json');
const cwd = mkdtempSync(join(tmpdir(), 'i1-controls-'));
const bytes = (args, text) => Buffer.byteLength(JSON.stringify({ name: 'read', arguments: args })) + Buffer.byteLength(text);

async function compare(sample, row, mirror) {
  const { body, query } = sample;
  assert.ok(row.eligible && row.same_body);
  const { current, packet } = await search(mirror, query);
  assert.equal(packet.bytes, row.P.bytes);
  assert.equal(current(reader), body);
  const ref = lineReference({ current, caller: () => reader, cwd, query, cap: mirror.cap });
  const { path, line } = ref.address;
  const verify = target => {
    assert.equal(target, resolve(cwd, path));
    assert.equal(current(reader), body);
  };
  const readAll = createReadTool(cwd, { operations: {
    async access(target) { verify(target); },
    async readFile(target) { verify(target); return Buffer.from(body); },
  } });
  const output = await readAll.execute('local', { path });
  assert.equal(output.content.length, 1);
  assert.equal(output.content[0].text, body);
  const common = row.P.bytes + row.address_cost;
  const D = { bytes: common + bytes({ path }, output.content[0].text) };
  const lines = linesOf(body);
  const occurrences = lines.filter(span => body.slice(...span).includes(query));
  assert.ok(occurrences.length && lines[line - 1][0] === occurrences[0][0]);
  const visible = spans => occurrences.filter(span => covers(spans, span)).length;
  const shown = { P: visible(row.P.spans), W: visible(row.W.spans), S: visible(row.S.spans),
    F: occurrences.length, D: occurrences.length };
  for (const radius of [2, 8]) {
    const offset = Math.max(1, line - radius);
    const args = { path, offset, limit: Math.min(line + radius, lines.length) - offset + 1 };
    const result = await ref.open(args);
    assert.equal(row[`R${radius}`].bytes, common + bytes(args, result.text));
    shown[`R${radius}`] = visible([...row.P.spans, result.span]);
  }
  assert.equal(current(reader), body);
  return { ...row, D, shown, occurrences: occurrences.length };
}

function totals(rows) {
  const bytes = Object.fromEntries(['F', 'D', 'R2', 'R8'].map(k => [k, rows.reduce((s, r) => s + r[k].bytes, 0)]));
  const repeated = rows.filter(r => r.occurrences >= 2);
  const coverage = {};
  for (const arm of ['P', 'W', 'S', 'F', 'D', 'R2', 'R8']) {
    coverage[arm] = { two: repeated.filter(r => r.shown[arm] >= 2).length,
      all: repeated.filter(r => r.shown[arm] === r.occurrences).length };
  }
  return { pairs: rows.length, bytes, heavier_than_D: {
    R2: rows.filter(r => r.R2.bytes > r.D.bytes).length, R8: rows.filter(r => r.R8.bytes > r.D.bytes).length,
  }, repeated: repeated.length, coverage };
}

async function replayFile(source, path, expected) {
  const text = git('show', `${original.reference}:${path}`);
  assert.equal(digest(text), expected.sha256);
  const rows = [];
  for (const { body, queries } of sections(text)) {
    if (!queries.length) continue;
    // Do not change the original query sequence or warm its diagnostic cache with the control.
    const doc = fixture(source, body);
    const mirror = fixture(source, body);
    try {
      for (const query of queries) {
        const sample = { body, query };
        rows.push(await compare(sample, await replay(doc, sample, cwd), mirror));
      }
    } finally { doc.store.close(); mirror.store.close(); }
  }
  assert.equal(rows.length, expected.searches);
  const measured = summarize(rows);
  for (const [arm, values] of Object.entries(expected.by_arm)) {
    assert.equal(measured[arm].bytes, values.bytes);
    assert.equal(measured[arm].first.visible, values.first);
    assert.equal(measured[arm].neighborhood.visible, values.neighborhood);
  }
  return rows;
}
try {
  const sources = {};
  for (const [source, baseline] of Object.entries(original.sources)) {
    const files = {};
    for (const [path, expected] of Object.entries(baseline.files)) files[path] = await replayFile(source, path, expected);
    const all = Object.values(files).flat();
    assert.deepEqual(summarize(all), baseline.documents);
    sources[source] = { total: totals(all), without_design: totals([...files['README.md'], ...files['docs/v1.9-plan.md']]),
      files: Object.fromEntries(Object.entries(files).map(([path, rows]) => [path, totals(rows)])) };
  }
  console.log(JSON.stringify({ study: 'ENV-I1-controls', hashes, model_requests: 0, sources }, null, 2));
} finally { rmSync(cwd, { recursive: true, force: true }); }
