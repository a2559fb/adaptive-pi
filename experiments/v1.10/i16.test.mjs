import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { schedule, sources, target, project } from './i16-project.mjs';
import { terminal } from './i16-flight.mjs';

const model = { provider: 'lab', id: target, api: 'openai-responses' };
const cases = JSON.parse(readFileSync(new URL('./i16-cases.json', import.meta.url))).cases;
const rows = schedule();
const pairs = rows.filter(r => r.arm === 'S');
function context(row, authorized = () => true) {
  const owner = {};
  return { owner, view: project(row, 'native', owner, authorized) };
}

test('six paired moves and two sufficient-current controls; balanced arm order', () => {
  assert.equal(rows.length, 28);
  assert.equal(new Set(rows.map(x => JSON.stringify(x))).size, rows.length);
  assert.equal(pairs.length, 14);
  assert.equal(rows.filter((x, i) => i%2 === 0 && x.arm === 'S').length, 7);
  assert.equal(new Set(cases.slice(0, 6).map(x => x.order)).size, 6);
  for (const row of pairs.filter(x => x.place === 'M')) {
    const a = context({ ...row, place: 'F' }), b = context(row);
    const source = cases[row.p].move;
    const before = JSON.parse(a.view.read(a.owner, sources).output);
    const after = JSON.parse(b.view.read(b.owner, sources).output);
    assert.equal(before.files, after[source]);
    assert.equal(before[source], after.files);
    assert.deepEqual(Object.values(before).sort(), Object.values(after).sort());
  }
});

test('all 98 source subsets give exactly the same result on either arm; plain batching remains available', () => {
  let count = 0;
  for (const s of pairs) {
    const a = context(s), b = context({ ...s, arm: 'U' });
    for (let i = 1; i < 8; i++) {
      const names = sources.filter((_, j) => i & (1 << j));
      assert.deepEqual(a.view.read(a.owner, names), b.view.read(b.owner, names));
      ++count;
    }
    const full = a.view.read(a.owner, sources);
    assert.deepEqual(full, b.view.read(b.owner, ['all']));
    assert.deepEqual(full, b.view.read(b.owner, ['history', 'all', 'history']));
    assert.equal(full.objects, 3);
    assert.throws(() => a.view.read(a.owner, ['all']), /unavailable/);
  }
  assert.equal(count, 98);
});

test('first frames differ by the six-byte alias only; no evidence or relocation hints', () => {
  for (const s of pairs) {
    const frames = ['S', 'U'].map(arm => {
      const { view, owner } = context({ ...s, arm });
      const body = JSON.stringify(view.frame(owner, [], model).expected);
      assert.ok(cases[s.p].records.every(t => !body.includes(t)));
      if (s.place === 'M') {
        const other = context({ ...s, place: 'F', arm });
        assert.equal(JSON.stringify(other.view.frame(other.owner, [], model).expected), body);
      }
      return body;
    });
    assert.equal(frames[1].replace(',"all"', ''), frames[0]);
    assert.equal(Buffer.byteLength(frames[1])-Buffer.byteLength(frames[0]), 6);
  }
});

test('replay contains only chosen records, matched IDs and the original tool', () => {
  const { view, owner } = context(rows[0]);
  const before = view.frame(owner, [], model).expected;
  const after = view.frame(owner, [[['files'], ['history']]], model).expected;
  assert.deepEqual(after.tools, before.tools);
  assert.deepEqual(after.input.map(x => x.call_id).filter(Boolean), ['call_read_1', 'call_read_2', 'call_read_1', 'call_read_2']);
  assert.deepEqual(after.input.slice(-2).map(x => Object.keys(JSON.parse(x.output))), [['files'], ['history']]);
  assert.ok(!JSON.stringify(after).includes(cases[0].records[2]));
});

test('known address cannot transfer access to another run, project, version or recipient', () => {
  const a = context(rows[0]);
  for (const b of [context(rows[0]), context(rows[1]), context(rows[4])]) {
    assert.throws(() => b.view.read(a.owner, ['files']), /unavailable/);
    assert.throws(() => a.view.frame(b.owner, [[['files']]], model), /unavailable/);
  }
  for (const k of ['grant', 'version', 'recipient', 'active']) {
    const auth = { grant: 1, version: 1, recipient: 1, active: 1 };
    const c = context(rows[0], () => Object.values(auth).every(v => v === 1));
    c.view.read(c.owner, ['files']);
    auth[k] = 2;
    assert.throws(() => c.view.read(c.owner, ['files']), /unavailable/);
    assert.throws(() => c.view.frame(c.owner, [[['files']]], model), /unavailable/);
  }
});

test('no release after loss of permission during rendering or invalid arguments', () => {
  let n = 0;
  const { view, owner } = context(rows[0], () => ++n === 1);
  assert.throws(() => view.read(owner, ['files']), /unavailable/);
  for (const arg of [{}, { sources: ['files'], name: 'other' }, { sources: ['other'] }, { sources: [] },
    { sources: [...sources, 'files'] }, { sources: [5] }]) assert.throws(() => view.validate(arg), /unavailable/);
});

test('bounded configuration projection never preserves surrounding output or unknown values', () => {
  const { view } = context(rows[4]);
  for (const s of ['text', '{"limit":42}', '{"limit":"2048"}', '{"limit":2048,"other":0}',
    '{"limit":512,"limit":2048}']) assert.equal(view.config(s), null);
  assert.deepEqual(view.config(' {"limit":512} '), { limit: 512 });
});

test('unknown write quantity stays missing; invalid total and reasoning cannot receive credit', () => {
  const response = { model: target, status: 'completed', usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14,
    input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 } } };
  const check = () => terminal({ type: 'response.completed', response });
  assert.deepEqual(check().vector, [10, 4, 2, null, 14, 3]);
  assert.equal(check().check, 'valid');
  response.usage.total_tokens = 0;
  assert.equal(check().check, 'inconsistent');
  response.usage.total_tokens = 14;
  response.usage.output_tokens_details.reasoning_tokens++;
  response.usage.output_tokens_details.reasoning_tokens++;
  assert.equal(check().check, 'inconsistent');
  delete response.usage;
  assert.equal(check().check, 'missing');
});
