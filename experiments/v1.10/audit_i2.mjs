import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { reader } from './i1-replay.mjs';
import { sections, synthetic } from './i1-samples.mjs';
import { collection, matches } from './i2-access.mjs';
import { probe, searchSummary, readSummary, decide } from './i2-measure.mjs';

const repo = resolve(import.meta.dirname, '../..');
const read = path => readFileSync(join(repo, path));
const sha = input => createHash('sha256').update(input).digest('hex');
const plan = 'docs/v1.10-env-i2-plan.md';
const first = 'experiments/data/v1.10/i1.json';
const controls = 'experiments/data/v1.10/i1-controls.json';
const paths = [plan, first, controls, ...['i2-access', 'i2-measure', 'audit_i2'].map(n => `experiments/v1.10/${n}.mjs`)];
const hashes = Object.fromEntries(paths.map(path => [path, sha(read(path))]));
assert.equal(hashes[plan], '8fcab3c3242f0b3762551c8f1cae772540523447098ebb90d8634fb5feb37666');
assert.equal(hashes[first], '4b8f01f5469044c3d2184c02ff7b6784833398ffa22e461b618c0d9c75671144');
assert.equal(hashes[controls], 'd2f9eb8b7fef75acdc6653df02989c2c8d433ce4d9c0757296f022215d71e60d');
const previous = JSON.parse(read(first));
for (const [path, hash] of Object.entries(previous.hashes)) assert.equal(sha(read(path)), hash);
assert.equal(JSON.parse(read('node_modules/@earendil-works/pi-coding-agent/package.json')).version, '1.10.0');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8',
  env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
git('diff', '--quiet', previous.reference, '--', 'src', 'package.json', 'package-lock.json');
assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
const items = ['DESIGN.md', 'README.md', 'docs/v1.9-plan.md'].flatMap(path => {
  const text = git('show', `${previous.reference}:${path}`);
  assert.equal(sha(text), previous.sources.M.files[path].sha256);
  return sections(text);
});
assert.equal(items.length, 39);
const bodies = items.map(i => i.body);
const queries = [...new Set(items.flatMap(i => i.queries))];
const cwd = mkdtempSync(join(tmpdir(), 'i2-'));

function tally() { return { total: 0, primary: 0, expanded: 0, expanded_only: 0, primary_only: 0, neither: 0 }; }
function update(group, p, e) {
  group.total++;
  group.primary += Number(p);
  group.expanded += Number(e);
  if (!p && e) group.expanded_only++;
  if (p && !e) group.primary_only++;
  if (!p && !e) group.neither++;
}
async function pooled(source) {
  const doc = collection(source, bodies);
  const expanded = collection(source, bodies);
  try {
    assert.deepEqual(doc.ids, expanded.ids);
    const catalog = new Map(doc.ids.map((id, i) => [id, bodies[i]]));
    const rows = [];
    const anchors = tally(), repeated = tally(), literal = tally();
    let expandedHits = 0;
    for (const query of queries) {
      const { row, ids } = await probe(doc, query, cwd, catalog);
      const wide = await expanded.invoke('memory_search', { query, limit: 50 });
      const other = new Set(wide.data.hits.map(h => h.id));
      assert.equal(other.size, wide.data.hits.length);
      for (const hit of wide.data.hits) {
        assert.equal(expanded.retrieval.read(hit.id, reader).record.content, catalog.get(hit.id));
      }
      expandedHits += other.size;
      rows.push(row);
      for (const [i, { body, queries: terms }] of items.entries()) {
        const n = matches(body, query).length;
        const p = ids.has(doc.ids[i]), e = other.has(doc.ids[i]);
        if (n) update(literal, p, e);
        if (!terms.includes(query)) continue;
        assert.ok(n);
        update(anchors, p, e);
        if (n > 1) update(repeated, p, e);
      }
    }
    const all = searchSummary(rows);
    assert.equal(literal.primary, all.exact);
    assert.equal(anchors.total, 397);
    assert.equal(repeated.total, 59);
    return {
      diagnostic: { expandedHits, anchors, repeated, literal },
      search: { all, empty: searchSummary(rows.filter(r => !r.hits)), single: searchSummary(rows.filter(r => r.hits === 1)),
        multiple: searchSummary(rows.filter(r => r.hits > 1)) },
      read: readSummary(rows),
      read_multiple: readSummary(rows.filter(r => r.hits > 1)),
      read_repeated_in_selected: readSummary(rows.filter(r => r.open?.targets > 1)),
    };
  } finally { doc.store.close(); expanded.store.close(); }
}

async function pressure(source) {
  const result = {};
  let n = 0;
  for (const sample of synthetic()) {
    const doc = collection(source, [sample.body]);
    try {
      const { row } = await probe(doc, sample.query, cwd, new Map([[doc.id, sample.body]]));
      const views = row.open.visible;
      const complete = lines => sample.required.every(i => lines.has(i));
      const old = lines => sample.conflict && lines.has(27) && !complete(lines);
      assert.deepEqual(views.P, views.N);
      for (const [name, lines] of Object.entries(views)) {
        const arm = result[name] ??= { complete: 0, lost: 0, old_only: 0, new_old_only: 0, missed_layouts: [] };
        arm.complete += Number(complete(lines));
        arm.lost += Number(complete(views.P) && !complete(lines));
        arm.old_only += Number(old(lines));
        arm.new_old_only += Number(old(lines) && !old(views.P));
        if (!complete(lines) && !arm.missed_layouts.includes(sample.layout)) arm.missed_layouts.push(sample.layout);
      }
      n++;
    } finally { doc.store.close(); }
  }
  assert.equal(n, 48);
  assert.equal(result.P.complete, previous.sources[source].synthetic.P.complete.visible);
  assert.equal(result.P.old_only, previous.sources[source].synthetic.P.old_only.visible);
  assert.equal(result.D.complete, n);
  return result;
}

try {
  const sources = {};
  for (const source of ['M', 'J']) sources[source] = { ...await pooled(source), synthetic: await pressure(source) };
  const decision = decide(sources);
  assert.notEqual(decision.addressing, 'HOLD_INVALID');
  console.log(JSON.stringify({ study: 'ENV-I2', reference: previous.reference, hashes,
    model_requests: 0, new_tools: 0, production_change: false, natural_tasks: 0, sections: items.length,
    unique_queries: queries.length, sources, decision }, null, 2));
} finally { rmSync(cwd, { recursive: true, force: true }); }
