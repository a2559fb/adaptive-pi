import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { RootMeter } from '../../src/runtime/root-meter.ts';
import { TaskEnvelopeTracker } from '../../src/runtime/task-envelope.ts';
import { books, key } from './i13-books.mjs';

const packet = JSON.parse(readFileSync(new URL('../data/v1.10/i13.json', import.meta.url)));
const { rows, profiles } = packet;
const row = (name, selection = 'VA') => rows.find(r => r.name === name && r.selection === selection);
const entries = (r, arm) => r.accounts[arm].map(i => profiles[i]);
const status = { stop: 'completed', toolUse: 'completed', error: 'failed', aborted: 'cancelled' };
const truth = f => ({ resource: f.actual, status: status[f.stop], total: f.total, missing: null });
const frames = rows.flatMap(r => r.frames);
const a = { provider: 'left', id: 'same' }, b = { provider: 'right', id: 'same' };
const control = { taskId: 'local', activeControllerId: 'menu/auto', controlVersion: 1,
  recoveryCount: 0, recoveryLimit: 1, updatedAt: 0, inTransition: false };
const used = { inputTokens: 2, outputTokens: 1, totalTokens: 3 };
const zero = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
const chunk = { usage: { prompt_tokens: 8, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 1 } } };
function fixture() {
  const tracker = new TaskEnvelopeTracker({ taskId: control.taskId, startedAt: 0, limits: { maxConcurrency: 1 } });
  const meter = new RootMeter(tracker);
  const admit = () => meter.begin(key(a), control);
  const done = (u = used) => meter.finish(key(a), control, u);
  return { meter, admit, done, snapshot: () => tracker.snapshot() };
}

test('synthetic evidence binds the registration, SDK, parent packets and study code, not private identities', () => {
  assert.ok(packet.verified_files && !packet.model_requests && !packet.production_change && !packet.natural_tasks);
  for (const [path, digest] of Object.entries(packet.hashes)) {
    const source = readFileSync(new URL('../../' + path, import.meta.url));
    assert.equal(createHash('sha256').update(source).digest('hex'), digest);
  }
  assert.doesNotMatch(JSON.stringify(packet), /fixture-only|thistle|source\.txt|local-call|local-left|local-menu|\.invalid|sessionId|toolCallId|spanId/);
  assert.equal(new Set(rows.map(r => r.name + r.selection)).size, 44);
  assert.equal(packet.pairs_checked, rows.length);
  assert.equal(frames.length, 59);
});

test('physical pre-admission and header-gated post-hoc attribution each reproduce all observed outcomes', () => {
  for (const r of rows) {
    for (const arm of ['D', 'E']) assert.deepEqual(entries(r, arm), r.frames.map(truth));
    assert.equal(r.duplicates, 0);
    for (const f of r.frames) assert.equal(f.prepared, f.actual);
  }
  assert.ok(packet.same_va_vb);
  assert.notEqual(row('ok', 'VA').frames[0].actual, row('ok', 'VB').frames[0].actual);
});

test('direct settlement is preserved; the first header fallback gives no physical attribution on virtual routes', () => {
  for (const r of rows) {
    if (r.selection === 'P') {
      for (const arm of ['N', 'S', 'H']) assert.deepEqual(entries(r, arm), r.frames.map(truth));
    } else if (r.frames.length) {
      assert.deepEqual(entries(r, 'N'), entries(r, 'S'));
      assert.ok(entries(r, 'N').every(p => p.resource === 'V' && p.missing && p.total === null));
      assert.equal(entries(r, 'H')[0].resource, 'V');
    }
  }
});

test('latest successful model explains only the stable second dispatch, not a switch or failed first turn', () => {
  for (const name of ['read', 'again']) {
    for (const s of ['VA', 'VB']) {
      const r = row(name, s);
      assert.deepEqual(entries(r, 'H')[1], truth(r.frames[1]));
    }
    const switched = row(name, 'VX');
    assert.equal(switched.frames[1].actual, 'B');
    assert.equal(entries(switched, 'H')[1].resource, 'A');
    assert.equal(entries(switched, 'H')[1].missing, 'settled');
  }
  for (const name of ['agent', 'both']) assert.equal(row(name, 'VX').frames[1].previous, null);
});

test('tool control, physical reply and genuine retry are independent', () => {
  const r = row('read', 'VX');
  assert.equal(r.action, 'V');
  assert.deepEqual(r.frames.map(f => f.actual), ['A', 'B']);
  assert.deepEqual(entries(r, 'N').map(p => p.missing), ['retry', 'settled']);
  assert.equal(r.auto, 0);
  assert.equal(row('agent', 'P').auto, 1);
  assert.ok(entries(row('agent', 'P'), 'N').every(p => !p.missing));
});

test('usage can be known on a failure and unknown on a success; cancelled is not missing', () => {
  for (const [name, terminal, counted] of [['cut', 'failed', 16], ['unknown', 'completed', null], ['abort', 'cancelled', null]]) {
    const [p] = entries(row(name), 'D');
    assert.deepEqual(p, { resource: 'A', status: terminal, total: counted, missing: null });
  }
  assert.equal(frames.filter(f => f.total === null).length, 23);
});

test('route refusal yields a local assistant but no adapter or shadow claim', () => {
  const r = row('noRoute', 'V');
  assert.deepEqual(r.local, [{ entry: 'V', stop: 'error' }]);
  assert.equal(r.frames.length, 0);
  assert.deepEqual(entries(r, 'N'), [{ resource: 'V', status: 'failed', total: null, missing: null }]);
  for (const arm of 'SHDE') assert.deepEqual(entries(r, arm), []);
});

test('adapter entry is neither a lower nor an upper bound per project for transport attempts', () => {
  assert.deepEqual(row('early').frames[0].wire, []);
  assert.deepEqual(row('both').frames.map(f => f.wire), [[503, 503], [200]]);
  assert.deepEqual(row('wire').frames.map(f => f.wire), [[503, 200]]);
  assert.equal(frames.flatMap(f => f.wire).length, 66);
  assert.equal(frames.flatMap(f => f.responses).length, 60);
});

test('no-status retry changes the wire truth but not the observed hook projection', () => {
  assert.deepEqual(packet.same_ok_gap, ['P', 'VA', 'VB']);
  for (const s of packet.same_ok_gap) {
    const { wire, ...rest } = row('gap', s).frames[0];
    assert.deepEqual(wire, [null, 200]);
    assert.deepEqual(row('ok', s).frames[0], { ...rest, wire: [200] });
  }
});

test('without a pending header the shadow never turns a synthetic assistant into a physical dispatch', () => {
  const book = books('local', control.activeControllerId);
  book.reply({ provider: a.provider, model: a.id, stopReason: 'error' });
  assert.ok(Object.values(book.result().records).every(r => !r.length));
  const { done, snapshot } = fixture();
  assert.ok(done(zero)); // Production compatibility path, not evidence of execution.
  assert.equal(snapshot().requests, 1);
  assert.equal(snapshot().unknownTokenEvents, 1);
});

test('a prepared model is consumed once; overlapping preparation or changed selection fails', () => {
  const book = books('local', control.activeControllerId);
  book.prepare(a);
  assert.throws(() => book.prepare(b));
  assert.throws(() => book.headers(key(b)));
  book.headers(control.activeControllerId);
  assert.throws(() => book.headers(control.activeControllerId));
  book.close('shutdown');
  assert.equal(book.result().records.D[0].event.metadata.missingMessageEnd, 'shutdown');
});

test('a wrong physical response with the same bare id is rejected by D but accepted by E', () => {
  const book = books('local', control.activeControllerId);
  book.prepare(a);
  book.headers(control.activeControllerId);
  book.reply({ provider: b.provider, model: b.id, stopReason: 'stop',
    usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3 } });
  book.close('settled');
  const { D, E } = book.result().records;
  assert.equal(D[0].event.resourceId, key(a));
  assert.equal(D[0].event.metadata.missingMessageEnd, 'settled');
  assert.equal(D[0].event.usage, undefined);
  assert.equal(E[0].resourceId, key(b));
  assert.equal(E[0].usage.totalTokens, 3);
});

test('incomplete usage is not silently completed with zero cache counts', () => {
  const book = books('local', control.activeControllerId);
  book.prepare(a);
  book.headers(control.activeControllerId);
  book.reply({ provider: a.provider, model: a.id, stopReason: 'stop', usage: { input: 2, output: 1 } });
  book.close('settled');
  const { D, E } = book.result().records;
  assert.equal(D[0].event.usage.inputTokens, 2);
  assert.equal(D[0].event.metadata.usageIncomplete, true);
  assert.equal(D[0].after.unknownTokenEvents, 1);
  assert.equal(E[0].usage, undefined);
});

test('the production meter rejects wrong resources and control versions without releasing the hold', () => {
  const { admit, meter, snapshot, done } = fixture();
  admit();
  assert.equal(meter.finish(key(b), control, used), undefined);
  assert.equal(meter.finish(key(a), { ...control, controlVersion: 2 }, used), undefined);
  assert.equal(snapshot().reservedRequests, 1);
  assert.throws(admit, /Unsettled/);
  assert.ok(done());
  assert.equal(done(), undefined);
  assert.equal(snapshot().rootRequests, 1);
});

test('meter alone does not authenticate a different controller reusing the same version', () => {
  const { admit, meter, snapshot } = fixture();
  admit();
  const changed = { ...control, activeControllerId: 'different' };
  assert.ok(meter.finish(key(a), changed, used));
  assert.equal(snapshot().byResource[key(a)].requests, 1);
});

test('rejected admission and stale stream data cannot fill an idle meter or the next zero placeholder', () => {
  const { admit, meter, snapshot, done } = fixture();
  admit();
  meter.observeStream(key(a), 'openai-completions', chunk);
  meter.rejectPayload();
  meter.observeStream(key(a), 'openai-completions', chunk);
  assert.equal(done(), undefined);
  assert.equal(snapshot().reservedRequests, 0);
  admit();
  meter.observeStream(key(b), 'openai-completions', chunk);
  assert.equal(done(zero).usage, undefined);
  assert.equal(snapshot().unknownTokenEvents, 1);
});

test('a delayed identical old receipt can take a later span after readmission', () => {
  const { admit, meter, snapshot, done } = fixture();
  admit();
  const old = done();
  assert.equal(done(), undefined);
  admit();
  const next = meter.spanId;
  assert.notEqual(next, old.spanId);
  const stale = done(old.usage);
  assert.equal(stale.spanId, next);
  assert.equal(done(zero), undefined);
  assert.equal(snapshot().totalTokens, 6);
});

test('a late previous terminal chunk also fits a new pending span on the same physical model', () => {
  const { admit, meter, snapshot, done } = fixture();
  admit();
  const first = meter.interrupt('local', 'retry');
  admit();
  meter.observeStream(key(a), 'openai-completions', chunk);
  const second = done(zero);
  assert.notEqual(second.spanId, first.spanId);
  assert.equal(second.metadata.usageSource, 'terminal_receipt');
  assert.equal(snapshot().totalTokens, 9);
  assert.equal(snapshot().nonCachedTokens, 8);
});
