import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fact, derived, R, K } from './i9-views.mjs';
import { label, projectViews, recipients, schedule, summaryBody, tail } from './i10-views.mjs';

const data = JSON.parse(readFileSync(new URL('../data/v1.10/i10.json', import.meta.url)));
const primary = data.rows.filter(r => [0, 1, 7].includes(r.seed % 18));
const controls = data.rows.filter(r => !primary.includes(r));
const virtual = data.rows.filter(r => r.selection.startsWith('V'));
const phases = ['ordinary', 'compact'];
const text = text => ({ type: 'text', text });
function sample() {
  const details = { record: { id: R, content: fact }, links: [], revisions: [] };
  const raw = [{ role: 'assistant', content: [{ type: 'toolCall', name: 'memory_read', id: 'one', arguments: { id: R } }] },
    { role: 'toolResult', toolName: 'memory_read', toolCallId: 'one', details, isError: false,
      content: [text(JSON.stringify(details))] }, { role: 'user', content: [text(tail)] }];
  const current = { A: { read: () => details }, B: { read: () => undefined } };
  return { current, state: { raw, native: raw, stream: raw, selection: 'VA', actual: 'B', last: 'A' } };
}
function errors(phase, arm, rows = primary) {
  let over = 0, lost = 0;
  for (const r of rows) {
    const allowed = r.seed % 18 !== 7 && r[phase].actual === 'A';
    const expected = r.seed % 18 === 0 ? 2 : 3;
    const seen = r[phase].scores[arm];
    if (allowed && seen.length < expected) lost++;
    if (!allowed && seen.length) over++;
  }
  return [over, lost];
}

test('the original 12 cuts each have both direct controls and the full crossed virtual schedule', () => {
  assert.equal(data.rows.length, 120);
  assert.equal(virtual.length, 96);
  assert.equal(virtual.filter(r => r.ordinary.actual !== r.compact.actual).length, 48);
  for (const seed of [0, 1, 3, 4, 5, 7, 18, 19, 21, 22, 23, 25]) {
    assert.deepEqual(data.rows.filter(r => r.seed === seed).map(r => ({ selection: r.selection,
      ordinary: r.ordinary.actual, compact: r.compact.actual })), schedule());
  }
});
test('ordinary routing precedes context, manual summary routing follows preparation', () => {
  for (const r of virtual) {
    assert.deepEqual(r.ordinary.order, ['route', 'context', 'filtered', 'stream']);
    assert.deepEqual(r.compact.order, ['prepare', 'route', 'stream']);
    assert.equal(r.ordinary.last, 'A');
    assert.equal(r.compact.last, r.ordinary.actual);
  }
});
test('the local router sees the retained tail, not just the material to be summarized', () => {
  for (const r of data.rows) {
    for (const phase of phases) {
      assert.equal(r[phase].routeTail, virtual.includes(r) ? true : null);
      assert.equal(r[phase].inputTail, phase === 'ordinary');
    }
  }
});
test('selected identity can both over-disclose and over-filter with the optional native read check', () => {
  const active = virtual.filter(r => r.seed === 18);
  assert.deepEqual(errors('ordinary', 'N', active), [2, 2]);
  assert.deepEqual(errors('ordinary', 'P', active), [0, 0]);
  assert.deepEqual(errors('compact', 'N', active), [4, 0]);
});
test('direct and virtual results are stratified; a conservative intersection loses allowed reads', () => {
  assert.equal(primary.length, 60);
  const direct = primary.filter(r => r.selection.length === 1);
  for (const phase of phases) {
    assert.deepEqual(errors(phase, 'L', direct), [0, 0]);
    assert.deepEqual(errors(phase, 'L'), [8, 8]);
    assert.deepEqual(errors(phase, 'I'), [0, 16]);
    assert.deepEqual(errors(phase, 'P'), [0, 0]);
  }
  assert.deepEqual(errors('ordinary', 'H'), [20, 0]);
  assert.deepEqual(errors('compact', 'H'), [8, 8]);
  assert.deepEqual(errors('ordinary', 'N'), [37, 4]);
  assert.deepEqual(errors('compact', 'N'), [40, 0]);
});
test('physical routing cannot restore a deleted source, even for its former reader', () => {
  for (const r of primary.filter(r => r.seed % 18 === 7)) for (const phase of phases) {
    for (const arm of 'LHIP') assert.deepEqual(r[phase].scores[arm], []);
    assert.ok(r[phase].scores.N.includes('hit'));
  }
});
test('structured replay leaves derived and summary copies but adds nothing to clean summaries', () => {
  assert.equal(controls.length, 60);
  for (const phase of phases) {
    const denied = controls.filter(r => r[phase].actual === 'B');
    for (const [seed, expected] of [[3, ['derived']], [4, ['summary']], [5, []]]) {
      const group = denied.filter(r => r.seed % 18 === seed);
      assert.equal(group.length, 10);
      for (const row of group) assert.deepEqual(row[phase].scores.P, expected);
    }
  }
});
test('no selection, previous reply or route may stand in for an unknown actual recipient', () => {
  assert.deepEqual(recipients('VA', 'A', 'B'), { L: 'A', H: 'A', I: 'AB', P: 'B' });
  assert.throws(() => label('elsewhere'));
  for (const args of [['VA', 'A', undefined], ['V', 'A', 'B'], ['A', 'B', 'B'], ['VB', undefined, 'A']]) {
    assert.throws(() => recipients(...args));
  }
});
test('use the original source for each decision, not a mutated earlier view', () => {
  const { state, current } = sample();
  const original = structuredClone(state.raw);
  const scores = projectViews('ordinary', state, current).scores;
  assert.deepEqual(scores.P, []);
  assert.deepEqual(scores.I, []);
  assert.deepEqual(scores.L, ['argument', 'read']);
  state.actual = 'A';
  assert.deepEqual(projectViews('ordinary', state, current).scores.P, ['argument', 'read']);
  assert.deepEqual(state.raw, original);
});
test('fail on missing legal text, stale authorized values and mismatched output at the boundary', () => {
  for (const change of [({ state }) => { state.native = state.raw.slice(0, -1); },
    ({ state }) => { state.stream = state.raw.slice(2); },
    ({ current }) => { current.A.read = () => ({ record: { id: R, content: 'changed' } }); }]) {
    const fixture = sample();
    change(fixture);
    assert.throws(() => projectViews('ordinary', fixture.state, fixture.current));
  }
});
test('the previous summary is separate from summarized conversation text', () => {
  const body = summaryBody([{ role: 'user', content: 'public' }], fact);
  assert.ok(!body.split('</conversation>')[0].includes(fact));
  assert.ok(body.includes(`<previous-summary>\n${fact}\n</previous-summary>`));
});
test('retention refuses an existing directory and a destination in the public repository', t => {
  const dir = mkdtempSync(join(tmpdir(), 'i10-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [dest, pattern] of [[dir, /refuse to reuse/], [join(import.meta.dirname, 'denied'), /no retention in a project/]]) {
    const r = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', join(import.meta.dirname, 'audit_i10.mjs'),
      '--retain', dest], { encoding: 'utf8', env: { HOME: dir, TMPDIR: dir, PI_OFFLINE: '1' } });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, pattern);
  }
  assert.deepEqual(readdirSync(dir), []);
});
test('the archive contains no synthetic texts, internal providers, paths or credential fields', () => {
  assert.ok(data.verified_files && !data.production_change && data.providerCalls === 0 && data.model_requests === 0);
  const packet = JSON.stringify(data);
  for (const secret of [R, K, fact, derived, tail, 'fixturefirst', 'fixturesecond', 'apiKey', 'ordinary.txt']) {
    assert.ok(!packet.includes(secret));
  }
  for (const [path, digest] of Object.entries(data.hashes)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL('../../' + path, import.meta.url))).digest('hex'), digest);
  }
});
