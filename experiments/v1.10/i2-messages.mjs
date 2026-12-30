// Only pure transcript renderers from the pinned SDK. No transport or model registration.
import assert from 'node:assert/strict';
import { convertMessages } from '../../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js';
import { convertResponsesMessages } from '../../node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js';

function frames(model, pairs, batch) {
  const messages = [];
  const calls = pairs.map(({ name, args }, i) => ({ type: 'toolCall', id: `call_${String(i).padStart(19, '0')}`, name, arguments: args }));
  for (let i = 0; i < calls.length;) {
    const end = batch && i > 0 ? calls.length : i + 1;
    messages.push({ role: 'assistant', provider: model.provider, model: model.id, api: model.api,
      content: calls.slice(i, end), stopReason: 'toolUse', timestamp: 1 });
    for (let j = i; j < end; j++) {
      messages.push({ role: 'toolResult', toolCallId: calls[j].id, toolName: calls[j].name,
        content: [{ type: 'text', text: pairs[j].text }], isError: false, timestamp: 2 });
    }
    i = end;
  }
  return { calls, messages };
}

export function encodedBytes(format, pairs, batch = false) {
  assert.ok(['chat', 'responses'].includes(format) && pairs.length > 0);
  const chat = format === 'chat';
  const model = { provider: 'envfixture', id: 'script', api: chat ? 'openai-completions' : 'openai-responses',
    input: ['text'], reasoning: false };
  const { messages, calls } = frames(model, pairs, batch);
  const converted = chat ? convertMessages(model, { messages }, {}) :
    convertResponsesMessages(model, { messages }, new Set([model.provider]));
  const json = JSON.stringify(converted);
  const wire = JSON.parse(json);
  const actions = chat ? wire.flatMap(m => m.tool_calls ?? []) : wire.filter(m => m.type === 'function_call');
  const results = wire.filter(m => chat ? m.role === 'tool' : m.type === 'function_call_output');
  assert.equal(actions.length, pairs.length);
  assert.equal(results.length, pairs.length);
  for (const [i, call] of calls.entries()) {
    const action = actions[i], result = results[i];
    assert.equal(chat ? action.id : action.call_id, call.id);
    assert.equal(chat ? result.tool_call_id : result.call_id, call.id);
    const operation = chat ? action.function : action;
    assert.equal(operation.name, pairs[i].name);
    assert.deepEqual(JSON.parse(operation.arguments), pairs[i].args);
    const content = chat ? result.content : result.output;
    const text = typeof content === 'string' ? content : content.map(item => item.text).join('\n');
    assert.equal(text, pairs[i].text);
  }
  return Buffer.byteLength(json);
}
