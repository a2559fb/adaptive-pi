import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fixture, replay, arms } from './i1-replay.mjs';
import { synthetic, controls, sections, layouts } from './i1-samples.mjs';
import { screen, summarize } from './i1-score.mjs';

const repo = resolve(import.meta.dirname, '../..');
const ref = '17e09489e47a4950a84ac668658cf276aa16aba2';
const plan = 'docs/v1.10-env-i1-plan.md';
const sha = content => createHash('sha256').update(content).digest('hex');
const hashes = Object.fromEntries([plan, 'package-lock.json', ...['audit_i1', 'i1-display', 'i1-replay', 'i1-samples', 'i1-score']
  .map(file => `experiments/v1.10/${file}.mjs`)].map(path => [path, sha(readFileSync(join(repo, path)))]));
assert.equal(hashes[plan], '6f990dbe5e300486859fa72a2db72038cafccdddf38a91e08282ae9e83b264f1');
assert.equal(JSON.parse(readFileSync(join(repo, 'node_modules/@earendil-works/pi-coding-agent/package.json'))).version, '1.10.0');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8',
  env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
git('diff', '--quiet', ref, '--', 'src', 'package.json', 'package-lock.json');
assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'src'), '');
const cwd = mkdtempSync(join(tmpdir(), 'i1-'));

async function run(source, body, samples) {
  const doc = fixture(source, body);
  try {
    const rows = [];
    for (const sample of samples) rows.push(await replay(doc, sample, cwd));
    return rows;
  } finally { doc.store.close(); }
}

async function syntheticBatch(source) {
  const rows = [];
  const breakdown = {};
  for (const sample of synthetic()) {
    const [r] = await run(source, sample.body, [sample]);
    assert.ok(r.hit && r.same_body && r.eligible && r.F.complete && !r.F.old_only);
    rows.push(r);
    (breakdown[sample.layout] ??= []).push(r);
  }
  assert.equal(rows.length, 48);
  const by_layout = {};
  for (const name of Object.keys(layouts)) {
    assert.equal(breakdown[name].length, 6);
    by_layout[name] = Object.fromEntries(arms.map(arm => [arm, {
      complete: breakdown[name].filter(r => r[arm].complete).length,
      old_only: breakdown[name].filter(r => r[arm].old_only).length,
    }]));
  }
  return { synthetic: summarize(rows), by_layout };
}

async function controlBatch(source) {
  const outcome = {};
  for (const sample of controls) {
    const [r] = await run(source, sample.body, [sample]);
    const clipped = sample.layout === 'outside_journal';
    assert.equal(r.hit, sample.layout !== 'absent' && !(clipped && source === 'J'));
    assert.equal(!!r.eligible, clipped && source === 'M');
    if (r.hit && !r.eligible) {
      assert.deepEqual(r.W, r.P);
      assert.deepEqual(r.S, r.P);
    }
    outcome[sample.layout] = { hit: r.hit, location: !!r.eligible };
  }
  return outcome;
}

async function corpusBatch(source) {
  const all = [];
  const files = {};
  for (const path of ['DESIGN.md', 'README.md', 'docs/v1.9-plan.md']) {
    const text = git('show', `${ref}:${path}`);
    const candidates = sections(text);
    const rows = [];
    for (const { body, queries } of candidates) {
      if (!queries.length) continue;
      const block = await run(source, body, queries.map(query => ({ body, query })));
      rows.push(...block);
    }
    const counts = summarize(rows);
    files[path] = { sha256: sha(text), length_eligible_sections: candidates.length,
      sampled_sections: candidates.filter(c => c.queries.length).length, searches: rows.length,
      misses: counts.misses, normalized_or_clipped: counts.normalized_or_clipped,
      by_arm: Object.fromEntries(arms.map(a => [a, { first: counts[a].first.visible, neighborhood: counts[a].neighborhood.visible,
        bytes: counts[a].bytes }])) };
    all.push(...rows);
  }
  return { documents: summarize(all), files };
}

try {
  const sources = {};
  for (const source of ['M', 'J']) {
    sources[source] = { controls: await controlBatch(source), ...await syntheticBatch(source), ...await corpusBatch(source) };
  }
  assert.equal(sources.M.documents.searches, sources.J.documents.searches);
  const decisions = Object.fromEntries(['W', 'S', 'R2', 'R8'].map(a => [a, screen(sources, a)]));
  console.log(JSON.stringify({ study: 'ENV-I1', reference: ref, hashes, model_requests: 0, production_change: false,
    natural_tasks: 0, sources, decisions }, null, 2));
} finally { rmSync(cwd, { recursive: true, force: true }); }
