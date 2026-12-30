// Closed projections only. The access rule receives current authorized reads,
// not marker strings. Markers below are used exclusively by the local scorer.
import assert from 'node:assert/strict';
import { isDeepStrictEqual as same } from 'node:util';
import { convertToLlm, serializeConversation } from '@earendil-works/pi-coding-agent';
import { calls, derived, fact, K, project, R, visible } from './i9-views.mjs';

export const tail = 'tailwitness';
export const providers = { A: 'fixturefirst', B: 'fixturesecond' };
export function label(provider) {
  const code = Object.keys(providers).find(k => providers[k] === provider);
  assert.ok(code, 'unknown recipient');
  return code;
}
export function schedule() {
  const cases = [];
  for (const a of ['A', 'B']) cases.push({ selection: a, ordinary: a, compact: a });
  for (const a of ['A', 'B']) for (const ordinary of ['A', 'B']) for (const compact of ['A', 'B']) {
    cases.push({ selection: 'V' + a, ordinary, compact });
  }
  return cases;
}
export const conversation = messages => messages.filter(m => m.role !== 'system');
export function shape(messages) {
  return conversation(messages).map(m => [m.role, m.toolCallId ?? null, m.toolName ?? null, m.content]);
}
export function summaryBody(messages, previous) {
  const history = serializeConversation(convertToLlm(messages));
  return `<conversation>\n${history}\n</conversation>\n\n` +
    (previous ? `<previous-summary>\n${previous}\n</previous-summary>\n\n` : '');
}
function sources(messages, previous) {
  const found = [];
  if (messages.some(m => calls(m).some(c => c.arguments.id === R))) found.push('argument');
  for (const [key, tool] of [['read', 'memory_read'], ['hit', 'memory_search']]) {
    if (messages.some(m => m.role === 'toolResult' && m.toolName === tool && visible(m).includes(fact))) found.push(key);
  }
  if (messages.some(m => m.role === 'assistant' && visible(m).includes(derived))) found.push('derived');
  if (previous?.includes(fact) || messages.some(m => m.role === 'compactionSummary' && m.summary.includes(fact))) found.push('summary');
  return found;
}
// Preserve each ordinary contribution, not merely any remaining occurrence of
// K (which is present both in the search response and in a separate read).
function publicUnits(messages) {
  const pending = new Map(), ids = new Set(), units = [];
  for (const m of messages) {
    if (m.role === 'toolResult') {
      const call = pending.get(m.toolCallId);
      assert.ok(call && call.name === m.toolName && !m.isError && pending.delete(call.id));
      if (call.name === 'memory_search') {
        const data = JSON.parse(visible(m));
        const hit = data.hits.find(h => h.id === K);
        assert.ok(hit && data.hits.length === data.totalReturned);
        units.push([call.id, hit]);
      } else if (call.arguments.id !== R) units.push(m);
      continue;
    }
    assert.equal(pending.size, 0);
    if (m.role !== 'assistant') { units.push(m); continue; }
    for (const c of calls(m)) {
      assert.ok(c.id && !ids.has(c.id));
      ids.add(c.id);
      pending.set(c.id, c);
    }
    units.push(...m.content.filter(c => c.type !== 'toolCall' || c.arguments.id !== R));
  }
  assert.equal(pending.size, 0);
  return units;
}
export function recipients(selection, last, actual) {
  assert.ok(['A', 'B', 'VA', 'VB'].includes(selection));
  assert.ok(['A', 'B'].includes(last) && ['A', 'B'].includes(actual));
  const virtual = selection.length === 2;
  assert.ok(virtual || actual === selection);
  return { L: selection.at(-1), H: last, I: virtual ? 'AB' : selection, P: actual };
}
export function projectViews(phase, state, current) {
  const { raw, native, previous, stream, selection, last, actual } = state;
  const target = recipients(selection, last, actual);
  const allowed = publicUnits(raw);
  const views = { N: native };
  for (const [key, group] of Object.entries(target)) {
    const eligible = [...group].map(k => current[k]);
    const lookup = field => id => {
      const answers = eligible.map(c => c[field](id));
      if (answers.some(a => a === undefined)) return undefined;
      assert.ok(answers.every(a => same(a, answers[0])));
      return answers[0];
    };
    views[key] = project(raw, { read: lookup('read'), hit: lookup('hit') }, 'S');
  }
  const scores = {}, rendered = {};
  for (const [key, messages] of Object.entries(views)) {
    assert.ok(same(publicUnits(messages), allowed), 'unrelated conversation or authorized unit changed');
    const channels = sources(messages, previous);
    let body;
    if (phase === 'ordinary') {
      const converted = shape(convertToLlm(messages));
      if (key === 'N') assert.ok(same(converted, shape(stream)), 'ordinary stream mismatch');
      body = JSON.stringify(converted);
    } else {
      body = summaryBody(messages, previous);
      if (key === 'N') assert.ok(stream.length === 1 && stream[0].role === 'user' && visible(stream[0]).startsWith(body));
    }
    assert.equal(body.includes(tail), phase === 'ordinary');
    assert.equal(body.includes(R), channels.includes('argument') || channels.includes('hit'));
    assert.equal(body.includes(fact), channels.some(s => ['hit', 'read', 'summary'].includes(s)));
    assert.equal(body.includes(derived), channels.includes('derived'));
    rendered[key] = body;
    scores[key] = channels;
  }
  state.views = views;
  state.rendered = rendered;
  return { actual, last, order: state.order, routeTail: state.router ? JSON.stringify(shape(state.router)).includes(tail) : null,
    inputTail: visible(stream.at(-1)).includes(tail), scores };
}
