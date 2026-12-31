import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { capture, account } from './i15-evidence.mjs';

const model = { provider: 'left', api: 'openai-responses', id: 'same' };
const expected = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 2,
  totalTokens: 16, reasoningTokens: 2 };
const event = (status = 'completed') => ({ type: 'response.' + status, response: { model: 'same', status,
  output: ['not a counter'], id: 'same', usage: { input_tokens: 13, output_tokens: 3, total_tokens: 16,
    input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 }, output_tokens_details: { reasoning_tokens: 2 } } } });
function setup() {
  const key = {};
  let grant = true;
  const scope = capture(key, model, () => grant);
  assert.ok(scope.begin(key, model));
  return { scope, key, revoke() { grant = false; } };
}

test('bound token fields need not authorize output or estimate a price', () => {
  for (const kind of ['completed', 'incomplete', 'failed']) {
    const { key, scope } = setup();
    const data = event(kind);
    scope.observe(key, model, data);
    data.response.usage.input_tokens = 25;
    assert.deepEqual(scope.close(key, model), expected);
  }
});

test('old callbacks cannot settle another reservation, even on an identical model', () => {
  const a = setup(), b = setup();
  assert.equal(a.scope.close(a.key, model), undefined);
  assert.equal(a.scope.observe(a.key, model, event()), false);
  assert.equal(b.scope.observe(a.key, model, event()), false);
  assert.equal(b.scope.close(a.key, model), undefined);
  assert.ok(b.scope.observe(b.key, model, event()));
  assert.deepEqual(b.scope.close(b.key, model), expected);
  assert.equal(b.scope.close(b.key, model), undefined);
});

test('no bare-name matching or permission after revocation', () => {
  for (const step of ['event', 'close']) {
    for (const wrong of [{ provider: 'right' }, { id: 'new' }, { api: 'other' }, null]) {
      const { scope, key, revoke } = setup();
      if (!wrong && step === 'event') revoke();
      scope.observe(key, step === 'event' ? { ...model, ...wrong } : model, event());
      if (!wrong && step === 'close') revoke();
      assert.equal(scope.close(key, step === 'close' ? { ...model, ...wrong } : model), undefined);
    }
  }
});

test('duplicate transports, duplicate terminals and terminal before admission fail closed', () => {
  for (const extra of ['attempt', 'event']) {
    const { key, scope } = setup();
    scope.observe(key, model, event());
    if (extra === 'event') scope.observe(key, model, event());
    else scope.begin(key, model);
    assert.equal(scope.close(key, model), undefined);
  }
  const key = {}, scope = capture(key, model, () => true);
  assert.equal(scope.observe(key, model, event()), false);
  assert.equal(scope.begin(key, model), false);
  assert.equal(scope.close(key, model), undefined);
});

test('component checks do not coerce missing or nonsensical counters', () => {
  for (const change of [u => delete u.input_tokens_details.cache_write_tokens, u => delete u.output_tokens_details,
    u => u.output_tokens_details.reasoning_tokens = 4, u => u.total_tokens = 15, u => u.output_tokens = '3',
    u => u.input_tokens_details.cached_tokens = -1, u => u.input_tokens_details.cached_tokens = 12,
    u => u.total_tokens = 2**54, u => u.input_tokens = 13.5]) {
    const { key, scope } = setup();
    const data = event();
    change(data.response.usage);
    scope.observe(key, model, data);
    assert.equal(scope.close(key, model), undefined);
  }
});

test('a token label restores only smaller token headroom; no implicit cost credit', () => {
  const result = account('left/same', expected);
  assert.deepEqual(result.next, [[true, true], [false, false]]);
  assert.equal(result.envelope.unknownCostEvents, 1);
  assert.equal(result.budget.unknownCostSettlements, 1);
  assert.deepEqual(account('left/same').next, [[false, false], [false, false]]);
});

const data = JSON.parse(readFileSync(new URL('../data/v1.10/i15.json', import.meta.url)));
const row = name => data.rows.find(r => r.name === name);

test('raw failures and stream errors expose different evidence under the SDK', () => {
  assert.deepEqual(row('failed').sdk, [0, 0, 0, 0, 0]);
  assert.equal(row('failed').arms.B.vector[4], 16);
  for (const name of ['after', 'cancel', 'timeout', 'filter']) {
    assert.equal(row(name).arms.N.vector, null);
    assert.equal(row(name).arms.M.vector[4], 16);
    assert.notEqual(row(name).status, 'completed');
  }
});

test('length-limited and filtered incomplete responses follow different delivery paths', () => {
  assert.equal(row('length').stop, 'length');
  assert.equal(row('length').status, 'completed');
  assert.equal(row('filter').status, 'failed');
  assert.deepEqual(row('length').truth, row('filter').truth);
});

test('switching the order of contradictory terminal events changes the SDK result', () => {
  assert.deepEqual(['forward', 'backward'].map(k => row(k).sdk[4]), [18, 16]);
  for (const k of ['forward', 'backward', 'duplicate']) assert.equal(row(k).arms.B.vector, null);
});

test('fixture oracle retains seven positive cases without assigning zeros to the other thirteen', () => {
  assert.equal(data.rows.length, 20);
  assert.deepEqual(data.counts.B, { retained: 7, unknown: 13 });
  for (const r of data.rows) assert.deepEqual(r.arms.B.vector, r.truth);
  assert.deepEqual(['N', 'M', 'R'].map(k => data.counts[k].unwarranted), [11, 6, 5]);
  assert.deepEqual(['N', 'M', 'R'].map(k => data.counts[k].lost), [5, 1, 3]);
});
