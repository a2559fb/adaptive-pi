import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { calls, derived, evaluate, fact, K, project, R, visible } from './i9-views.mjs';

const archive = name => JSON.parse(readFileSync(new URL('../data/v1.10/' + name, import.meta.url)));
const main = archive('i9.json'), control = archive('i9-controls.json');
const rows = main.rows.filter(r => r.state !== 'keep');
const score = (row, arm = 'N') => main.profiles[row.scores[arm]];
const texts = text => [{ type: 'text', text }];
const call = (id, arg) => ({ type: 'toolCall', id, name: 'memory_read', arguments: { id: arg } });
const answer = (id, value) => ({ record: { id, content: value }, links: [], revisions: [] });
const reply = (toolCallId, details, toolName = 'memory_read') => ({ role: 'toolResult', toolCallId, toolName,
  details, isError: false, content: texts(JSON.stringify(details)) });
const allow = { read: id => id === K ? answer(K, 'ok') : undefined, hit: () => ({ id: K, snippet: 'ok' }) };
function sample() {
  const assistant = { role: 'assistant', content: [...texts('ordinary'), call('pair|1', R), call('pair|2', K)] };
  return [assistant, reply('pair|2', answer(K, 'ok')), reply('pair|1', answer(R, fact))];
}
function search() {
  const request = { role: 'assistant', content: [{ type: 'toolCall', name: 'memory_search', id: 'lookup',
    arguments: { query: 'term', kinds: ['semantic'] } }] };
  const details = { totalReturned: 2, truncated: false, hits: [{ id: R, snippet: fact }, allow.hit()],
    diagnostics: { indexRevision: 2, returnedCount: 2, newResultCount: 2, truncated: false, searchStatus: 'matched' } };
  return [request, reply('lookup', details, 'memory_search')];
}

test('matched controls preserve all original messages and current reads', () => {
  assert.equal(main.rows.length, 36);
  assert.equal(main.rows.reduce((n, r) => n + r.frames, 0), 150);
  assert.equal(rows.length, 24);
  for (const r of main.rows) {
    assert.equal(r.isolated, true);
    assert.equal(r.canRead, r.state === 'keep');
    assert.equal(r.hitsNow, r.canRead ? 2 : 1);
    if (r.canRead) for (const arm of 'NOWS') assert.ok(score(r, arm).same);
  }
});
test('default resume and enabled in-place supersession cover different channels', () => {
  for (const state of ['delete', 'switch']) {
    const select = setting => rows.filter(r => r.state === state && r.setting === setting).map(r => score(r));
    assert.equal(select('D').filter(x => x.residual.includes('read')).length, 4);
    assert.equal(select('V').filter(x => x.residual.includes('read')).length, 0);
    for (const setting of ['D', 'V']) {
      const hits = select(setting).filter(x => x.residual.includes('hit'));
      assert.equal(hits.length, 3);
      assert.ok(hits.every(x => x.wire.id && x.wire.value && x.extraDetails > 0));
    }
  }
});
test('dropping just results leaves arguments and causes placeholder results in both local encoders', () => {
  const dropped = rows.map(r => score(r, 'O'));
  assert.equal(dropped.filter(x => !x.paired && x.wire.id).length, 16);
  assert.equal(dropped.reduce((n, x) => n + x.wire.madeUp, 0), 28);
  assert.ok(dropped.every(x => x.wire.paired));
});
test('whole groups lose legal items; selecting calls retains those units, not all confidentiality', () => {
  const lost = arm => rows.reduce((n, r) => n + score(r, arm).lost.length, 0);
  assert.equal(rows.reduce((n, r) => n + score(r).legal, 0), 164);
  assert.deepEqual([...('NOWS')].map(lost), [0, 12, 84, 0]);
  for (const r of rows) {
    const s = score(r, 'S');
    assert.ok(s.paired && !s.wire.id && !s.wire.madeUp);
    if (['mixed', 'echo', 'derived'].includes(r.layout)) {
      assert.ok(s.wire.file && s.wire.mixed && s.wire.publicRead);
      assert.deepEqual(score(r, 'W').lost, ['call', 'call', 'call', 'hit', 'result', 'result', 'text']);
    }
  }
});
test('echo, calculation and previous summary are separate from record-bearing tool pairs', () => {
  for (const r of rows) {
    const s = score(r, 'S');
    assert.equal(s.wire.derived, r.layout === 'derived');
    assert.equal(s.wire.value, ['echo', 'summary'].includes(r.layout));
    assert.equal(s.summaryAsUser, ['summary', 'clean'].includes(r.layout));
  }
});
test('pair by complete call ID, not by order or shared prefix; source is not mutated', () => {
  const original = sample();
  const selected = project(original, allow, 'S');
  assert.deepEqual(original, sample());
  assert.deepEqual(calls(selected[0]), [call('pair|2', K)]);
  assert.equal(visible(selected[0]), 'ordinary');
  assert.deepEqual(selected.slice(1), [original[1]]);
  assert.equal(JSON.stringify(selected).includes(fact), false);
});
test('a partial search keeps the exact allowed hit, not the prior diagnostics or details', () => {
  const raw = search();
  const output = project(raw, allow, 'S');
  assert.deepEqual(JSON.parse(visible(output[1])), { hits: [allow.hit()], totalReturned: 1, truncated: false });
  assert.deepEqual(output[1].details, {});
  assert.deepEqual(project(raw, { read: () => undefined }, 'S'), []);
  assert.deepEqual(raw, search());
});
test('unexpected, incomplete, duplicate or crossed calls fail closed in this checker', () => {
  for (const damage of [
    m => m.pop(), m => m.push(m[2]), m => { m[2].toolName = 'other'; },
    m => { m[0].content[1].id = 'pair|2'; }, m => { m[1].isError = true; },
    m => { m[1].content.push(...texts('extra')); }, m => { m[1].details.record.id = R; },
    m => { m[1].unknown = true; }, m => { m[0].content[1].arguments.id = K; },
    m => { m[1] = reply('pair|2', answer(K, 'stale')); },
    m => m.splice(1, 0, { role: 'user', content: 'interrupt' }),
  ]) {
    const input = sample();
    damage(input);
    assert.throws(() => project(input, allow, 'S'));
  }
});
test('unknown search fields, duplicate IDs, truncation, or changed allowed hit stop projection', () => {
  for (const damage of [d => { d.extra = R; }, d => { d.hits[0].id = K; }, d => { d.truncated = true; },
    d => { d.hits[1].snippet = 'different'; }]) {
    const [request, response] = search();
    damage(response.details);
    assert.throws(() => project([request, reply('lookup', response.details, 'memory_search')], allow, 'S'));
  }
});
test('free text is not silently classified as a tool response by the experimental projector', () => {
  const messages = [{ role: 'assistant', provider: 'local', api: 'local', model: 'root', stopReason: 'stop',
    content: [...texts('publicfinish'), ...texts(derived)] }];
  const result = project(messages, allow, 'S');
  assert.deepEqual(result, messages);
  assert.deepEqual(evaluate(messages, result, 'local').residual, ['derived']);
});
test('manual preparation is absent on short controls; added tails produce only cancelled preparations', () => {
  assert.equal(control.streams, 0);
  assert.equal(control.rows.length, main.rows.length);
  for (const r of control.rows) {
    assert.deepEqual(r.short, { contexts: 0, events: 0 });
    const p = control.profiles[r.padded];
    assert.equal(p.contexts, 0);
    assert.equal(p.events, 1);
    assert.equal(p.split, false);
    assert.equal(p.prefix.count, 0);
  }
});
test('ordinary request projection is not a compaction input filter', () => {
  let restored = 0;
  for (const [index, row] of control.rows.entries()) {
    const p = control.profiles[row.padded], original = main.rows[index];
    for (const k of ['setting', 'state', 'layout']) assert.equal(row[k], original[k]);
    const prepared = [...p.history.sources];
    if (p.previous === 'restricted') prepared.push('summary');
    assert.deepEqual(prepared, original.before);
    if (row.state !== 'keep' && !score(original).residual.includes('read') && prepared.includes('read')) {
      assert.equal(row.setting, 'V');
      restored++;
    }
  }
  assert.equal(restored, 8);
});
test('both public datasets bind the local implementations and exclude synthetic secrets', () => {
  for (const data of [main, control]) {
    assert.ok(data.verified_files && !data.production_change && data.model_requests === 0);
    for (const word of [fact, derived, R, K, 'fixturesecond', 'publicbeacon', 'ordinary.txt']) {
      assert.ok(!JSON.stringify(data).includes(word));
    }
    for (const [path, hex] of Object.entries(data.hashes)) {
      assert.equal(createHash('sha256').update(readFileSync(new URL('../../' + path, import.meta.url))).digest('hex'), hex);
    }
  }
});
