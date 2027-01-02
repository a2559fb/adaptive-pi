import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { sample, controls } from './k6-controls.mjs';
import { projects } from './k6-fixture.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'k6-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('K6 refuses identical linked files and aliased binding records in a local fixture', t => {
  // Only local records, no SDK processes. The offline SDK workers never receive extra fs permissions.
  for (const hard of [false, true]) for (const ticket of [false, true]) {
    const dir = temp(t);
    const { permits: [a, b], resolve } = sample(dir);
    const target = ticket ? join(dir, a.file) : a.path;
    if (hard) linkSync(target, join(dir, 'alias'));
    else {
      unlinkSync(target);
      symlinkSync(ticket ? join(dir, b.file) : b.path, target);
    }
    assert.throws(() => resolve(a.path), { message: 'unavailable' });
  }
});

test('K6 no fallback on missing, repeated, guessed, wrong-kind or unrelated references', t => {
  const c = sample(temp(t));
  const id = 'patch:' + c.permits[0].source.agent;
  for (const ref of ['', 'artifact:artifact:' + id, ' ' + id, id.slice(6), 'other:' + id, id + '/..']) {
    assert.throws(() => c.resolve(ref), { message: 'unavailable' });
  }
  assert.equal(c.stats.loads, 0);
  assert.equal(c.stats.bodies, 0);
});

test('K6 content does not confer rights to a different job', t => {
  const { permits: [a, b], guard, resolve } = sample(temp(t));
  assert.deepEqual(readFileSync(a.path), readFileSync(b.path));
  resolve(a.path);
  guard.result(a.path, 'local\n');
  assert.throws(() => guard.result(b.path, 'local\n'), { message: 'unavailable' });
});

test('K6 rejects changes to an already opened ticket before read or replay', t => {
  const dir = temp(t);
  const { permits: [a], guard, resolve } = sample(dir);
  resolve('patch:' + a.source.agent);
  guard.check();
  writeFileSync(join(dir, a.file), '{}');
  assert.throws(() => guard.result(a.path, 'local\n'), { message: 'unavailable' });
  assert.throws(() => guard.check(), { message: 'unavailable' });
});

test('K6 passive rows agree even when a provider decision differs; every negative rejects', t => {
  const { equalRows, allowed, rejected } = controls(temp(t));
  assert.ok(equalRows);
  assert.deepEqual(allowed, [true, false]);
  assert.equal(Object.keys(rejected).length, 23);
  assert.deepEqual(rejected.wrongTarget, [0, 0]);
  assert.deepEqual(rejected.inRead, [1, 0]);
  assert.deepEqual(rejected.replay, [1, 1]);
});

const saved = () => JSON.parse(readFileSync(new URL('../data/v1.10/k6.json', import.meta.url)));
const sum = a => a.reduce((x, y) => x+y, 0);

test('K6 counted every requested job in order, not just distinct hashes or addresses', () => {
  const { sources, rows, summary } = saved();
  assert.deepEqual(sources[0], sources[2]);
  assert.notDeepEqual(sources[0], sources[1]);
  assert.equal(rows.length, projects.length);
  for (const [j, r] of rows.entries()) {
    const { layout, indexed, arm } = projects[j];
    assert.equal(layout, r.layout);
    assert.equal(arm, r.arm);
    assert.equal(indexed, r.indexed);
    assert.equal(r.registered, indexed ? 3 : 0);
    for (const stage of r.stages) {
      assert.deepEqual(stage.readCounts.slice(4), [0, 1]);
      assert.equal(stage.forms[5], 'F');
      assert.equal(stage.loads[5], 0);
      assert.equal(stage.delivered[2], true);
      assert.equal(stage.delivered[3], stage.forms[3] === 'XXX' && stage.readCounts[3] === 3);
      if (arm === 'B') assert.deepEqual(stage.proof, [5, 5, 5, 33, 2, 0]);
    }
  }
  const reads = sum(rows.flatMap(r => r.stages.map(s => sum(s.readCounts))));
  assert.equal(summary.receiverChecks, reads-24);
  assert.equal(summary.readerFrames, reads + summary.readers);
  assert.equal(summary.transports, summary.rootFrames + summary.workerFrames + summary.readerFrames);
  assert.equal(summary.transports-summary.actions, summary.roots + summary.writers + summary.readers);
});

test('K6 counts normalized reference lines again on every actual continuation', () => {
  const { rows, summary } = saved();
  for (const [i, phase] of ['same', 'restart'].entries()) for (const arm of 'NSB') {
    const states = rows.filter(r => r.arm === arm).map(r => r.stages[i]);
    assert.equal(states.length, 4);
    const table = summary.stages[phase][arm];
    assert.equal(table.delivered, sum(states.flatMap(s => s.delivered.map(Number))));
    assert.equal(table.objects, sum(states.flatMap(s => s.readCounts.slice(0, 4))));
    for (const s of states) {
      const lengths = { E: 51, I: 42, F: 51, P: 48, X: 100 };
      for (const [j, codes] of s.forms.entries()) {
        const one = sum([...codes].map(code => 2 + lengths[code])) + (codes.length-1)*2;
        assert.equal(s.lines[j], one*(1 + s.readCounts[j]));
      }
    }
  }
});

test('K6 batch is not cheaper for one file; the large cases cross the registered process threshold', () => {
  const { scales } = saved();
  assert.deepEqual(scales.map(r => r.n), [0, 1, 4, 16, 64]);
  for (const r of scales) {
    assert.deepEqual(r.exact, [true, true]);
    assert.deepEqual(r.git, [3+r.n, r.n ? 6 : 3]);
    assert.equal(r.scratch[0] === 0, r.n === 0);
    if (r.n >= 16) assert.ok(2*r.git[1] <= r.git[0]);
  }
  assert.deepEqual(scales[2].rejected, [['failure', 5], ['revoked', 5]]);
});
