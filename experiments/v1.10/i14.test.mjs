import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { accountingEvents, summarizeTrace } from '../../src/telemetry/trace.ts';
import { inferenceSummary } from '../../src/telemetry/inference.ts';
import { hasMeteredTokens } from '../../src/telemetry/usage.ts';
import { RuntimeBudget } from '../../src/resources/budget.ts';
import { TaskEnvelopeTracker } from '../../src/runtime/task-envelope.ts';

const load = name => JSON.parse(readFileSync(new URL(`../data/v1.10/${name}.json`, import.meta.url)));
const local = load('i14'), live = load('i14-live');
const rows = local.rows;
const sum = xs => xs.reduce((a, b) => a + b, 0);
const cases = (arm, name) => rows.filter(r => r.arm === arm && (!name || r.name === name));
const events = (arm, name) => cases(arm, name).flatMap(r => r.settled);

test('local and recorded data bind the plan and contain no private trace or provider addresses', () => {
  for (const packet of [local, live]) {
    for (const [name, h] of Object.entries(packet.hashes)) {
      assert.equal(createHash('sha256').update(readFileSync(new URL('../../' + name, import.meta.url))).digest('hex'), h);
    }
    assert.doesNotMatch(JSON.stringify(packet), /http:|https:|traceId|spanId|parentSpanId|authPath|apiKey|rawUsage|responseId/);
    assert.equal(packet.production_change, false);
    assert.equal(packet.natural_tasks, 0);
  }
  assert.equal(local.model_requests, 0);
  assert.equal(live.model_requests, 2);
  assert.equal(live.astra_requests, 0);
});

test('two intents per project are not necessarily two admitted operations', () => {
  assert.equal(rows.length, 80);
  for (const r of rows) {
    const issued = r.name === 'pre' ? [1] : r.name === 'limit' ? [0] : [0, 1];
    assert.deepEqual(r.settled.map(e => e.n).sort(), issued);
    assert.equal(r.held, r.name === 'retry' ? 1 : issued.length);
  }
});

test('FIFO, including within a resource, cannot identify reverse completion', () => {
  for (const arm of 'JK') {
    const all = events(arm);
    assert.equal(all.length, 72);
    assert.equal(all.filter(e => e.fifo).length, 24);
    assert.equal(all.filter(e => e.resource_fifo).length, 48);
    for (const r of cases(arm, 'equal').filter(r => !r.other)) {
      assert.deepEqual(r.settled.map(e => [e.n, e.label, e.resource_fifo]), [[1, 16, false], [0, 16, false]]);
    }
  }
});

test('cross-generation completion keeps the originally assigned execution resource', () => {
  for (const arm of 'JK') {
    const moved = events(arm).filter(e => e.version !== e.arrival);
    assert.equal(moved.length, 16);
    assert.ok(moved.every(e => e.n === 0 && e.resource === 'A' && e.version === 1 && e.arrival === 2));
    assert.equal(events(arm).filter(e => e.resource !== (e.arrival === 1 ? 'A' : 'B')).length, 34);
    assert.ok(cases(arm, 'retry').every(r => r.settled[0].arrival === 1));
  }
});

test('late signal cannot undo the reservation or change cancellation to success', () => {
  for (const name of ['cancel', 'timeout']) {
    for (const r of rows.filter(x => x.name === name)) {
      assert.equal(r.held, 2);
      const [early, late] = r.settled;
      assert.equal(early.status, 'completed');
      assert.equal(late.n, 0);
      assert.equal(late.status, name === 'cancel' ? 'cancelled' : 'timeout');
      assert.equal(late.bottom, 16);
      assert.equal(late.label, r.arm === 'J' ? 16 : null);
      assert.equal(r.child, r.arm === 'J' ? 2 : 1);
    }
  }
});

test('error with a bottom label and error without one must not be pooled as equal evidence', () => {
  for (const name of ['error', 'retry']) {
    for (const arm of 'JK') {
      const failed = events(arm, name).filter(e => e.status === 'failed');
      assert.equal(failed.length, 4);
      assert.ok(failed.every(e => e.label === null && e.bottom === (arm === 'K' ? 16 : null)));
    }
  }
  assert.deepEqual(['J', 'K'].map(a => sum(events(a).map(e => e.bottom ?? 0))), [1024, 1152]);
  assert.deepEqual(['J', 'K'].map(a => sum(events(a).map(e => e.label ?? 0))), [1024, 896]);
});

test('explicit unknown is not equivalent to an initialized zero vector', () => {
  assert.equal(rows.filter(r => r.name === 'zero').length, 8);
  for (const r of rows.filter(r => r.name === 'zero')) {
    assert.equal(r.unknown, 0);
    assert.equal(r.settled.find(e => e.n === 0).label, 0);
  }
  assert.equal(hasMeteredTokens({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }), false);
});

test('component control: the same unknown represented as zeros changes a later token admission', () => {
  for (const knownFields of [true, false]) {
    const u = knownFields ? { inputTokens: 0, outputTokens: 0, totalTokens: 0 } : {};
    const b = new RuntimeBudget({ maxConcurrency: 1, maxAgents: 1, maxRecursion: 0, maxRequests: 2,
      maxTokens: 30, defaultTimeoutMs: 50 });
    const a = new TaskEnvelopeTracker({ taskId: 'fixture', startedAt: 0, limits: { maxTotalTokens: 30 } });
    b.settleReservation(b.startOperation('consult'), u);
    b.release();
    a.settleReservation(a.reserveRequest('A', 'child'), u);
    if (knownFields) {
      assert.doesNotThrow(() => b.reserve({ tokens: 1 }));
      assert.doesNotThrow(() => a.assertWithinLimits('A', 'child'));
    } else {
      assert.throws(() => b.reserve({ tokens: 1 }), /maxTokens/);
      assert.throws(() => a.assertWithinLimits('A', 'child'), /maxTotalTokens/);
    }
  }
});

const event = (spanId, n) => ({ taskId: 't', traceId: `t-${spanId}`, spanId, resourceId: 'A', type: 'inference',
  startedAt: 0, status: 'completed', usage: { inputTokens: n-1, outputTokens: 1, totalTokens: n } });

test('exact replay counts once; same label on a distinct span counts twice', () => {
  const a = event('a', 16);
  const b = event('b', 16);
  const result = summarizeTrace([a, b, structuredClone(b), structuredClone(a)]).get('A');
  assert.equal(result.requests, 2);
  assert.equal(result.usage.totalTokens, 32);
});

test('conflicting replay: first terminal wins, not an independent verification of correctness', () => {
  const a = event('a', 16);
  const b = event('a', 18);
  assert.deepEqual([...accountingEvents([a, b])], [a]);
  assert.deepEqual([...accountingEvents([b, a])], [b]);
  assert.notEqual(summarizeTrace([a, b]).get('A').usage.totalTokens, summarizeTrace([b, a]).get('A').usage.totalTokens);
});

test('the one-shot summary helper is not a shared log of several child attempts', () => {
  const h = inferenceSummary();
  const receipt = id => ({ ...event(id, 16), parentSpanId: h.spanId });
  h.binding.onReceipt(receipt('second'));
  h.binding.onReceipt(receipt('first'));
  assert.equal(h.metadata.inferenceSpanId, 'first');
  assert.equal(h.metadata.usageAccounting, 'summary');
});

test('two bounded observations are ledger evidence, not two independent task samples', () => {
  assert.equal(live.rows.length, live.distinct_spans);
  assert.equal(live.input_identical, true);
  assert.equal(live.provider_bill_verified, false);
  assert.ok(live.rows.every(r => r.bodyBytes === 608 && r.http === 200 && r.correct));
  assert.deepEqual(live.rows.map(r => r.terminal), [[185, 94, 0, 0, 279, 70], [185, 110, 0, 0, 295, 86]]);
  for (const r of live.rows) {
    assert.equal(r.terminal[0] + r.terminal[1], r.terminal[4]);
    assert.ok(r.terminal[5] <= r.terminal[1]);
    for (const k of ['sdk', 'trace', 'receipt', 'caller', 'child']) assert.deepEqual(r[k], r.terminal);
    assert.deepEqual(r.runtime, r.task);
  }
  assert.equal(live.totals.total, 574);
  assert.equal(live.totals.reasoningWithinOutput, 156);
  assert.equal(live.totals.catalogMicroUsd, 2780);
});
