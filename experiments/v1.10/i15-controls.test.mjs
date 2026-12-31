import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

const data = name => JSON.parse(readFileSync(new URL(`../data/v1.10/i15${name}.json`, import.meta.url)));
const local = data(''), live = data('-live'), controls = data('-controls');
const [p, d, e] = live.rows;

test('all three records are tied to the same inputs; offline runs do not add live attempts', () => {
  for (const packet of [local, live, controls]) {
    for (const [path, expected] of Object.entries(packet.hashes)) {
      const bytes = readFileSync(new URL('../../' + path, import.meta.url));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), expected);
    }
    assert.equal(packet.production_change, false);
    assert.equal(packet.natural_tasks, 0);
    assert.doesNotMatch(JSON.stringify(packet), /apiKey|https?:|responseId|sessionId|rawUsage|errorMessage/);
  }
  assert.equal(local.model_requests + controls.model_requests, 0);
  assert.equal(live.astra_requests, 0);
  assert.equal(live.transport_entries, 3);
  assert.equal(live.preflight_shapes, 20);
});

test('one direct configuration has two counterfactual checks, not two independent results', () => {
  assert.equal(p.result, 'even');
  const output = [25, 35, 65].map(n => {
    const floor = Math.floor(n / 10);
    return floor + Number(n % 10 > 5 || (n % 10 === 5 && floor % 2 === 1));
  });
  assert.deepEqual(output, live.first_delivery.output);
  assert.deepEqual(live.first_delivery.passed, [true, false]);
  assert.equal(live.completed_pairs, 0);
});

test('one optional history action and a continuation, no answered history worlds', () => {
  assert.deepEqual(live.rows.map(r => [r.p, r.k, r.stop]), [[0, 'P', 'stop'], [0, 'D', 'toolUse'], [0, 'E', null]]);
  assert.equal(d.bytes - p.bytes, 218);
  assert.equal(d.result, 'open');
  assert.equal(e.bytes, 799);
  assert.equal(e.result, null);
  assert.equal(live.disposition, 'HOLD_INCOMPLETE');
});

test('neither a missing response record nor an omitted cache-write field is an explicit zero', () => {
  assert.equal(live.unknown_usage, 1);
  for (const k of ['http', 'terminal', 'sdk', 'catalogMicroUsd']) assert.equal(e[k], null);
  for (const r of [p, d]) {
    const [input, output, read, write, total, reasoning] = r.terminal.counts;
    assert.equal(input + output, total);
    assert.equal(write, null);
    assert.deepEqual(r.sdk, [input, output, read, 0, total, reasoning]);
    assert.ok(reasoning <= output);
    assert.equal(2*input + 10*output, r.catalogMicroUsd);
  }
  assert.deepEqual(live.known.terminal, [423, 250, 0, null, 673, 201]);
  assert.equal(live.known.catalogMicroUsd, 3346);
  assert.equal(live.complete_cost, null);
});

test('the third stage is compatible with different HTTP outcomes and SDK failures', () => {
  const examples = controls.rows.filter(r => r.phase === live.stop.phase);
  assert.deepEqual(examples.map(r => r.name), controls.compatible);
  assert.equal(examples.length, 8);
  assert.deepEqual(new Set(examples.map(r => r.http)), new Set([400, 503, 200]));
  assert.ok(examples.every(r => r.sdk === 'error'));
  assert.equal(controls.rows.find(r => r.name === 'sum').phase, 'settle');
  assert.equal(controls.rows.find(r => r.name === 'ok').phase, 'complete');
});

test('richer diagnostics separate some but not all failures, without recovering old evidence', () => {
  const keys = ['phase', 'http', 'terminal', 'same', 'counters'];
  const pairs = [];
  for (const [arm, limit] of Object.entries({ G: 1, H: 2, T: 3, V: 5 })) {
    const equal = (a, b) => keys.slice(0, limit).every(k => a[k] === b[k]);
    let count = 0;
    for (const [i, x] of controls.rows.entries()) for (const y of controls.rows.slice(i+1)) count += Number(equal(x, y));
    assert.equal(count, controls.partitions[arm].pairs);
    pairs.push(count);
  }
  assert.deepEqual(pairs, [28, 15, 4, 1]);
  assert.deepEqual(controls.partitions.V.collisions, [['empty', 'parse']]);
  assert.equal(e.http, null);
});
