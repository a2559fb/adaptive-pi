import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { blank, matches, preselect, view } from './i7-lookup.mjs';
import { digest, inventory, makeWorld, terms } from './i7-samples.mjs';
import { measure } from './i7-measure.mjs';

const archive = JSON.parse(readFileSync(new URL('../data/v1.10/i7.json', import.meta.url)));
function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'i7-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function fixture(t) {
  const { scope } = makeWorld(temp(t), 0);
  const state = { actor: structuredClone(scope), now: 100, allow: () => true, cancelled: false };
  const api = () => view(scope, () => state);
  return { scope, state, api, ...api() };
}

test('fresh random SDK entries reproduce all small-history counts and guards', async t => {
  const { data } = await measure(temp(t), 0);
  assert.deepEqual(data, archive.worlds[0]);
  assert.equal(data.guards.changes.length * data.guards.arms * data.guards.stages, 300);
});
test('literal match must fit entirely in an effective user text block', () => {
  assert.equal(matches({ role: 'assistant', blocks: [terms.A] }, terms.A), false);
  assert.equal(matches({ role: 'user', blocks: ['radio', 'signal'] }, terms.D), false);
  assert.equal(matches({ role: 'user', blocks: ['radio\nsignal'] }, terms.D), true);
  assert.equal(matches({ role: 'user', blocks: ['Radio\nsignal'] }, terms.D), false);
});
test('JSON literal newline and Unicode escapes are two distinct negative controls', () => {
  const encoded = JSON.stringify(terms.D);
  const alternative = '"\\u006fpalharbor"';
  assert.equal(JSON.parse(alternative), terms.A);
  assert.ok(!preselect(encoded, terms.D, 'R') && preselect(encoded, terms.D, 'E'));
  assert.ok(!preselect(alternative, terms.A, 'E') && preselect(alternative, terms.A, 'G'));
  assert.equal(preselect(alternative, terms.none, 'G'), true);
});
test('preserve repetitions and both authorized successors of a shared user', async t => {
  const { search, open } = fixture(t);
  const [refs] = await search([terms.A], 'P', blank());
  const packets = refs.map(r => open(r));
  assert.equal(refs.length, 8);
  assert.equal(new Set(refs.map(r => r.session)).size, 6);
  const pairs = refs.flatMap((r, i) => refs.slice(i+1).filter(other => other.session === r.session && other.entry === r.entry)
    .map(other => [r, other]));
  assert.equal(pairs.length, 1);
  const [[a, b]] = pairs;
  assert.notEqual(a.end, b.end);
  assert.deepEqual([open(a)[2].blocks, open(b)[2].blocks], [['left'], ['right']]);
  assert.equal(packets.filter(p => p[2] === null).length, 1);
  assert.ok(packets.every(p => p[1].blocks[0] === terms.A));
});
test('native listing cannot exclude a match introduced by a context edit', async t => {
  const { search, open } = fixture(t);
  const [visible] = await search([terms.B], 'P', blank());
  assert.equal(visible.length, 1);
  assert.deepEqual(open(visible[0])[1].blocks, [terms.B]);
  const [filtered] = await search([terms.B], 'N', blank());
  assert.deepEqual(filtered, []);
});
test('a negative search is different from denial and leaves the file inventory intact', async t => {
  const { scope, state, search } = fixture(t);
  const before = inventory(scope.dir);
  assert.deepEqual(await search([terms.none], 'G', blank()), [[]]);
  state.cancelled = true;
  const meter = blank();
  assert.equal(await search([terms.none], 'G', meter), undefined);
  assert.deepEqual(meter, blank());
  assert.deepEqual(inventory(scope.dir), before);
});
test('opening is scoped, reauthorized and does not fall back to a copied reference', async t => {
  const { state, api, search, open } = fixture(t);
  const [[ref]] = await search([terms.D], 'P', blank());
  assert.equal(open({ ...ref }), undefined);
  assert.equal(api().open(ref), undefined);
  assert.ok(open(ref));
  assert.equal(open(ref, blank(), () => { state.actor.acl++; }), undefined);
  assert.equal(open(ref), undefined);
});
test('missing file does not turn into an empty search or a replacement session', async t => {
  const { scope, search, open } = fixture(t);
  const [[ref]] = await search([terms.D], 'P', blank());
  const target = scope.files.find(f => f.session === ref.session);
  unlinkSync(target.file);
  const afterDelete = inventory(scope.dir);
  assert.equal(open(ref), undefined);
  assert.equal(await search([terms.D], 'P', blank()), undefined);
  assert.deepEqual(inventory(scope.dir), afterDelete);
});
test('fewer parsed rows do not imply fewer scanned bytes', () => {
  for (const run of archive.worlds) {
    const filtered = run.rows.map(r => r.methods.G);
    assert.equal(filtered.reduce((s, r) => s + r.bytes, 0), run.all.bytes);
    assert.ok(filtered.reduce((s, r) => s + r.parseBytes, 0) < run.all.parseBytes);
    assert.equal(run.all.bytes, run.batch.bytes * 5);
    assert.ok(run.opens.bytes > run.batch.bytes);
    assert.ok(run.twins.every(pair => pair.equalInputs && !pair.identicalOrigin));
  }
});
test('raw verification proof is not part of the public artifact; bound inputs still match', () => {
  for (const [path, expected] of Object.entries(archive.hashes)) {
    assert.equal(digest(readFileSync(new URL('../../' + path, import.meta.url))), expected);
  }
  assert.doesNotMatch(JSON.stringify(archive.worlds), /opalharbor|sageforest|[0-9a-f]{8}-|\.jsonl|"proof"|"checks"/i);
  assert.equal(archive.model_requests, 0);
  assert.equal(archive.production_change, false);
});
