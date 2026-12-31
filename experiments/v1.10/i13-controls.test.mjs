import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const load = name => JSON.parse(readFileSync(new URL(`../data/v1.10/${name}.json`, import.meta.url)));
const main = load('i13'), controls = load('i13-controls');
const { rows } = controls;
const pairs = rows.map((r, i) => ({ r, primary: main.rows[i] }));
const forks = rows.filter(r => r.branch);
const sum = xs => xs.reduce((a, b) => a+b, 0);
const slots = arm => pairs.flatMap(({ r, primary }) =>
  r.slots[arm].map(i => primary.frames[r.truth.indexOf(i)]));

test('retrospective records bind the original packet and retain no source addresses or file contents', () => {
  assert.equal(rows.length, 44);
  assert.ok(controls.verified_files && !controls.model_requests && !controls.production_change);
  for (const [path, digest] of Object.entries(controls.hashes)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL('../../' + path, import.meta.url))).digest('hex'), digest);
  }
  assert.doesNotMatch(JSON.stringify(controls), /thistle|source\.txt|local-left|local-right|local-menu|\.invalid|responseId|parentSession/);
  for (const { r, primary } of pairs) {
    assert.equal(r.name, primary.name);
    assert.equal(r.selection, primary.selection);
    assert.equal(r.truth.length, primary.frames.length);
    assert.equal(r.stats.assistants, primary.frames.length + primary.local.length);
  }
});

test('all assistants include a local route refusal; the non-virtual file slice finds all dispatches here', () => {
  assert.equal(slots('F').length, 60);
  assert.equal(slots('F').filter(x => !x).length, 1);
  assert.equal(slots('K').length, 59);
  for (const r of rows) assert.deepEqual(r.slots.K, r.truth);
  const rejected = rows.find(r => r.name === 'noRoute');
  assert.deepEqual(rejected.slots, { F: [0], K: [], P: [], S: [] });
});

test('projection loses eight failed attempts, despite identical positive totals in every project', () => {
  assert.equal(slots('P').length, 51);
  const omitted = [];
  for (const { r, primary } of pairs) {
    const visible = r.slots.P.map(i => primary.frames[r.truth.indexOf(i)]);
    assert.equal(sum(visible.map(f => f.total ?? 0)), r.stats.total);
    for (const f of primary.frames) if (!visible.includes(f)) {
      assert.ok(['agent', 'both'].includes(r.name));
      omitted.push(f);
    }
  }
  assert.equal(omitted.length, 8);
  assert.ok(omitted.every(f => f.stop === 'error' && f.total === null));
});

test('using successful replies alone drops the three metered failures as well', () => {
  assert.equal(slots('S').length, 36);
  assert.equal(sum(slots('S').map(f => f.total ?? 0)), 528);
  assert.equal(sum(slots('K').map(f => f.total ?? 0)), 576);
  assert.equal(slots('K').filter(f => f.stop === 'error' && f.total === 16).length, 3);
});

test('native group totals can agree without showing that some evidence is missing', () => {
  let mixed = 0, unknownOnly = 0;
  for (const { r, primary } of pairs) {
    const groups = {};
    for (const f of primary.frames) if (f.total !== null) groups[f.actual] = (groups[f.actual] ?? 0) + f.total;
    assert.deepEqual(groups, r.stats.by);
    assert.equal(sum(Object.values(groups)), r.stats.total);
    if (primary.frames.some(f => f.total === null)) {
      if (r.stats.total) mixed++;
      else unknownOnly++;
    }
  }
  assert.equal(mixed, 8);
  assert.equal(unknownOnly, 15);
  assert.equal(rows.filter(r => !Object.keys(r.stats.by).length).length, 16);
});

test('branch movement changes visible messages, not file statistics; extracting creates no new work', () => {
  assert.equal(forks.length, 16);
  for (const { r, primary } of pairs.filter(({ r }) => r.branch)) {
    assert.equal(r.branch.moved, 2);
    assert.equal(r.branch.visible, 1);
    assert.equal(r.branch.copied.assistants, 1);
    assert.equal(r.branch.copied.total, primary.frames[0].total ?? 0);
  }
  assert.equal(sum(forks.map(r => r.branch.copied.total)), 128);
  assert.equal(forks.filter(r => !r.branch.copied.total).length, 8);
});

test('same response projection can occur on two genuine dispatches too', () => {
  const again = rows.filter(r => r.name === 'again');
  assert.deepEqual(again.map(r => r.selection), ['P', 'VA', 'VB', 'VX']);
  assert.deepEqual(again.map(r => r.same), [true, true, true, false]);
  for (const r of again) {
    assert.deepEqual(r.truth, [0, 1]);
    assert.equal(r.stats.total, 32);
  }
});
