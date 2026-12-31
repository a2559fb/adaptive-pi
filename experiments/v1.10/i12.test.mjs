import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { arms, compare, deliveries, observer, scripts } from './i12-events.mjs';
import { marker, plain } from './i11-samples.mjs';

const read = name => JSON.parse(readFileSync(new URL(`../data/v1.10/${name}.json`, import.meta.url)));
const main = read('i12'), controls = read('i12-controls');
const row = (name, config = 'D') => main.rows.find(r => r.name === name && r.config === config);
const control = (name, id = 'VK') => controls.rows.find(r => r.name === name && r.selection + r.boundary === id);
const slot = (f, a) => f.slots[arms.indexOf(a)];
const sequence = r => r.frames.map(f => f.target).join('');

function fixture() {
  const user = () => ({ role: 'user', content: plain });
  const items = [user(), { role: 'assistant' }, user(), user()];
  const rows = items.map((message, i) => ({ id: `e${i}`, parentId: i ? `e${i-1}` : null, type: 'message', message }));
  const positions = rows.map(e => ({ entry: e.id, role: e.message.role }));
  const file = { cwd: 'w', session: 's', file: 'f', leaf: rows[1].id, rows, positions };
  const manager = {
    getCwd: () => file.cwd, getSessionId: () => file.session, getSessionFile: () => file.file,
    getLeafId: () => file.leaf, getEntry: id => file.rows.find(e => e.id === id),
    buildSessionProjection: () => ({ entries: file.positions.map(p => ({ sourceEntry: { id: p.entry }, messages: [{ role: p.role }] })) }),
  };
  const stage = observer();
  stage.start(manager);
  file.leaf = rows[3].id;
  return { stage, manager, file, items };
}

test('both packets bind clean inputs and exclude synthetic words, raw addresses and credentials', () => {
  for (const p of [main, controls]) {
    assert.ok(p.verified_files && !p.production_change && !p.natural_tasks && !p.model_requests);
    for (const [path, digest] of Object.entries(p.hashes)) {
      assert.equal(createHash('sha256').update(readFileSync(new URL('../../' + path, import.meta.url))).digest('hex'), digest);
    }
    const body = JSON.stringify(p);
    for (const s of [marker, plain, 'source.txt', 'fixture-only', 'fixture-call', 'trigger-fixture', 'sessionId', 'toolCallId']) {
      assert.ok(!body.includes(s));
    }
  }
  assert.deepEqual(main.rows.map(r => r.name + r.config), scripts.flatMap(n => [n + 'D', n + 'C']));
});
test('turn checkpoint returns occurrences, not unique strings; a consumed checkpoint cannot be reused', () => {
  const { manager, stage } = fixture();
  assert.deepEqual(stage.take(manager), ['e2', 'e3']);
  assert.equal(stage.take(manager), null);
  stage.start(manager);
  assert.throws(() => stage.start(manager), /overlapping/);
  assert.equal(stage.take(manager), null);
});
test('no guessing on missing, duplicated, reordered, mislabelled, cyclic or cross-branch positions', () => {
  for (const corrupt of [f => { f.leaf = 'miss'; }, f => { f.rows[2].parentId = 'e0'; },
    f => { f.rows[2].parentId = 'e3'; }, f => { f.rows[2].parentId = 'unknown'; },
    f => { f.positions[2].role = 'custom'; }, f => f.positions.reverse(), f => f.positions.push(f.positions[3]),
    f => { f.positions[3].entry = 'other'; }, ...['cwd', 'file', 'session'].map(k => f => { f[k] = 'different'; })]) {
    const { manager, file, stage } = fixture();
    corrupt(file);
    assert.equal(stage.take(manager), null);
  }
  const { manager, stage } = fixture();
  assert.equal(stage.take({ ...manager }), null);
  assert.throws(() => observer().start({ ...manager, getLeafId: () => null }), /anchor/);
});
test('cancellation or change before return never means a successful empty delivery', () => {
  for (const timing of ['before', 'during', 'advance']) {
    const { manager, file, stage } = fixture();
    const cancel = new AbortController();
    if (timing === 'before') cancel.abort();
    const project = manager.buildSessionProjection;
    manager.buildSessionProjection = () => {
      if (timing === 'advance') file.leaf = 'e0';
      else cancel.abort();
      return project();
    };
    assert.equal(stage.take(manager, cancel.signal), null);
    assert.throws(() => compare({}, [], [], null), /checkpoint/);
  }
});
test('truth requires unique finalized object identity even with identical earlier text', () => {
  const { items, file } = fixture();
  const d = deliveries();
  d.end(items[2], {});
  d.end(items[3], {});
  assert.deepEqual(d.flush(file.rows, file.positions), ['e2', 'e3']);
  d.end(items[3], {});
  assert.throws(() => d.flush(file.rows, file.positions), /reused/);
  d.end({ ...items[2] }, {});
  assert.throws(() => d.flush(file.rows, file.positions), /unique/);
  d.end(items[0], {});
  assert.throws(() => d.flush([...file.rows, file.rows[0]], file.positions), /unique/);
});
test('raw failed assistant still separates old and new despite the omission in the effective view', () => {
  const { file } = fixture();
  const positions = file.positions.filter(p => p.role !== 'assistant');
  const slots = compare({ messages: positions, reason: 'retry' }, positions, file.rows, ['e2', 'e3']);
  assert.deepEqual(slots.H, ['e2', 'e3']);
  assert.deepEqual(slots.N, ['e0', 'e2', 'e3']);
  assert.deepEqual(slots.B, []);
});
test('all 100 measured deliveries: H and T both exact, including all empty and multiple results', () => {
  for (const config of 'DC') {
    const fs = main.rows.filter(r => r.config === config).flatMap(r => r.frames);
    assert.deepEqual([0, 1, 2].map(n => fs.filter(f => f.delivered.length === n).length), [11, 36, 3]);
    for (const f of fs) {
      assert.deepEqual(slot(f, 'H'), f.delivered);
      assert.deepEqual(slot(f, 'T'), f.delivered);
    }
    assert.deepEqual(arms.map(a => main.totals[config].arms[a].exact), config === 'D' ? [35, 45, 47, 49, 50, 50] : [13, 23, 47, 49, 50, 50]);
  }
});
test('retry and delivery coexist; followUp instead waits until the retry finishes', () => {
  for (const config of 'DC') {
    const retry = row('retrySteer', config).frames[1];
    assert.equal(retry.reason, 'retry');
    assert.equal(retry.delivered.length, 1);
    assert.equal(slot(retry, 'N').length, 2);
    assert.deepEqual(slot(retry, 'B'), []);
    assert.deepEqual(row('retryFollow', config).frames.map(f => [f.reason, f.delivered.length]), [['user', 1], ['retry', 0], ['user', 1]]);
    assert.deepEqual(row('retry', config).frames[1].delivered, []);
  }
});
test('steering during setup, queue policy and drain order change which user positions travel together', () => {
  const groups = name => row(name).frames.map(f => f.delivered.map(i => f.view[i]).join(''));
  assert.deepEqual(groups('preSame'), ['AA']);
  assert.deepEqual(groups('preFollow'), ['A', 'B']);
  assert.deepEqual(groups('batch'), ['A', 'AB']);
  assert.deepEqual(groups('serial'), ['A', 'A', 'B']);
  assert.deepEqual(groups('reverse'), ['A', 'B', 'A']);
});
test('identical final views do not identify input path or dispatch cause', () => {
  assert.equal(main.pairs.length, 8);
  assert.ok(main.pairs.every(pair => pair.equal));
  assert.notEqual(row('plain').inputs, row('extension').inputs);
  assert.notEqual(row('steer').inputs, row('follow').inputs);
  assert.equal(row('custom').frames[0].reason, 'continuation');
  assert.equal(row('custom').frames[0].classified, 'X');
});
test('first selection persists across retry, steering and reopening without new classification', () => {
  for (const name of ['retry', 'retrySteer', 'again', 'reopen']) {
    assert.equal(sequence(row(name)), 'SS');
    assert.equal(sequence(row(name, 'C')), 'TT');
    assert.equal(row(name, 'C').frames[1].classified, null);
    assert.equal(row(name, 'C').frames[1].update, false);
  }
  assert.equal(main.rows.filter(r => r.outcome === 'stale').length, 12);
});
test('direct physical selection preserves the five action outcomes and all usage labels at both boundaries', () => {
  for (const id of ['PI', 'PK']) {
    const cases = controls.rows.filter(r => r.selection + r.boundary === id);
    assert.equal(cases.filter(r => r.action?.status === 'completed').length, 5);
    const frames = cases.flatMap(r => r.frames);
    assert.equal(frames.length, 12);
    assert.ok(frames.every(f => f.headers === Number(id === 'PK') && f.matched === 1));
    assert.equal(cases.flatMap(r => r.roots).reduce((n, r) => n + r.units, 0), 163);
  }
});
test('local provider vs agent stream is not an interchangeable virtual control', () => {
  const virtual = controls.rows.filter(r => r.selection === 'V');
  assert.equal(virtual.filter(r => r.boundary === 'I' && r.action?.status === 'rejected').length, 5);
  assert.equal(virtual.filter(r => r.boundary === 'K' && r.action?.status === 'completed').length, 5);
  const native = virtual.filter(r => r.boundary === 'K');
  assert.ok(native.flatMap(r => r.frames).every(f => f.headers === 1 && !f.matched));
  const roots = native.flatMap(r => r.roots);
  assert.equal(roots.filter(e => e.status === 'failed' && e.missing === 'retry').length, 6);
  assert.equal(roots.filter(e => e.status === 'cancelled' && e.missing === 'settled').length, 6);
  assert.ok(roots.every(e => e.resource === 'V' && e.incomplete && e.units === null));
});
test('even without a tool, the stored successful reply label is absent from the virtual root receipt', () => {
  const r = control('plain');
  assert.equal(r.action, null);
  assert.equal(r.frames[0].label, 13);
  assert.equal(r.roots[0].missing, 'settled');
  assert.equal(control('plain', 'VI').frames[0].matched, 1);
});
test('successful writes: the passive attachment alone changes the transition, not the continuation reason', () => {
  for (const n of ['write', 'writeNote', 'writeSteer', 'writeFollow']) assert.equal(control(n).action.written, true);
  assert.equal(sequence(control('write')), 'SL');
  assert.equal(sequence(control('writeNote')), 'SS');
  assert.equal(sequence(control('writeSteer')), 'SS');
  assert.equal(sequence(control('writeFollow')), 'SLL');
  for (const n of ['write', 'writeNote']) assert.equal(control(n).frames[1].reason, 'continuation');
});
