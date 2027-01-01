// Synthetic responses only. Preflight covers three distinct branching times and a direct submission.
import { target } from './i16-project.mjs';
import { schedule } from './i17-work.mjs';
import { response } from './i16-sim.mjs';
export const paths = ['early', 'late', 'independent', 'last'];
const text = ['digits=5\nstart=0', 'score=low\ntie=late', 'axis=row\nside=right',
  'first=1\nperiod=3', 'prefix=P\njoin=dash', 'tray=6\nspare=0'];
export function write(content, issue = '') {
  const item = { type: 'function_call', id: 'fc_0', call_id: 'local', name: 'write',
    arguments: JSON.stringify({ path: issue === 'outside' ? 'other.ini' : 'rules.ini', content }) };
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15,
    input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } };
  const events = [{ type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { status: 'completed', output: [item], model: target, usage } }];
  return new Response(events.map(e => 'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}
export function rehearsal(name, p, step) {
  if (name === 'early' && !step) return response([['files'], ['history', 'outputs']]);
  if (['late', 'last'].includes(name) && !step) return response([['files']]);
  if (name === 'last' && step === 1) return response([['files', 'files']]);
  if ((name === 'late' && step === 1) || (name === 'last' && step === 2)) return response([[schedule[p].source]]);
  return write('[rules]\n'+text[p]+'\n');
}
