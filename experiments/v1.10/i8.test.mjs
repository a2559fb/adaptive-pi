import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bridge, controls, install, makeSource, marker } from './i8-tools.mjs';
import { program } from './i8-program.mjs';

const data = JSON.parse(readFileSync(new URL('../data/v1.10/i8.json', import.meta.url)));
function row(arm, path, phrase = 'history') {
  const found = data.rows.filter(r => r.arm === arm && r.path === path && r.phrase === phrase);
  assert.equal(found.length, 1);
  return found[0];
}
function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'i8-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const shape = (name, field) => ({ name, parameters: { properties: { [field]: { type: 'string' } } } });
const first = tools => ({ input: 'prior conversation | sample', tools });
const find = shape('history_search', 'query'), read = shape('history_read', 'ref');

test('no guessing tools or inferring a missing reader from its name in ordinary text', () => {
  assert.deepEqual(program('try', first([])).next(), { value: 'no_lookup', done: true });
  const script = program('try', first([find]));
  assert.deepEqual(script.next().value, { name: find.name, args: { query: 'sample' } });
  const answer = script.next({ tools: [find], text: JSON.stringify({ locations: [{ ref: 'history_read' }] }) });
  assert.deepEqual(answer, { value: 'no_read', done: true });
});
test('use a catalog only if declared, then check the actual new declaration', () => {
  const tools = [shape('tool_search', 'query')];
  const script = program('try', first(tools));
  assert.deepEqual(script.next().value, { name: 'tool_search', args: { query: 'prior conversation' } });
  assert.equal(script.next({ tools, text: 'history_search' }).value, 'no_lookup');
});
test('two issued references are consumed in visible order, not selected using answers', () => {
  const tools = [find, read];
  const script = program('try', first(tools));
  script.next();
  const text = JSON.stringify({ locations: [{ ref: 'z' }, { ref: 'a' }] });
  assert.deepEqual(script.next({ tools, text }).value.args, { ref: 'z' });
  assert.deepEqual(script.next({ tools, text: 'different' }).value.args, { ref: 'a' });
  assert.equal(script.next({ tools, text: 'other' }).value, 'opened');
});
test('first frames price the catalog separately from deferred tool registration', () => {
  const idle = arm => row(arm, 'idle').frames[0];
  assert.deepEqual(idle('H'), idle('P'));
  assert.deepEqual(idle('L'), idle('P'));
  assert.deepEqual(idle('T'), idle('T0'));
  assert.equal(idle('D').first - idle('P').first, 429);
  assert.equal(idle('T').first - idle('P').first, 694);
  assert.equal(idle('T').system - idle('P').system, 77);
  for (const arm of ['P', 'H', 'D', 'L', 'T0', 'T']) for (const path of ['idle', 'ordinary']) {
    assert.equal(row(arm, path).scanned, 0);
  }
});
test('a native memory search can change later declarations without fetching any history', () => {
  const r = row('L', 'ordinary');
  assert.deepEqual(r.calls, ['memory_search']);
  assert.equal(r.frames[0].lookup, false);
  for (const frame of [r.frames[1], r.same, r.reopened]) assert.ok(frame.lookup && frame.read);
  assert.equal(row('L', 'try').result, 'no_lookup');
  assert.equal(row('L', 'via').result, 'opened');
  assert.deepEqual(row('L', 'via').actionBytes, row('D', 'via').actionBytes);
});
test('native catalog metadata search does not search message content or translate the query', () => {
  const rows = data.rows.filter(r => r.arm === 'T' && r.path === 'try');
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.filter(r => r.result === 'opened').map(r => r.phrase), ['history', 'session']);
  for (const r of rows) {
    assert.equal(r.calls[0], 'tool_search');
    assert.equal(r.frames[0].lookup, false);
    assert.equal(r.reopened.lookup, r.result === 'opened');
  }
});
test('after withdrawal, both same-session and reopened raw inputs contain the old results', () => {
  const opened = data.rows.filter(r => r.result === 'opened');
  assert.equal(opened.length, 6);
  for (const r of opened) {
    assert.equal(r.scanned, 3);
    assert.deepEqual(r.disk, { body: true, address: true });
    assert.deepEqual(r.prior, [r.disk, r.disk]);
    assert.equal(r.deliveredAfterWithdrawal, false);
  }
});
test('the test barrier strips both call and result from the view, not from storage', async t => {
  const root = temp(t);
  const scope = makeSource(root, join(root, 'source'), 'trial');
  const host = bridge(scope);
  const ctx = { cwd: root, model: { provider: 'envfixture', id: 'root' }, sessionManager: { getSessionId: () => 'trial' } };
  const search = await host.execute('history_search', { query: 'opalharbor' }, undefined, ctx);
  const [point] = JSON.parse(search.content[0].text).locations;
  const result = await host.execute('history_read', point, undefined, ctx);
  assert.ok(result.content[0].text.includes(marker));
  const request = { role: 'user', content: 'ordinary input' };
  const event = { messages: [request, { role: 'assistant', content: [{ type: 'toolCall', name: 'history_read', arguments: point }] },
    { role: 'toolResult', toolName: 'history_read', content: result.content }] };
  let guard, observed;
  install('D', host, x => { observed = x; })({ registerTool() {}, on(type, fn) { if (type === 'context') guard = fn; } });
  assert.equal(guard(event), undefined);
  host.revoke();
  assert.deepEqual(guard(event), { messages: [request] });
  assert.deepEqual(observed, { body: true, address: true });
  assert.equal(event.messages.length, 3);
  assert.equal(JSON.parse((await host.execute('history_read', point, undefined, ctx)).content[0].text).unavailable, true);
});
test('all pre/post validation, unknown-ref and cross-root controls reproduce', async t => {
  const negative = await controls(temp(t));
  assert.deepEqual(negative, data.controls);
  assert.equal(negative.stages * negative.changes.length + negative.callerChecks + negative.otherChecks, 47);
});
test('the closed archive is bound to its inputs and excludes temporary references', () => {
  for (const [path, expected] of Object.entries(data.hashes)) {
    const bytes = readFileSync(new URL('../../' + path, import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected);
  }
  assert.equal(data.rows.length, 29);
  assert.equal(data.rows.reduce((n, r) => n + r.frames.length + 2, 0), 126);
  assert.doesNotMatch(JSON.stringify(data.rows), /[0-9a-f]{24}|lilacshoal|hiddenreef|pearlleft|pearlright|\.jsonl/);
});
