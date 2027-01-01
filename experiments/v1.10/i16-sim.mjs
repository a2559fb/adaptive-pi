// Local synthetic service for exercising the actual Responses codec.
import { target } from './i16-project.mjs';

export function response(result, issue = 'ok') {
  if (typeof issue === 'number') return new Response('{}', { status: issue });
  const items = Array.isArray(result) ? result.map((sources, i) => ({
    type: 'function_call', id: 'fc_'+i, call_id: 'private_'+i,
    name: issue === 'badTool' ? 'other' : 'read', arguments: JSON.stringify({ sources }) }))
    : [{ type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] }];
  const events = items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item }));
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: issue === 'sum' ? 14 : 15,
    input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } };
  const done = { type: 'response.completed', response: { status: 'completed', output: items,
    model: issue === 'foreign' ? 'other' : target, ...(issue === 'missing' ? {} : { usage }) } };
  if (issue !== 'cut') events.push(done);
  if (issue === 'duplicate') events.push(done);
  return new Response(events.map(e => 'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

// No real answers in the model substitute. Exercise simultaneous and consecutive reads.
export function rehearsal(gate, protocol, row) {
  if (gate) return response(protocol === 'native' ? { style: '24h' } : { rows: 40 });
  if (!row.step) return response(row.cell.arm === 'S' ? [['files'], ['history', 'outputs']] : [['all']]);
  if (row.step === 1) return response([['history']]);
  return response({ placeholder: true });
}
