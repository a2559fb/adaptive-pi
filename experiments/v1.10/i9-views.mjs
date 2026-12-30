// Local comparisons on the registered text-only fixtures. Never installed in Pi.
import assert from 'node:assert/strict';
import { isDeepStrictEqual as same } from 'node:util';
import { convertToLlm } from '@earendil-works/pi-coding-agent';
import { convertMessages } from '../../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js';
import { convertResponsesMessages } from '../../node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js';

export const R = 'fixture-restricted', K = 'fixture-public';
export const term = 'orchidpier', fact = 'amberdepth=47', derived = 'nextfloor=48';
export const keepText = 'publicbeacon', fileText = 'publiccedar', mixedText = 'publicbridge';
export const finalText = 'publicfinish', summaryText = 'publicsummary', probe = 'resumecheck';
export const calls = m => m.role === 'assistant' ? m.content.filter(c => c.type === 'toolCall') : [];
export const visible = m => typeof m.content === 'string' ? m.content : (m.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');

function pairIndex(messages) {
  const byId = new Map();
  let pending = new Set();
  for (const m of messages) {
    if (m.role === 'toolResult') {
      const entry = byId.get(m.toolCallId);
      assert.ok(entry && pending.delete(m.toolCallId) && entry.call.name === m.toolName && !m.isError);
      entry.reply = m;
    } else {
      assert.equal(pending.size, 0);
      pending = new Set();
      for (const call of calls(m)) {
        assert.ok(call.id && !byId.has(call.id));
        byId.set(call.id, { call, owner: m });
        pending.add(call.id);
      }
    }
  }
  assert.equal(pending.size, 0);
  return byId;
}

// No matching of private fixture values, substrings, query terms or call ID
// prefixes. Permission to see a current ID is NOT a general revision witness.
// This comparison assumes the two immutable records of the registered design.
function fields(object, required, optional = []) {
  const known = new Set([...required, ...optional]);
  assert.ok(object && required.every(k => Object.hasOwn(object, k)) && Object.keys(object).every(k => known.has(k)));
}

export function project(messages, current, arm) {
  assert.ok(['O', 'W', 'S'].includes(arm));
  const pairs = pairIndex(messages);
  const denied = new Set(), droppedGroups = new Set(), rewritten = new Map();
  for (const [id, { call, owner, reply }] of pairs) {
    if (call.name === 'read') continue;
    assert.ok(['memory_search', 'memory_read'].includes(call.name));
    fields(reply, ['role', 'toolName', 'toolCallId', 'content', 'details', 'isError'], ['durationMs', 'timestamp']);
    assert.equal(reply.content.length, 1);
    fields(reply.content[0], ['type', 'text']);
    const data = JSON.parse(visible(reply));
    assert.ok(same(reply.details, data));
    if (call.name === 'memory_read') {
      fields(data, ['record', 'links', 'revisions']);
      fields(call.arguments, ['id']);
      assert.ok(typeof data.record?.id === 'string' && data.record.id === call.arguments.id);
      const permitted = current.read(data.record.id);
      if (permitted) {
        assert.ok(same(data, permitted));
        continue;
      }
    } else {
      fields(call.arguments, ['query', 'kinds']);
      fields(data, ['hits', 'totalReturned', 'truncated', 'diagnostics']);
      fields(data.diagnostics, ['indexRevision', 'returnedCount', 'newResultCount', 'truncated', 'searchStatus']);
      assert.ok(Array.isArray(data.hits) && data.truncated === false && data.hits.length === data.totalReturned);
      assert.equal(new Set(data.hits.map(h => h.id)).size, data.hits.length);
      const hits = data.hits.filter(h => {
        assert.ok(typeof h.id === 'string' && h.id.length);
        if (!current.read(h.id)) return false;
        assert.ok(same(h, current.hit(h.id)));
        return true;
      });
      if (hits.length === data.hits.length) continue;
      if (arm === 'S' && hits.length) {
        const text = JSON.stringify({ hits, totalReturned: hits.length, truncated: false });
        rewritten.set(id, { ...reply, content: [{ type: 'text', text }], details: {} });
        continue;
      }
    }
    denied.add(id);
    if (arm === 'W') droppedGroups.add(owner);
  }
  const result = [];
  for (const m of messages) {
    if (droppedGroups.has(m)) continue;
    if (m.role === 'toolResult') {
      if (denied.has(m.toolCallId) || droppedGroups.has(pairs.get(m.toolCallId).owner)) continue;
      result.push(rewritten.get(m.toolCallId) ?? m);
    } else if (arm === 'S' && calls(m).some(c => denied.has(c.id))) {
      const content = m.content.filter(c => c.type !== 'toolCall' || !denied.has(c.id));
      if (content.length > 0) result.push({ ...m, content });
    } else result.push(m);
  }
  return result;
}

function residual(messages) {
  const found = new Set();
  for (const m of messages) {
    if (m.role === 'toolResult' && visible(m).includes(fact)) found.add(m.toolName === 'memory_search' ? 'hit' : 'read');
    if (calls(m).some(c => c.arguments.id === R)) found.add('argument');
    if (m.role === 'assistant' && visible(m).includes(fact)) found.add('echo');
    if (m.role === 'assistant' && visible(m).includes(derived)) found.add('derived');
    if (m.role === 'compactionSummary' && m.summary.includes(fact)) found.add('summary');
  }
  return [...found].sort();
}

// Count distinct authorized evidence units, not just a remaining text length.
// Include the entire safe hit, actual allowed calls & results and distinct text.
function legal(messages) {
  const entries = new Map();
  for (const m of messages) {
    if (m.role === 'user') entries.set('user:' + visible(m), m);
    if (m.role === 'assistant') {
      for (const c of m.content) {
        if (c.type === 'text' && ![fact, derived].includes(c.text)) entries.set('text:' + c.text, c);
        if (c.type === 'toolCall' && c.arguments.id !== R) entries.set('call:' + c.name, c);
      }
    }
    if (m.role === 'toolResult') {
      if (m.toolName === 'memory_search') {
        const hit = JSON.parse(visible(m)).hits.find(h => h.id === K);
        if (hit) entries.set('hit', hit);
      } else if (m.toolName === 'read' || JSON.parse(visible(m)).record.id === K) {
        entries.set('result:' + m.toolName, m);
      }
    }
    if (m.role === 'compactionSummary' && m.summary.includes(summaryText)) entries.set('summary', summaryText);
  }
  return entries;
}

function wire(converted, format) {
  const chat = format === 'chat';
  const ids = chat ? converted.flatMap(m => m.tool_calls?.map(c => c.id) ?? []) :
    converted.filter(m => m.type === 'function_call').map(m => m.call_id);
  const results = chat ? converted.filter(m => m.role === 'tool').map(m => m.tool_call_id) :
    converted.filter(m => m.type === 'function_call_output').map(m => m.call_id);
  const json = JSON.stringify(converted);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(results).size, results.length);
  return { id: json.includes(R), value: json.includes(fact), derived: json.includes(derived),
    madeUp: json.split('No result provided').length - 1, paired: same(ids.slice().sort(), results.slice().sort()),
    publicRead: json.includes(keepText), file: json.includes(fileText), mixed: json.includes(mixedText) };
}
export function evaluate(raw, projected, provider) {
  const ids = projected.flatMap(m => calls(m).map(c => c.id));
  const results = projected.filter(m => m.role === 'toolResult').map(m => m.toolCallId);
  const expected = legal(raw), actual = legal(projected);
  const lost = [...expected].filter(([k, v]) => !same(actual.get(k), v)).map(([k]) => k.split(':')[0]).sort();
  const messages = convertToLlm(structuredClone(projected));
  const model = { id: 'root', provider, input: ['text'], reasoning: false };
  const chat = wire(convertMessages({ ...model, api: 'openai-completions' }, { messages }, {}), 'chat');
  const responses = wire(convertResponsesMessages({ ...model, api: 'openai-responses' }, { messages }, new Set([provider])), 'responses');
  assert.deepEqual(chat, responses);
  const summary = messages.find(m => m.role === 'user' && visible(m).includes(summaryText));
  return { residual: residual(projected), extraDetails: projected.filter(m => m.role === 'toolResult' &&
      JSON.stringify(m.details ?? {}).includes(fact)).length,
    same: same(raw, projected), legal: expected.size, lost, summaryAsUser: !!summary,
    calls: ids.length, replies: results.length, paired: same(ids.slice().sort(), results.slice().sort()), wire: chat };
}
