import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { base, cases, classify, digest, roles } from './k4-capture.mjs';

function example() {
  const bytes = Buffer.from('small synthetic result');
  const grant = { active: true, actor: 'local', project: 'synthetic', job: 'unit', path: '/fixture/item', revision: 'v1' };
  const meta = { agentId: grant.job, modifiedFiles: ['draft.patch'], untrackedFiles: ['rates/'] };
  const scope = { ...grant, grant, resource: 'worker', meta: structuredClone(meta), hash: digest(bytes), bytes: bytes.length };
  const row = { id: 'patch:unit', kind: 'patch', path: grant.path, hash: scope.hash, byte_length: bytes.length,
    revision: grant.revision, project_id: grant.project, meta };
  const view = { agentId: grant.job, resourceId: 'worker', status: 'completed',
    evidence: ['artifact:patch:unit'], artifacts: ['draft.patch', 'rates/', grant.path] };
  return { grant, row, view, scope, bytes };
}

test('T preserves porcelain labels without guessing filenames or patch validity', () => {
  const { grant, row, view, scope, bytes } = example();
  const old = structuredClone(view);
  const typed = classify(scope, grant, view, row, () => bytes);
  assert.deepEqual(typed.worktreeChanges, ['draft.patch', 'rates/']);
  assert.deepEqual(typed.artifacts, [grant.path]);
  assert.deepEqual(view, old);
  assert.deepEqual(roles(scope, view, row, bytes), {
    deniedBeforeRead: 20, deniedBeforeReturn: 7, inspectDelta: 20, waitDelta: 20,
  });
});

test('no registration, copied grant, reordered or stale view: no new fetch', () => {
  const { grant, row, view, scope } = example();
  const never = () => assert.fail('read before checking origin');
  assert.equal(classify(scope, grant, view, null, never), undefined);
  assert.equal(classify(scope, grant, view, { ...row, meta: null }, never), undefined);
  assert.equal(classify(scope, { ...grant }, view, row, never), undefined);
  assert.equal(classify(scope, grant, { ...view, artifacts: view.artifacts.toReversed() }, row, never), undefined);
  assert.equal(classify(scope, grant, { ...view, status: 'running' }, row, never), undefined);
});

test('correct bytes cannot override changes while reading', () => {
  for (const mutate of [e => e.grant.active = false, e => e.row.hash = 'other', e => e.row.meta.agentId = 'other',
    e => e.view.artifacts = [], e => e.view.evidence = [], e => e.view.resourceId = 'other']) {
    const e = example();
    let reads = 0;
    assert.equal(classify(e.scope, e.grant, e.view, e.row, () => { reads++; mutate(e); return e.bytes; }), undefined);
    assert.equal(reads, 1);
  }
});

const data = () => JSON.parse(readFileSync(new URL('../data/v1.10/k4.json', import.meta.url)));

test('published rows preserve all paths, including unchanged write and unavailable parent files', () => {
  const { rows, summary } = data();
  assert.deepEqual(rows.map(r => r.id), cases.map(c => c.id));
  const totals = { old: 0, same: 0, absent: 0 };
  for (const [i, { writes }] of cases.entries()) {
    const row = rows[i];
    const paths = Object.keys(writes);
    const changes = paths.filter(p => writes[p] !== base[p]);
    const parent = paths.map(p => !Object.hasOwn(base, p) ? 'absent' : writes[p] === base[p] ? 'same' : 'old');
    for (const kind of parent) totals[kind]++;
    assert.deepEqual(row.parent, parent);
    assert.equal(row.changed, changes.length);
    assert.equal(row.literal, changes.filter(p => row.labels.includes(p)).length);
    assert.equal(row.suffix, row.labels.filter(s => s.endsWith('.patch')).length + Number(!!changes.length));
    const read = Number(!!changes.length);
    assert.deepEqual(row.frames, [4 + paths.length + read, paths.length + 1, 3 + read]);
    assert.deepEqual(Object.keys(row.arms), read ? [...'NRLG'] : []);
    assert.equal(row.readEqual, read ? true : null);
  }
  assert.deepEqual(summary.parent, totals);
  assert.equal(summary.transports, rows.flatMap(r => r.frames).reduce((a, b) => a + b));
  assert.equal(summary.toolResults, summary.transports - 3 * rows.length);
});

test('aggregate exactness is stricter than command or business success', () => {
  const { rows, summary } = data();
  for (const arm of 'NRLG') {
    const out = rows.filter(r => r.changed).map(r => r.arms[arm]);
    const total = summary.totals[arm];
    assert.equal(total.bytes, out.reduce((s, r) => s + r.bytes, 0));
    assert.equal(total.checks, out.filter(r => r.check === 0).length);
    assert.equal(total.applies, out.filter(r => r.apply === 0).length);
    assert.equal(total.business, out.filter(r => r.business).length);
    assert.equal(total.exact, out.filter(r => r.exact).length);
    for (const r of out) {
      assert.equal(r.present, !r.missing.length);
      assert.equal(r.exact, r.present && !r.differing.length);
      if (r.exact) assert.ok(r.business);
      if (r.business) assert.equal(r.apply, 0);
      assert.equal(r.apply === null, r.check !== 0);
    }
  }
  const mixed = rows.find(r => r.id === 'nestedMix').arms;
  assert.equal(mixed.N.apply, 0);
  assert.deepEqual(mixed.N.missing, ['rates/day.txt', 'rates/night.txt']);
  assert.deepEqual(summary.totals.N, summary.totals.R);
  assert.deepEqual([...'NRLG'].map(k => summary.totals[k].exact), [1, 1, 3, 16]);
});
